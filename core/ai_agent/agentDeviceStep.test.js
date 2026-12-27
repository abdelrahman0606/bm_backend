const test = require("node:test");
const assert = require("node:assert/strict");

const { ToolRegistry } = require("./toolRegistry");
const { AgentRunner } = require("./agentRunner");
const { buildContext } = require("./agentPrompt");
const { ScriptedProvider } = require("./providers/scriptedProvider");
const {
  defineTool,
  describeTool,
  ToolCall,
  ToolOutcome,
  validateCall,
  PARAM_TYPES,
} = require("./agentTool");
const {
  DEVICE_STEPS,
  acceptedValues,
  deviceSlots,
  pendingDeviceSteps,
  resolveDeviceValues,
  stepKind,
} = require("./agentDeviceStep");

/**
 * Steps only the device can take.
 *
 * The property every test here circles is the same one: a value a device step
 * asks for came from the client or it does not exist. Not from the model, not
 * from the stored call, not from a field the question never mentioned.
 */

const scanTool = (seen = {}) =>
  defineTool({
    name: "check_in_offline",
    description: "Check in by scanning the office code.",
    writes: true,
    parameters: [
      {
        name: "qr_token",
        description: "The scanned office code.",
        type: PARAM_TYPES.DEVICE,
        device: DEVICE_STEPS.QR_TOKEN,
        required: true,
      },
    ],
    handler: async (call) => {
      seen.token = call.arguments.qr_token;
      return ToolOutcome.success({ summary: "checked in", data: { ok: true } });
    },
  });

// ---------------------------------------------------------------------------
// What the model is shown
// ---------------------------------------------------------------------------

test("a device parameter is not in the catalogue the model reads", () => {
  const described = describeTool(scanTool());
  assert.deepEqual(
    described.parameters,
    {},
    "a parameter the model can see is a parameter the model can invent",
  );
});

test("a model that writes a device parameter anyway is told it is unknown", () => {
  const tool = scanTool();
  const problem = validateCall(
    tool,
    new ToolCall("check_in_offline", { qr_token: "deadbeef" }),
  );
  assert.match(problem, /unknown parameters: qr_token/);
});

test("a device parameter is never reported as a missing required one", () => {
  const tool = scanTool();
  assert.equal(
    validateCall(tool, new ToolCall("check_in_offline", {})),
    null,
    "the model calling it with no arguments is the correct call",
  );
});

test("a device parameter with no known kind is refused at definition time", () => {
  assert.throws(
    () =>
      defineTool({
        name: "broken",
        description: "x",
        handler: async () => ToolOutcome.success({ summary: "" }),
        parameters: [
          { name: "thing", description: "x", type: PARAM_TYPES.DEVICE },
        ],
      }),
    /needs a known kind/,
  );
});

test("a non-device parameter that names a kind is refused too", () => {
  assert.throws(
    () =>
      defineTool({
        name: "broken",
        description: "x",
        handler: async () => ToolOutcome.success({ summary: "" }),
        parameters: [
          {
            name: "thing",
            description: "x",
            type: PARAM_TYPES.STRING,
            device: DEVICE_STEPS.LOCATION,
          },
        ],
      }),
    /names a device kind but is not a device step/,
  );
});

// ---------------------------------------------------------------------------
// Reading what the client sent
// ---------------------------------------------------------------------------

test("a scanned code is accepted as a bare string or wrapped", () => {
  const { read } = stepKind(DEVICE_STEPS.QR_TOKEN);
  assert.equal(read("ab12").value, "ab12");
  assert.equal(read({ token: "ab12" }).value, "ab12");
  assert.match(read("").problem, /no code/);
  assert.match(read({}).problem, /no code/);
});

test("a face scan keeps only the score and the photo", () => {
  const { read } = stepKind(DEVICE_STEPS.FACE_SCAN);
  const { value } = read({
    similarity: 0.93,
    photo: { id: "p1" },
    // The three a client must never be able to set, sent together on purpose.
    userId: "someone-else",
    verified: true,
    companyId: "another-company",
  });
  assert.deepEqual(Object.keys(value).sort(), ["photo", "similarity"]);
  assert.equal(value.similarity, 0.93);
});

test("a similarity outside 0..1 is refused rather than clamped", () => {
  const { read } = stepKind(DEVICE_STEPS.FACE_SCAN);
  assert.match(read({ similarity: 1.4 }).problem, /between 0 and 1/);
  assert.match(read({ similarity: -1 }).problem, /between 0 and 1/);
  assert.match(read({ photo: {} }).problem, /no similarity/);
});

test("a location keeps three fields and checks the ranges", () => {
  const { read } = stepKind(DEVICE_STEPS.LOCATION);
  const { value } = read({
    latitude: 30.1,
    longitude: 31.2,
    address: "Cairo",
    accuracy: 5,
  });
  assert.deepEqual(Object.keys(value).sort(), ["address", "latitude", "longitude"]);
  assert.match(read({ latitude: 95, longitude: 0 }).problem, /latitude is out of range/);
  assert.match(read({ latitude: 0, longitude: 900 }).problem, /longitude is out of range/);
  assert.match(read({ address: "Cairo" }).problem, /missing its coordinates/);
});

test("a device id is read as a string and length-capped", () => {
  const { read } = stepKind(DEVICE_STEPS.DEVICE_IDENTITY);
  assert.equal(read("507f1f77bcf86cd799439011").value, "507f1f77bcf86cd799439011");
  assert.equal(read({ deviceId: "abc" }).value, "abc");
  assert.match(read("x".repeat(65)).problem, /not an enrolled device id/);
  assert.match(read(null).problem, /not enrolled/);
});

// ---------------------------------------------------------------------------
// Merging it into a call
// ---------------------------------------------------------------------------

test("a value the model wrote into a device parameter is dropped, not used", () => {
  const tool = scanTool();
  const { args, missing } = resolveDeviceValues({
    tool,
    args: { qr_token: "a-token-the-model-made-up" },
    collected: {},
  });
  assert.equal(args.qr_token, undefined);
  assert.equal(missing.length, 1, "and the step is still outstanding");
});

test("the client's value replaces it", () => {
  const { args, missing, problems } = resolveDeviceValues({
    tool: scanTool(),
    args: { qr_token: "made-up" },
    collected: { qr_token: "scanned-for-real" },
  });
  assert.equal(args.qr_token, "scanned-for-real");
  assert.deepEqual(missing, []);
  assert.deepEqual(problems, []);
});

test("a value that fails its kind is reported, not silently dropped", () => {
  const { missing, problems } = resolveDeviceValues({
    tool: scanTool(),
    args: {},
    collected: { qr_token: "" },
  });
  assert.equal(problems.length, 1);
  assert.equal(missing.length, 1);
});

test("only the parameters that were asked about are accepted", () => {
  const accepted = acceptedValues({
    expected: [{ parameter: "qr_token", kind: DEVICE_STEPS.QR_TOKEN }],
    values: { qr_token: "ok", similarity: 0.99, userId: "someone-else" },
  });
  assert.deepEqual(accepted, { qr_token: "ok" });
});

test("nothing is accepted when nothing was asked", () => {
  assert.deepEqual(acceptedValues({ expected: [], values: { qr_token: "x" } }), {});
});

// ---------------------------------------------------------------------------
// The run suspending and resuming
// ---------------------------------------------------------------------------

const runnerWith = (replies, registry, options = {}) =>
  new AgentRunner({
    provider: new ScriptedProvider({ replies }),
    registry,
    context: () => buildContext({ userId: "u1" }),
    ...options,
  });

test("a call needing a device step suspends and names it", async () => {
  const seen = {};
  const registry = new ToolRegistry().register(scanTool(seen));
  const runner = runnerWith(['{"action":"check_in_offline","parameters":{}}'], registry);

  const result = await runner.run({ input: { kind: "user", text: "check me in" } });

  assert.equal(result.status, "needs_confirmation");
  assert.deepEqual(
    result.confirmation.collect.map((step) => [step.parameter, step.kind]),
    [["qr_token", "qr_token"]],
  );
  assert.equal(seen.token, undefined, "and nothing ran");
});

test('a device step stops the turn even under "never ask"', async () => {
  const seen = {};
  const registry = new ToolRegistry().register(scanTool(seen));
  const runner = runnerWith(['{"action":"check_in_offline","parameters":{}}'], registry, {
    policy: { mode: "never" },
  });

  const result = await runner.run({ input: { kind: "user", text: "check me in" } });

  assert.equal(
    result.status,
    "needs_confirmation",
    "the scan is not a question to skip; it is the only way the value exists",
  );
  assert.equal(seen.token, undefined);
});

test("resuming with the collected value runs the tool with it", async () => {
  const seen = {};
  const registry = new ToolRegistry().register(scanTool(seen));
  const runner = runnerWith(['{"action":null,"reply":"You are checked in."}'], registry, {
    collected: { qr_token: "scanned-at-the-office" },
  });

  const result = await runner.run({
    input: {
      kind: "confirmation",
      approved: true,
      call: { tool: "check_in_offline", arguments: {} },
    },
  });

  assert.equal(result.status, "answered");
  assert.equal(seen.token, "scanned-at-the-office");
});

test("resuming without the value runs nothing and says what is missing", async () => {
  const seen = {};
  const registry = new ToolRegistry().register(scanTool(seen));
  const runner = runnerWith(
    ['{"action":null,"reply":"The scan did not come through."}'],
    registry,
    { collected: {} },
  );

  const result = await runner.run({
    input: {
      kind: "confirmation",
      approved: true,
      call: { tool: "check_in_offline", arguments: {} },
    },
  });

  assert.equal(seen.token, undefined, "an approval is not a scan");
  assert.equal(result.status, "answered");
  const observation = result.appended.find((line) => line.role === "tool");
  assert.match(observation.content, /did not run/);
});

test("the stored arguments never carry the device's value into the transcript", async () => {
  const registry = new ToolRegistry().register(scanTool({}));
  const runner = runnerWith(['{"action":null,"reply":"Done."}'], registry, {
    collected: { qr_token: "scanned-at-the-office" },
  });

  const result = await runner.run({
    input: {
      kind: "confirmation",
      approved: true,
      call: { tool: "check_in_offline", arguments: {} },
    },
  });

  assert.equal(result.steps.length, 1);
  assert.equal(
    result.steps[0].arguments.qr_token,
    undefined,
    "a transcript is read by the next turn; a one-time code does not belong in it",
  );
});

test("an optional device parameter does not stop a call", () => {
  const tool = defineTool({
    name: "maybe_located",
    description: "x",
    handler: async () => ToolOutcome.success({ summary: "" }),
    parameters: [
      {
        name: "location",
        description: "Where, if the device will say.",
        type: PARAM_TYPES.DEVICE,
        device: DEVICE_STEPS.LOCATION,
      },
    ],
  });
  assert.equal(deviceSlots(tool).length, 1);
  assert.deepEqual(pendingDeviceSteps({ tool, collected: {} }), []);
});
