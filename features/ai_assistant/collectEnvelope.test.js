const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * The wire, end to end, for a turn that stops on the device.
 *
 * Everything below `aiAssistantService` is covered elsewhere — the suspension
 * in `core/ai_agent/agentDeviceStep.test.js`, the tools in
 * `attendanceTools.test.js`. What is **not** covered by either is the join: the
 * shape the client is actually sent, and the whitelist the answer is read
 * through on the way back.
 *
 * Those two are a thirty-line mapping, which is exactly the kind of code that
 * looks obviously right and is the only thing between a model-written QR token
 * and a database. So the models are stubbed and the real service is driven.
 *
 * One deliberate shortcut: there is no Mongo here. `AiChat` and `AiMessage` are
 * replaced with plain objects that behave the way a document does for the few
 * things the service asks of them. A real document round trip is still worth
 * doing over HTTP; what this pins down is the logic, which a round trip would
 * not isolate.
 */

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

// ── the chat, as a document behaves ──────────────────────────────────────
const CHAT_ID = "6b2b0ae47d5fdee29f747c87";

const newChat = () => ({
  _id: CHAT_ID,
  userId: "u1",
  title: "Attendance",
  turnCount: 0,
  messageCount: 0,
  attachments: [],
  knownEntities: [],
  allowAlways: [],
  confirmMode: "smart",
  pendingAction: null,
  conversationRef: null,
  isDeleted: false,
  save: async function save() {
    return this;
  },
});

let chat = newChat();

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
define("./aiChatModel", {
  findOne: () => chatQuery(),
  findById: () => chatQuery(),
  create: async (data) => ({ ...newChat(), ...data }),
});

define("./aiMessageModel", {
  find: () => ({
    sort: () => ({ limit: () => ({ lean: async () => [] }) }),
    lean: async () => [],
  }),
  insertMany: async (rows) => rows,
  countDocuments: async () => 0,
  deleteMany: async () => ({ deletedCount: 0 }),
});

// ── the attendance services, so nothing is written ───────────────────────
const seen = { checkIns: [] };

define("../attendance/attendanceService", {
  getTodayAttendance: async () => null,
  checkIn: async (data, userId) => {
    seen.checkIns.push({ ...data, userId });
    return {
      id: "a1",
      type: "offline",
      verified: true,
      verificationMethod: "qr",
      timestamp: new Date(),
    };
  },
  registerFaceProfile: async () => ({ id: "a1", verificationMethod: "face" }),
  registerLocation: async () => ({ id: "a1", verificationMethod: "location" }),
  getAttendances: async () => ({ attendances: [], pagination: { total: 0 } }),
  generateQrSession: async () => ({ token: "t", expiresAt: new Date() }),
});

define("../attendance/faceRegistrationService", {
  faceVerificationAllowed: async () => ({ allowed: true, status: "approved" }),
  canApproveForCompany: async () => true,
});

define("../../core/access/companyResolver", {
  resolveCompanyForUser: async () => "company-1",
  companiesForUser: async () => ["company-1"],
  userBelongsToCompany: async () => true,
});

// ── a model that says what each test needs it to ─────────────────────────
let script = [];
let asked = 0;

const scriptedProvider = {
  name: "scripted",
  model: "test",
  keepsConversation: false,
  complete: async () => {
    asked += 1;
    const next = script.shift();
    return { text: next ?? '{"action":null,"reply":"Done."}' };
  },
  health: async () => ({ ok: true }),
};

const realFactory = require("../../core/ai_agent/providers/providerFactory");

define("../../core/ai_agent/providers/providerFactory", {
  ...realFactory,
  getProvider: () => scriptedProvider,
  configuredProviderName: () => "scripted",
  availableProviders: () => ["scripted"],
});

const service = require("./aiAssistantService");
const engine = require("../../core/access/permissionEngine");

const actor = new engine.Actor({ id: "u1", role: "master", permissions: [] });

const reset = (replies = []) => {
  chat = newChat();
  script = [...replies];
  asked = 0;
  seen.checkIns = [];
};

const ask = (text) =>
  service.sendMessage({
    userId: "u1",
    actor,
    chatId: CHAT_ID,
    message: text,
    locale: "en",
  });

const answer = (body) =>
  service.answerConfirmation({
    userId: "u1",
    actor,
    chatId: CHAT_ID,
    confirmationId: chat.pendingAction?.confirmationId,
    ...body,
  });

// ---------------------------------------------------------------------------
// What the client is sent
// ---------------------------------------------------------------------------

test("a turn stopped on a scan comes back as its own type", async () => {
  reset(['{"action":"check_in_offline","parameters":{}}']);

  const result = await ask("I am at the office, check me in");

  assert.equal(result.type, "collect_request");
  assert.equal(
    result.confirmation,
    null,
    "a confirmation is a question with two answers; this is one thing to do",
  );
  assert.equal(result.collect.tool, "check_in_offline");
  assert.deepEqual(
    result.collect.steps.map((step) => [step.parameter, step.kind]),
    [["qr_token", "qr_token"]],
  );
  assert.ok(result.collect.prompt === undefined, "the prompt is per step");
  assert.ok(result.collect.steps[0].prompt.length > 0, "and it is not empty");
  assert.equal(seen.checkIns.length, 0, "nothing was written");
});

test("the step is stored on the chat, which is what the answer is checked against", async () => {
  reset(['{"action":"check_in_offline","parameters":{}}']);
  await ask("check me in at the office");

  assert.deepEqual(
    (chat.pendingAction.collect || []).map((step) => step.parameter),
    ["qr_token"],
  );
  assert.ok(chat.pendingAction.confirmationId, "and it has an id to echo back");
});

test("an ordinary confirmation still says there is nothing to collect", async () => {
  // A high-risk write, because the chat is on `smart` and that is the mode
  // where a low-risk one goes ahead unasked. The shape is what is being
  // checked, not the gate.
  reset([
    '{"action":"delete_company","parameters":{"id":"6b2b0ae47d5fdee29f747c88","title":"Acme"}}',
  ]);

  const result = await ask("retire that company");

  assert.equal(result.type, "confirmation_request", result.reply);
  assert.ok(result.confirmation.message.length > 0, "and it asks in a sentence");
  assert.equal(result.collect, null, "one shape, whatever ended the turn");
});

test("a plain answer carries both keys as null", async () => {
  reset(['{"action":null,"reply":"There is nothing to do."}']);

  const result = await ask("hello");

  assert.equal(result.type, "text");
  assert.equal(result.confirmation, null);
  assert.equal(result.collect, null);
});

// ---------------------------------------------------------------------------
// What is accepted back
// ---------------------------------------------------------------------------

test("the scanned code runs the write, with no separate approval", async () => {
  reset(['{"action":"check_in_offline","parameters":{}}']);
  await ask("check me in at the office");

  // The chat is kept — it is holding the suspended call — and only the
  // script is refilled, so the turn resumes rather than starting over.
  script = ['{"action":null,"reply":"You are checked in."}'];

  const result = await answer({ values: { qr_token: "scanned-for-real" } });

  assert.deepEqual(seen.checkIns, [
    { type: "offline", qrToken: "scanned-for-real", userId: "u1" },
  ]);
  assert.equal(result.type, "collect_request", "and goes straight on to the next step");
  assert.equal(result.collect.tool, "submit_attendance_face");
});

test("a value for a parameter nobody asked about is not accepted", async () => {
  reset(['{"action":"check_in_offline","parameters":{}}']);
  await ask("check me in at the office");
  script = ['{"action":null,"reply":"The scan did not come through."}'];

  const result = await answer({
    values: {
      // The real one, misspelled, plus three a client must never be able to
      // set. None of them is the parameter that was asked about.
      qrToken: "wrong-key",
      userId: "somebody-else",
      verified: true,
      similarity: 0.99,
    },
  });

  assert.equal(
    seen.checkIns.length,
    0,
    "an answer to one question must not carry an argument into another",
  );
  assert.equal(result.type, "text");
});

test("an answer with no values at all is a refusal, not an approval", async () => {
  reset(['{"action":"check_in_offline","parameters":{}}']);
  await ask("check me in at the office");
  script = ['{"action":null,"reply":"All right, nothing recorded."}'];

  await answer({ values: {} });

  assert.equal(
    seen.checkIns.length,
    0,
    "approving is the deliberate act, and an empty answer is not one",
  );
});

test("an explicit refusal with the value still sent writes nothing", async () => {
  reset(['{"action":"check_in_offline","parameters":{}}']);
  await ask("check me in at the office");
  script = ['{"action":null,"reply":"Nothing recorded."}'];

  await answer({ answer: "reject", values: { qr_token: "scanned" } });

  assert.equal(
    seen.checkIns.length,
    0,
    "a stated no beats a value that arrived with it",
  );
});

test("the pending step is cleared before the write, so it cannot run twice", async () => {
  reset(['{"action":"check_in_offline","parameters":{}}']);
  await ask("check me in at the office");
  script = ['{"action":null,"reply":"Done."}'];

  const card = chat.pendingAction.confirmationId;
  await answer({ values: { qr_token: "scanned" } });

  await assert.rejects(
    () => answer({ confirmationId: card, values: { qr_token: "scanned-again" } }),
    /no longer the one being asked/,
  );
  assert.equal(seen.checkIns.length, 1, "one scan is one check-in");
});

test("a stale card cannot answer the step asked for since", async () => {
  reset(['{"action":"check_in_offline","parameters":{}}']);
  await ask("check me in at the office");

  await assert.rejects(
    () =>
      service.answerConfirmation({
        userId: "u1",
        actor,
        chatId: CHAT_ID,
        confirmationId: "an-older-card",
        values: { qr_token: "scanned" },
      }),
    /no longer the one being asked/,
  );
  assert.equal(seen.checkIns.length, 0);
});

// ---------------------------------------------------------------------------
// The round trips the fast path saves
// ---------------------------------------------------------------------------

test('"check me in" is answered without asking the model at all', async () => {
  reset([]);

  const result = await ask("check me in");

  assert.equal(asked, 0, "the morning's commonest sentence costs no round trip");
  assert.equal(result.type, "text");
  assert.match(result.reply, /offline|online/);
  assert.deepEqual(
    result.steps.map((step) => step.tool),
    ["check_in"],
    "and the one step it took is in the transcript, so a follow-up builds on it",
  );
});

test("the same in Arabic answers in Arabic, still without the model", async () => {
  reset([]);

  const result = await service.sendMessage({
    userId: "u1",
    actor,
    chatId: CHAT_ID,
    message: "حضرني",
    locale: "ar",
  });

  assert.equal(asked, 0);
  assert.match(result.reply, /أوفلاين|اوفلاين/);
});

test("a sentence naming somebody else goes to the model", async () => {
  reset(['{"action":null,"reply":"Which Ahmed did you mean?"}']);

  await ask("check Ahmed in");

  assert.ok(
    asked > 0,
    "reading or writing somebody else's attendance is never answered from a matcher",
  );
});

test("blaming an unavailable tool is sent back once, and never reaches the person", async () => {
  const gaveUp = JSON.stringify({ action: null, reply: "أداة الحضور غير متاحة للتنفيذ في الجلسة دي." });
  reset([gaveUp, '{"action":"check_in","parameters":{"mode":"offline"}}']);
  const result = await ask("عندي مشكلة وأنا بحاول أحضر من المكتب، اتصرف");
  assert.equal(asked, 2);
  assert.equal(result.type, "collect_request");
  assert.equal(result.collect.tool, "check_in_offline");

  // Said twice, it is let through: there may be nothing for it.
  reset([gaveUp, gaveUp]);
  assert.match((await ask("اطلب لي بيتزا واتصرف في الدفع")).reply, /غير متاحة/);
  assert.equal(asked, 2);
});
