const { ROLES, assistantMessage, toolMessage, userMessage } = require("./agentMessage");
const { ToolCall, ToolOutcome, confirmationTextOf, validateCall } = require("./agentTool");
const { ConfirmationPolicy, RISK, riskOf, allowanceOf } = require("./agentPolicy");
const { INTENTS, fastPathFor, languageOf } = require("./agentFastPath");
const { resolveAttachments, attachmentSlots } = require("./agentAttachment");
const {
  deviceSlots,
  pendingDeviceSteps,
  resolveDeviceValues,
  inLanguage,
} = require("./agentDeviceStep");
const { buildReminder, buildSystemPrompt } = require("./agentPrompt");
const { parse } = require("./agentResponseParser");
const { AgentProviderError } = require("./agentProvider");

const CUT_SHORT = {
  en: "The assistant service stopped after this. If you asked for anything else as well, ask for it again.",
  ar: "خدمة المساعد وقفت بعد الخطوة دي. لو كنت طالب حاجة تانية معاها، اطلبها تاني.",
};

const STOPPED = {
  en: "That step was not taken, so I stopped there. Ask again when you want to carry on.",
  ar: "الخطوة دي ما اتعملتش، فوقفت هنا. اطلبها تاني لما تحب تكمّل.",
};

/** More steps than any fixed flow has. Past it something is going in circles. */
const MAX_FOLLOWED = 6;

/**
 * An answer that blames the application: "the tool is not available in this
 * session". A model behind a chat page sees no tools of its own there, and
 * now and then takes that to mean these do not work.
 */
const CANNOT = new RegExp(
  [
    String.raw`\b(?:tools?|operations?|functions?|actions?)\b[^.!?]{0,80}\b(?:unavailable|(?:not|n['’]t)\s+(?:\w+\s+){0,2}(?:available|connected|accessible|exposed))`,
    String.raw`(?:\bnot|n['’]t)\s+have\s+(?:access\s+to\s+)?(?:the|a|any|that|this)\s+(?:\w+\s+){0,2}(?:tool|operation)`,
    String.raw`(?:[أا]دا[ةه]|[أا]دوات|عملي[ةه]|وظيف[ةه])[^.!؟]{0,80}(?:غير|مش|ليست)\s+(?:متاح|واصل|متصل|شغال|مفعل|متوفر)`,
    String.raw`(?:غير|مش)\s+(?:متاح|واصل|متصل|متوفر)\S*[^.!؟]{0,80}(?:[أا]دا[ةه]|عملي[ةه]|الجلس[ةه])`,
  ].join("|"),
  "iu",
);
const saysItCannot = ({ reply, thought }) => CANNOT.test(String(reply || "")) || CANNOT.test(String(thought || ""));

const NOT_SO =
  "That was not shown to the user, because it is not so. Every operation on the " +
  'list works in this conversation: name it in "action" and the application runs ' +
  "it, opening the camera or the scanner itself when one is needed. Call the one " +
  "that does what was asked. Only if none of them does, say plainly what cannot " +
  "be done, without blaming a tool or the session.";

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
    collected = {},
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

    /**
     * What the device returned for a step the previous turn stopped on: a
     * scanned code, a face scan, a location fix — keyed by the parameter
     * that asked for it.
     *
     * Like `uploads`, this comes from the client and nowhere else, and like
     * `uploads` it is read only for parameters the stored call actually
     * declared. See core/ai_agent/agentDeviceStep.js.
     */
    this.collected = collected && typeof collected === "object" ? collected : {};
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
  /**
   * The answer to a plain request, or null to go on and ask the model.
   *
   * Runs the tool the sentence names and hands its summary back as the reply.
   * Three things make that safe to do without a model in the loop:
   *
   *  - the fast path only ever matches a **read**, so the worst a wrong match
   *    can do is answer the wrong question, which the person can see;
   *  - the tool goes through the registry with this run's own actor, so its
   *    gate and its permissions are the ones the model would have met;
   *  - a tool that needs confirmation is refused here and left to the model,
   *    because a confirmation has to be asked, and asking is the model's job.
   *
   * The step is recorded and the observation appended either way, so the
   * transcript reads the same as a turn that went the long way round and a
   * follow-up question picks up from it normally.
   */
  async _fastPath({ text, previous, append, steps, signal, language }) {
    const guess = fastPathFor(text, { previous });
    if (!guess) return null;

    const tool = this.registry.find(guess.tool);
    if (!tool) return null;

    // A write never reaches here, but the check is cheap and the cost of
    // being wrong about it is not. Anything that declares a risk, or that
    // wants a sentence put to the person, goes to the model.
    const call = new ToolCall(tool.name, guess.arguments);
    if (riskOf(tool, call) === RISK.HIGH || typeof tool.confirmation === "function") {
      return null;
    }

    const invalid = validateCall(tool, call);
    if (invalid) return null;

    // The same gate the loop applies, with this run's own actor behind it.
    if (typeof tool.gate === "function" && !(await tool.gate(call))) return null;

    // A file cannot be fetched from here, so a call that wants one is the
    // model's to ask about. See the note on needsUpload in the loop.
    if (attachmentSlots({ tool, args: call.arguments }).length > 0) return null;

    // Nor can a camera or a GPS fix. A tool with a device step has to stop
    // and ask the client for it, and stopping is a conversation — which is
    // the model's to run, not a matcher's.
    if (deviceSlots(tool).length > 0) return null;

    // And a call that has to be settled first may come back as a question.
    if (typeof tool.prepare === "function") return null;

    this._emit({ type: "thinking", step: 1, direct: true });
    const outcome = await this._invoke(tool, call, { signal });
    steps.push({ tool: tool.name, arguments: call.arguments, outcome });
    append(this._observation(tool.name, outcome));

    const followed = await this._follow({ outcome, append, steps, signal, language });
    if (followed) return followed;

    // A tool that failed, or whose result is not a plain answer, is handed
    // to the model rather than reported as the answer: "no company matched
    // that name" is the start of a conversation, not the end of one. The
    // observation above is already appended, so the model picks up from the
    // result instead of fetching it again.
    if (!outcome.ok) return null;

    const intent = INTENTS.find((candidate) => candidate.name === guess.intent);
    const reply =
      typeof intent?.reply === "function"
        ? intent.reply(outcome, { locale: languageOf(text) || this.context()?.locale })
        : null;
    if (!reply) return null;

    // Said in the transcript like any other answer, so it is still there when
    // the chat is opened again. Marked, because the model did not say it: one
    // that keeps the conversation on its side has yet to be told.
    return this._sayDirectly(reply, append);
  }

  /** An answer the application gives itself. */
  _sayDirectly(reply, append) {
    append({ ...assistantMessage(JSON.stringify({ action: null, reply })), direct: true });
    this._emit({ type: "answered", reply });
    return { status: "answered", reply, confirmation: null, stepsUsed: 0 };
  }

  /**
   * Goes on from an outcome that says what comes next, for as long as they do.
   *
   * Every call made here meets what the model's own would: the catalogue, the
   * validation, the gate, `prepare`, and the stop for a confirmation, a file
   * or the device. All that is skipped is asking which one comes next.
   *
   * @returns {Promise<object|null>} The end of the turn, or null when there is
   *   something to decide after all, which is the model's to do.
   */
  async _follow({ outcome, append, steps, signal, language }) {
    let current = outcome;
    for (let hop = 0; hop < MAX_FOLLOWED; hop += 1) {
      const words = inLanguage(current.say, language);
      if (!current.next) return words ? this._sayDirectly(words, append) : null;

      const tool = this.registry.find(current.next.tool);
      if (!tool) return null;
      let call = new ToolCall(tool.name, current.next.arguments || {});
      if (validateCall(tool, call)) return null;
      if (typeof tool.gate === "function" && !(await tool.gate(call))) return null;

      append({
        ...assistantMessage(JSON.stringify({ action: call.tool, parameters: call.arguments, reply: null })),
        direct: true,
      });

      const prepared = typeof tool.prepare === "function" ? await this._prepare(tool, call) : call;
      if (prepared instanceof ToolOutcome) {
        current = prepared;
      } else {
        call = prepared;
        const stop = this._suspend({ tool, call, language, lead: words });
        if (stop) return { ...stop, stepsUsed: 0 };
        current = await this._invoke(tool, call, { signal });
      }
      steps.push({ tool: tool.name, arguments: call.arguments, outcome: current });
      append(this._observation(tool.name, current));
    }
    return null;
  }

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
      localTime: this.context()?.extra?.user_local_time ?? null,
      memory: this.context()?.memory ?? null,
    });

    const history = this._trim(transcript);
    const appended = [];
    const steps = [];
    let ref = conversationRef;

    /** The transcript as the provider sees it: history plus what we appended. */
    const conversation = () => [...history, ...appended];

    const lastOf = (role) => history.findLast((message) => message.role === role)?.content || "";
    const language =
      languageOf(input.kind === "user" ? String(input.text ?? "") : lastOf(ROLES.USER)) || this.context()?.locale;
    let corrected = false;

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

      // ── Before the model is asked anything ───────────────────────────────
      // A plain request can be answered without a round trip at all. The
      // whole turn happens in this process; when the sentence is
      // unmistakable there is nothing for a model to work out.
      //
      // Only reads, and only the unmistakable ones — see
      // core/ai_agent/agentFastPath.js. A miss returns null and the turn
      // continues below exactly as it did before, so this can only ever skip
      // work, never change an answer.
      const direct = await this._fastPath({
        text,
        previous: lastOf(ROLES.ASSISTANT),
        append,
        steps,
        signal,
        language,
      });
      if (direct) return { ...direct, appended, steps, conversationRef: ref };
    } else if (input.kind === "confirmation") {
      const resumed = await this._resume({ input, append, steps, signal, language });
      if (resumed) return { ...resumed, appended, steps, conversationRef: ref, stepsUsed: 0 };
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
        const done = this._doneSoFar(steps, language);
        if (done) {
          // Not a failure: what was asked for happened, and offering to try
          // again would do it twice.
          return { ...this._sayDirectly(done, append), appended, steps, conversationRef: ref, stepsUsed: step };
        }
        const message = this._providerFailure(error, steps);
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

        // It gave up without trying. Told once; if it says so again, there may
        // really be nothing on the list for this.
        if (!corrected && steps.every((done) => done.outcome.ok) && saysItCannot(decision)) {
          corrected = true;
          append(this._observation("application", ToolOutcome.failure(NOT_SO)));
          continue;
        }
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
      let call = new ToolCall(name, decision.parameters);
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

      if (typeof tool.prepare === "function") {
        const prepared = await this._prepare(tool, call);
        if (prepared instanceof ToolOutcome) {
          this._emit({ type: "tool_finished", tool: tool.name, outcome: prepared });
          steps.push({ tool: tool.name, arguments: call.arguments, outcome: prepared });
          append(this._observation(tool.name, prepared));
          const settled = await this._follow({ outcome: prepared, append, steps, signal, language });
          if (settled) return { ...settled, appended, steps, conversationRef: ref, stepsUsed: step };
          continue;
        }
        call = prepared;
      }

      const stop = this._suspend({ tool, call, language, summary: decision.thought || null });
      if (stop) return { ...stop, appended, steps, conversationRef: ref, stepsUsed: step };

      const outcome = await this._invoke(tool, call);
      steps.push({ tool: tool.name, arguments: call.arguments, outcome });
      append(this._observation(tool.name, outcome));

      const followed = await this._follow({ outcome, append, steps, signal, language });
      if (followed) return { ...followed, appended, steps, conversationRef: ref, stepsUsed: step };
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
   * The end of the turn, for a call that cannot run yet, or null when it can.
   * `lead` is what to say above a device step. A confirmation always asks in
   * its own tool's words.
   */
  _suspend({ tool, call, language = null, lead = null, summary = null }) {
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

    // What this call needs the device to go and do before it can run.
    //
    // Always stops, for exactly the reason an upload does: the value is
    // not here and nothing in this process can fetch it. A scanned code
    // cannot be guessed, a face cannot be photographed from a server, and
    // a location fix is a radio reading. Running anyway would mean failing
    // with "no code was scanned" however many times it was tried.
    //
    // Not a confirmation, though it suspends like one. The person is not
    // being asked whether to proceed — scanning the code *is* proceeding —
    // so the client is told what the device must do rather than shown a
    // yes/no. Answering with a value is the consent.
    // `collected: {}` deliberately: anything the client sent came with the
    // answer to a *previous* step, and reusing one scan for a second
    // check-in is exactly the thing that must not happen.
    const needsDevice = pendingDeviceSteps({ tool, collected: {}, language });

    // A write that the policy wants asked about stops the turn here.
    // Nothing has run; the caller stores the call and asks the person.
    if (needsDevice.length > 0 || needsUpload || this.policy.requiresConfirmation(tool, call)) {
      const asked = needsDevice.map((step) => step.prompt).join(" ");
      const message =
        asked && typeof tool.confirmation !== "function" ? lead || asked : confirmationTextOf(tool, call, language);
      this._emit({ type: "needs_confirmation", tool: tool.name, message });
      return {
        status: "needs_confirmation",
        reply: message,
        confirmation: {
          tool: tool.name,
          arguments: call.arguments,
          // Those the tool declares: what `prepare` pinned is for the
          // handler, and the message already says it in words.
          shownArguments: Object.fromEntries(
            Object.entries(call.arguments).filter(([key]) => tool.parameters.some((p) => p.name === key)),
          ),
          allowance: allowanceOf(tool, call),
          message,
          summary,
          risk: riskOf(tool, call),
          // What the client must upload before this call can run.
          attachments: slots,
          // What the device must go and do before this call can run.
          collect: needsDevice,
        },
      };
    }
    return null;
  }

  /**
   * Puts the approved — or refused — tool result into the transcript, so the
   * loop below carries on from an observation rather than a question.
   */
  async _resume({ input, append, steps, signal, language }) {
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
      // A scanner that was closed needs no thinking about.
      return deviceSlots(tool).length > 0 ? this._sayDirectly(inLanguage(STOPPED, language), append) : null;
    }

    // The gate is asked again. The grant may have been taken away between the
    // question and the answer, and this is the point of no return.
    if (typeof tool.gate === "function" && !(await tool.gate(call))) {
      const outcome = ToolOutcome.denied(tool.deniedReason);
      this._emit({ type: "tool_finished", tool: tool.name, outcome });
      append(this._observation(tool.name, outcome));
      return null;
    }

    // The device's answer joins the call here, after the gate and before
    // the handler. The stored arguments are the model's; these are the
    // client's, kept apart until this moment so neither can stand in for the
    // other.
    const device = resolveDeviceValues({
      tool,
      args: call.arguments,
      collected: this.collected,
    });

    if (device.missing.length > 0 || device.problems.length > 0) {
      // A step the device did not complete. Reported as an observation
      // rather than thrown, so the turn ends in a sentence the person can
      // act on — and the problem text is the kind's own, which says what
      // went wrong rather than that something did.
      const said =
        device.problems.length > 0
          ? device.problems.map((entry) => entry.problem).join("; ")
          : device.missing.map((slot) => slot.prompt).join(" ");
      const outcome = ToolOutcome.failure(
        `This did not run: ${said}. Ask the user to try that step again.`,
      );
      this._emit({ type: "tool_finished", tool: tool.name, outcome });
      append(this._observation(tool.name, outcome));
      return null;
    }

    const effective =
      device.args === call.arguments ? call : new ToolCall(call.tool, device.args);

    const outcome = await this._invoke(tool, effective, { signal });
    // The step records the model's arguments, not the device's values: a
    // face scan and a location fix are not things to write into a
    // transcript, and the transcript is what the next turn is built from.
    steps.push({ tool: tool.name, arguments: call.arguments, outcome });
    append(this._observation(tool.name, outcome));
    return this._follow({ outcome, append, steps, signal, language });
  }

  /** Runs a tool's `prepare`, holding it to the two answers it may give. */
  async _prepare(tool, call) {
    try {
      const prepared = await tool.prepare(call);
      if (prepared instanceof ToolOutcome || prepared instanceof ToolCall) return prepared;
      return ToolOutcome.failure(`${tool.name} could not work out what this refers to.`);
    } catch (error) {
      return ToolOutcome.failure(`${tool.name} failed: ${error.message}`);
    }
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

  /**
   * What to tell the person when the model service did not answer.
   *
   * A sentence the provider wrote for this purpose is used as it stands. One
   * it copied out of the service's own answer is quoted and framed, because
   * it was not written for a person and may not even be a sentence: a service
   * whose own code throws answers with whatever its runtime said, and
   * `_0x5696a4 is not defined` from a minified build, dropped into the reply,
   * reads as the assistant's answer to the question.
   *
   * The text is kept rather than swallowed. Whoever is looking at this is
   * usually the person who can fix the service, and a sentence that said only
   * "something went wrong" would cost them the one clue there is.
   */
  _providerFailure(error, steps = []) {
    // It goes out as an ordinary answer, status 200, so nothing else logs it.
    console.error(`[ai] the model service failed: ${error.message}`);
    if (!(error instanceof AgentProviderError)) {
      return `The assistant could not be reached: ${error.message}`;
    }
    if (!error.remote) return error.message;

    const name = error.provider ? ` (${error.provider})` : "";
    return (
      `The assistant service${name} did not answer: "${error.message}". ` +
      "That is an error from inside the service, not an answer to the question." +
      (this._writesIn(steps).length === 0 ? " Nothing was changed." : "")
    );
  }

  _writesIn(steps) {
    return steps.filter((step) => this.registry.find(step.tool)?.writes);
  }

  /**
   * What this turn has already changed, for a person whose model stopped
   * answering after it. Null when it changed nothing.
   */
  _doneSoFar(steps, language) {
    const writes = this._writesIn(steps).filter((step) => step.outcome.ok);
    if (writes.length === 0) return null;
    const lines = writes.map(({ outcome }) => inLanguage(outcome.report, language) || `• ${outcome.summary}`);
    return [...lines, inLanguage(CUT_SHORT, language)].join("\n\n");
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
