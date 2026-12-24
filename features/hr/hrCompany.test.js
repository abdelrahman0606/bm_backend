const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Which company an HR request is about.
 *
 * Every handler here resolved it from the bearer token alone, which means the
 * **first** of the caller's companies. For somebody in one company that is the
 * right answer by accident. For somebody in two it meant opening company B's
 * HR in the app and being shown company A's roster — and then a document filed
 * from that screen was refused, "that user is not a member of this company",
 * for a person the screen had just listed.
 *
 * Reading the company the caller names is not a way around anything, which is
 * the reason the old comment above `_company` gave for refusing to read it:
 * `resolveCompanyForUser` answers a company the caller does not belong to with
 * a 403 rather than with their own. That is the check every other feature in
 * the API relies on, and the tests below pin both halves of it — the claim
 * being honoured, and the claim being refused.
 */

const define = (id, exports) => {
  const resolved = require.resolve(id);
  const fake = new Module(resolved, null);
  fake.exports = exports;
  fake.loaded = true;
  require.cache[resolved] = fake;
};

/** What the resolver was asked for, and what it is told to answer. */
let asked = [];
let belongsTo = ["company-a", "company-b"];

define("../../core/access/companyResolver", {
  resolveCompanyForUser: async (userId, claimed) => {
    asked.push({ userId, claimed });
    if (claimed === null || claimed === undefined) {
      // The real one: with nothing claimed, the first company they are in.
      return belongsTo[0];
    }
    if (!belongsTo.includes(claimed)) {
      const error = new Error("You do not belong to that company");
      error.statusCode = 403;
      throw error;
    }
    return claimed;
  },
});

/** The company each service was actually handed. */
let filedUnder = [];

define("./services/documentService", {
  listDocuments: async (companyId) => {
    filedUnder.push(companyId);
    return { documents: [], total: 0, limit: 25, skip: 0 };
  },
  createDocument: async (companyId) => {
    filedUnder.push(companyId);
    return { id: "d1" };
  },
});

define("./services/rosterService", {
  // The roster takes its filters as one object, the company among them.
  listEmployees: async (filters) => {
    filedUnder.push(filters.companyId);
    return { employees: [], total: 0, limit: 25, skip: 0 };
  },
});

const controller = require("./hrController");

const fakeRes = () => {
  const res = {};
  res.status = (code) => {
    res.code = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

/** Runs a handler the way the router does, capturing what `next` is given. */
const run = async (handler, req) => {
  asked = [];
  filedUnder = [];
  const res = fakeRes();
  let passedOn = null;
  await handler({ userId: "u1", query: {}, body: {}, params: {}, ...req }, res, (error) => {
    passedOn = error;
  });
  return { res, passedOn, asked, filedUnder };
};

test("the company the caller names", async (t) => {
  await t.test("a query parameter is honoured", async () => {
    const { filedUnder, asked } = await run(controller.listDocuments, {
      query: { companyId: "company-b" },
    });

    assert.equal(asked[0].claimed, "company-b");
    // The point of the whole change: the service is handed the company the
    // screen is on, not the first one in the caller's list.
    assert.deepEqual(filedUnder, ["company-b"]);
  });

  await t.test("a body carries it too, for a write", async () => {
    // A create sends a body; the client puts the company in the query for
    // every verb, but a caller that puts it in the body is not wrong and
    // used to be ignored.
    const { filedUnder } = await run(controller.createDocument, {
      body: { companyId: "company-b", userId: "e1", title: "Passport" },
    });

    assert.deepEqual(filedUnder, ["company-b"]);
  });

  await t.test("the query wins over the body", async () => {
    const { asked } = await run(controller.createDocument, {
      query: { companyId: "company-b" },
      body: { companyId: "company-a" },
    });

    assert.equal(asked[0].claimed, "company-b");
  });

  await t.test("naming none falls back to the token", async () => {
    // The old behaviour, kept: a client that sends nothing still works, and
    // gets the first company the caller is in.
    const { asked, filedUnder } = await run(controller.listEmployees, {});

    assert.equal(asked[0].claimed, null);
    assert.deepEqual(filedUnder, ["company-a"]);
  });

  await t.test("an empty one is treated as none, not as a company", async () => {
    const { asked, filedUnder } = await run(controller.listEmployees, {
      query: { companyId: "   " },
    });

    assert.equal(asked[0].claimed, null);
    // And the blank does not come back in through the query. The roster hands
    // its filters to the service as one object built from `req.query`, so the
    // resolved company has to be applied over it rather than under it.
    assert.deepEqual(filedUnder, ["company-a"]);
  });

  await t.test("somebody else's company is refused, not swapped", async () => {
    // What makes reading the claim safe. Answering with their own company
    // instead would hide the mistake and quietly show them the wrong roster —
    // which is the bug this change exists to fix, arrived at from the other
    // direction.
    const { passedOn, filedUnder } = await run(controller.listDocuments, {
      query: { companyId: "company-c" },
    });

    assert.ok(passedOn, "the refusal is passed to the error handler");
    assert.equal(passedOn.statusCode, 403);
    assert.deepEqual(filedUnder, [], "nothing was read for that company");
  });
});
