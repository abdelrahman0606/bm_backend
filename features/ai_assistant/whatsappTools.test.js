const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Sending a WhatsApp message through the assistant, driven through the real
 * service: the question, the approval, and what is then sent.
 *
 * Two properties carry the weight here. Nothing goes out before the person
 * has seen who it is really going to, and what goes out is what they saw.
 */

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

const assistant = require("./aiAssistantService");
const engine = require("../../core/access/permissionEngine");
const actor = new engine.Actor({ id: "u1", role: "master", permissions: [] });

const send = (parameters) => JSON.stringify({ action: "send_whatsapp_message", parameters });

const reset = (replies, { mode = "smart" } = {}) => {
  freshWorld();
  employees = [];
  stored = [];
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
const ask = (message = "tell Ahmed Ali I am late on WhatsApp") =>
  assistant.sendMessage({ userId: "u1", actor, authorization: TOKEN, chatId: CHAT_ID, message, locale: "en" });
const answer = (approved) =>
  assistant.answerConfirmation({
    userId: "u1", actor, authorization: TOKEN, chatId: CHAT_ID,
    confirmationId: chat.pendingAction?.confirmationId, approved,
  });

test("the question names the person, both numbers and the words, and nothing has gone", async () => {
  reset([send({ to: "Ahmed Ali", message: "I am late" })]);
  service.people["Ahmed Ali"] = [AHMED];

  const result = await ask();
  assert.equal(result.type, "confirmation_request", result.reply);
  const question = result.confirmation.message;
  for (const part of ["Ahmed Ali", "+201000000001", "+201555555555", "I am late"]) {
    assert.ok(question.includes(part), `"${question}" should say ${part}`);
  }
  assert.deepEqual(service.sent, []);
});

test("approving sends exactly what was asked about, once, as the caller", async () => {
  reset([send({ to: "Ahmed Ali", message: "I am late" })]);
  service.people["Ahmed Ali"] = [AHMED];
  await ask();

  // The name now means somebody else. The approval was for the first one.
  service.people["Ahmed Ali"] = [AHMED_2];
  await answer(true);

  assert.deepEqual(service.sent, [{ sessionId: "s1", chatId: AHMED.chatId, text: "I am late" }]);
  assert.deepEqual(service.tokens, [TOKEN]);
});

test("refusing sends nothing", async () => {
  reset([send({ to: "Ahmed Ali", message: "I am late" })]);
  service.people["Ahmed Ali"] = [AHMED];
  await ask();
  await answer(false);
  assert.deepEqual(service.sent, []);
});

test("a name several people have is a question, never a guess - even with asking turned off", async () => {
  for (const mode of ["smart", "never"]) {
    reset([send({ to: "Ahmed", message: "hi" }), '{"action":null,"reply":"Which Ahmed?"}'], { mode });
    service.people.Ahmed = [{ ...AHMED, exact: false }, AHMED_2];
    const result = await ask();
    assert.equal(result.type, "text", mode);
    assert.equal(result.reply, "Which Ahmed?");
    assert.deepEqual(service.sent, []);
  }
});

test("two people with exactly the same name are still a question", async () => {
  reset([send({ to: "Ahmed Ali", message: "hi" }), '{"action":null,"reply":"Which one?"}']);
  service.people["Ahmed Ali"] = [AHMED, { ...AHMED_2, name: "Ahmed Ali", exact: true }];
  assert.equal((await ask()).type, "text");
});

test("an employee is found by name when WhatsApp does not know them", async () => {
  reset([send({ to: "Mona Adel", message: "hi" })]);
  employees = [{ fullName: "Mona Adel", phone: "201000000009" }];
  service.people["201000000009"] = [{ ...AHMED, chatId: "201000000009@c.us", name: null, phone: "201000000009" }];

  const result = await ask();
  assert.equal(result.type, "confirmation_request", result.reply);
  assert.match(result.confirmation.message, /Mona Adel \(\+201000000009\)/);
});

test("a number that is not on WhatsApp is said so, without a question", async () => {
  reset([send({ to: "+201099999999", message: "hi" }), '{"action":null,"reply":"Not on WhatsApp."}']);
  assert.equal((await ask()).type, "text");
  assert.match(prompts.at(-1), /\+201099999999 is not on WhatsApp/);
});

test("the model cannot choose the chat itself", async () => {
  reset([
    send({ to: "Ahmed Ali", message: "hi", resolved: { chatId: "evil@c.us", sessionId: "s1" } }),
    '{"action":null,"reply":"ok"}',
  ], { mode: "never" });
  service.people["Ahmed Ali"] = [AHMED];
  await ask();
  assert.deepEqual(service.sent, []);
  assert.match(prompts.at(-1), /unknown parameters: resolved/);
});

test("with several accounts it asks which, unless one is named", async () => {
  const two = [session(), session({ sessionId: "s2", sessionName: "Home", phone: "201666666666" })];

  reset([send({ to: "Ahmed Ali", message: "hi" }), '{"action":null,"reply":"From which?"}']);
  service.sessions = two;
  service.people["Ahmed Ali"] = [AHMED];
  assert.equal((await ask()).reply, "From which?");

  reset([send({ to: "Ahmed Ali", message: "hi", from: "home" })]);
  service.sessions = two;
  service.people["Ahmed Ali"] = [AHMED];
  assert.match((await ask()).confirmation.message, /from \+201666666666/);
});

test("an account shared read-only is not one to send from", async () => {
  reset([send({ to: "Ahmed Ali", message: "hi" }), '{"action":null,"reply":"no"}']);
  service.sessions = [session({ canWrite: false, isOwner: false })];
  service.people["Ahmed Ali"] = [AHMED];
  await ask();
  assert.match(prompts.at(-1), /may not send from any/);
});

test("a logged-out account asks for the QR code", async () => {
  reset([send({ to: "Ahmed Ali", message: "hi" }), '{"action":null,"reply":"scan"}']);
  service.findError = new WhatsappServiceError("logged out", { code: "QR_REQUIRED", statusCode: 409 });
  await ask();
  assert.match(prompts.at(-1), /scan the QR code again/);
});

test("a send nobody can vouch for is reported as such, and is not retried", async () => {
  reset([send({ to: "Ahmed Ali", message: "hi" })]);
  service.people["Ahmed Ali"] = [AHMED];
  await ask();
  service.sendError = new WhatsappServiceError("No answer.", { code: "NO_ANSWER", uncertain: true });
  await answer(true);
  assert.match(prompts.at(-1), /may or may not have gone out/);
});

test("the caller's token is neither stored nor shown to the model", async () => {
  reset([send({ to: "Ahmed Ali", message: "hi" })]);
  service.people["Ahmed Ali"] = [AHMED];
  await ask();
  const pending = JSON.stringify(chat);
  await answer(true);
  for (const text of [pending, JSON.stringify(chat), JSON.stringify(stored), prompts.join()]) {
    assert.doesNotMatch(text, /caller-token/);
  }
});
