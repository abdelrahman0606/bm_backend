const test = require("node:test");
const assert = require("node:assert/strict");

const { buildToolRegistry } = require("./tools");
const { DESTINATIONS } = require("./tools/navigationTools");
const { deviceSlots } = require("../../core/ai_agent/agentDeviceStep");

/**
 * Everything the assistant can reach, and what it promises about it.
 *
 * The whole agent is on this side, so this registry is the entire surface a
 * chat can act through. These tests are about the contract the model is shown
 * — the names a person's words would map to, which tools write, and whether a
 * refusal says why — not about what the handlers fetch, which the services'
 * own tests cover.
 */

const registry = () =>
  buildToolRegistry({
    userId: "6a4efacae96e59a5c1efc437",
    actor: { role: "master", permissions: [] },
  });

/** The tools as they are defined, with `parameters` still an array. */
const tools = () => {
  const full = registry();
  return full.describeAll().map((described) => full.find(described.name));
};

test("every tool has a unique name", () => {
  const names = tools().map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
});

test("the registry covers every area the chat is asked about", () => {
  const names = tools().map((tool) => tool.name);

  for (const expected of [
    // Who the caller is, and what they may do.
    "who_am_i",
    "check_my_permission",
    // The words people actually use: "users", not "employees".
    "list_users",
    "list_companies",
    // HR, which used to live only in the Flutter client and so was
    // unreachable from a chat the server answered.
    "list_contracts",
    "get_employee_contract",
    "contracts_expiring",
    "documents_expiring",
    "list_job_postings",
    "list_applications",
    "move_application",
    // Doing any of it later.
    "schedule_task",
    "list_scheduled_tasks",
    // Taking somebody somewhere.
    "list_screens",
    "open_screen",
  ]) {
    assert.ok(names.includes(expected), `${expected} is missing`);
  }
});

test("every tool describes itself in enough words to be matched on", () => {
  for (const tool of tools()) {
    assert.ok(
      tool.description && tool.description.length > 30,
      `${tool.name} needs a description the model can match on`
    );
  }
});

test("a required parameter is marked required", () => {
  const byName = Object.fromEntries(tools().map((tool) => [tool.name, tool]));

  for (const name of ["get_employee_contract", "move_application", "open_screen"]) {
    const required = (byName[name].parameters || []).filter((p) => p.required);
    assert.ok(required.length > 0, `${name} takes an id but requires nothing`);
  }
});

test("move_application requires both ids", () => {
  const tool = tools().find((item) => item.name === "move_application");
  const required = (tool.parameters || []).filter((p) => p.required).map((p) => p.name);

  assert.ok(required.includes("application_id"));
  assert.ok(required.includes("stage_id"));
});

test("an id parameter says where to get the id", () => {
  const tool = tools().find((item) => item.name === "get_employee_contract");
  const parameter = tool.parameters.find((p) => p.name === "employee_id");

  // Without this the model invents an id, the call fails, and it tells the
  // person the operation is unavailable.
  assert.match(parameter.description, /list_users|find_user_by_name/);
});

test("a status parameter offers the values the service accepts", () => {
  const tool = tools().find((item) => item.name === "list_contracts");
  const status = tool.parameters.find((p) => p.name === "status");

  // Listed so the model picks from them rather than inventing "ending" and
  // getting a refusal back.
  assert.ok(Array.isArray(status.allowed) && status.allowed.length > 0);
  assert.ok(status.allowed.includes("expiring"));
  assert.ok(status.allowed.includes("terminated"));
});

test("the HR writes that need a form are not in the registry", () => {
  const names = tools().map((tool) => tool.name).join(" ");

  // Creating a contract, ending one and hiring each need dates, a reason and
  // a wage laid out where a person can read them. A confirmation card in a
  // chat is a poor place for that.
  assert.ok(!names.includes("create_contract"));
  assert.ok(!names.includes("terminate_contract"));
  assert.ok(!names.includes("hire_application"));
});

test("every write asks first, and every gated tool says why it refused", () => {
  for (const tool of tools()) {
    if (tool.writes) {
      // A question, or a step the device has to take first. Both are a
      // deliberate act by the person; a write with neither would run on the
      // model's say-so, which is the thing this test exists to catch. See
      // core/ai_agent/agentDeviceStep.js.
      assert.ok(
        tool.confirmation || deviceSlots(tool).length > 0,
        `${tool.name} writes but asks nobody before it runs`
      );
    }
    if (tool.gate) {
      assert.ok(
        tool.deniedReason,
        `${tool.name} can refuse but does not say why`
      );
    }
  }
});

test("moving a candidate is the only HR write", () => {
  const hrWrites = tools()
    .filter((tool) => tool.category === "hr" && tool.writes)
    .map((tool) => tool.name);

  assert.deepEqual(hrWrites, ["move_application"]);
});

test("opening a screen is not a write", () => {
  // Nothing changes, and asking "may I open a screen?" for something the
  // person just asked for is a confirmation nobody wants.
  assert.equal(registry().find("open_screen").writes, false);
});

test("every destination has a key and a description", () => {
  for (const destination of DESTINATIONS) {
    assert.match(destination.key, /^[a-z][a-z_]*$/);
    assert.ok(destination.description.length > 5, destination.key);
  }
});

test("destination keys are unique", () => {
  const keys = DESTINATIONS.map((destination) => destination.key);
  assert.equal(new Set(keys).size, keys.length);
});

test("open_screen only offers destinations that exist", () => {
  const tool = tools().find((item) => item.name === "open_screen");
  const allowed = tool.parameters.find((p) => p.name === "screen").allowed;

  assert.deepEqual([...allowed].sort(), DESTINATIONS.map((d) => d.key).sort());
});

test("a destination names the permission it needs, or none at all", () => {
  for (const destination of DESTINATIONS) {
    assert.ok(
      destination.resource === null || typeof destination.resource === "string",
      `${destination.key} has no permission decision`
    );
  }
});
