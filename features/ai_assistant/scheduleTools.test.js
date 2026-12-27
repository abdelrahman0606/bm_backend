const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Scheduling through the assistant, driven through the real service: what is
 * asked, what is saved, and what is done when the time comes.
 *
 * The one rule behind most of these: everything is settled and agreed to when
 * the task is made, because nobody is there to be asked when it runs.
 */

process.env.SCHEDULER_TIMEZONE = "Africa/Cairo";
delete process.env.SCHEDULER_DISABLED;

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

// ── the chat, as a document behaves ──────────────────────────────────────
const CHAT_ID = "6b2b0ae47d5fdee29f747c87";
let chat;

const chatQuery = () => ({
  then: (resolve) => resolve(chat),
  catch: () => chatQuery(),
  select: () => chatQuery(),
  sort: () => chatQuery(),
  skip: () => chatQuery(),
  limit: () => chatQuery(),
  lean: () => chatQuery(),
});

// Memory has its own tests, and a database this one does not.
define("./aiMemoryService", { recall: async () => null, learn: async () => {} });
define("./aiChatModel", { findOne: () => chatQuery(), findById: () => chatQuery() });

let stored = [];
define("./aiMessageModel", {
  find: () => ({
    sort: () => ({ limit: () => ({ lean: async () => [] }) }),
    lean: async () => [],
  }),
  insertMany: async (rows) => {
    stored.push(...rows);
    return rows;
  },
  countDocuments: async () => 0,
  deleteMany: async () => ({ deletedCount: 0 }),
});

// ── the people in the company ────────────────────────────────────────────
let employees = [];
define("../users/userService", {
  getAllUsers: async ({ search }) => ({
    users: employees.filter((u) => u.fullName.toLowerCase().includes(search.toLowerCase())),
    pagination: { total: employees.length },
  }),
});

// ── the WhatsApp service ─────────────────────────────────────────────────
const { WhatsappServiceError } = require("../whatsapp/whatsappServiceClient");

const AHMED = { chatId: "201000000001@c.us", name: "Ahmed Ali", phone: "201000000001", isGroup: false, exact: true };
const AHMED_2 = { chatId: "201000000002@c.us", name: "Ahmed Samir", phone: "201000000002", isGroup: false, exact: false };
const session = (extra = {}) => ({
  sessionId: "s1", sessionName: "Work", phone: "201555555555", online: true, canWrite: true, isOwner: true, ...extra,
});

let service;
const freshWorld = () => {
  service = { sessions: [session()], people: {}, sent: [], tokens: [], sendError: null, findError: null };
};
freshWorld();

define("../whatsapp/whatsappServiceClient", {
  WhatsappServiceError,
  createWhatsappServiceClient: ({ authorization }) => ({
    listSessions: async () => service.sessions,
    findRecipients: async ({ query }) => {
      if (service.findError) throw service.findError;
      const digits = /^\+?\d+$/.test(query) ? query.replace(/\D/g, "") : null;
      return {
        matchedBy: digits ? "phone" : "name",
        phone: digits,
        recipients: service.people[query] || [],
      };
    },
    sendText: async (message) => {
      if (service.sendError) throw service.sendError;
      service.tokens.push(authorization);
      service.sent.push(message);
      return { messageId: "m1" };
    },
  }),
});

// ── a model that says what each test needs it to ─────────────────────────
let script = [];
let prompts = [];
const realFactory = require("../../core/ai_agent/providers/providerFactory");
define("../../core/ai_agent/providers/providerFactory", {
  ...realFactory,
  getProvider: () => ({
    name: "scripted",
    model: "test",
    keepsConversation: false,
    complete: async (request) => {
      prompts.push(JSON.stringify(request));
      return { text: script.shift() ?? '{"action":null,"reply":"Done."}' };
    },
    health: async () => ({ ok: true }),
  }),
  configuredProviderName: () => "scripted",
  availableProviders: () => ["scripted"],
});

// ── the saved tasks ──────────────────────────────────────────────────────
let saved = [];
define("../scheduled_tasks/scheduledTaskModel", {
  countDocuments: async () => saved.length,
  create: async (row) => {
    const task = { _id: `${saved.length + 1}`.padStart(24, "a"), status: "scheduled", ...row };
    saved.push(task);
    return task;
  },
  findOne: ({ _id, userId }) => ({ select: async () => saved.find((t) => t._id === _id && t.userId === userId) ?? null }),
  findOneAndUpdate: ({ _id, userId, status }, update) => ({
    select: async () => {
      const allowed = [].concat(status?.$in ?? status);
      const task = saved.find((t) => t._id === _id && t.userId === userId && allowed.includes(t.status));
      return task ? Object.assign(task, update.$set) : null;
    },
  }),
});

const assistant = require("./aiAssistantService");
const agentTool = require("../scheduled_tasks/actions/agentToolAction");
const { OUTCOME } = require("../scheduled_tasks/scheduledTaskConstants");
const engine = require("../../core/access/permissionEngine");
const actor = new engine.Actor({ id: "u1", role: "master", permissions: [] });

const send = (parameters) => JSON.stringify({ action: "send_whatsapp_message", parameters });

const reset = (replies, { mode = "smart" } = {}) => {
  freshWorld();
  employees = [];
  stored = [];
  saved = [];
  prompts = [];
  script = [...replies];
  chat = {
    _id: CHAT_ID, userId: "u1", title: "t", turnCount: 0, messageCount: 0, attachments: [],
    knownEntities: [], allowAlways: [], confirmMode: mode, pendingAction: null,
    conversationRef: null, isDeleted: false,
    async save() { return this; },
  };
};

const TOKEN = "Bearer caller-token";
const ask = (message = "send Ahmed Ali on WhatsApp in 5 minutes that I am late", extra = {}) =>
  assistant.sendMessage({ userId: "u1", actor, authorization: TOKEN, chatId: CHAT_ID, message, locale: "en", ...extra });
const answer = (value) =>
  assistant.answerConfirmation({
    userId: "u1", actor, authorization: TOKEN, chatId: CHAT_ID,
    confirmationId: chat.pendingAction?.confirmationId, answer: value,
  });
const schedule = (parameters) => JSON.stringify({ action: "schedule_task", parameters });
const toAhmed = (extra = {}) =>
  schedule({ operation: "send_whatsapp_message", arguments: { to: "Ahmed Ali", message: "I am late" }, in_minutes: 5, ...extra });
const observed = () => stored.filter((row) => row.role === "tool").map((row) => row.content).join("\n");
const later = { userId: "u1", actor, authorization: "Bearer fresh" };

test("the question says who, what and when, and nothing is saved or sent yet", async () => {
  reset([toAhmed()]);
  service.people["Ahmed Ali"] = [AHMED];
  const result = await ask();
  assert.equal(result.type, "confirmation_request", result.reply);
  for (const part of ["in 5 minutes", "Ahmed Ali", "+201000000001", "I am late"]) {
    assert.ok(result.confirmation.message.includes(part), `"${result.confirmation.message}" should say ${part}`);
  }
  assert.deepEqual(Object.keys(result.confirmation.arguments).sort(), ["arguments", "in_minutes", "operation"]);
  assert.deepEqual([saved.length, service.sent.length], [0, 0]);
});

test("approved, it is saved; when it runs, exactly that is sent, with a token of its own", async () => {
  reset([toAhmed()]);
  service.people["Ahmed Ali"] = [AHMED];
  await ask();
  const before = Date.now();
  await answer("once");

  assert.equal(saved.length, 1);
  assert.equal(service.sent.length, 0, "scheduled, not sent");
  const [task] = saved;
  assert.equal(task.source, "ai");
  assert.ok(Math.abs(task.nextRunAt - before - 300000) < 2000, "counted from the answer");
  assert.doesNotMatch(JSON.stringify(task), /caller-token/);

  // Another Ahmed by then. The approval was for the first one.
  service.people["Ahmed Ali"] = [AHMED_2];
  const result = await agentTool.run({ payload: task.action.payload, identity: later });
  assert.equal(result.outcome, OUTCOME.OK);
  assert.deepEqual(service.sent, [{ sessionId: "s1", chatId: AHMED.chatId, text: "I am late" }]);
  assert.deepEqual(service.tokens, ["Bearer fresh"]);
});

test("refused, nothing is saved", async () => {
  reset([toAhmed()]);
  service.people["Ahmed Ali"] = [AHMED];
  await ask();
  await answer("reject");
  assert.equal(saved.length, 0);
});

test("two Ahmeds: it is asked about now, not found out in five minutes", async () => {
  reset([toAhmed()]);
  service.people["Ahmed Ali"] = [{ ...AHMED, exact: false }, AHMED_2];
  const result = await ask();
  assert.equal(result.type, "text");
  assert.match(observed(), /which one they mean/);
  assert.equal(saved.length, 0);
});

test("a clock time is read where the person is", async () => {
  const year = new Date().getUTCFullYear() + 1;
  for (const [timeZone, utc] of [["Africa/Cairo", "07:00"], ["Asia/Muscat", "05:00"], ["+05:30", "03:30"], [null, "07:00"]]) {
    reset([schedule({ operation: "remind_me", arguments: { message: "Call" }, run_at: `${year}-01-15T09:00` })]);
    await ask("remind me on the 15th at nine", { timeZone });
    assert.equal(saved.length, 1, observed());
    assert.equal(saved[0].nextRunAt.toISOString(), `${year}-01-15T${utc}:00.000Z`, String(timeZone));
    assert.match(prompts[0], /user_local_time/);
  }
});

test("a time that could mean two things, or has passed, is not guessed at", async () => {
  const year = new Date().getUTCFullYear() + 1;
  for (const [when, why] of [
    [{ run_at: `${year}-01-15T09:00Z` }, /without/], [{ run_at: `${year}-01-15T09:00+02:00` }, /without/],
    [{ run_at: "2020-01-15T09:00" }, /already passed/], [{ run_at: "tomorrow" }, /not a date/], [{}, /Say when/],
    [{ in_minutes: 5, repeat: "minute", repeat_every: 1 }, /every 5 minutes/],
  ]) {
    reset([schedule({ operation: "remind_me", arguments: { message: "Call" }, ...when })]);
    await ask();
    assert.match(observed(), why);
    assert.equal(saved.length, 0);
  }
});

test("a repeat is saved with its rule, and the question says it", async () => {
  reset([toAhmed({ repeat: "week", weekdays: ["sun", "wed"] })]);
  service.people["Ahmed Ali"] = [AHMED];
  const result = await ask();
  assert.match(result.confirmation.message, /then every week on sun, wed/);
  await answer("once");
  assert.deepEqual(saved[0].repeat.weekdays, ["sun", "wed"]);
});

test("what cannot be left to run by itself is refused", async () => {
  for (const [operation, args, why] of [
    ["list_companies", {}, /only reads/], ["schedule_task", { operation: "remind_me" }, /cannot itself/],
    ["cancel_scheduled_tasks", { ids: ["x"] }, /cannot itself/], ["check_in_offline", {}, /device/],
    ["create_company", { title: "A", logo: "file_1" }, /with a file/], ["fly", {}, /no operation/],
    ["send_whatsapp_message", { to: "Ahmed Ali" }, /missing required/],
    // Only `prepare` may say who a message is for.
    ["send_whatsapp_message", { to: "Ahmed Ali", message: "x", resolved: { sessionId: "s9", chatId: "z" } }, /unknown parameters: resolved/],
  ]) {
    reset([schedule({ operation, arguments: args, in_minutes: 5 })], { mode: "never" });
    service.people["Ahmed Ali"] = [AHMED];
    await ask();
    assert.match(observed(), why, operation);
    assert.equal(saved.length, 0, operation);
  }
  reset([toAhmed({ settled: { payload: {} } })], { mode: "never" });
  await ask();
  assert.match(observed(), /unknown parameters: settled/);
});

test('"always" covers that operation when scheduled, and no other', async () => {
  reset([toAhmed(), '{"action":null,"reply":"ok"}', toAhmed(), '{"action":null,"reply":"ok"}',
    schedule({ operation: "delete_company", arguments: { id: "6b2b0ae47d5fdee29f747c87" }, in_minutes: 5 })]);
  service.people["Ahmed Ali"] = [AHMED];
  const first = await ask();
  assert.equal(first.confirmation.allowance, "schedule_task:send_whatsapp_message");
  await answer("always");
  assert.deepEqual(chat.allowAlways, ["schedule_task:send_whatsapp_message"]);
  assert.equal((await ask()).type, "text");
  assert.equal(saved.length, 2, "not asked again");
  assert.equal((await ask("delete it in 5 minutes")).type, "confirmation_request");
  assert.equal(saved.length, 2);
});

test("somebody not allowed cannot schedule it, and an allowance since taken away is gone when it runs", async (t) => {
  const enforced = process.env.ACCESS_ENFORCE;
  t.after(() => { if (enforced === undefined) delete process.env.ACCESS_ENFORCE; else process.env.ACCESS_ENFORCE = enforced; });
  process.env.ACCESS_ENFORCE = "true";
  const nobody = new engine.Actor({ id: "u1", role: "employee", permissions: [] });
  const input = { tool: "delete_company", arguments: { id: "6b2b0ae47d5fdee29f747c87" } };
  const settled = await agentTool.settle(input, { ...later, actor: nobody });
  assert.equal(settled.denied, true);
  const result = await agentTool.run({ payload: input, identity: { ...later, actor: nobody } });
  assert.deepEqual([result.outcome, result.retryable], [OUTCOME.FAILED, undefined]);
});

test("a send nobody can vouch for is unknown, and never tried again", async () => {
  reset([toAhmed()], { mode: "never" });
  service.people["Ahmed Ali"] = [AHMED];
  await ask();
  const { payload } = saved[0].action;
  const run = (error) => { service.sendError = error; return agentTool.run({ payload, identity: later }); };

  const lost = await run(new WhatsappServiceError("No answer.", { code: "NO_ANSWER", uncertain: true }));
  assert.deepEqual([lost.outcome, lost.retryable], [OUTCOME.UNCERTAIN, false]);
  const down = await run(new WhatsappServiceError("Down.", { code: "UNREACHABLE" }));
  assert.deepEqual([down.outcome, down.retryable], [OUTCOME.FAILED, true]);
  const loggedOut = await run(new WhatsappServiceError("Out.", { code: "QR_REQUIRED", statusCode: 401 }));
  assert.equal(loggedOut.outcome, OUTCOME.FAILED);
});

test("cancelling names the task, and only takes real ids", async () => {
  reset([toAhmed(), '{"action":null,"reply":"ok"}'], { mode: "never" });
  service.people["Ahmed Ali"] = [AHMED];
  await ask();
  const cancel = (ids) => JSON.stringify({ action: "cancel_scheduled_tasks", parameters: { ids } });

  chat.confirmMode = "always";
  script = [cancel([saved[0]._id])];
  const question = await ask("cancel it");
  assert.match(question.confirmation.message, /Cancel ".*Ahmed Ali/);
  await answer("once");
  assert.equal(saved[0].status, "cancelled");

  for (const id of ["1", "b".repeat(24)]) {
    script = [cancel([id])];
    assert.equal((await ask("cancel it")).type, "text");
  }
});
