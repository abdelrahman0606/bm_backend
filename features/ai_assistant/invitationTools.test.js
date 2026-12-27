const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Inviting somebody through the assistant.
 *
 * The code and the link are the answer, so both are checked. The role ceiling
 * is checked here too, through the tool rather than the guard: a ceiling that
 * holds in `core/access/invitationGuard.js` and is never reached from the
 * assistant protects nothing.
 */

// Required up here, not inside the stub below: the stub runs before the
// module under test is loaded, and a require inside it would be a second
// lookup on every call.
const { sanitizeInvitationWrite } = require("../../core/access/invitationGuard");

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

const COMPANIES = {
  c1: { id: "c1", title: "Business Achievement Kingdom" },
  c2: { id: "c2", title: "Really Booking" },
  c3: { id: "c3", title: "Kingdom Touch" },
};

define("../companies/companyService", {
  getCompanyById: async (id) => {
    const company = COMPANIES[id];
    if (!company) {
      const error = new Error("Company not found");
      error.statusCode = 404;
      throw error;
    }
    return company;
  },
  getCompanies: async ({ search }) => {
    const term = String(search || "").toLowerCase();
    const rows = Object.values(COMPANIES).filter((c) =>
      c.title.toLowerCase().includes(term),
    );
    return { companies: rows, pagination: { total: rows.length } };
  },
});

/** What the fake service was asked to do, so a test can look. */
const seen = { created: [], updated: [] };
let store = [];

define("../invitations/invitationService", {
  createInvitation: async (data, actor) => {
    // The real service applies the guard; this one records the actor so the
    // test can prove it was handed down, and applies the guard too, so the
    // ceiling is exercised through the tool.
    const checked = actor ? sanitizeInvitationWrite(actor, data) : data;
    const invitation = {
      id: `inv-${seen.created.length + 1}`,
      regiCode: "FA40C92D",
      registrationLink: "https://bm.com/register?code=FA40C92D",
      status: "pending",
      ...checked,
    };
    seen.created.push({ data: checked, actor });
    store.push(invitation);
    return invitation;
  },
  getInvitations: async ({ search, status }) => {
    let rows = store;
    if (search) {
      rows = rows.filter((r) => r.regiCode === String(search).toUpperCase());
    }
    if (status) rows = rows.filter((r) => r.status === status);
    return { invitations: rows, pagination: { total: rows.length } };
  },
  updateInvitation: async (id, data, actor) => {
    seen.updated.push({ id, data, actor });
    const row = store.find((r) => String(r.id) === String(id));
    Object.assign(row, data);
    return row;
  },
});

const { buildInvitationTools } = require("./tools/invitationTools");
const { Actor } = require("../../core/access/permissionEngine");
const { ToolCall } = require("../../core/ai_agent/agentTool");

const actorWith = (role) => new Actor({ id: `u-${role}`, role, permissions: [] });

const toolFor = (actor, name) =>
  buildInvitationTools({ userId: "u1", actor }).find((t) => t.name === name);

const run = (actor, name, args) => toolFor(actor, name).handler(new ToolCall(name, args));

test.beforeEach(() => {
  seen.created = [];
  seen.updated = [];
  store = [];
});

// ---------------------------------------------------------------------------
// The code and the link
// ---------------------------------------------------------------------------

test("an invitation comes back with both the code and the link", async () => {
  const outcome = await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Business Achievement",
    jobs: ["designer"],
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.data.created, true);
  assert.equal(outcome.data.invitation.code, "FA40C92D");
  assert.equal(
    outcome.data.invitation.link,
    "https://bm.com/register?code=FA40C92D",
  );
  // Both, deliberately: a link does not always survive being forwarded, and
  // a code can be read down a phone.
  assert.match(outcome.data.hint, /both the link and the code/);
});

test("the company is found by name, in one call", async () => {
  // Not two. Making the model look the company up first would answer one
  // request with two questions put to a model across the network.
  const outcome = await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Really Booking",
  });
  assert.equal(outcome.data.company.title, "Really Booking");
  assert.equal(seen.created[0].data.companyId, "c2");
});

test("a name that matches several companies is a question, not a guess", async () => {
  // "Kingdom" matches two. Inviting somebody into the wrong company is the
  // cost of guessing.
  const outcome = await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Kingdom",
  });
  assert.equal(outcome.data.created, false);
  assert.match(outcome.data.hint, /which company they mean/);
  assert.equal(seen.created.length, 0, "nothing was created");
});

test("no company at all is refused, with what to send", async () => {
  const outcome = await run(actorWith("admin"), "create_invitation", {
    role: "junior",
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /needs a company/);
});

// ---------------------------------------------------------------------------
// What may be handed out
// ---------------------------------------------------------------------------

test("the assistant cannot invite somebody above the signed-in user", async () => {
  await assert.rejects(
    () =>
      run(actorWith("manager"), "create_invitation", {
        role: "admin",
        company: "Really Booking",
      }),
    (error) => {
      assert.equal(error.statusCode, 403);
      assert.match(error.message, /may not assign the role "admin"/);
      return true;
    },
  );
  assert.equal(store.length, 0, "and nothing was written");
});

test("nor at the signed-in user's own level", async () => {
  await assert.rejects(
    () =>
      run(actorWith("manager"), "create_invitation", {
        role: "manager",
        company: "Really Booking",
      }),
    (error) => error.statusCode === 403,
  );
});

test("the actor reaches the service, which is what enforces that", async () => {
  await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Really Booking",
  });
  assert.equal(seen.created[0].actor.role, "admin");
});

test("a role that is not a role is refused before anything is written", async () => {
  const outcome = await run(actorWith("admin"), "create_invitation", {
    role: "chief wizard",
    company: "Really Booking",
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /is not a role/);
  assert.equal(store.length, 0);
});

test("so is a job nobody has", async () => {
  const outcome = await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Really Booking",
    jobs: ["designer", "wizard"],
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /Not a job: wizard/);
});

// ---------------------------------------------------------------------------
// How long it lasts
// ---------------------------------------------------------------------------

test("an invitation lasts a week unless somebody says otherwise", async () => {
  await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Really Booking",
  });
  const days = Math.round(
    (new Date(seen.created[0].data.expiredAt) - new Date()) / 86400000,
  );
  assert.equal(days, 7);
});

test("and never longer than the maximum, however it is asked for", async () => {
  // A code that works for a year is a code somebody finds in a chat a year
  // later and uses.
  const outcome = await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Really Booking",
    days: 3650,
  });
  const days = Math.round(
    (new Date(seen.created[0].data.expiredAt) - new Date()) / 86400000,
  );
  assert.equal(days, 90);
  assert.match(outcome.data.note, /90-day maximum/);
});

// ---------------------------------------------------------------------------
// The confirmation somebody reads
// ---------------------------------------------------------------------------

test("the confirmation says the role, and what the code can do", async () => {
  const tool = toolFor(actorWith("admin"), "create_invitation");
  const sentence = tool.confirmation(
    new ToolCall("create_invitation", {
      role: "junior",
      company: "Really Booking",
      jobs: ["designer"],
    }),
  );
  assert.match(sentence, /Really Booking/);
  assert.match(sentence, /junior/);
  assert.match(sentence, /designer/);
  // The part somebody needs to understand before they say yes.
  assert.match(sentence, /Anybody holding the code can register/);
});

test("creating an invitation always asks", async () => {
  // It hands out a role and a link that works for whoever holds it. That is
  // other people acting on it, which is the line between low risk and high.
  const tool = toolFor(actorWith("admin"), "create_invitation");
  assert.equal(tool.risk, "high");
});

// ---------------------------------------------------------------------------
// Renewing and revoking
// ---------------------------------------------------------------------------

test("a code can be renewed without changing", async () => {
  await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Really Booking",
  });
  const outcome = await run(actorWith("admin"), "renew_invitation", {
    code: "fa40c92d",
    days: 14,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.data.invitation.code, "FA40C92D", "the code is the same");
  assert.equal(seen.updated[0].data.status, "pending");
});

test("revoking marks it revoked and deletes nothing", async () => {
  // The assistant has no business destroying the record of who invited whom,
  // and the status is what stops a code working, so revoking does the job.
  await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Really Booking",
  });
  const outcome = await run(actorWith("admin"), "revoke_invitation", {
    code: "FA40C92D",
  });
  assert.equal(outcome.data.revoked, true);
  assert.equal(seen.updated[0].data.status, "revoked");
  assert.equal(store.length, 1, "the row is still there");
});

test("an invitation somebody already registered with is not revoked", async () => {
  // The row is what links that account to its company. Revoking it would cut
  // them off from the company they joined.
  await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Really Booking",
  });
  store[0].status = "accepted";

  const outcome = await run(actorWith("admin"), "revoke_invitation", {
    code: "FA40C92D",
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /already been used/);
  assert.match(outcome.error, /Block or remove the account instead/);
});

test("a code nobody has is said plainly", async () => {
  const outcome = await run(actorWith("admin"), "revoke_invitation", {
    code: "NOTACODE",
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /No invitation has the code "NOTACODE"/);
});

test("the list says whether each one has run out", async () => {
  // "Has it expired" is the question somebody actually has about an
  // invitation, and a date is work to compare.
  await run(actorWith("admin"), "create_invitation", {
    role: "junior",
    company: "Really Booking",
  });
  store[0].expiredAt = new Date("2020-01-01");

  const outcome = await run(actorWith("admin"), "list_invitations", {});
  assert.equal(outcome.data.invitations[0].has_expired, true);
  assert.equal(outcome.data.invitations[0].link, "https://bm.com/register?code=FA40C92D");
});
