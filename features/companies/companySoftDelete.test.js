const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * Deleting a company retires it; it does not remove the row.
 *
 * Departments, projects and the grants inside users all point at a company by
 * id, so removing the row would leave every one of them pointing at nothing.
 * Three things hold that together and each of them is easy to break by
 * accident, so each has a test here:
 *
 *   - a retired company leaves the listing, and the total with it;
 *   - a company written before the flag existed stays in the listing;
 *   - setting the flag needs delete, not merely update.
 */

const COMPANY = "6a81bbf2067c36176e40aa1c";
const LEGACY = "6a834bff067c36176e40aa2d";
const RETIRED = "6a834bff067c36176e40aa3e";

const OWNER = "6a4efa79067c36176e40aa1c";
const EDITOR = "6a4efa79067c36176e40aa2b";
const REMOVER = "6a4efa79067c36176e40aa3c";

const store = { companies: [], users: [] };
const updates = [];

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

/// The slice of the query language these filters are built from, written out
/// rather than stubbed: the filters are the behaviour under test, and a stub
/// that ignored the query would pass whatever we wrote.
const matches = (doc, filter) => {
  if (!filter || typeof filter !== "object") return true;

  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$and") return expected.every((part) => matches(doc, part));
    if (key === "$or") return expected.some((part) => matches(doc, part));

    const actual = key === "_id" ? String(doc._id) : doc[key];

    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      return Object.entries(expected).every(([operator, operand]) => {
        switch (operator) {
          case "$in":
            return (operand || []).map(String).includes(String(actual));
          // Deliberately compares the raw value: `undefined` is not `true`,
          // which is the whole reason the filter reads `$ne` and not `false`.
          case "$ne":
            return actual !== operand;
          case "$regex":
            return new RegExp(operand, "i").test(String(actual ?? ""));
          case "$options":
            return true;
          default:
            throw new Error(`unsupported operator ${operator}`);
        }
      });
    }

    return String(actual) === String(expected);
  });
};

const companiesMatching = (filter) =>
  store.companies.filter((company) => matches(company, filter));

const chainable = (rows) => {
  const chain = {
    skip: () => chain,
    limit: () => chain,
    sort: async () => rows,
    select: () => chain,
    then: (resolve) => resolve(rows),
  };
  return chain;
};

define("./companyModel", {
  async findById(id) {
    return (
      store.companies.find((company) => String(company._id) === String(id)) ||
      null
    );
  },
  find(filter) {
    return chainable(companiesMatching(filter));
  },
  async countDocuments(filter) {
    return companiesMatching(filter).length;
  },
  async findByIdAndUpdate(id, update) {
    updates.push({ id: String(id), update });
    const existing = store.companies.find(
      (company) => String(company._id) === String(id),
    );
    Object.assign(existing, update);
    return existing;
  },
});

// `.select()` is called on what findById returns, before it is awaited, so
// this one cannot be async.
define("../users/userModel", {
  findById(id) {
    const found =
      store.users.find((user) => String(user._id) === String(id)) || null;
    return { select: async () => found };
  },
});

const companyService = require("./companyService");
const engine = require("../../core/access/permissionEngine");

const grant = (actions) => ({
  resourceType: "company",
  resourceId: COMPANY,
  resourceName: "Company",
  actions,
});

const actorWith = (id, actions) =>
  new engine.Actor({ id, role: "junior", permissions: [grant(actions)] });

const withEnforcement = (t, on) => {
  const before = process.env.ACCESS_ENFORCE;
  process.env.ACCESS_ENFORCE = on ? "true" : "false";
  t.after(() => {
    if (before === undefined) delete process.env.ACCESS_ENFORCE;
    else process.env.ACCESS_ENFORCE = before;
  });
};

const seed = () => {
  updates.length = 0;
  store.companies = [
    { _id: COMPANY, id: COMPANY, title: "Acme", index: 0, createdBy: OWNER, isDeleted: false },
    // No isDeleted at all: every company that already exists was written
    // before the field did.
    { _id: LEGACY, id: LEGACY, title: "Legacy", index: 1, createdBy: OWNER },
    { _id: RETIRED, id: RETIRED, title: "Gone", index: 2, createdBy: OWNER, isDeleted: true },
  ];
  store.users = [];
};

test.beforeEach(seed);

test("the listing leaves out a retired company", async () => {
  const result = await companyService.getCompanies({ limit: 10 }, OWNER, {
    isMaster: true,
    permissions: [],
  });

  const titles = result.companies.map((c) => c.title);
  assert.deepEqual(titles.sort(), ["Acme", "Legacy"]);
  assert.ok(!titles.includes("Gone"));
});

test("the total counts what the listing shows", async () => {
  const result = await companyService.getCompanies({ limit: 10 }, OWNER, {
    isMaster: true,
    permissions: [],
  });

  // A total that still counted the retired company would offer a page that
  // comes back short.
  assert.equal(result.pagination.total, result.companies.length);
  assert.equal(result.pagination.total, 2);
});

test("a company written before the flag existed stays listed", async () => {
  const result = await companyService.getCompanies({ limit: 10 }, OWNER, {
    isMaster: true,
    permissions: [],
  });

  // The trap this pins: `isDeleted: false` would match none of the companies
  // that already exist, so the whole list would come back empty.
  assert.ok(result.companies.some((c) => c.title === "Legacy"));
});

test("the flag reaches the client", async () => {
  const company = await companyService.getCompanyById(COMPANY, OWNER, {
    isMaster: true,
    permissions: [],
  });

  // The response is a whitelist, so a field that is stored but not named
  // there never arrives.
  assert.equal(company.isDeleted, false);
});

test("retiring a company needs delete, not update", async (t) => {
  withEnforcement(t, true);

  await assert.rejects(
    () =>
      companyService.updateCompany(
        COMPANY,
        { isDeleted: true },
        EDITOR,
        actorWith(EDITOR, ["view", "update"]),
      ),
    /delete access/i,
    "somebody who may rename a company should not be able to retire it",
  );
  assert.equal(updates.length, 0, "nothing should have been written");
});

test("somebody who may delete can retire a company", async (t) => {
  withEnforcement(t, true);

  const company = await companyService.updateCompany(
    COMPANY,
    { isDeleted: true },
    REMOVER,
    actorWith(REMOVER, ["view", "update", "delete"]),
  );

  assert.equal(company.isDeleted, true);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.isDeleted, true);
});

test("an ordinary edit still only needs update", async (t) => {
  withEnforcement(t, true);

  const company = await companyService.updateCompany(
    COMPANY,
    { title: "Acme Ltd" },
    EDITOR,
    actorWith(EDITOR, ["view", "update"]),
  );

  assert.equal(company.title, "Acme Ltd");
});

test("a logo sent with an edit is saved", async (t) => {
  withEnforcement(t, true);

  const logo = { url: "https://example.test/logo.png", name: "logo.png" };
  const company = await companyService.updateCompany(
    COMPANY,
    { logo },
    EDITOR,
    actorWith(EDITOR, ["view", "update"]),
  );

  assert.deepEqual(company.logo, logo);
});
