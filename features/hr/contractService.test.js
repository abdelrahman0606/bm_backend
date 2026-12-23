const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * The rules a contract has to obey, and the two that are easy to break.
 *
 * A contract is a **record**, not fields on the employee: an employee has many
 * over their time at a company and exactly one is in force. Everything here
 * follows from that, and two consequences carry the most risk:
 *
 *   - **one active contract at a time.** It is not a uniqueness index — a
 *     terminated or superseded contract has to stay in the collection, and no
 *     partial index expresses "active, this company, this user" across
 *     renewals — so it is checked in the service, and a test is the only thing
 *     that keeps it checked.
 *   - **a renewal is two writes or none.** Half of it is a company with two
 *     active contracts for one person, or an employee governed by nothing.
 */

const COMPANY = "6a81bbf2067c36176e40aa1c";
const OTHER_COMPANY = "6a81bbf2067c36176e40aa9f";
const EMPLOYEE = "6a4efa79067c36176e40aa1c";
const OUTSIDER = "6a4efa79067c36176e40aa77";
const HR_USER = "6a4efa79067c36176e40aa2b";
const PROFILE = "6a900000067c36176e40aa01";

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

let store = [];
let nextId = 1;
const newId = () => `6a9000000000000000000${String(nextId++).padStart(3, "0")}`;

/** The slice of the query language these filters use, written out. */
const matches = (doc, filter) =>
  Object.entries(filter || {}).every(([key, expected]) => {
    const actual = key === "_id" ? String(doc._id) : doc[key];
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      return Object.entries(expected).every(([operator, operand]) => {
        switch (operator) {
          case "$ne":
            return String(actual) !== String(operand);
          case "$lte":
            return actual !== null && actual !== undefined && actual <= operand;
          case "$in":
            return (operand || []).map(String).includes(String(actual));
          default:
            throw new Error(`unsupported operator ${operator}`);
        }
      });
    }
    if (expected === null) return actual === null || actual === undefined;
    return String(actual) === String(expected);
  });

/**
 * A stored contract, with the two mongoose affordances the service uses:
 * `save()` and `toObject()`/`toJSON()`.
 */
const asDoc = (fields) => {
  const doc = {
    ...fields,
    async save() {
      const index = store.findIndex((row) => String(row._id) === String(this._id));
      if (index >= 0) store[index] = this;
      return this;
    },
    toObject() {
      return { ...this };
    },
    toJSON() {
      const { save, toObject, toJSON, ...plain } = this;
      return { ...plain, id: String(plain._id) };
    },
  };
  return doc;
};

const chainable = (rows) => {
  const chain = {
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    select: () => chain,
    session: () => chain,
    populate: () => chain,
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
};

const singular = (row) => {
  const chain = {
    sort: () => chain,
    select: () => chain,
    session: () => chain,
    populate: () => chain,
    then: (resolve, reject) => Promise.resolve(row).then(resolve, reject),
  };
  return chain;
};

define("./models/employmentContractModel", {
  find(filter) {
    return chainable(store.filter((row) => matches(row, filter)));
  },
  findOne(filter) {
    return singular(store.find((row) => matches(row, filter)) || null);
  },
  async countDocuments(filter) {
    return store.filter((row) => matches(row, filter)).length;
  },
  async create(docs) {
    const list = Array.isArray(docs) ? docs : [docs];
    const written = list.map((fields) => {
      const doc = asDoc({
        _id: newId(),
        status: "draft",
        endDate: null,
        attachments: [],
        renewedFromContractId: null,
        renewedToContractId: null,
        renewalNoticeDays: 60,
        ...fields,
      });
      store.push(doc);
      return doc;
    });
    return written;
  },
});

define("../accounting/models/employeeFinancialProfileModel", {
  findOne(filter) {
    const found =
      String(filter.userId) === EMPLOYEE && String(filter.companyId) === COMPANY
        ? { _id: PROFILE }
        : null;
    return singular(found);
  },
});

let members = [EMPLOYEE];
define("../users/userModel", {
  async exists(filter) {
    // The service builds `{ $and: [{ _id }, membershipFilter] }`.
    const id = String(filter.$and?.[0]?._id ?? "");
    return members.includes(id) ? { _id: id } : null;
  },
});

define("../companies/companyMembers", {
  async companyMembersFilter() {
    return { __membership: true };
  },
});

// Transactions: run the work with no session. The real helper does the same on
// a standalone mongod, so this is a path that exists in production too.
define("../accounting/services/withTransaction", {
  withTransaction: async (work) => work(null),
});

const contractService = require("./services/contractService");

const iso = (date) => new Date(date).toISOString();

const seed = () => {
  store = [];
  nextId = 1;
  members = [EMPLOYEE];
};

test.beforeEach(seed);

const activeContract = (overrides = {}) =>
  contractService.createContract(
    COMPANY,
    {
      userId: EMPLOYEE,
      kind: "fixedTerm",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
      status: "active",
      ...overrides,
    },
    HR_USER
  );

// ── Shape ───────────────────────────────────────────────────────────────────

test("a fixed-term contract with no end date is refused", async () => {
  await assert.rejects(
    activeContract({ endDate: null }),
    /must have an end date/
  );
});

test("every term kind needs an end date, not just fixedTerm", async () => {
  for (const kind of ["probation", "internship", "temporary", "freelance"]) {
    await assert.rejects(
      activeContract({ kind, endDate: null }),
      /must have an end date/,
      `${kind} must require an end date`
    );
  }
});

test("a permanent contract with an end date is refused", async () => {
  // The inverse mistake, and the more dangerous one: it would quietly give a
  // permanent employee a termination date.
  await assert.rejects(
    activeContract({ kind: "permanent", endDate: "2027-01-01" }),
    /cannot have an end date/
  );
});

test("a permanent contract with no end date is accepted", async () => {
  const contract = await activeContract({ kind: "permanent", endDate: null });
  // Safe to assert the derived status here: a contract with no end date has
  // no window to fall inside, today or ever.
  assert.equal(contract.status, "active");
  assert.equal(contract.endDate, null);
});

test("an end date before the start date is refused", async () => {
  await assert.rejects(
    activeContract({ startDate: "2026-06-01", endDate: "2026-01-01" }),
    /endDate must be after startDate/
  );
});

test("a probation end date outside the term is refused", async () => {
  await assert.rejects(
    activeContract({ probationEndDate: "2025-06-01" }),
    /probationEndDate cannot be before startDate/
  );
  await assert.rejects(
    activeContract({ probationEndDate: "2027-06-01" }),
    /probationEndDate cannot be after endDate/
  );
});

// ── Membership ──────────────────────────────────────────────────────────────

test("a contract for somebody who does not work here is refused", async () => {
  // `User` is the employee record and companyMembers.js decides who works
  // here. A second notion of membership written in HR would drift from it.
  await assert.rejects(
    activeContract({ userId: OUTSIDER }),
    /not a member of this company/
  );
});

// ── One active contract ─────────────────────────────────────────────────────

test("a second active contract for the same employee is refused", async () => {
  await activeContract();
  await assert.rejects(
    activeContract({ startDate: "2027-01-01", endDate: "2027-12-31" }),
    /already has an active contract/
  );
});

test("the refusal names the contract that is in the way", async () => {
  await activeContract({ contractNumber: "EMP-2026-004" });
  await assert.rejects(
    activeContract({ startDate: "2027-01-01", endDate: "2027-12-31" }),
    /EMP-2026-004/
  );
});

test("a draft alongside an active contract is allowed", async () => {
  // Preparing next year's contract while this year's runs is the normal case;
  // refusing it would make the renewal impossible to draft in advance.
  await activeContract();
  const draft = await activeContract({
    startDate: "2027-01-01",
    endDate: "2027-12-31",
    status: "draft",
  });
  assert.equal(draft.status, "draft");
});

test("activating a draft while another is active is refused", async () => {
  await activeContract();
  const draft = await activeContract({
    startDate: "2027-01-01",
    endDate: "2027-12-31",
    status: "draft",
  });
  await assert.rejects(
    contractService.updateContract(COMPANY, draft.id, { status: "active" }, HR_USER),
    /already has an active contract/
  );
});

test("a terminated contract no longer blocks a new one", async () => {
  const first = await activeContract();
  await contractService.terminateContract(
    COMPANY,
    first.id,
    { terminationReason: "resignation", terminationDate: "2026-06-30" },
    HR_USER
  );
  const second = await activeContract({
    startDate: "2026-07-01",
    endDate: "2027-06-30",
  });
  assert.equal(second.storedStatus, "active");
});

test("another employee's active contract is not in the way", async () => {
  members = [EMPLOYEE, OUTSIDER];
  await activeContract();
  const other = await activeContract({ userId: OUTSIDER });
  // `storedStatus`, not `status`: the derived one depends on how far today
  // happens to be from the end date, so asserting it here would make this test
  // start failing on a date that has nothing to do with what it checks.
  assert.equal(other.storedStatus, "active");
});

// ── Status is derived, storedStatus is what was decided ─────────────────────

test("a contract carries both the derived status and the stored one", async () => {
  const contract = await activeContract({
    startDate: "2020-01-01",
    endDate: "2020-12-31",
  });
  // Stored active, long past its end date: the read has to say expired
  // without the stored value having changed.
  assert.equal(contract.status, "expired");
  assert.equal(contract.storedStatus, "active");
  assert.equal(contract.isInForce, false);
});

test("the profile is linked automatically when the employee has one", async () => {
  // So HR does not have to know accounting's id for the same person.
  const contract = await activeContract();
  assert.equal(String(contract.profileId), PROFILE);
});

// ── Renewal ─────────────────────────────────────────────────────────────────

test("renewing closes the old contract and links both ways", async () => {
  const first = await activeContract();
  const { previous, contract } = await contractService.renewContract(
    COMPANY,
    first.id,
    { startDate: "2027-01-01", endDate: "2027-12-31", kind: "fixedTerm" },
    HR_USER
  );

  assert.equal(previous.storedStatus, "renewed");
  assert.equal(String(previous.renewedToContractId), String(contract.id));
  assert.equal(String(contract.renewedFromContractId), String(first.id));
  assert.equal(contract.storedStatus, "active");
});

test("the renewal inherits the terms nobody changed", async () => {
  // A renewal is usually the same job on new dates. Making the client resend
  // the whole contract is how a job title quietly gets lost.
  const first = await activeContract({
    jobTitle: "Senior Engineer",
    noticePeriodDays: 30,
    annualLeaveDays: 21,
  });
  const { contract } = await contractService.renewContract(
    COMPANY,
    first.id,
    { startDate: "2027-01-01", endDate: "2027-12-31", kind: "fixedTerm" },
    HR_USER
  );

  assert.equal(contract.jobTitle, "Senior Engineer");
  assert.equal(contract.noticePeriodDays, 30);
  assert.equal(contract.annualLeaveDays, 21);
});

test("the renewal does not inherit the attachments", async () => {
  // The signed paper belongs to the term that was signed. Copying it forward
  // would present last year's document as this year's contract.
  const first = await activeContract({
    attachments: [{ fileId: "file-1", name: "signed.pdf" }],
  });
  const { contract } = await contractService.renewContract(
    COMPANY,
    first.id,
    { startDate: "2027-01-01", endDate: "2027-12-31", kind: "fixedTerm" },
    HR_USER
  );
  assert.deepEqual(contract.attachments, []);
});

test("a renewal cannot start before the contract it replaces has ended", async () => {
  const first = await activeContract();
  await assert.rejects(
    contractService.renewContract(
      COMPANY,
      first.id,
      { startDate: "2026-06-01", endDate: "2027-05-31", kind: "fixedTerm" },
      HR_USER
    ),
    /cannot start before the contract it replaces has ended/
  );
});

test("renewing twice is refused and says where to go", async () => {
  const first = await activeContract();
  await contractService.renewContract(
    COMPANY,
    first.id,
    { startDate: "2027-01-01", endDate: "2027-12-31", kind: "fixedTerm" },
    HR_USER
  );
  await assert.rejects(
    contractService.renewContract(
      COMPANY,
      first.id,
      { startDate: "2028-01-01", endDate: "2028-12-31", kind: "fixedTerm" },
      HR_USER
    ),
    /already been renewed/
  );
});

test("a terminated contract cannot be renewed", async () => {
  const first = await activeContract();
  await contractService.terminateContract(
    COMPANY,
    first.id,
    { terminationReason: "dismissal" },
    HR_USER
  );
  await assert.rejects(
    contractService.renewContract(
      COMPANY,
      first.id,
      { startDate: "2027-01-01", endDate: "2027-12-31", kind: "fixedTerm" },
      HR_USER
    ),
    /cannot be renewed/
  );
});

// ── Termination ─────────────────────────────────────────────────────────────

test("terminating records the reason and the date", async () => {
  const first = await activeContract();
  const ended = await contractService.terminateContract(
    COMPANY,
    first.id,
    {
      terminationReason: "redundancy",
      terminationDate: "2026-08-31",
      terminationNote: "role closed",
    },
    HR_USER
  );

  assert.equal(ended.storedStatus, "terminated");
  assert.equal(ended.terminationReason, "redundancy");
  assert.equal(iso(ended.terminationDate), iso("2026-08-31T00:00:00.000Z"));
  assert.equal(ended.terminationNote, "role closed");
});

test("a termination reason that is not a reason is refused", async () => {
  const first = await activeContract();
  await assert.rejects(
    contractService.terminateContract(
      COMPANY,
      first.id,
      { terminationReason: "vibes" },
      HR_USER
    ),
    /terminationReason must be one of/
  );
});

test("terminating before the contract started is refused", async () => {
  const first = await activeContract();
  await assert.rejects(
    contractService.terminateContract(
      COMPANY,
      first.id,
      { terminationReason: "resignation", terminationDate: "2025-01-01" },
      HR_USER
    ),
    /cannot be before the contract started/
  );
});

test("terminating twice is refused", async () => {
  const first = await activeContract();
  await contractService.terminateContract(
    COMPANY,
    first.id,
    { terminationReason: "resignation" },
    HR_USER
  );
  await assert.rejects(
    contractService.terminateContract(
      COMPANY,
      first.id,
      { terminationReason: "resignation" },
      HR_USER
    ),
    /already terminated/
  );
});

// ── Editing ─────────────────────────────────────────────────────────────────

test("a terminated contract cannot be edited", async () => {
  // Its terms are the record of what was agreed.
  const first = await activeContract();
  await contractService.terminateContract(
    COMPANY,
    first.id,
    { terminationReason: "endOfTerm" },
    HR_USER
  );
  await assert.rejects(
    contractService.updateContract(COMPANY, first.id, { jobTitle: "Anything" }, HR_USER),
    /cannot be edited/
  );
});

test("an update that moves one field keeps the rest and is still checked", async () => {
  // The shape check runs on the merged contract, so a PUT carrying only a
  // start date is still checked against the end date already stored.
  const first = await activeContract();
  await assert.rejects(
    contractService.updateContract(COMPANY, first.id, { startDate: "2027-06-01" }, HR_USER),
    /endDate must be after startDate/
  );

  const moved = await contractService.updateContract(
    COMPANY,
    first.id,
    { jobTitle: "Lead" },
    HR_USER
  );
  assert.equal(moved.jobTitle, "Lead");
  assert.equal(iso(moved.endDate), iso("2026-12-31T00:00:00.000Z"));
});

test("a client cannot write a decided status through an update", async () => {
  const first = await activeContract();
  for (const status of ["terminated", "renewed", "cancelled"]) {
    await assert.rejects(
      contractService.updateContract(COMPANY, first.id, { status }, HR_USER),
      /status can only be set to/,
      `${status} must not be settable`
    );
  }
});

// ── Scoping ─────────────────────────────────────────────────────────────────

test("a contract in another company is not found", async () => {
  const first = await activeContract();
  await assert.rejects(
    contractService.getContract(OTHER_COMPANY, first.id),
    /Contract not found/
  );
});

test("the employee's current contract is the active one, even once its dates lapsed", async () => {
  // Answering null the morning a contract lapses would make an employee look
  // unemployed before anybody had decided anything.
  await activeContract({ startDate: "2020-01-01", endDate: "2020-12-31" });
  const current = await contractService.currentContractFor(COMPANY, EMPLOYEE);
  assert.ok(current);
  assert.equal(current.storedStatus, "active");
  assert.equal(current.status, "expired");
});

test("an employee with no contract gets null, not an error", async () => {
  assert.equal(await contractService.currentContractFor(COMPANY, EMPLOYEE), null);
});

// ── The expiring list ───────────────────────────────────────────────────────

test("the expiring list includes contracts that already lapsed", async () => {
  // Those are the rows most in need of attention, not least.
  await activeContract({ startDate: "2020-01-01", endDate: "2020-12-31" });
  const result = await contractService.expiringContracts(COMPANY, { withinDays: 30 });
  assert.equal(result.contracts.length, 1);
  assert.equal(result.expiredCount, 1);
});

test("a permanent contract never shows up as expiring", async () => {
  await activeContract({ kind: "permanent", endDate: null });
  const result = await contractService.expiringContracts(COMPANY, { withinDays: 3650 });
  assert.deepEqual(result.contracts, []);
});
