const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * The roster: the company's people, with what HR holds about them.
 *
 * **An employee is a user.** There is no employee collection, and the single
 * most important consequence is the one these tests are mostly about: a member
 * of the company with *nothing* filed about them is still on the roster, and
 * is the row HR most needs to see. A roster assembled from contracts would not
 * have them at all — which is the whole reason this starts from `User`.
 *
 * The other thing worth pinning is that it does not fan out. A page of
 * twenty-five people showing each one's contract, paperwork and leave is
 * seventy-five queries if asked a person at a time; it is four here, and these
 * tests count them.
 */

const COMPANY = "6a81bbf2067c36176e40aa1c";

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

// ── The store these fakes answer from ───────────────────────────────────────

let users = [];
let contracts = [];
let documents = [];
let balances = [];
let profiles = [];
let queries = { users: 0, contracts: 0, documents: 0, balances: 0, profiles: 0 };

/** The slice of the query language these filters use. */
const matches = (doc, filter) => {
  if (!filter) return true;

  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$and") return expected.every((part) => matches(doc, part));
    if (key === "$or") return expected.some((part) => matches(doc, part));

    const actual = key === "_id" ? String(doc._id) : doc[key];

    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      return Object.entries(expected).every(([operator, operand]) => {
        switch (operator) {
          case "$in":
            return (operand || []).map(String).includes(String(actual));
          case "$nin":
            return !(operand || []).map(String).includes(String(actual));
          case "$ne":
            return String(actual) !== String(operand);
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

/** A chainable find, as mongoose hands one back. */
const chain = (rows) => {
  const query = {
    rows,
    select: () => query,
    sort: () => query,
    skip(n) {
      query.rows = query.rows.slice(n);
      return query;
    },
    limit(n) {
      query.rows = query.rows.slice(0, n);
      return query;
    },
    populate: () => query,
    then: (resolve, reject) => Promise.resolve(query.rows).then(resolve, reject),
  };
  return query;
};

const collection = (get, counterKey) => ({
  find: (filter) => {
    queries[counterKey] += 1;
    return chain(get().filter((doc) => matches(doc, filter)));
  },
  countDocuments: async (filter) => {
    queries[counterKey] += 1;
    return get().filter((doc) => matches(doc, filter)).length;
  },
  findOne: async (filter) =>
    get().find((doc) => matches(doc, filter)) || null,
  findById: async (id) =>
    get().find((doc) => String(doc._id) === String(id)) || null,
});

define("mongoose", {
  Types: { ObjectId: { isValid: (value) => /^[a-f0-9]{24}$/i.test(String(value)) } },
  Schema: { Types: { ObjectId: "ObjectId", Decimal128: "Decimal128" } },
  model: () => ({}),
});

define("../users/userModel", collection(() => users, "users"));
define("./models/employmentContractModel", collection(() => contracts, "contracts"));
define("./models/employeeDocumentModel", collection(() => documents, "documents"));
define("../accounting/models/leaveBalanceModel", collection(() => balances, "balances"));
define(
  "../accounting/models/employeeFinancialProfileModel",
  collection(() => profiles, "profiles")
);

// Membership is the companies feature's rule and has its own tests. Here it is
// simply "these ids", so the roster's own assembly is what is under test.
let members = [];
define("../companies/companyMembers", {
  companyMembersFilter: async () => ({ _id: { $in: members } }),
});

const roster = require("./services/rosterService");

// ── Fixtures ───────────────────────────────────────────────────────────────

const user = (id, name, extra = {}) => ({
  _id: id,
  fullName: name,
  email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.com`,
  phone: "",
  photo: null,
  role: "junior",
  jobs: [],
  status: "active",
  ...extra,
});

const contract = (userId, extra = {}) => ({
  _id: `c-${userId}`,
  companyId: COMPANY,
  userId,
  kind: "permanent",
  jobTitle: "Engineer",
  status: "active",
  startDate: new Date("2025-01-01"),
  endDate: null,
  renewalNoticeDays: 60,
  ...extra,
});

const document = (userId, extra = {}) => ({
  _id: `d-${userId}-${Math.random()}`,
  companyId: COMPANY,
  userId,
  expiresAt: null,
  verifiedAt: new Date("2025-06-01"),
  ...extra,
});

const reset = () => {
  users = [];
  contracts = [];
  documents = [];
  balances = [];
  profiles = [];
  members = [];
  queries = { users: 0, contracts: 0, documents: 0, balances: 0, profiles: 0 };
};

const withPeople = (...rows) => {
  users = rows;
  members = rows.map((row) => row._id);
};

/**
 * Days from today, at UTC midnight.
 *
 * Midnight on purpose: `hrDates.today()` is midnight, and a fixture that kept
 * the current time of day sat part of a day ahead of it — enough for
 * `daysBetween` to round a 20-day gap to 21, and for "yesterday" to come out
 * as `-0`, which is not less than zero and so never read as expired.
 */
const inDays = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  date.setUTCHours(0, 0, 0, 0);
  return date;
};

// ── The roster ─────────────────────────────────────────────────────────────

test("the roster is the company's people, not its contracts", async () => {
  reset();
  withPeople(user("u1", "Sara Hassan"), user("u2", "Omar Ali"));
  // Only one of them has a contract.
  contracts = [contract("u1")];

  const { employees, total } = await roster.listEmployees({ companyId: COMPANY });

  assert.equal(total, 2);
  assert.equal(employees.length, 2);
  // The one with nothing filed is here, which is the point.
  assert.equal(employees.find((row) => row.user.id === "u2").contract, null);
});

test("somebody with nothing filed still carries empty counts, not nulls", async () => {
  reset();
  withPeople(user("u1", "New Joiner"));

  const { employees } = await roster.listEmployees({ companyId: COMPANY });
  const row = employees[0];

  assert.equal(row.contract, null);
  assert.equal(row.leave, null);
  assert.equal(row.profile, null);
  // Counts, so a client renders "0" rather than guarding every field.
  assert.deepEqual(row.documents, {
    total: 0,
    expiring: 0,
    expired: 0,
    unverified: 0,
  });
});

test("the active contract wins over a draft", async () => {
  reset();
  withPeople(user("u1", "Sara"));
  contracts = [
    contract("u1", { _id: "draft", status: "draft", jobTitle: "Draft" }),
    contract("u1", { _id: "live", status: "active", jobTitle: "Engineer" }),
  ];

  const { employees } = await roster.listEmployees({ companyId: COMPANY });

  assert.equal(employees[0].contract.id, "live");
  assert.equal(employees[0].contract.jobTitle, "Engineer");
});

test("a draft stands in when there is no active contract", async () => {
  reset();
  withPeople(user("u1", "Sara"));
  contracts = [contract("u1", { _id: "draft", status: "draft" })];

  const { employees } = await roster.listEmployees({ companyId: COMPANY });

  // Shown, so HR can see that somebody started filing and stopped.
  assert.equal(employees[0].contract.id, "draft");
  assert.equal(employees[0].contract.storedStatus, "draft");
});

test("the contract status is derived, not read from the row", async () => {
  reset();
  withPeople(user("u1", "Sara"));
  // Stored as active, ending inside its own notice period.
  contracts = [contract("u1", { endDate: inDays(20), renewalNoticeDays: 60 })];

  const { employees } = await roster.listEmployees({ companyId: COMPANY });

  assert.equal(employees[0].contract.storedStatus, "active");
  assert.equal(employees[0].contract.status, "expiring");
  assert.ok(employees[0].contract.daysRemaining <= 20);
});

test("a contract that has already ended reads as expired", async () => {
  reset();
  withPeople(user("u1", "Sara"));
  contracts = [contract("u1", { endDate: inDays(-5) })];

  const { employees } = await roster.listEmployees({ companyId: COMPANY });
  assert.equal(employees[0].contract.status, "expired");
});

test("documents are counted by what needs attention", async () => {
  reset();
  withPeople(user("u1", "Sara"));
  documents = [
    document("u1"),
    document("u1", { expiresAt: inDays(10) }),
    document("u1", { expiresAt: inDays(-1) }),
    document("u1", { verifiedAt: null }),
  ];

  const { employees } = await roster.listEmployees({ companyId: COMPANY });
  const counts = employees[0].documents;

  assert.equal(counts.total, 4);
  assert.equal(counts.expiring, 1);
  assert.equal(counts.expired, 1);
  assert.equal(counts.unverified, 1);
});

test("leave is summed across leave types", async () => {
  reset();
  withPeople(user("u1", "Sara"));
  const year = new Date().getUTCFullYear();
  balances = [
    {
      companyId: COMPANY,
      userId: "u1",
      year,
      entitledDays: "21",
      carriedOverDays: "0",
      takenDays: "5",
      pendingDays: "2",
    },
    {
      companyId: COMPANY,
      userId: "u1",
      year,
      entitledDays: "5",
      carriedOverDays: "0",
      takenDays: "0",
      pendingDays: "0",
    },
  ];

  const { employees } = await roster.listEmployees({ companyId: COMPANY });

  // 21 - 5 - 2, plus 5.
  assert.equal(employees[0].leave.remainingDays, 19);
  assert.equal(employees[0].leave.pendingDays, 2);
});

test("leave left blank where the company does not track it", async () => {
  reset();
  withPeople(user("u1", "Sara"));

  const { employees } = await roster.listEmployees({ companyId: COMPANY });
  // Null, not zero: "no leave policy" and "no days left" are different things
  // and a screen should not print 0 for the first.
  assert.equal(employees[0].leave, null);
});

test("searching matches a name, an email or a phone", async () => {
  reset();
  withPeople(
    user("u1", "Sara Hassan"),
    user("u2", "Omar Ali", { phone: "0100111" })
  );

  const byName = await roster.listEmployees({ companyId: COMPANY, search: "sara" });
  assert.equal(byName.employees.length, 1);

  const byEmail = await roster.listEmployees({ companyId: COMPANY, search: "omar.ali@" });
  assert.equal(byEmail.employees.length, 1);

  const byPhone = await roster.listEmployees({ companyId: COMPANY, search: "0100111" });
  assert.equal(byPhone.employees.length, 1);
});

test("a search term with regex characters is a search term", async () => {
  reset();
  withPeople(user("u1", "Sara (Contractor)"));

  // Unescaped this throws, and an unbalanced one would match everything.
  const result = await roster.listEmployees({
    companyId: COMPANY,
    search: "Sara (Contr",
  });
  assert.equal(result.employees.length, 1);
});

test("filtering on no-contract-filed is the question this screen answers", async () => {
  reset();
  withPeople(user("u1", "Sara"), user("u2", "Omar"), user("u3", "Lina"));
  contracts = [contract("u1")];

  const result = await roster.listEmployees({
    companyId: COMPANY,
    contractStatus: "none",
  });

  assert.deepEqual(
    result.employees.map((row) => row.user.id).sort(),
    ["u2", "u3"]
  );
  // The page was filtered after it was read, so the total still counts the
  // company. Said plainly rather than left for a pager to get wrong.
  assert.equal(result.filteredByDerivedStatus, true);
  assert.equal(result.total, 3);
});

test("filtering on a derived status filters on the derived one", async () => {
  reset();
  withPeople(user("u1", "Sara"), user("u2", "Omar"));
  contracts = [
    contract("u1", { endDate: inDays(20), renewalNoticeDays: 60 }),
    contract("u2"),
  ];

  const result = await roster.listEmployees({
    companyId: COMPANY,
    contractStatus: "expiring",
  });

  assert.equal(result.employees.length, 1);
  assert.equal(result.employees[0].user.id, "u1");
});

test("paging asks the database, not the assembled page", async () => {
  reset();
  withPeople(
    ...Array.from({ length: 10 }, (_, i) => user(`u${i}`, `Person ${i}`))
  );
  contracts = Array.from({ length: 10 }, (_, i) => contract(`u${i}`));

  // `skip` and `limit`, the same two every other HR listing takes. This one
  // took a page number for a while, which made it the only endpoint in the
  // feature a client had to page differently — and the client, sending
  // `page` to all of them, paged none of them.
  const page = await roster.listEmployees({
    companyId: COMPANY,
    skip: 4,
    limit: 4,
  });

  assert.equal(page.employees.length, 4);
  assert.equal(page.total, 10);
  assert.equal(page.skip, 4);
  assert.equal(page.limit, 4);
});

test("a listing with no skip starts at the beginning", async () => {
  reset();
  withPeople(
    ...Array.from({ length: 6 }, (_, i) => user(`u${i}`, `Person ${i}`))
  );

  const page = await roster.listEmployees({ companyId: COMPANY, limit: 4 });

  assert.equal(page.skip, 0);
  assert.equal(page.employees.length, 4);
});

test("the page size is capped", async () => {
  reset();
  withPeople(user("u1", "Sara"));

  const page = await roster.listEmployees({ companyId: COMPANY, limit: 5000 });
  // Otherwise one request assembles the HR records of the whole company.
  assert.equal(page.limit, 100);
});

test("a page of people is four queries, not four per person", async () => {
  reset();
  withPeople(
    ...Array.from({ length: 25 }, (_, i) => user(`u${i}`, `Person ${i}`))
  );
  contracts = Array.from({ length: 25 }, (_, i) => contract(`u${i}`));
  documents = Array.from({ length: 25 }, (_, i) => document(`u${i}`));

  await roster.listEmployees({ companyId: COMPANY });

  // One for the count, one for the page, then one per concern for the whole
  // page. Asked a person at a time this would be in the hundreds.
  assert.equal(queries.contracts, 1);
  assert.equal(queries.documents, 1);
  assert.equal(queries.balances, 1);
  assert.equal(queries.profiles, 1);
  assert.ok(queries.users <= 2, `users queried ${queries.users} times`);
});

test("an empty company costs one query per page, not five", async () => {
  reset();

  const result = await roster.listEmployees({ companyId: COMPANY });

  assert.deepEqual(result.employees, []);
  // Nothing to join on to, so nothing is joined.
  assert.equal(queries.contracts, 0);
  assert.equal(queries.documents, 0);
});

test("a bad company id is refused rather than answered empty", async () => {
  reset();
  await assert.rejects(() => roster.listEmployees({ companyId: "nope" }), /companyId/);
});

// ── The summary ────────────────────────────────────────────────────────────

test("the summary counts the company, not the page", async () => {
  reset();
  withPeople(
    ...Array.from({ length: 30 }, (_, i) => user(`u${i}`, `Person ${i}`))
  );
  contracts = Array.from({ length: 20 }, (_, i) => contract(`u${i}`));

  const summary = await roster.workforceSummary({ companyId: COMPANY });

  assert.equal(summary.headcount, 30);
  assert.equal(summary.withContract, 20);
  // The number that makes somebody open the screen.
  assert.equal(summary.withoutContract, 10);
});

test("the summary derives expiring the same way the roster does", async () => {
  reset();
  withPeople(user("u1", "Sara"), user("u2", "Omar"));
  contracts = [
    contract("u1", { endDate: inDays(20), renewalNoticeDays: 60 }),
    contract("u2", { endDate: inDays(300), renewalNoticeDays: 60 }),
  ];

  const summary = await roster.workforceSummary({ companyId: COMPANY });
  assert.equal(summary.contractsExpiring, 1);
});

test("a contract for somebody who has left the company is not counted", async () => {
  reset();
  withPeople(user("u1", "Sara"));
  // Still in the collection, as a record should be, but its person is no
  // longer a member.
  contracts = [contract("u1"), contract("gone")];

  const summary = await roster.workforceSummary({ companyId: COMPANY });

  assert.equal(summary.headcount, 1);
  assert.equal(summary.withContract, 1);
  assert.equal(summary.withoutContract, 0);
});

test("an empty company reads as zero rather than as a negative", async () => {
  reset();

  const summary = await roster.workforceSummary({ companyId: COMPANY });

  assert.equal(summary.headcount, 0);
  assert.equal(summary.withoutContract, 0);
});
