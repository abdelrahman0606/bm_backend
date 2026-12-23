const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Reaching above your own rank through the user endpoints.
 *
 * Scope asks whether an actor may write to members. It never asks *who the
 * member is*. So a grant meant for managing a team was also a way to remove,
 * demote or lock out the people above you — escalation by subtraction, which
 * the escalation checks in `sanitizeUserWrite` cannot see because nothing is
 * being granted.
 *
 * There were four doors into it and they are all tested here, because closing
 * three of them is worth nothing:
 *
 *   1. `DELETE /users/:id`        → deleteUser
 *   2. `PATCH  /users/:id/role`   → updateUserRole, which checked the role
 *                                   being handed out and not the member
 *   3. `PATCH  /users/:id/status` → updateUserStatus, which took no actor at
 *                                   all: no scope, no rank
 *   4. `PUT    /users/:id`        → updateUser, which accepts a whole user
 *                                   object with `status` in it
 *
 * The model is replaced rather than a database being started: what is under
 * test is which calls are refused, and for a refusal the write must never be
 * reached at all — which is easier to assert when reaching it would be
 * visible.
 */

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const PEOPLE = {
  "u-master": { _id: "u-master", id: "u-master", fullName: "Owner", role: "master", status: "active" },
  "u-admin": { _id: "u-admin", id: "u-admin", fullName: "Admin", role: "admin", status: "active" },
  "u-manager": { _id: "u-manager", id: "u-manager", fullName: "Manager", role: "manager", status: "active" },
  "u-manager-2": { _id: "u-manager-2", id: "u-manager-2", fullName: "Other Manager", role: "manager", status: "active" },
  "u-junior": { _id: "u-junior", id: "u-junior", fullName: "Junior", role: "junior", status: "active" },
  // In the user model's enum and not on the engine's ROLE_CHAIN.
  "u-trainer": { _id: "u-trainer", id: "u-trainer", fullName: "Trainer", role: "trainer", status: "active" },
};

/** Every write the stubbed model was asked to perform. */
let writes = [];

const found = (id) => {
  const person = PEOPLE[id];
  if (!person) return null;
  // Mongoose hands back a document; only the fields read here matter.
  return { ...person, select() { return this; } };
};

const selectable = (value) => ({
  select: () => value,
  then: (resolve) => resolve(value),
});

define("./userModel", {
  findById: (id) => selectable(found(id)),
  findByIdAndUpdate: async (id, update) => {
    writes.push({ op: "update", id, update });
    return found(id) && { ...PEOPLE[id], ...update };
  },
  findByIdAndDelete: async (id) => {
    writes.push({ op: "delete", id });
    return found(id);
  },
});

const userService = require("./userService");
const { Actor } = require("../../core/access/permissionEngine");

const actorFor = (id) => new Actor({ id, role: PEOPLE[id].role, permissions: [] });

/** The grant that used to be enough to reach anybody. */
const withGrant = (id) =>
  new Actor({
    id,
    role: PEOPLE[id].role,
    permissions: [
      {
        resourceType: "member",
        resourceId: "*",
        resourceName: "",
        actions: ["view", "update", "delete"],
      },
    ],
  });

const refused = async (promise, pattern) => {
  await assert.rejects(promise, (error) => {
    assert.equal(error.statusCode, 403, `expected 403, got ${error.statusCode}: ${error.message}`);
    assert.match(error.message, pattern);
    return true;
  });
};

test.beforeEach(() => {
  writes = [];
});

// ── 1. delete ──────────────────────────────────────────────────────────────

test("a manager with the grant cannot delete an admin", async () => {
  await refused(
    userService.deleteUser("u-admin", withGrant("u-manager")),
    /not below your own/i,
  );
  assert.deepEqual(writes, [], "nothing is removed");
});

test("equal rank is not below it", async () => {
  await refused(
    userService.deleteUser("u-manager-2", withGrant("u-manager")),
    /not below your own/i,
  );
  assert.deepEqual(writes, []);
});

test("a manager can still delete a junior", async () => {
  const removed = await userService.deleteUser("u-junior", withGrant("u-manager"));
  assert.equal(removed.role, "junior");
  assert.deepEqual(writes, [{ op: "delete", id: "u-junior" }]);
});

test("master deletes anybody, including a role off the chain", async () => {
  await userService.deleteUser("u-admin", actorFor("u-master"));
  await userService.deleteUser("u-trainer", actorFor("u-master"));
  assert.deepEqual(writes.map((w) => w.id), ["u-admin", "u-trainer"]);
});

test("a role the engine cannot rank is refused rather than guessed at", async () => {
  // `trainer` is in the user model's enum and not on ROLE_CHAIN, so nobody
  // but a master can act on one. A visible refusal, rather than an invisible
  // "treat the unknown as junior".
  await refused(
    userService.deleteUser("u-trainer", withGrant("u-admin")),
    /"trainer"/,
  );
  assert.deepEqual(writes, []);
});

test("somebody who is not there is a 404, and no write is attempted", async () => {
  await assert.rejects(
    userService.deleteUser("u-nobody", withGrant("u-master")),
    (error) => error.statusCode === 404,
  );
  assert.deepEqual(writes, []);
});

test("deleting your own account is not reaching above yourself", async () => {
  await userService.deleteUser("u-manager", actorFor("u-manager"));
  assert.deepEqual(writes, [{ op: "delete", id: "u-manager" }]);
});

// ── 2. role ────────────────────────────────────────────────────────────────

test("a manager cannot demote an admin, even to a role they may assign", async () => {
  // This is the case canAssignRole waves through: "junior" is a role any
  // manager may hand out, so the only thing that refuses this is rank.
  await refused(
    userService.updateUserRole("u-admin", "junior", withGrant("u-manager")),
    /not below your own/i,
  );
  assert.deepEqual(writes, []);
});

test("a manager cannot promote an admin either", async () => {
  await refused(
    userService.updateUserRole("u-admin", "manager", withGrant("u-manager")),
    /not below your own/i,
  );
  assert.deepEqual(writes, []);
});

test("a manager can still promote a junior", async () => {
  await userService.updateUserRole("u-junior", "senior", withGrant("u-manager"));
  assert.deepEqual(writes, [{ op: "update", id: "u-junior", update: { role: "senior" } }]);
});

test("the role being assigned is still checked, on a member below you", async () => {
  // Both checks, not one: the member is below the actor, and the role is not
  // one the actor may hand out.
  await refused(
    userService.updateUserRole("u-junior", "admin", withGrant("u-manager")),
    /may not assign the role/i,
  );
  assert.deepEqual(writes, []);
});

// ── 3. status ──────────────────────────────────────────────────────────────

test("a junior with the grant cannot block a master", async () => {
  await refused(
    userService.updateUserStatus("u-master", "blocked", withGrant("u-junior")),
    /not below your own/i,
  );
  assert.deepEqual(writes, [], "this was the widest door: no scope and no rank");
});

test("a manager can block a junior", async () => {
  await userService.updateUserStatus("u-junior", "blocked", withGrant("u-manager"));
  assert.deepEqual(writes, [{ op: "update", id: "u-junior", update: { status: "blocked" } }]);
});

test("an internal caller with no actor still works", async () => {
  // The parameter is optional for the same reason it is optional elsewhere in
  // this service, and a route that forgets to pass it is a route-level bug
  // rather than a reason to break every internal caller.
  await userService.updateUserStatus("u-master", "inactive");
  assert.deepEqual(writes, [{ op: "update", id: "u-master", update: { status: "inactive" } }]);
});

// ── 4. the generic update, which carries `status` ─────────────────────────

test("the plain update cannot be used to lock somebody senior out", async () => {
  await refused(
    userService.updateUser("u-admin", { status: "blocked" }, withGrant("u-manager")),
    /account status/i,
  );
  assert.deepEqual(writes, [], "the fourth door, and the one called 'update'");
});

test("a profile edit on somebody senior is still allowed", async () => {
  // Rank guards removal and lock-out, not ordinary work. Refusing this would
  // stop a manager correcting an admin's phone number, which is not an
  // escalation by any reading.
  await userService.updateUser("u-admin", { phone: "0100" }, withGrant("u-manager"));
  assert.deepEqual(writes, [{ op: "update", id: "u-admin", update: { phone: "0100" } }]);
});

test("re-sending the status somebody already has is not a change", async () => {
  // Every edit from the app sends the whole user object back. If that counted
  // as a lock-out, no manager could edit anybody senior at all.
  await userService.updateUser("u-admin", { status: "active", phone: "0100" }, withGrant("u-manager"));
  assert.deepEqual(writes, [
    { op: "update", id: "u-admin", update: { status: "active", phone: "0100" } },
  ]);
});

test("locking yourself out is not reaching above yourself", async () => {
  await userService.updateUser("u-manager", { status: "inactive" }, actorFor("u-manager"));
  assert.deepEqual(writes, [{ op: "update", id: "u-manager", update: { status: "inactive" } }]);
});
