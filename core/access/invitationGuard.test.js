const test = require("node:test");
const assert = require("node:assert/strict");

const {
  sanitizeInvitationWrite,
  assertMayInviteInto,
  assertMayTouchInvitation,
} = require("./invitationGuard");
const { Actor } = require("./permissionEngine");

/**
 * Who may hand out which role.
 *
 * An invitation is a user write with a delay on it: `authService.registerUser`
 * copies its role and permissions straight onto the account created from it.
 * Nothing checked that — the routes wanted a token and no more — so any
 * authenticated user could write themselves a `master` invitation, register a
 * second account with the code, and come back as a master.
 *
 * The ceiling on changing a role now applies to handing one out, which is the
 * same thing with a delay.
 */

const actorWith = (role, permissions = []) =>
  new Actor({ id: `u-${role}`, role, permissions });

const master = actorWith("master");
const admin = actorWith("admin");
const manager = actorWith("manager");
const junior = actorWith("junior");

const refuses = (fn, pattern) => {
  assert.throws(fn, (error) => {
    assert.equal(error.statusCode, 403, `expected 403, got ${error.statusCode}`);
    assert.match(error.message, pattern);
    return true;
  });
};

// ---------------------------------------------------------------------------
// The hole this closed
// ---------------------------------------------------------------------------

test("nobody mints a master but a master", () => {
  refuses(
    () => sanitizeInvitationWrite(admin, { role: "master", companyId: "c1" }),
    /may not assign the role "master"/,
  );
  refuses(
    () => sanitizeInvitationWrite(junior, { role: "master", companyId: "c1" }),
    /may not assign the role "master"/,
  );

  assert.doesNotThrow(() =>
    sanitizeInvitationWrite(master, { role: "master", companyId: "c1" }),
  );
});

test("an invitation cannot name your own level either", () => {
  // Being able to invite somebody equal to you is being able to invite
  // whoever disagrees with you — the same reasoning as promotion.
  refuses(
    () => sanitizeInvitationWrite(manager, { role: "manager", companyId: "c1" }),
    /may not assign the role "manager"/,
  );
});

test("a role below your own is fine", () => {
  const checked = sanitizeInvitationWrite(manager, {
    role: "junior",
    companyId: "c1",
  });
  assert.equal(checked.role, "junior");
  assert.equal(checked.companyId, "c1", "the rest of the invitation is untouched");
});

test("an invitation cannot carry access its author does not hold", () => {
  // Otherwise the permissions list is the side door the role ceiling closed.
  refuses(
    () =>
      sanitizeInvitationWrite(manager, {
        role: "junior",
        permissions: [
          { resourceType: "company", resourceId: "*", actions: ["fullAccess"] },
        ],
      }),
    /only grant access that you hold yourself/,
  );
});

test("access the author does hold goes through", () => {
  const scoped = actorWith("manager", [
    { resourceType: "company", resourceId: "c1", actions: ["view", "update"] },
  ]);
  assert.doesNotThrow(() =>
    sanitizeInvitationWrite(scoped, {
      role: "junior",
      permissions: [
        { resourceType: "company", resourceId: "c1", actions: ["view"] },
      ],
    }),
  );
});

test("the empty permissions object the schema defaults to is not a grant", () => {
  // The model defaults `permissions` to `{}` and the clients send a list. An
  // empty object is "no access", and reading it as an attempted grant would
  // refuse every invitation that left the field alone.
  assert.doesNotThrow(() =>
    sanitizeInvitationWrite(manager, { role: "junior", permissions: {} }),
  );
});

test("fields that are not authority are passed straight through", () => {
  const payload = {
    role: "junior",
    companyId: "c1",
    type: "personal",
    employeeType: "freelancer",
    jobs: ["designer"],
    expiredAt: new Date("2027-01-01"),
  };
  const checked = sanitizeInvitationWrite(manager, payload);
  assert.equal(checked.employeeType, "freelancer");
  assert.deepEqual(checked.jobs, ["designer"]);
  assert.equal(checked.type, "personal");
});

test("an unauthenticated caller writes nothing", () => {
  assert.throws(
    () => sanitizeInvitationWrite(new Actor({}), { role: "junior" }),
    (error) => error.statusCode === 401,
  );
});

// ---------------------------------------------------------------------------
// Renewing: the gap between "what it is written with" and "what it is"
// ---------------------------------------------------------------------------

test("renewing sends no role, so the stored one is what is checked", () => {
  // A renewal is `{ expiredAt }` and grants nothing, so every role check in
  // the world passes it. Without a check on the invitation as it stands, a
  // junior could keep a master invitation alive indefinitely.
  refuses(
    () => assertMayTouchInvitation(junior, { role: "master" }, "change"),
    /may not change an invitation for the role "master"/,
  );
  refuses(
    () => assertMayTouchInvitation(manager, { role: "admin" }, "revoke"),
    /may not revoke an invitation for the role "admin"/,
  );
});

test("an invitation below your own level is yours to renew or revoke", () => {
  assert.doesNotThrow(() => assertMayTouchInvitation(manager, { role: "junior" }));
  assert.doesNotThrow(() => assertMayTouchInvitation(admin, { role: "manager" }));
});

test("a master may touch any of them", () => {
  assert.doesNotThrow(() => assertMayTouchInvitation(master, { role: "master" }));
});

test("an invitation whose role nobody can rank is a master's alone", () => {
  // `trainer` is on the user model's enum and not on ROLE_CHAIN. Refusing is
  // the safe direction: a refusal is visible, and treating an unrankable role
  // as a junior is not.
  refuses(
    () => assertMayTouchInvitation(admin, { role: "trainer" }),
    /not below your own/,
  );
  assert.doesNotThrow(() => assertMayTouchInvitation(master, { role: "trainer" }));
});

test("re-sending the role an invitation already has is not granting it", () => {
  // Otherwise nobody could edit an invitation they were not senior enough to
  // have written — including the person who wrote it.
  assert.doesNotThrow(() =>
    sanitizeInvitationWrite(
      manager,
      { role: "junior", expiredAt: new Date() },
      { current: { role: "junior", permissions: [] } },
    ),
  );
});

// ---------------------------------------------------------------------------
// Which company
// ---------------------------------------------------------------------------

test("the company check follows the scope switch, and the ceiling does not", () => {
  // Scope is about which company you may touch and is staged on with
  // ACCESS_ENFORCE; the ceiling is about whether you may mint a master, and
  // was never meant to be optional. With enforcement off the app's own
  // invitation form has to keep working.
  const before = process.env.ACCESS_ENFORCE;
  try {
    process.env.ACCESS_ENFORCE = "false";
    assert.doesNotThrow(() => assertMayInviteInto(junior, "c1"));

    process.env.ACCESS_ENFORCE = "true";
    refuses(
      () => assertMayInviteInto(junior, "c1"),
      /may not invite anybody into a company you cannot see/,
    );

    const scoped = actorWith("manager", [
      { resourceType: "company", resourceId: "c1", actions: ["view"] },
    ]);
    assert.doesNotThrow(() => assertMayInviteInto(scoped, "c1"));
    refuses(() => assertMayInviteInto(scoped, "c2"), /cannot see/);

    assert.doesNotThrow(() => assertMayInviteInto(master, "anything"));
  } finally {
    if (before === undefined) delete process.env.ACCESS_ENFORCE;
    else process.env.ACCESS_ENFORCE = before;
  }
});
