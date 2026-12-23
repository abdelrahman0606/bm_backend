const { ROLES, assistantMessage, toolMessage, userMessage } = require("./agentMessage");
const { ToolCall, ToolOutcome, confirmationTextOf, validateCall } = require("./agentTool");
const { ConfirmationPolicy, riskOf } = require("./agentPolicy");
const { resolveAttachments, attachmentSlots } = require("./agentAttachment");
const { buildReminder, buildSystemPrompt } = require("./agentPrompt");
const { parse } = require("./agentResponseParser");
const { AgentProviderError } = require("./agentProvider");

/**
 * The loop that turns a sentence into operations in the application.
 *
 * The model is asked, its answer is parsed, and if it named a tool, the tool
 * runs and its result goes back as another turn — until the model answers or
 * `maxSteps` is spent. The step limit is not a nicety: a model that keeps
 * calling the same lookup would otherwise loop against the database forever.
 *
 * ## Why this does not take a confirm callback
 *
 * On the client, a tool that writes could suspend behind a card and wait: the
 * run and the person were in the same process. Here the person is on the
 * other side of an HTTP request, so a run cannot wait for them — the request
 * would be holding a socket open for however long they take to read the
 * question, and a restart would lose the run.
 *
 * So a write suspends the run instead of blocking it: `run` returns
 * `needs_confirmation` with the call it wants, the caller stores it, and the
 * answer arrives as a new request that calls `run` again with
 * `{ kind: "confirmation" }`. Nothing is held in memory between the two, and
 * a run survives a restart because the transcript is in the database.
 *
 * ## Why it touches no database
 *
 * The transcript comes in and the new lines go out as `appended`; persisting
 * them is the caller's job. That is what makes this testable with a scripted
 * provider and an array, and what would let a second entry point — a socket,
 * a scheduled job — reuse the same loop.
 */
class AgentRunner {
  constructor({
    provider,
    registry,
    context,
    persona = null,
    extraRules = null,
    maxSteps = 6,
    historyLimit = 24,
    maxObservationChars = 4000,
    onEvent = null,
    policy = null,
    attachments = [],
    uploads = {},
  }) {
    if (!provider) throw new Error("AgentRunner needs a provider.");
    if (!registry) throw new Error("AgentRunner needs a tool registry.");

    this.provider = provider;
    this.registry = registry;

    /**
     * Rebuilt per run, so a turn taken after the user switched company is
     * told about the company they are actually in. A function, not a value,
     * for the same reason the Flutter runtime takes one.
     */
    this.context = typeof context === "function" ? context : () => context;

    this.persona = persona;
    this.extraRules = extraRules;

    /** How many model round trips one turn may take. */
    this.maxSteps = maxSteps;

    /**
     * How many past lines travel with the next turn. Old tool observations
     * are the first thing worth dropping: they are long, and they are usually
     * stale by the time they matter again.
     */
    this.historyLimit = historyLimit;

    /**
     * How much of one tool result the model is shown. A list of two hundred
     * companies is not worth the context it costs, and the model is told it
     * was shortened so it can narrow its query instead.
     */
    this.maxObservationChars = maxObservationChars;

    this.onEvent = onEvent;

    /**
     * What the user wants to be asked about. A runner built without one asks
     * before every write, which is what this loop did before policies
     * existed: a caller that has not thought about the question gets the
     * careful answer, not the convenient one.
     */
    this.policy =
      policy instanceof ConfirmationPolicy
        ? policy
        : new ConfirmationPolicy(policy || { mode: "always" });

    /**
     * Files the user attached, as descriptions only. The model sees these in
     * its context and may pass a key where a tool asks for a file.
     */
    this.attachments = Array.isArray(attachments) ? attachments : [];

    /**
     * Those keys resolved into real uploaded files, by the client. Never by
     * the model: see agentAttachment.js.
     */
    this.uploads = uploads && typeof uploads === "object" ? uploads : {};
  }

  /**
   * Runs one turn.
   *
   * @param {object} options
   * @param {Array}  [options.transcript]  The conversation so far, oldest
   *   first, as model-facing messages.
   * @param {object} options.input
   *   `{ kind: "user", text }` — the person asked something.
   *   `{ kind: "confirmation", call, approved }` — the person answered a
   *   confirmation the previous run suspended on. `call` is
   *   `{ tool, arguments }` as it was stored.
   * @param {string|null} [options.conversationRef]
   * @param {AbortSignal} [options.signal]
   *
   * @returns {Promise<object>} `{ status, reply, confirmation, appended,
   *   steps, conversationRef, stepsUsed }` where `status` is `"answered"`,
   *   `"needs_confirmation"` or `"failed"`, and `appended` is every new line
   *   the turn produced, in order, for the caller to store.
   */
  async run({ transcript = [], input, conversationRef = null, signal = null } = {}) {
    if (!input || !input.kind) throw new Error("AgentRunner.run needs an input.");

    const system = buildSystemPrompt({
      registry: this.registry,
      context: this.context(),
      persona: this.persona,
      extraRules: this.extraRules,
    });
    // The catalogue rides along on every turn only where the provider keeps
    // the conversation itself. A stateless provider is sent the whole system
    // prompt every time and already has it; a conversation-keeping one was sent
    // it once and may no longer have it, and the catalogue is the part whose
    // absence turns the agent into something that says it cannot help.
    const reminder = buildReminder({
      registry: this.registry,
      withCatalogue: this.provider.keepsConversation === true,
    });

    const history = this._trim(transcript);
    const appended = [];
    const steps = [];
    let ref = conversationRef;

    /** The transcript as the provider sees it: history plus what we appended. */
    const conversation = () => [...history, ...appended];

    const append = (message) => {
      appended.push(message);
      return message;
    };

    // ── The opening move ───────────────────────────────────────────────────
    // A fresh question starts with the person's turn. A resumed one starts
    // with the tool the person just approved or refused, which means the
    // first thing the provider is sent is an observation, not a question.
    if (input.kind === "user") {
      const text = String(input.text ?? "").trim();
      if (text === "") {
        return this._failure("There was nothing to ask.", { appended, steps, ref });
      }
      append(userMessage(text));
    } else if (input.kind === "confirmation") {
      const resumed = await this._resume({ input, append, steps, signal });
      if (resumed && resumed.status === "failed") {
        return { ...resumed, appended, steps, conversationRef: ref, stepsUsed: 0 };
      }
    } else {
      throw new Error(`Unknown agent input kind "${input.kind}".`);
    }

    // ── The loop ───────────────────────────────────────────────────────────
    for (let step = 1; step <= this.maxSteps; step += 1) {
      this._emit({ type: "thinking", step });

      let raw;
      try {
        const reply = await this.provider.complete({
          system,
          messages: conversation(),
          reminder,
          conversationRef: ref,
          signal,
        });
        raw = reply.text;
        if (reply.conversationRef) ref = reply.conversationRef;
      } catch (error) {
        const message =
          error instanceof AgentProviderError
            ? error.message
            : `The assistant could not be reached: ${error.message}`;
        this._emit({ type: "error", message });
        return this._failure(message, { appended, steps, ref, stepsUsed: step });
      }

      const decision = parse(raw);
      if (decision.thought) this._emit({ type: "thought", text: decision.thought });

      // ── The model answered ───────────────────────────────────────────────
      if (!decision.isToolCall) {
        const reply = (decision.reply || "").trim();
        if (reply === "") {
          // Neither a tool nor words. Say so rather than show a blank bubble.
          const message = "The assistant returned an empty answer.";
          this._emit({ type: "error", message });
          return this._failure(message, { appended, steps, ref, stepsUsed: step });
        }
        append(assistantMessage(decision.raw));
        this._emit({ type: "answered", reply });
        return {
          status: "answered",
          reply,
          confirmation: null,
          appended,
          steps,
          conversationRef: ref,
          stepsUsed: step,
        };
      }

      // ── The model asked for a tool ───────────────────────────────────────
      const name = decision.action;
      const call = new ToolCall(name, decision.parameters);
      const tool = this.registry.find(name);

      // The model's turn goes in before the observation, so the next round
      // trip shows it what it asked for and what came back, in order.
      append(assistantMessage(decision.raw));

      if (!tool) {
        append(
          this._observation(
            name,
            ToolOutcome.failure(
              `There is no tool named "${name}". Available tools: ` +
                `${this.registry.names.join(", ")}.`,
            ),
          ),
        );
        continue;
      }

      const invalid = validateCall(tool, call);
      if (invalid) {
        append(this._observation(tool.name, ToolOutcome.failure(`Bad call: ${invalid}`)));
        continue;
      }

      if (typeof tool.gate === "function" && !(await tool.gate(call))) {
        const outcome = ToolOutcome.denied(tool.deniedReason);
        this._emit({ type: "tool_finished", tool: tool.name, outcome });
        append(this._observation(tool.name, outcome));
        continue;
      }

      // What this call needs uploaded before it can run. Worked out here,
      // while the tool's declaration is in hand, so the client never has to
      // know which parameters mean a file.
      const slots = attachmentSlots({ tool, args: call.arguments });

      // A call that needs a file always stops, whatever the mode says.
      //
      // Not because it is risky — it may be the most ordinary edit there is —
      // but because answering the question is the only moment the file goes
      // up: the bytes are on the person's device and nothing on this server
      // can fetch them. Under "smart" or "never" such a call would otherwise
      // run straight away, find no file, and fail with "the file has not been
      // uploaded" — a change that could never succeed, however many times it
      // was tried. One tap is the price of the file, and the card says so.
      const needsUpload = slots.some(
        (slot) => !Object.prototype.hasOwnProperty.call(this.uploads, slot.key),
      );

      // A write that the policy wants asked about stops the turn here.
      // Nothing has run; the caller stores the call and asks the person.
      if (needsUpload || this.policy.requiresConfirmation(tool, call)) {
        const message = confirmationTextOf(tool, call);
        this._emit({ type: "needs_confirmation", tool: tool.name, message });
        return {
          status: "needs_confirmation",
          reply: message,
          confirmation: {
            tool: tool.name,
            arguments: call.arguments,
            message,
            summary: decision.thought || null,
            risk: riskOf(tool, call),
            // What the client must upload before this call can run.
            attachments: slots,
          },
          appended,
          steps,
          conversationRef: ref,
          stepsUsed: step,
        };
      }

      const outcome = await this._invoke(tool, call);
      steps.push({ tool: tool.name, arguments: call.arguments, outcome });
      append(this._observation(tool.name, outcome));
    }

    // Out of steps. The transcript still holds everything the tools returned,
    // so a follow-up question can pick up from here.
    const message =
      "I could not finish that in the steps I had. Could you narrow it down " +
      "or ask for one thing at a time?";
    this._emit({ type: "error", message });
    return this._failure(message, { appended, steps, ref, stepsUsed: this.maxSteps });
  }

  /**
   * Puts the approved — or refused — tool result into the transcript, so the
   * loop below carries on from an observation rather than a question.
   */
  async _resume({ input, append, steps, signal }) {
    const stored = input.call || {};
    const call = new ToolCall(stored.tool, stored.arguments || {});
    const tool = this.registry.find(call.tool);

    if (!tool) {
      // The catalogue changed under a pending confirmation — a deploy, or a
      // grant that went away. Told to the model rather than thrown, so the
      // turn still ends in words.
      append(
        this._observation(
          call.tool,
          ToolOutcome.failure(
            `There is no tool named "${call.tool}" any more. Tell the user the ` +
              "action could not be carried out.",
          ),
        ),
      );
      return null;
    }

    if (!input.approved) {
      const outcome = ToolOutcome.cancelled();
      this._emit({ type: "tool_finished", tool: tool.name, outcome });
      append(this._observation(tool.name, outcome));
      return null;
    }

    // The gate is asked again. The grant may have been taken away between the
    // question and the answer, and this is the point of no return.
    if (typeof tool.gate === "function" && !(await tool.gate(call))) {
      const outcome = ToolOutcome.denied(tool.deniedReason);
      this._emit({ type: "tool_finished", tool: tool.name, outcome });
      append(this._observation(tool.name, outcome));
      return null;
    }

    const outcome = await this._invoke(tool, call, { signal });
    steps.push({ tool: tool.name, arguments: call.arguments, outcome });
    append(this._observation(tool.name, outcome));
    return null;
  }

  async _invoke(tool, call, { signal = null } = {}) {
    // Attachment keys become real files here and nowhere earlier: the
    // argument the model wrote is a key right up until the moment the tool
    // needs the file, so everything in between — the transcript, the stored
    // confirmation, the activity tile — holds the key, which is readable and
    // cannot be mistaken for the bytes.
    const resolved = resolveAttachments({
      tool,
      args: call.arguments,
      uploads: this.uploads,
    });

    if (resolved.missing.length > 0) {
      const named = resolved.missing
        .map((slot) => `${slot.parameter} ("${slot.key}")`)
        .join(", ");
      const outcome = ToolOutcome.failure(
        `The file for ${named} has not been uploaded, so this did not run. ` +
          "Ask the user to attach it again.",
      );
      this._emit({ type: "tool_finished", tool: tool.name, outcome });
      return outcome;
    }

    const effective =
      resolved.args === call.arguments ? call : new ToolCall(call.tool, resolved.args);

    this._emit({ type: "tool_started", tool: tool.name, arguments: call.arguments });

    let outcome;
    try {
      outcome = await tool.handler(effective, { signal });
      if (!(outcome instanceof ToolOutcome)) {
        outcome = ToolOutcome.failure(
          `${tool.name} returned something that is not a ToolOutcome.`,
        );
      }
    } catch (error) {
      // A service throws ApiError with a message written for a person, which
      // is exactly what the model should relay.
      outcome = ToolOutcome.failure(`${tool.name} failed: ${error.message}`);
    }

    this._emit({ type: "tool_finished", tool: tool.name, outcome });
    return outcome;
  }

  _observation(toolName, outcome) {
    let body = JSON.stringify(outcome.toJSON());
    if (body.length > this.maxObservationChars) {
      body =
        `${body.slice(0, this.maxObservationChars)}` +
        "… [truncated: the result was too long. Ask for fewer items, or " +
        "filter the query.]";
    }
    // `summary` and `ok` ride along for the caller that stores this line and
    // wants to show a tool activity tile. They are not part of a message —
    // every provider reads `role`, `content` and `name` and ignores the rest
    // — but reconstructing them afterwards would mean matching observations
    // against steps by position, and an observation written for a denied or
    // malformed call has no step to match.
    return { ...toolMessage(body, toolName), summary: outcome.summary, ok: outcome.ok };
  }

  _failure(reply, { appended, steps, ref, stepsUsed = 0 }) {
    return {
      status: "failed",
      reply,
      confirmation: null,
      appended,
      steps,
      conversationRef: ref,
      stepsUsed,
    };
  }

  /**
   * The tail of `history`, cut on a user turn so the model never opens on a
   * tool result whose question has been dropped.
   */
  _trim(history) {
    const list = Array.isArray(history) ? [...history] : [];
    if (list.length <= this.historyLimit) return list;

    let start = list.length - this.historyLimit;
    while (start < list.length && list[start].role !== ROLES.USER) start += 1;
    if (start >= list.length) start = list.length - this.historyLimit;
    return list.slice(start);
  }

  _emit(event) {
    if (typeof this.onEvent === "function") {
      try {
        this.onEvent(event);
      } catch (_error) {
        // An observer must never be able to break a run.
      }
    }
  }
}

module.exports = { AgentRunner };
