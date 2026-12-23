const test = require("node:test");
const assert = require("node:assert/strict");

const { buildToolRegistry } = require("./tools");
const { Actor } = require("../../core/access/permissionEngine");
const { ToolCall, confirmationTextOf } = require("../../core/ai_agent/agentTool");
const { RISK, riskOf } = require("../../core/ai_agent/agentPolicy");

/**
 * The catalogue, and who may reach what in it.
 *
 * No database is touched: what is asserted is the description the model is
 * shown and the gate asked before a handler runs, both of which are decided
 * from the actor alone.
 */

const master = () => new Actor({ id: "u-master", role: "master", permissions: [] });

const nobody = () => new Actor({ id: "u-plain", role: "junior", permissions: [] });

const viewer = () =>
  new Actor({
    id: "u-viewer",
    role: "junior",
    permissions: [
      { resourceType: "company", resourceId: "*", resourceName: "", actions: ["view"] },
    ],
  });

const registryFor = (actor) => buildToolRegistry({ userId: actor.id, actor });

const withEnforcement = (t, on) => {
  const before = process.env.ACCESS_ENFORCE;
  process.env.ACCESS_ENFORCE = on ? "true" : "false";
  t.after(() => {
    if (before === undefined) delete process.env.ACCESS_ENFORCE;
    else process.env.ACCESS_ENFORCE = before;
  });
};

test("the catalogue holds the operations the assistant is meant to have", () => {
  const names = registryFor(master()).names;

  [
    "who_am_i",
    "check_my_permission",
    "list_my_permissions",
    "list_companies",
    "find_company_by_name",
    "get_company",
    "count_companies",
    "create_company",
    "update_company",
    "delete_company",
    "list_users",
    "find_user_by_name",
    "get_user",
    "count_users",
    "get_user_permissions",
  ].forEach((name) => assert.ok(names.includes(name), `${name} is missing from the catalogue`));
});

test("every tool is described well enough for a model to use it", () => {
  registryFor(master())
    .describeAll()
    .forEach((tool) => {
      assert.ok(tool.description.length > 20, `${tool.name} needs a real description`);
      assert.equal(typeof tool.writes, "boolean");
      Object.entries(tool.parameters).forEach(([name, param]) => {
        assert.ok(param.description, `${tool.name}.${name} needs a description`);
        assert.ok(param.type, `${tool.name}.${name} needs a type`);
      });
    });
});

test("exactly the operations that change data are marked as writes", () => {
  const writes = registryFor(master())
    .tools.filter((tool) => tool.writes)
    .map((tool) => tool.name)
    .sort();

  // The whole list, deliberately: a tool that starts writing without being
  // marked as one stops asking the person first, and that is not something to
  // discover from a changed database.
  //
  // `move_application` is the one HR write here. The rest of HR — creating a
  // contract, ending one, hiring somebody — needs dates, a reason and a wage
  // laid out where a person can read them, so those stay on their screens.
  assert.deepEqual(writes, [
    "change_user_role",
    "create_company",
    "delete_companies",
    "delete_company",
    "delete_user",
    "move_application",
    "set_user_status",
    "update_company",
    "update_user",
  ]);
});

test("every write's risk is a deliberate answer, not a default", () => {
  // The list, spelled out, for the same reason as the one above: smart mode
  // asks about the high ones and lets the low ones through, so a write
  // quietly becoming "low" is a write that quietly stops asking. Nothing here
  // should change without somebody meaning it.
  const risks = Object.fromEntries(
    registryFor(master())
      .tools.filter((tool) => tool.writes)
      .map((tool) => [tool.name, riskOf(tool, new ToolCall(tool.name, {}))]),
  );

  assert.deepEqual(risks, {
    // Adds something, visible at once, undone by deleting it.
    create_company: RISK.LOW,
    // Edits fields the user can edit back.
    update_company: RISK.LOW,
    // Take something out of circulation.
    delete_company: RISK.HIGH,
    delete_companies: RISK.HIGH,
    // Moves an application somebody else is waiting on.
    move_application: RISK.HIGH,
    // Edits a profile; nothing here changes what the person may reach.
    update_user: RISK.LOW,
    // Each of these decides what somebody may reach, or whether they may work
    // at all. None of them is a thing to let through unasked.
    change_user_role: RISK.HIGH,
    set_user_status: RISK.HIGH,
    delete_user: RISK.HIGH,
  });
});

test("every write asks the person a sentence, not a tool name and some JSON", () => {
  registryFor(master())
    .tools.filter((tool) => tool.writes)
    .forEach((tool) => {
      const text = confirmationTextOf(
        tool,
        new ToolCall(tool.name, { id: "c1", title: "Acme" }),
      );
      assert.doesNotMatch(text, /^\w+ — \{/, `${tool.name} has no confirmation sentence`);
      assert.match(text, /\?$|\? /, `${tool.name} should ask a question`);
    });
});

test("a destructive write states its consequence in the question", () => {
  const tool = registryFor(master()).find("delete_company");
  const text = confirmationTextOf(tool, new ToolCall("delete_company", { title: "Acme" }));
  assert.match(text, /Acme/, "the question should name the company, not its id");
  // Deleting a company retires it: the row stays and the flag hides it. The
  // question has to say what actually happens, so this asserts the
  // consequence rather than the words "cannot be undone", which would now
  // be a lie.
  assert.match(text, /stops appearing/i);
  assert.match(text, /bring it back/i);
});

test("deleting a company retires it rather than removing the row", async () => {
  const tool = registryFor(master()).find("delete_company");
  // The one thing that must not change without somebody noticing: the
  // description the model reads decides what it tells the user afterwards.
  assert.match(tool.description, /stops being listed/i);
  assert.doesNotMatch(tool.description, /cannot be undone/i);
});

test("with enforcement on, a user with no grants is refused before any handler runs", async (t) => {
  withEnforcement(t, true);
  const registry = registryFor(nobody());

  for (const name of ["list_companies", "create_company", "delete_company", "list_users"]) {
    const tool = registry.find(name);
    assert.equal(
      await tool.gate(new ToolCall(name, {})),
      false,
      `${name} should be gated shut for a user with no grants`,
    );
    assert.ok(tool.deniedReason, `${name} should say why it was refused`);
  }
});

test("a view grant opens reading and still refuses writing", async (t) => {
  withEnforcement(t, true);
  const registry = registryFor(viewer());

  assert.equal(await registry.find("list_companies").gate(new ToolCall("list_companies", {})), true);
  assert.equal(await registry.find("count_companies").gate(new ToolCall("count_companies", {})), true);
  assert.equal(await registry.find("create_company").gate(new ToolCall("create_company", {})), false);
  assert.equal(await registry.find("delete_company").gate(new ToolCall("delete_company", {})), false);
});

test("a master is refused nothing", async (t) => {
  withEnforcement(t, true);
  const registry = registryFor(master());

  for (const tool of registry.tools) {
    if (typeof tool.gate !== "function") continue;
    assert.equal(await tool.gate(new ToolCall(tool.name, {})), true, `${tool.name} refused a master`);
  }
});

test("with enforcement staged off, the gates match the routes and let everything through", async (t) => {
  // The routes stage their own permission gates behind ACCESS_ENFORCE, so the
  // assistant must refuse exactly what they refuse and nothing more — a
  // stricter assistant would be a second set of rules.
  withEnforcement(t, false);
  const registry = registryFor(nobody());

  for (const tool of registry.tools) {
    if (typeof tool.gate !== "function") continue;
    assert.equal(await tool.gate(new ToolCall(tool.name, {})), true);
  }
});

test("the assistant can read and edit users, but never their grants", () => {
  const userTools = registryFor(master()).tools.filter((tool) => tool.category === "users");
  const names = userTools.map((tool) => tool.name).sort();

  assert.deepEqual(names, [
    "change_user_role",
    "count_users",
    "delete_user",
    "find_user_by_name",
    "get_user",
    "get_user_permissions",
    "list_users",
    "set_user_status",
    "update_user",
  ]);

  // A grant list is the one thing that does not fit in a sentence somebody
  // skims before tapping yes, so nothing here writes one. get_user_permissions
  // reads them; there is deliberately no tool that sets them.
  const writesGrants = userTools.filter(
    (tool) =>
      tool.writes &&
      tool.parameters.some((param) => /permission|grant|access/i.test(param.name)),
  );
  assert.deepEqual(writesGrants, []);
});

test("a user write asks about a profile field, never about authority", () => {
  const update = registryFor(master()).find("update_user");
  const names = update.parameters.map((param) => param.name).sort();

  // Role and status each have their own tool, so the confirmation for one can
  // say what it actually does. An "update the user" that quietly carried a
  // promotion would read the same as one that fixed a phone number.
  assert.ok(!names.includes("role"), "role belongs to change_user_role");
  assert.ok(!names.includes("status"), "status belongs to set_user_status");
  assert.deepEqual(names, [
    "address",
    "bio",
    "email",
    "employee_type",
    "full_name",
    "id",
    "jobs",
    "phone",
  ]);
});

test("a registry cannot be built without a caller", () => {
  assert.throws(() => buildToolRegistry({}), /needs \{ userId, actor \}/);
  assert.throws(() => buildToolRegistry({ userId: "u1" }), /needs \{ userId, actor \}/);
});
