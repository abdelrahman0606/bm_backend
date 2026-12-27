const crypto = require("crypto");
const mongoose = require("mongoose");

const ApiError = require("../../utils/apiError");
const AiChat = require("./aiChatModel");
const AiMessage = require("./aiMessageModel");
const memoryService = require("./aiMemoryService");
const { buildToolRegistry } = require("./tools");

const { AgentRunner } = require("../../core/ai_agent/agentRunner");
const { buildContext } = require("../../core/ai_agent/agentPrompt");
const { ROLES, messageOf } = require("../../core/ai_agent/agentMessage");
const { ToolOutcome } = require("../../core/ai_agent/agentTool");
const { resolveTimeZone, formatInZone } = require("../../core/scheduler/recurrence");
const {
  ConfirmationPolicy,
  CONFIRM_MODES,
  CONFIRM_MODE_VALUES,
  parseConfirmMode,
  readConfirmAnswer,
} = require("../../core/ai_agent/agentPolicy");
const { normaliseAttachments } = require("../../core/ai_agent/agentAttachment");
const { acceptedValues } = require("../../core/ai_agent/agentDeviceStep");
const { entitiesFromSteps, mergeEntities } = require("../../core/ai_agent/agentRecall");
const {
  getProvider,
  runnerLimits,
  configuredProviderName,
  availableProviders,
} = require("../../core/ai_agent/providers/providerFactory");

const companyService = require("../companies/companyService");
const userService = require("../users/userService");

/**
 * The assistant, as the application's own feature.
 *
 * One request carries one message. Everything else — the conversation, the
 * tool catalogue, the loop, the model — is on this side, which is the whole
 * point: a client asks a question in a sentence and gets an answer, and never
 * learns that there were four round trips and two database queries behind it.
 *
 * This file is the only place that knows about both halves. `core/ai_agent`
 * knows nothing about Mongo or Express; `tools/` knows nothing about chats.
 * What is here is the joining: load the conversation, build a registry for
 * this caller, run a turn, store what it produced.
 */

/** How a turn is reported back to the client. */
const REPLY_TYPES = Object.freeze({
  TEXT: "text",
  CONFIRMATION: "confirmation_request",
  /**
   * The turn stopped because the device has to do something: scan the office
   * code, take a face scan, read a location.
   *
   * Its own type rather than a flavour of `confirmation_request` because the
   * client's job is different. A confirmation is a question with two answers;
   * this is an instruction with one — go and do the thing — and the screen
   * that asks it is a scanner or a camera, not a dialog.
   */
  COLLECT: "collect_request",
  ERROR: "error",
});

const _title = (message) => {
  const text = String(message || "").trim().replace(/\s+/g, " ");
  if (text === "") return "New chat";
  return text.length <= 60 ? text : `${text.slice(0, 57)}…`;
};

const _objectId = (value, what) => {
  if (!mongoose.Types.ObjectId.isValid(value)) {
    throw new ApiError(`${what} not found`, 404);
  }
  return value;
};

/** The caller's own chat, or 404. A chat is never reachable by anyone else. */
const _ownedChat = async (chatId, userId) => {
  const chat = await AiChat.findOne({ _id: _objectId(chatId, "Chat"), userId });
  if (!chat) throw new ApiError("Chat not found", 404);
  return chat;
};

/**
 * The conversation as the model reads it.
 *
 * The newest lines rather than all of them: a long chat would cost more to
 * load than to answer, and the runner trims to its own limit anyway — cutting
 * on a question, so the model never opens on a tool result whose question has
 * been dropped.
 */
const _loadTranscript = async (chatId, limit) => {
  // A turn's lines are written together and can share a millisecond, so the id
  // settles which came first.
  const rows = await AiMessage.find({ chat: chatId, includeInTranscript: true })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .lean();

  return rows
    .reverse()
    .map((row) => ({ ...messageOf(row.role, row.content, row.toolName), direct: row.direct === true }));
};

/** Turns the lines a run produced into rows, and stores them in order. */
const _persistAppended = async ({ chat, userId, turn, appended, finalReply }) => {
  if (appended.length === 0) return [];

  // The model's closing turn is the only assistant line the person sees: the
  // ones before it are envelopes asking for a tool. Matching on the last one
  // rather than on the text, because an answer may legitimately repeat it.
  const lastAssistant = (() => {
    for (let i = appended.length - 1; i >= 0; i -= 1) {
      if (appended[i].role === ROLES.ASSISTANT) return appended[i];
    }
    return null;
  })();

  const rows = appended.map((message) => ({
    chat: chat._id,
    userId,
    turn,
    role: message.role,
    content: message.content,
    toolName: message.name || null,
    direct: message.direct === true,
    toolSummary: message.role === ROLES.TOOL ? message.summary ?? null : null,
    toolOk: message.role === ROLES.TOOL ? message.ok ?? null : null,
    visibleText: (() => {
      if (message.role === ROLES.USER) return message.content;
      if (message.role === ROLES.ASSISTANT && message === lastAssistant && finalReply) {
        return finalReply;
      }
      return null;
    })(),
  }));

  return AiMessage.insertMany(rows);
};

/** The error bubble a broken turn leaves behind, so a reload still reads. */
const _persistFailure = async ({ chat, userId, turn, reply }) =>
  AiMessage.create({
    chat: chat._id,
    userId,
    turn,
    role: ROLES.ASSISTANT,
    content: "",
    visibleText: reply,
    isError: true,
    // Never replayed: feeding the application's own apology back as something
    // the assistant said would teach it to apologise.
    includeInTranscript: false,
  });

/**
 * What the model is told about the person asking.
 *
 * Read per turn rather than cached, so a turn taken after a role change or a
 * company switch is told about the one they are actually in.
 */
const _buildContext = async ({
  userId,
  actor,
  locale,
  companyId,
  timeZone,
  attachments = [],
  entities = [],
  memory,
}) => {
  const now = new Date();
  const zone = resolveTimeZone(timeZone, now);
  let userName = null;
  try {
    const user = await userService.getUserById(userId);
    userName = user?.fullName || user?.email || null;
  } catch (_error) {
    // A name is a nicety; a turn should not fail for the want of one.
  }

  let companyName = null;
  if (companyId) {
    try {
      const company = await companyService.getCompanyById(companyId, userId, actor);
      companyName = company?.title || null;
    } catch (_error) {
      // A company the caller cannot reach is simply not named in the context;
      // the tools would refuse it anyway, and refusing the whole turn over a
      // stale header would be worse.
    }
  }

  return buildContext({
    now,
    userId,
    userName,
    userRole: actor.role,
    companyId: companyName ? companyId : null,
    companyName,
    locale,
    attachments,
    entities,
    memory,
    extra: { user_local_time: `${formatInZone(now, zone)} (${zone})` },
  });
};

/**
 * The confirmation mode this installation starts chats in.
 *
 * `smart` unless `AI_CONFIRM_MODE` says otherwise — asked about what can
 * lose something, and left alone for the rest.
 */
const defaultConfirmMode = () => parseConfirmMode(process.env.AI_CONFIRM_MODE);

/**
 * What this chat has been told about confirmations.
 *
 * A chat saved before these fields existed has neither, and reads as the
 * installation default with nothing allowed — which is the same thing a new
 * chat gets, so an old conversation does not behave differently from a new
 * one for want of a field.
 */
const _policyOf = (chat) =>
  new ConfirmationPolicy({
    mode: chat?.confirmMode || defaultConfirmMode(),
    allowAlways: chat?.allowAlways || [],
  });

/**
 * Adds a turn's files to the conversation's, and hands back the lot.
 *
 * A file outlives the sentence it arrived with. Somebody attaches a logo and
 * is asked what the company is called; they answer, with nothing attached,
 * and the write that follows still needs the logo. So the model is told about
 * every file of the conversation on every turn, and not only about the ones
 * that came with the message in hand.
 *
 * A key is the conversation's, not the message's. Re-using one for a
 * different file is refused rather than quietly allowed: the key is what the
 * client will later be asked to upload, so letting a second file take an
 * answered key would mean the file that goes up is not the file that was
 * described. The client numbers them on, which is what makes this a client
 * bug worth hearing about rather than a silent swap.
 */
const _mergeAttachments = (chat, attached) => {
  const known = [...(chat.attachments || [])];
  const byKey = new Map(known.map((a) => [a.key, a]));

  attached.forEach((file) => {
    const already = byKey.get(file.key);
    if (already) {
      const same =
        already.name === file.name &&
        (already.sizeBytes ?? null) === (file.sizeBytes ?? null);
      if (!same) {
        throw new ApiError(
          `The key "${file.key}" already names a different file in this chat ` +
            `("${already.name}"). Attachment keys must be new within a chat.`,
          400,
        );
      }
      return;
    }
    const entry = {
      key: file.key,
      name: file.name,
      mime: file.mime ?? null,
      sizeBytes: file.sizeBytes ?? null,
      at: new Date(),
    };
    known.push(entry);
    byKey.set(entry.key, entry);
  });

  chat.attachments = known;
  return known;
};

/**
 * The configured model, or a 503 that says what is wrong with the
 * configuration.
 *
 * A missing `AI_PROVIDER`, or a provider with no base URL, is an operator's
 * mistake and not the caller's, so it is answered as "the assistant is not
 * available" rather than as a 500 with a stack trace.
 */
const _provider = () => {
  try {
    return getProvider();
  } catch (error) {
    throw new ApiError(`The assistant is not configured: ${error.message}`, 503);
  }
};

const _buildRunner = async ({
  userId,
  actor,
  authorization = null,
  locale,
  companyId,
  timeZone = null,
  platform = null,
  onEvent,
  policy = null,
  attachments = [],
  entities = [],
  message = "",
  uploads = {},
  collected = {},
}) => {
  const limits = runnerLimits();
  const registry = buildToolRegistry({ userId, actor, authorization, timeZone, companyId, platform });
  const memory = await memoryService.recall({ userId, actor, message, toolNames: registry.names });
  const context = await _buildContext({
    userId,
    actor,
    locale,
    companyId,
    timeZone,
    attachments,
    entities,
    memory,
  });

  return {
    registry,
    limits,
    runner: new AgentRunner({
      provider: _provider(),
      registry,
      context: () => context,
      maxSteps: limits.maxSteps,
      historyLimit: limits.historyLimit,
      maxObservationChars: limits.maxObservationChars,
      onEvent,
      policy,
      attachments,
      uploads,
      collected,
    }),
  };
};

/**
 * The screen a turn asked the client to open, or null.
 *
 * Only a step that actually succeeded counts: a refused `open_screen` — a
 * screen this caller may not see — must not move them anywhere.
 */
const _navigationOf = (steps = []) => {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.tool !== "open_screen" || !step.outcome?.ok) continue;
    const key = step.outcome.data?.navigate;
    if (typeof key === "string" && key.trim() !== "") return key.trim();
  }
  return null;
};

/**
 * Files a turn put on the screen, in the order the tools produced them.
 *
 * Lifted out of the steps for the same reason `navigate` is: showing a
 * picture is something only the client can do, so it belongs where a client
 * will look rather than buried in a step it would have to know to dig
 * through. The model never saw these — they travel on `show`, which its
 * observation leaves out.
 */
const _filesOf = (steps = []) => {
  const files = [];
  steps.forEach((step) => {
    if (!step.outcome?.ok) return;
    const shown = step.outcome.show?.files;
    if (!Array.isArray(shown)) return;
    shown.forEach((file) => {
      if (file && typeof file === "object") files.push(file);
    });
  });
  return files;
};

/** The one shape a turn comes back in, whatever ended it. */
const _result = ({ chat, result, provider }) => {
  const steps = result.steps.map((step) => ({
    tool: step.tool,
    ok: step.outcome.ok,
    summary: step.outcome.summary,
  }));

  const base = {
    chatId: String(chat._id),
    reply: result.reply,
    steps,
    // Where the client should take the person, if the turn asked for it.
    //
    // Lifted out of the step rather than left for a client to dig out of
    // `steps`: navigating is the one thing in this registry that this process
    // cannot do itself, so it belongs in the answer where a client will see
    // it. The last one wins — a turn that opened two screens meant the
    // second.
    navigate: _navigationOf(result.steps),
    // Pictures and documents this turn produced, for the client to render.
    // Empty for almost every turn.
    files: _filesOf(result.steps),
    provider: provider.name,
    model: provider.model,
    // The keys this conversation has already given out. The client numbers
    // the next file on from these, so a client that has just been restarted —
    // and so holds no files at all — does not start again at "file_1" and
    // hand an answered key to a different file.
    attachmentKeys: (chat.attachments || []).map((a) => a.key),
  };

  // A turn that stopped for the device reports as its own kind, with the
  // steps spelled out. It is still answered through the same endpoint —
  // the pending call, the id and the whitelist are all one mechanism — but a
  // client reading `type` knows to open a scanner rather than a dialog.
  if (result.status === "needs_confirmation" && (result.confirmation?.collect || []).length > 0) {
    return {
      ...base,
      type: REPLY_TYPES.COLLECT,
      confirmation: null,
      collect: {
        confirmationId: chat.pendingAction?.confirmationId ?? null,
        tool: result.confirmation.tool,
        message: result.confirmation.message,
        // Each step names the capability by its agreed key and carries the
        // sentence to show while it runs. The client maps the key to its own
        // scanner, camera or location service.
        steps: result.confirmation.collect.map((step) => ({
          parameter: step.parameter,
          kind: step.kind,
          prompt: step.prompt,
        })),
      },
    };
  }

  if (result.status === "needs_confirmation") {
    return {
      ...base,
      type: REPLY_TYPES.CONFIRMATION,
      confirmation: {
        confirmationId: chat.pendingAction?.confirmationId ?? null,
        tool: result.confirmation.tool,
        arguments: result.confirmation.shownArguments ?? result.confirmation.arguments,
        // What "always" would be remembered as, and is taken back by.
        allowance: result.confirmation.allowance ?? result.confirmation.tool,
        message: result.confirmation.message,
        // So a client can show a deletion differently from an edit, and so
        // "allow always" can be offered where it makes sense and withheld
        // where it does not.
        risk: result.confirmation.risk ?? null,
        // The files this call needs, which the client holds and this process
        // has never seen. Empty for almost every call.
        attachments: result.confirmation.attachments ?? [],
      },
      collect: null,
    };
  }

  return {
    ...base,
    type: result.status === "failed" ? REPLY_TYPES.ERROR : REPLY_TYPES.TEXT,
    confirmation: null,
    collect: null,
  };
};

/**
 * Stores what a run produced and brings the chat up to date.
 *
 * One place for it because both entry points — a question and a confirmation
 * — end the same way, and the chat's counters, its pending action and its
 * provider reference all have to move together.
 */
const _settle = async ({ chat, userId, turn, result, provider }) => {
  const stored = await _persistAppended({
    chat,
    userId,
    turn,
    appended: result.appended,
    finalReply: result.status === "answered" ? result.reply : null,
  });

  let extra = 0;
  if (result.status === "failed") {
    await _persistFailure({ chat, userId, turn, reply: result.reply });
    extra = 1;
  }

  // What this turn worked out, so the next one does not work it out again.
  chat.knownEntities = mergeEntities(
    chat.knownEntities || [],
    entitiesFromSteps(result.steps || []),
  );

  chat.messageCount += stored.length + extra;
  chat.lastMessageAt = new Date();
  chat.provider = provider.name;
  if (result.conversationRef) chat.conversationRef = result.conversationRef;

  chat.pendingAction =
    result.status === "needs_confirmation"
      ? {
          confirmationId: crypto.randomUUID(),
          tool: result.confirmation.tool,
          arguments: result.confirmation.arguments,
          allowance: result.confirmation.allowance ?? null,
          message: result.confirmation.message,
          attachments: result.confirmation.attachments ?? [],
          collect: result.confirmation.collect ?? [],
          risk: result.confirmation.risk ?? null,
          requestedAt: new Date(),
        }
      : null;

  await chat.save();
  return chat;
};

/**
 * Learns from a turn that ended after a confirmation.
 *
 * Its question and its first steps belong to an earlier request, so they are
 * read back from what was stored. Never throws and is not waited for.
 */
const _learnFromConfirmed = async ({ chat, userId, turn, result }) => {
  try {
    const rows = await AiMessage.find({ chat: chat._id, turn }).sort({ createdAt: 1, _id: 1 }).lean();
    const now = new Set(result.steps.map((step) => step.tool));
    const earlier = rows
      .filter((row) => row.role === ROLES.TOOL && !now.has(row.toolName))
      .map((row) => ({ tool: row.toolName, arguments: {}, outcome: { ok: row.toolOk === true } }));
    await memoryService.learn({
      userId,
      message: rows.find((row) => row.role === ROLES.USER)?.content || "",
      steps: [...earlier, ...result.steps],
      answered: result.status === "answered",
    });
  } catch (error) {
    console.error(`[ai-memory] could not learn from a turn: ${error.message}`);
  }
};

/** Records a pending write as refused, without asking the model anything. */
const _cancelPending = async ({ chat, userId, reason }) => {
  const pending = chat.pendingAction;
  if (!pending) return;

  const outcome = ToolOutcome.cancelled(reason);
  await AiMessage.create({
    chat: chat._id,
    userId,
    turn: chat.turnCount,
    role: ROLES.TOOL,
    content: JSON.stringify(outcome.toJSON()),
    toolName: pending.tool,
    toolSummary: outcome.summary,
    toolOk: false,
  });

  chat.messageCount += 1;
  chat.pendingAction = null;
  await chat.save();
};

/**
 * A question.
 *
 * `chatId` is optional: without one a conversation is started and its id comes
 * back, which is the id every message after it carries.
 */
exports.sendMessage = async ({
  userId,
  actor,
  authorization = null,
  chatId = null,
  message,
  locale = null,
  companyId = null,
  timeZone = null,
  platform = null,
  attachments = [],
  confirmMode = null,
}) => {
  const text = String(message || "").trim();
  if (text === "") throw new ApiError("message is required", 400);

  // Thrown as a 400 rather than letting a malformed list reach the prompt:
  // the user watched these files attach, and a silent drop reads to them as
  // the assistant ignoring what they sent.
  let attached;
  try {
    attached = normaliseAttachments(attachments);
  } catch (error) {
    throw new ApiError(error.message, 400);
  }

  const chat = chatId
    ? await _ownedChat(chatId, userId)
    : await AiChat.create({
        userId,
        title: _title(text),
        provider: configuredProviderName(),
        confirmMode: parseConfirmMode(confirmMode, defaultConfirmMode()),
      });

  // A mode sent with a message changes the chat's, so the client's switch
  // takes effect on the turn the user flips it rather than the one after.
  if (chatId && confirmMode) {
    chat.confirmMode = parseConfirmMode(confirmMode, chat.confirmMode || defaultConfirmMode());
  }

  // This turn's files joined to the ones already attached to this chat. The
  // model is told about all of them: see _mergeAttachments.
  const known = _mergeAttachments(chat, attached);

  const { runner, limits } = await _buildRunner({
    userId,
    actor,
    authorization,
    locale,
    companyId,
    timeZone,
    platform,
    policy: _policyOf(chat),
    attachments: known,
    entities: chat.knownEntities || [],
    message: text,
  });
  const provider = _provider();

  // A question asked while a confirmation is still open answers it: the
  // person moved on. Recorded as a refusal rather than dropped, so the
  // transcript keeps every tool call followed by its result, and so the model
  // is never left thinking the write went through.
  if (chat.pendingAction) {
    await _cancelPending({ chat, userId, reason: "The user asked something else instead." });
  }

  const turn = chat.turnCount + 1;
  const transcript = await _loadTranscript(chat._id, limits.historyLimit * 2);

  const result = await runner.run({
    transcript,
    input: { kind: "user", text },
    conversationRef: chat.conversationRef,
  });

  chat.turnCount = turn;
  if (!chat.title) chat.title = _title(text);
  await _settle({ chat, userId, turn, result, provider });
  // Not waited for: what is learned is for the next question, not this answer.
  memoryService.learn({ userId, message: text, steps: result.steps, answered: result.status === "answered" });

  return _result({ chat, result, provider });
};

/**
 * The answer to a confirmation a previous turn suspended on.
 *
 * `confirmationId` is echoed back by the client so a card left open on an old
 * screen cannot approve a write the assistant asked for since.
 */
exports.answerConfirmation = async ({
  userId,
  actor,
  authorization = null,
  chatId,
  confirmationId,
  approved,
  answer = null,
  uploads = {},
  values = {},
  locale = null,
  companyId = null,
  timeZone = null,
  platform = null,
}) => {
  const chat = await _ownedChat(chatId, userId);

  const pending = chat.pendingAction;
  if (!pending) {
    throw new ApiError("There is nothing waiting to be confirmed in this chat", 409);
  }
  if (confirmationId && pending.confirmationId !== confirmationId) {
    throw new ApiError("This confirmation is no longer the one being asked", 409);
  }

  // A file is uploaded only once the user has said yes, so the upload arrives
  // here rather than with the question. Checked against what was asked about:
  // a key nobody asked for is not accepted, so an answer cannot smuggle a
  // file into a parameter the confirmation never mentioned.
  const expected = new Set((pending.attachments || []).map((slot) => slot.key));
  const accepted = {};
  Object.entries(uploads && typeof uploads === "object" ? uploads : {}).forEach(
    ([key, value]) => {
      if (expected.has(key)) accepted[key] = value;
    },
  );

  // What the device went and did, narrowed to the steps that were asked
  // about. The same discipline as the uploads above, and for a stronger
  // reason: these values go straight into the arguments of a write, so a
  // parameter nobody asked for is a parameter nobody checked.
  const asked = pending.collect || [];
  const collected = acceptedValues({ expected: asked, values });

  /**
   * Whether answering the device steps is itself the approval.
   *
   * Only when **every** step was answered. A device step is not a question
   * with two answers — the person who scanned the office code has already
   * done the thing, and asking them afterwards whether they meant to would
   * be a second yes for one act. But a half-answer is not consent to
   * anything: a client that sent one of two steps has not finished, and the
   * run must not treat an unfinished scan as a go-ahead.
   */
  const stepsAnswered =
    asked.length > 0 &&
    asked.every((step) =>
      Object.prototype.hasOwnProperty.call(collected, step.parameter),
    );

  // `answer` is the three-way one — once, always, reject — and `approved` is
  // the boolean it replaced. A client that sends neither has refused:
  // approving is the deliberate act, so it is the one that has to be said.
  // Unless the deliberate act already happened on the device: see above.
  const decision = (() => {
    if (answer !== null) return readConfirmAnswer(answer);
    if (approved === true) return readConfirmAnswer(true);
    if (stepsAnswered) return readConfirmAnswer(true);
    return readConfirmAnswer(approved);
  })();

  const { runner, limits } = await _buildRunner({
    userId,
    actor,
    authorization,
    locale,
    companyId,
    timeZone,
    platform,
    // The policy is read fresh, so a standing allowance granted in another
    // tab counts, and one taken away counts too.
    policy: _policyOf(chat),
    // The same list the question was asked with, so the sentence the model
    // writes after the write lands can still name the file it used.
    attachments: chat.attachments || [],
    entities: chat.knownEntities || [],
    uploads: accepted,
    collected,
  });
  const provider = _provider();

  const call = { tool: pending.tool, arguments: pending.arguments || {} };

  // Remembered before the tool runs, so the allowance holds even if the write
  // then fails: the user said not to ask about this operation again, and that
  // was an answer about the operation, not about whether it succeeded.
  const allowance = pending.allowance || pending.tool;
  if (decision.approved && decision.remember && !chat.allowAlways.includes(allowance)) {
    chat.allowAlways = [...chat.allowAlways, allowance];
  }

  // Cleared before the tool runs, not after: a second request arriving while
  // the first is still writing must not be able to run it again.
  chat.pendingAction = null;
  await chat.save();

  const turn = chat.turnCount;
  const transcript = await _loadTranscript(chat._id, limits.historyLimit * 2);

  const result = await runner.run({
    transcript,
    input: { kind: "confirmation", call, approved: decision.approved },
    conversationRef: chat.conversationRef,
  });

  await _settle({ chat, userId, turn, result, provider });
  _learnFromConfirmed({ chat, userId, turn, result });

  return _result({ chat, result, provider });
};

/** Refuses a pending write because the person said no, with no new question. */
exports.cancelPendingAction = async ({ userId, chatId, confirmationId = null }) => {
  const chat = await _ownedChat(chatId, userId);
  if (!chat.pendingAction) {
    throw new ApiError("There is nothing waiting to be confirmed in this chat", 409);
  }
  if (confirmationId && chat.pendingAction.confirmationId !== confirmationId) {
    throw new ApiError("This confirmation is no longer the one being asked", 409);
  }

  await _cancelPending({ chat, userId, reason: "The user declined this action." });
  return { chatId: String(chat._id), cancelled: true };
};

exports.listChats = async ({ userId, page = 0, limit = 20 }) => {
  const size = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100);
  const skip = Math.max(Number.parseInt(page, 10) || 0, 0) * size;

  const [chats, total] = await Promise.all([
    AiChat.find({ userId }).sort({ lastMessageAt: -1 }).skip(skip).limit(size),
    AiChat.countDocuments({ userId }),
  ]);

  return {
    chats: chats.map((chat) => chat.toJSON()),
    pagination: { page: Math.floor(skip / size), limit: size, total, pages: Math.ceil(total / size) },
  };
};

/**
 * One chat and its messages.
 *
 * `includeInternal` returns the envelopes and the observations too, which is
 * what a debugging view wants and what an ordinary chat does not.
 */
exports.getChat = async ({ userId, chatId, limit = 200, includeInternal = false }) => {
  const chat = await _ownedChat(chatId, userId);
  const size = Math.min(Math.max(Number.parseInt(limit, 10) || 200, 1), 500);

  const filter = { chat: chat._id };
  if (!includeInternal) filter.visibleText = { $ne: null };

  const rows = await AiMessage.find(filter).sort({ createdAt: -1, _id: -1 }).limit(size).lean();

  return {
    chat: chat.toJSON(),
    messages: rows.reverse().map((row) => ({
      id: String(row._id),
      role: row.role,
      turn: row.turn,
      text: row.visibleText,
      ...(includeInternal ? { content: row.content } : {}),
      ...(row.toolName ? { tool: row.toolName, toolSummary: row.toolSummary, toolOk: row.toolOk } : {}),
      ...(row.isError ? { isError: true } : {}),
      createdAt: row.createdAt,
    })),
  };
};

exports.deleteChat = async ({ userId, chatId }) => {
  const chat = await _ownedChat(chatId, userId);
  await AiMessage.deleteMany({ chat: chat._id });
  await AiChat.findByIdAndDelete(chat._id);
  return { deleted: true, chatId: String(chat._id) };
};

exports.renameChat = async ({ userId, chatId, title }) => {
  const chat = await _ownedChat(chatId, userId);
  chat.title = _title(title);
  await chat.save();
  return chat.toJSON();
};

/**
 * What the assistant is, right now: which model answers and what it can do.
 *
 * Here so a misconfigured deployment is visible before somebody asks a
 * question and waits out a timeout, and so the catalogue can be read without
 * reading the source.
 */
exports.describeAssistant = async ({ userId, actor }) => {
  const registry = buildToolRegistry({ userId, actor });
  const limits = runnerLimits();

  let provider = null;
  let health = null;
  let error = null;

  try {
    const built = getProvider();
    provider = built.describe();
    health = await built.health();
  } catch (failure) {
    error = failure.message;
  }

  return {
    configured: configuredProviderName(),
    available: availableProviders(),
    provider,
    health,
    ...(error ? { error } : {}),
    limits,
    // What the client may offer in its settings, and what a new chat starts
    // as. Sent rather than hard-coded in the client so adding a mode is one
    // change here, not two in two repositories.
    confirmation: {
      modes: [...CONFIRM_MODE_VALUES],
      default: defaultConfirmMode(),
    },
    tools: registry.describeAll(),
  };
};

/**
 * Changes when this conversation stops to ask, and forgets what was allowed.
 *
 * The allowances go with the change on purpose. They were granted under the
 * old mode — "don't ask me about this again" answered while being asked — and
 * carrying them into a mode the user has just chosen for different reasons
 * would mean a setting that quietly does less than it says.
 */
exports.setConfirmMode = async ({ userId, chatId, mode }) => {
  const chat = await _ownedChat(chatId, userId);
  const next = parseConfirmMode(mode, null);
  if (next === null) {
    throw new ApiError(
      `mode must be one of: ${CONFIRM_MODE_VALUES.join(", ")}`,
      400,
    );
  }

  chat.confirmMode = next;
  chat.allowAlways = [];
  await chat.save();

  return _policyOf(chat).toJSON();
};

/** What this conversation is currently set to ask about. */
exports.getConfirmPolicy = async ({ userId, chatId }) => {
  const chat = await _ownedChat(chatId, userId);
  return _policyOf(chat).toJSON();
};

/**
 * Takes back a standing allowance — "ask me about this again after all".
 *
 * Without this, one click on "always" is permanent for the life of the chat,
 * and the only way back is to start another one.
 */
exports.revokeAllowance = async ({ userId, chatId, tool = null }) => {
  const chat = await _ownedChat(chatId, userId);

  chat.allowAlways = tool
    ? chat.allowAlways.filter((name) => name !== String(tool))
    : [];
  await chat.save();

  return _policyOf(chat).toJSON();
};

exports.CONFIRM_MODES = CONFIRM_MODES;
exports.REPLY_TYPES = REPLY_TYPES;
