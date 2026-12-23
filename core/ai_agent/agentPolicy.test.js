const test = require("node:test");
const assert = require("node:assert/strict");

const {
  CONFIRM_MODES,
  CONFIRM_ANSWERS,
  RISK,
  ConfirmationPolicy,
  parseConfirmMode,
  riskOf,
  readConfirmAnswer,
} = require("./agentPolicy");
const { defineTool, ToolCall, ToolOutcome, PARAM_TYPES } = require("./agentTool");
const { ToolRegistry } = require("./toolRegistry");
const { AgentRunner } = require("./agentRunner");
const { buildContext } = require("./agentPrompt");
const { ScriptedProvider } = require("./providers/scriptedProvider");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const readTool = () =>
  defineTool({
    name: "count_companies",
    description: "Count the companies.",
    handler: async () => ToolOutcome.success({ summary: "4", data: { count: 4 } }),
  });

/** A write whose consequences the user can see and undo. */
const gentleWrite = (log = []) =>
  defineTool({
    name: "create_company",
    description: "Create a company.",
    writes: true,
    risk: RISK.LOW,
    parameters: [{ name: "title", required: true, description: "The name." }],
    handler: async (call) => {
      log.push(call.getString("title"));
      return ToolOutcome.success({ summary: "created" });
    },
  });

/** A write that takes something away. */
const harshWrite = (log = []) =>
  defineTool({
    name: "delete_company",
    description: "Delete a company.",
    writes: true,
    risk: RISK.HIGH,
    parameters: [{ name: "id", required: true, description: "The id." }],
    handler: async (call) => {
      log.push(call.getString("id"));
      return ToolOutcome.success({ summary: "deleted" });
    },
  });

/** A write that says nothing about its risk. */
const silentWrite = () =>
  defineTool({
    name: "move_application",
    description: "Move an application.",
    writes: true,
    parameters: [{ name: "id", required: true, description: "The id." }],
    handler: async () => ToolOutcome.success({ summary: "moved" }),
  });

/** A write whose risk depends on how much of it there is. */
const scalingWrite = () =>
  defineTool({
    name: "delete_companies",
    description: "Delete several companies.",
    writes: true,
    risk: (call) => (call.getStringList("ids").length > 3 ? RISK.HIGH : RISK.LOW),
    parameters: [
      { name: "ids", type: PARAM_TYPES.STRING_LIST, required: true, description: "The ids." },
    ],
    handler: async () => ToolOutcome.success({ summary: "deleted" }),
  });

const callOf = (tool, args = {}) => new ToolCall(tool.name, args);

// ---------------------------------------------------------------------------
// Reading a mode
// ---------------------------------------------------------------------------

test("a mode is read from configuration, and nonsense falls back to smart", () => {
  assert.equal(parseConfirmMode("always"), CONFIRM_MODES.ALWAYS);
  assert.equal(parseConfirmMode("  NEVER  "), CONFIRM_MODES.NEVER);
  assert.equal(parseConfirmMode("sometimes"), CONFIRM_MODES.SMART);
  assert.equal(parseConfirmMode(undefined), CONFIRM_MODES.SMART);
  assert.equal(parseConfirmMode(null, CONFIRM_MODES.ALWAYS), CONFIRM_MODES.ALWAYS);
});

// ---------------------------------------------------------------------------
// Risk
// ---------------------------------------------------------------------------

test("a read is never risky, whatever it is asked about", () => {
  assert.equal(riskOf(readTool(), callOf(readTool())), RISK.LOW);
});

test("a write that does not declare its risk is treated as the risky kind", () => {
  // The direction of the default is the point: a write tool added later and
  // never thought about asks, rather than quietly not asking.
  const tool = silentWrite();
  assert.equal(riskOf(tool, callOf(tool, { id: "c1" })), RISK.HIGH);
});

test("risk can be read off the call, so one id and forty are not the same act", () => {
  const tool = scalingWrite();
  assert.equal(riskOf(tool, callOf(tool, { ids: ["a"] })), RISK.LOW);
  assert.equal(riskOf(tool, callOf(tool, { ids: ["a", "b", "c", "d", "e"] })), RISK.HIGH);
});

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

test("always asks before every write, down to the harmless ones", () => {
  const policy = new ConfirmationPolicy({ mode: CONFIRM_MODES.ALWAYS });
  const gentle = gentleWrite();
  assert.equal(policy.requiresConfirmation(gentle, callOf(gentle, { title: "Acme" })), true);
});

test("smart asks about what takes something away, and not about the rest", () => {
  const policy = new ConfirmationPolicy({ mode: CONFIRM_MODES.SMART });
  const gentle = gentleWrite();
  const harsh = harshWrite();

  assert.equal(policy.requiresConfirmation(gentle, callOf(gentle, { title: "Acme" })), false);
  assert.equal(policy.requiresConfirmation(harsh, callOf(harsh, { id: "c1" })), true);
});

test("never asks about nothing at all", () => {
  const policy = new ConfirmationPolicy({ mode: CONFIRM_MODES.NEVER });
  const harsh = harshWrite();
  assert.equal(policy.requiresConfirmation(harsh, callOf(harsh, { id: "c1" })), false);
});

test("a read never asks, in any mode, because there is nothing to approve", () => {
  const tool = readTool();
  [CONFIRM_MODES.ALWAYS, CONFIRM_MODES.SMART, CONFIRM_MODES.NEVER].forEach((mode) => {
    const policy = new ConfirmationPolicy({ mode });
    assert.equal(policy.requiresConfirmation(tool, callOf(tool)), false, mode);
  });
});

test("an operation the user allowed for good stops asking, and only that one", () => {
  const policy = new ConfirmationPolicy({ mode: CONFIRM_MODES.ALWAYS }).withAlwaysAllowed(
    "delete_company",
  );
  const harsh = harshWrite();
  const other = silentWrite();

  assert.equal(policy.requiresConfirmation(harsh, callOf(harsh, { id: "c1" })), false);
  assert.equal(policy.requiresConfirmation(other, callOf(other, { id: "a1" })), true);
});

test("granting an allowance leaves the policy it was granted on untouched", () => {
  // A turn reads the policy once; a grant made during it must not widen what
  // that turn is already running under.
  const before = new ConfirmationPolicy({ mode: CONFIRM_MODES.ALWAYS });
  const after = before.withAlwaysAllowed("delete_company");

  assert.deepEqual(before.allowAlways, []);
  assert.deepEqual(after.allowAlways, ["delete_company"]);
  assert.notEqual(before, after);
});

test("allowing the same thing twice changes nothing", () => {
  const once = new ConfirmationPolicy({ mode: CONFIRM_MODES.SMART }).withAlwaysAllowed("x");
  assert.equal(once.withAlwaysAllowed("x"), once);
  assert.equal(once.withAlwaysAllowed("   "), once);
});

test("changing mode keeps what was already allowed", () => {
  const policy = new ConfirmationPolicy({ mode: CONFIRM_MODES.SMART })
    .withAlwaysAllowed("delete_company")
    .withMode(CONFIRM_MODES.ALWAYS);

  assert.equal(policy.mode, CONFIRM_MODES.ALWAYS);
  assert.deepEqual(policy.allowAlways, ["delete_company"]);
});

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

test("an answer says both whether to do it and whether to remember", () => {
  assert.deepEqual(readConfirmAnswer(CONFIRM_ANSWERS.ONCE), { approved: true, remember: false });
  assert.deepEqual(readConfirmAnswer(CONFIRM_ANSWERS.ALWAYS), { approved: true, remember: true });
  assert.deepEqual(readConfirmAnswer(CONFIRM_ANSWERS.REJECT), { approved: false, remember: false });
});

test("a refusal is never remembered as an allowance", () => {
  // The one way this could go badly wrong: "no, never" read as "yes, always".
  ["reject", "no", "never", "", null, undefined, "nonsense"].forEach((answer) => {
    const read = readConfirmAnswer(answer);
    assert.equal(read.approved, false, String(answer));
    assert.equal(read.remember, false, String(answer));
  });
});

test("the old boolean answer still means what it meant", () => {
  assert.deepEqual(readConfirmAnswer(true), { approved: true, remember: false });
  assert.deepEqual(readConfirmAnswer(false), { approved: false, remember: false });
});

// ---------------------------------------------------------------------------
// The loop under a policy
// ---------------------------------------------------------------------------

const runnerFor = (tool, replies, policy) => {
  const provider = new ScriptedProvider({ replies });
  const runner = new AgentRunner({
    provider,
    registry: new ToolRegistry().register(tool),
    context: () => buildContext({ userId: "u1" }),
    policy,
  });
  return { provider, runner };
};

test("a runner with no policy asks before every write", async () => {
  // The careful default: a caller that has not thought about confirmations
  // gets the behaviour that cannot lose anything.
  const written = [];
  const tool = gentleWrite(written);
  const { runner } = runnerFor(tool, ['{"action":"create_company","parameters":{"title":"Acme"}}']);

  const result = await runner.run({ input: { kind: "user", text: "make one" } });

  assert.equal(result.status, "needs_confirmation");
  assert.deepEqual(written, []);
});

test("under smart, a gentle write runs and the turn ends in words", async () => {
  const written = [];
  const tool = gentleWrite(written);
  const { runner } = runnerFor(
    tool,
    [
      '{"action":"create_company","parameters":{"title":"Acme"}}',
      '{"action":null,"reply":"Acme is in."}',
    ],
    new ConfirmationPolicy({ mode: CONFIRM_MODES.SMART }),
  );

  const result = await runner.run({ input: { kind: "user", text: "make one" } });

  assert.equal(result.status, "answered");
  assert.equal(result.reply, "Acme is in.");
  assert.deepEqual(written, ["Acme"]);
});

test("under smart, a deletion still stops and asks, and has not run", async () => {
  const deleted = [];
  const tool = harshWrite(deleted);
  const { runner } = runnerFor(
    tool,
    ['{"action":"delete_company","parameters":{"id":"c1"}}'],
    new ConfirmationPolicy({ mode: CONFIRM_MODES.SMART }),
  );

  const result = await runner.run({ input: { kind: "user", text: "drop it" } });

  assert.equal(result.status, "needs_confirmation");
  assert.equal(result.confirmation.tool, "delete_company");
  assert.equal(result.confirmation.risk, RISK.HIGH);
  assert.deepEqual(deleted, [], "nothing may be deleted before the user answers");
});

test("under never, a deletion runs without asking", async () => {
  // What the user asked for when they chose automatic, said plainly: this
  // mode does delete things without a question.
  const deleted = [];
  const tool = harshWrite(deleted);
  const { runner } = runnerFor(
    tool,
    [
      '{"action":"delete_company","parameters":{"id":"c1"}}',
      '{"action":null,"reply":"Gone."}',
    ],
    new ConfirmationPolicy({ mode: CONFIRM_MODES.NEVER }),
  );

  const result = await runner.run({ input: { kind: "user", text: "drop it" } });

  assert.equal(result.status, "answered");
  assert.deepEqual(deleted, ["c1"]);
});

test("an allowance the user granted earlier carries a deletion through", async () => {
  const deleted = [];
  const tool = harshWrite(deleted);
  const { runner } = runnerFor(
    tool,
    [
      '{"action":"delete_company","parameters":{"id":"c2"}}',
      '{"action":null,"reply":"Gone."}',
    ],
    new ConfirmationPolicy({ mode: CONFIRM_MODES.SMART }).withAlwaysAllowed("delete_company"),
  );

  const result = await runner.run({ input: { kind: "user", text: "drop it" } });

  assert.equal(result.status, "answered");
  assert.deepEqual(deleted, ["c2"]);
});

test("the confirmation carries the risk, so a client can show it differently", async () => {
  const tool = gentleWrite();
  const { runner } = runnerFor(
    tool,
    ['{"action":"create_company","parameters":{"title":"Acme"}}'],
    new ConfirmationPolicy({ mode: CONFIRM_MODES.ALWAYS }),
  );

  const result = await runner.run({ input: { kind: "user", text: "make one" } });

  assert.equal(result.status, "needs_confirmation");
  assert.equal(result.confirmation.risk, RISK.LOW);
});

// ---------------------------------------------------------------------------
// A list parameter, which is how a batch arrives
// ---------------------------------------------------------------------------

test("a required list filled in with a real array is not reported as missing", () => {
  // The prompt asks the model for a JSON array, and `getString` is null for
  // anything object-shaped, so the check that validated every parameter
  // through `getString` told the model it had forgotten the one parameter it
  // had just filled in correctly — and the batch tool never ran.
  const { validateCall } = require("./agentTool");
  const tool = scalingWrite();

  assert.equal(validateCall(tool, callOf(tool, { ids: ["a", "b"] })), null);
  assert.equal(validateCall(tool, callOf(tool, { ids: "a, b" })), null, "a csv string too");
  assert.match(validateCall(tool, callOf(tool, { ids: [] })), /missing required parameter: ids/);
  assert.match(validateCall(tool, callOf(tool, {})), /missing required parameter: ids/);
});
