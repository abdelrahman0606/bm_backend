const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Editing, locking and removing a user through the assistant.
 *
 * `userService` is replaced, because what is under test is not what Mongoose
 * does with an update — the service and its guards have their own tests — but
 * the two rules the assistant adds on top of them, and which exist nowhere
 * else:
 *
 *   - **rank**, because `deleteUser` asks whether the actor may write to a
 *     member and never who the member is, so a junior with the grant may
 *     remove a master through the route today;
 *   - **yourself**, because writing to your own record is right for a profile
 *     edit and wrong for a deletion.
 *
 * It also asserts the sentences. A confirmation is the entire protection a
 * high-risk write has, so "says it cannot be undone" is behaviour here, not
 * presentation.
 */

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

/** Everybody the stubbed service knows about. */
const USERS = {
  "u-master": { id: "u-master", fullName: "The Owner", email: "owner@x.test", role: "master", status: "active" },
  "u-admin": { id: "u-admin", fullName: "An Admin", email: "admin@x.test", role: "admin", status: "active" },
  "u-manager": { id: "u-manager", fullName: "A Manager", email: "manager@x.test", role: "manager", status: "active" },
  "u-junior": { id: "u-junior", fullName: "A Junior", email: "junior@x.test", role: "junior", status: "active" },
  "u-odd": { id: "u-odd", fullName: "Odd Role", email: "odd@x.test", role: "contractor", status: "active" },
};

/** What the stubbed service was asked to do. */
let calls = [];

define("../users/userService", {
  getUserById: async (id) => USERS[id] ?? null,
  updateUser: async (id, update) => {
    calls.push({ op: "updateUser", id, update });
    return { ...USERS[id], ...update };
  },
  updateUserRole: async (id, role) => {
    calls.push({ op: "updateUserRole", id, role });
    return { ...USERS[id], role };
  },
  updateUserStatus: async (id, status) => {
    calls.push({ op: "updateUserStatus", id, status });
    return { ...USERS[id], status };
  },
  deleteUser: async (id) => {
    calls.push({ op: "deleteUser", id });
    return USERS[id];
  },
  getAllUsers: async () => ({ users: [], pagination: { total: 0 } }),
});

const { buildUserTools } = require("./tools/userTools");
const { Actor } = require("../../core/access/permissionEngine");
const { ToolCall, confirmationTextOf } = require("../../core/ai_agent/agentTool");

const actorFor = (id) =>
  new Actor({ id, role: USERS[id].role, permissions: [] });

const toolsFor = (id) => {
  const actor = actorFor(id);
  const list = buildUserTools({ userId: id, actor });
  return Object.fromEntries(list.map((tool) => [tool.name, tool]));
};

const run = (tool, args) => tool.handler(new ToolCall(tool.name, args));

test.beforeEach(() => {
  calls = [];
});

// ── editing ────────────────────────────────────────────────────────────────

test("an edit changes only the fields it was given", async () => {
  const { update_user: update } = toolsFor("u-master");

  const outcome = await run(update, { id: "u-junior", phone: "0100", bio: "new bio" });

  assert.equal(outcome.ok, true);
  assert.deepEqual(calls, [
    { op: "updateUser", id: "u-junior", update: { phone: "0100", bio: "new bio" } },
  ]);
});

test("an edit with nothing to change says so instead of writing", async () => {
  const { update_user: update } = toolsFor("u-master");

  const outcome = await run(update, { id: "u-junior" });

  assert.equal(outcome.ok, false);
  assert.match(outcome.summary, /at least one of/i);
  assert.deepEqual(calls, []);
});

test("a job nobody has on record is refused in words, not by the schema", async () => {
  const { update_user: update } = toolsFor("u-master");

  const outcome = await run(update, { id: "u-junior", jobs: ["programmer", "astronaut"] });

  assert.equal(outcome.ok, false);
  assert.match(outcome.summary, /astronaut/);
  assert.match(outcome.summary, /programmer/);
  assert.deepEqual(calls, [], "nothing is written when one of the jobs is wrong");
});

test("the jobs list replaces the whole list, as it says it does", async () => {
  const { update_user: update } = toolsFor("u-master");

  await run(update, { id: "u-junior", jobs: ["designer", "marketing"] });

  assert.deepEqual(calls[0].update, { jobs: ["designer", "marketing"] });
});

test("an edit asks about the change, naming the fields", () => {
  const { update_user: update } = toolsFor("u-master");

  const text = confirmationTextOf(
    update,
    new ToolCall("update_user", { id: "u-junior", full_name: "New Name" }),
  );

  assert.match(text, /name = New Name/);
});

// ── rank ───────────────────────────────────────────────────────────────────

test("a manager cannot delete an admin", async () => {
  const { delete_user: remove } = toolsFor("u-manager");

  const outcome = await run(remove, { id: "u-admin" });

  assert.equal(outcome.ok, false);
  assert.match(outcome.summary, /not below/i);
  assert.match(outcome.summary, /more senior/i);
  assert.deepEqual(calls, [], "the service is never reached");
});

test("a manager cannot delete another manager", async () => {
  const { delete_user: remove } = toolsFor("u-manager");

  // Equal rank is not below it. canManageRole is strict for the same reason
  // promotion is: being able to remove your own level is being able to remove
  // whoever disagrees with you.
  USERS["u-manager2"] = { ...USERS["u-manager"], id: "u-manager2", fullName: "Other Manager" };
  try {
    const outcome = await run(remove, { id: "u-manager2" });
    assert.equal(outcome.ok, false);
    assert.match(outcome.summary, /not below/i, "refused by rank, not for being missing");
    assert.deepEqual(calls, []);
  } finally {
    delete USERS["u-manager2"];
  }
});

test("a manager can delete a junior", async () => {
  const { delete_user: remove } = toolsFor("u-manager");

  const outcome = await run(remove, { id: "u-junior", full_name: "A Junior" });

  assert.equal(outcome.ok, true);
  assert.deepEqual(calls, [{ op: "deleteUser", id: "u-junior" }]);
  assert.equal(outcome.data.permanent, true);
});

test("a role nobody recognises is not treated as junior", async () => {
  const { delete_user: remove } = toolsFor("u-manager");

  const outcome = await run(remove, { id: "u-odd" });

  assert.equal(outcome.ok, false, "an unrecognised role is the last one to remove on a guess");
  assert.deepEqual(calls, []);
});

test("master outranks everybody, including a role off the chain", async () => {
  const { delete_user: remove } = toolsFor("u-master");

  assert.equal((await run(remove, { id: "u-odd" })).ok, true);
  assert.equal((await run(remove, { id: "u-admin" })).ok, true);
});

test("the rank ceiling covers demotion and locking too, not only deleting", async () => {
  const tools = toolsFor("u-manager");

  const demote = await run(tools.change_user_role, { id: "u-admin", role: "junior" });
  assert.equal(demote.ok, false, "demoting somebody senior is not an escalation, and is still refused");
  assert.match(demote.summary, /not below/i);

  const lock = await run(tools.set_user_status, { id: "u-admin", status: "blocked" });
  assert.equal(lock.ok, false, "locking somebody senior out is the same move by another name");

  assert.deepEqual(calls, []);
});

// ── yourself ───────────────────────────────────────────────────────────────

test("nobody deletes their own account through the assistant", async () => {
  const { delete_user: remove } = toolsFor("u-master");

  const outcome = await run(remove, { id: "u-master" });

  assert.equal(outcome.ok, false);
  assert.match(outcome.summary, /own account/i);
  assert.match(outcome.summary, /account settings/i);
  assert.deepEqual(calls, [], "not even for a master, who outranks the check above");
});

test("editing your own details is still allowed", async () => {
  const { update_user: update } = toolsFor("u-junior");

  const outcome = await run(update, { id: "u-junior", phone: "0100" });

  assert.equal(outcome.ok, true, "the service already permits this; the tool must not get in the way");
});

// ── saying what will happen ────────────────────────────────────────────────

test("deleting says it cannot be undone, and names the way that can", () => {
  const { delete_user: remove } = toolsFor("u-master");

  const text = confirmationTextOf(
    remove,
    new ToolCall("delete_user", { id: "u-junior", full_name: "A Junior" }),
  );

  assert.match(text, /A Junior/, "the person is named, not the id");
  assert.match(text, /cannot be undone/i);
  assert.match(text, /block/i, "the reversible alternative is offered in the question itself");
});

test("the description tells the model to offer blocking first", () => {
  const { delete_user: remove } = toolsFor("u-master");

  assert.match(remove.description, /set_user_status/);
  assert.match(remove.description, /cannot be undone/i);
});

test("locking says it is reversible, and unlocking does not warn about nothing", () => {
  const { set_user_status: status } = toolsFor("u-master");

  const blocking = confirmationTextOf(
    status,
    new ToolCall("set_user_status", { id: "u-junior", status: "blocked" }),
  );
  assert.match(blocking, /sign in/i);
  assert.match(blocking, /undoes it/i);
  assert.match(blocking, /Nothing is erased/i);

  const unblocking = confirmationTextOf(
    status,
    new ToolCall("set_user_status", { id: "u-junior", status: "active" }),
  );
  assert.match(unblocking, /back in/i);
  assert.doesNotMatch(unblocking, /erased|undoes/i, "letting somebody in needs no warning");
});

test("a role change says what the role becomes", () => {
  const { change_user_role: role } = toolsFor("u-master");

  const text = confirmationTextOf(
    role,
    new ToolCall("change_user_role", { id: "u-junior", role: "manager" }),
  );

  assert.match(text, /"manager"/);
  assert.match(text, /what they can reach/i);
});

// ── no work for nothing ────────────────────────────────────────────────────

test("setting the status it already has is refused rather than written", async () => {
  const { set_user_status: status } = toolsFor("u-master");

  const outcome = await run(status, { id: "u-junior", status: "active" });

  assert.equal(outcome.ok, false);
  assert.match(outcome.summary, /already active/i);
  assert.deepEqual(calls, []);
});

test("promoting somebody to the role they hold is refused rather than written", async () => {
  const { change_user_role: role } = toolsFor("u-master");

  const outcome = await run(role, { id: "u-manager", role: "manager" });

  assert.equal(outcome.ok, false);
  assert.match(outcome.summary, /already manager/i);
  assert.deepEqual(calls, []);
});

test("a user who is not there is said to be not there, by every write", async () => {
  const tools = toolsFor("u-master");

  for (const name of ["update_user", "change_user_role", "set_user_status", "delete_user"]) {
    const outcome = await run(tools[name], {
      id: "u-nobody",
      role: "junior",
      status: "blocked",
      phone: "0100",
    });
    assert.equal(outcome.ok, false, name);
    assert.match(outcome.summary, /No user with that id/i, name);
  }
  assert.deepEqual(calls, []);
});
