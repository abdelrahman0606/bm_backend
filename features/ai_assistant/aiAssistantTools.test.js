const test = require("node:test");
const assert = require("node:assert/strict");

const { buildToolRegistry } = require("./tools");
const { Actor } = require("../../core/access/permissionEngine");
const { ToolCall, confirmationTextOf } = require("../../core/ai_agent/agentTool");
const { RISK, riskOf } = require("../../core/ai_agent/agentPolicy");
const { deviceSlots } = require("../../core/ai_agent/agentDeviceStep");

/**
 * The gates that are *not* staged behind `ACCESS_ENFORCE`.
 *
 * See the test at the bottom of this file for why there is an exception at
 * all, and why it is a list rather than a rule.
 */
const AUTHORITY_GATES = new Set(["generate_attendance_qr", "list_face_registrations", "decide_face_registration"]);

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
    "cancel_scheduled_tasks",
    "change_user_role",
    "check_in_offline",
    "check_in_with_device",
    "create_company",
    "create_invitation",
    "decide_face_registration",
    "delete_companies",
    "delete_company",
    "delete_user",
    "forget_memory",
    "generate_attendance_qr",
    "move_application",
    "register_my_face",
    "remember_this",
    "remind_me",
    "renew_invitation",
    "reschedule_task",
    "revoke_invitation",
    "schedule_task",
    "send_whatsapp_message",
    "set_user_status",
    "submit_attendance_face",
    "submit_attendance_location",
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
    // Sends a request; the decision is somebody else's, and that one is high.
    register_my_face: RISK.LOW,
    decide_face_registration: RISK.HIGH,
    // The assistant's own notes about this person. All of them at once is high.
    remember_this: RISK.LOW,
    forget_memory: RISK.LOW,
    // Adds something, visible at once, undone by deleting it.
    create_company: RISK.LOW,
    // Edits fields the user can edit back.
    update_company: RISK.LOW,
    // Take something out of circulation.
    delete_company: RISK.HIGH,
    delete_companies: RISK.HIGH,
    // Moves an application somebody else is waiting on.
    move_application: RISK.HIGH,
    // Hands out a role by a link anybody can use; taking one back cuts off
    // whoever was holding it. Moving its date does neither.
    create_invitation: RISK.HIGH,
    revoke_invitation: RISK.HIGH,
    renew_invitation: RISK.LOW,
    // Read by somebody else, under the user's name, and not undoable.
    send_whatsapp_message: RISK.HIGH,
    // As risky as what it is going to do, and this call names nothing yet.
    schedule_task: RISK.HIGH,
    // One task, the person's own, and it can be scheduled again.
    cancel_scheduled_tasks: RISK.LOW,
    reschedule_task: RISK.LOW,
    // Reaches nobody but the person asking.
    remind_me: RISK.LOW,
    // Edits a profile; nothing here changes what the person may reach.
    update_user: RISK.LOW,
    // Each of these decides what somebody may reach, or whether they may work
    // at all. None of them is a thing to let through unasked.
    change_user_role: RISK.HIGH,
    set_user_status: RISK.HIGH,
    delete_user: RISK.HIGH,
    // The caller's own attendance for today, written once — the service
    // refuses a second record — and only ever after the person has scanned,
    // looked into a camera or confirmed their machine. The deliberate act is
    // already in the step; low is what is left to say about the write.
    check_in_offline: RISK.LOW,
    check_in_with_device: RISK.LOW,
    submit_attendance_face: RISK.LOW,
    submit_attendance_location: RISK.LOW,
    // A token that lasts a minute and is used once. What keeps it from being
    // a way to forge attendance is its gate, not a question afterwards.
    generate_attendance_qr: RISK.LOW,
  });
});

test("every write asks the person a sentence, not a tool name and some JSON", () => {
  registryFor(master())
    .tools.filter((tool) => tool.writes)
    // A write that stops for the device is excluded, and the exclusion is the
    // point rather than a gap: see the test below, which is what holds these
    // to account instead. Scanning the office code *is* the deliberate act,
    // and a sentence asked afterwards would be a second answer to one of
    // them. The card the client shows carries the step's own prompt.
    .filter((tool) => deviceSlots(tool).length === 0)
    .forEach((tool) => {
      const text = confirmationTextOf(
        tool,
        new ToolCall(tool.name, { id: "c1", title: "Acme" }),
      );
      assert.doesNotMatch(text, /^\w+ — \{/, `${tool.name} has no confirmation sentence`);
      assert.match(text, /\?$|\? /, `${tool.name} should ask a question`);
    });
});

test("a write either asks a sentence or stops for the device, never neither", () => {
  // The invariant that replaced "every write has a confirmation sentence",
  // once some writes started stopping for a scan instead of a question. Both
  // are a deliberate act by the person before anything is written; what must
  // not exist is a write with neither, because that is a write that happens
  // on the model's say-so alone.
  registryFor(master())
    .tools.filter((tool) => tool.writes)
    .forEach((tool) => {
      const asks = typeof tool.confirmation === "function";
      const stops = deviceSlots(tool).length > 0;
      assert.ok(
        asks || stops,
        `${tool.name} writes with neither a question nor a device step`,
      );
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
    // An authority gate asks about a relationship, not a grant, and this
    // fixture master is linked to no company at all — so there is nothing for
    // it to run attendance for. Covered instead in attendanceTools.test.js,
    // against a master who does have one.
    if (AUTHORITY_GATES.has(tool.name)) continue;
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
    if (AUTHORITY_GATES.has(tool.name)) continue;
    assert.equal(await tool.gate(new ToolCall(tool.name, {})), true, tool.name);
  }
});

test("the gates that are not staged off are exactly the ones named", () => {
  // `ACCESS_ENFORCE` stages *scope* — which company's rows you may touch —
  // and the assistant stages it with the routes, because being stricter than
  // the route would be a second set of rules.
  //
  // An authority check is a different thing, and the two tests above exempt
  // it. `generate_attendance_qr` mints the token that certifies somebody was
  // at the office, and `POST /attendance/qr` has no check at all — not a
  // staged-off one, a missing one, marked `TODO` in the route. Staging this
  // with scope would mean the assistant mints office codes for anybody with
  // an account. So it asks the question Attendance already asks about who
  // decides its matters: `canApproveForCompany`.
  //
  // Spelled out as a list so adding a second one is a deliberate act.
  assert.deepEqual([...AUTHORITY_GATES], [
    "generate_attendance_qr",
    // The question the face registration routes ask themselves.
    "list_face_registrations",
    "decide_face_registration",
  ]);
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
