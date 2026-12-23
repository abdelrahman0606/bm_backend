const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

/**
 * One person's whole employment record — the call behind the Employment tab.
 *
 * `GET /hr/employees/:userId` and `GET /hr/me` are the same assembly read by
 * two different callers, and what separates them is what they are allowed to
 * see. These tests are mostly about that line:
 *
 *  - **pay is not the contract permission.** An HR reader holding
 *    `employmentContract: view` and nothing else may read who works here and
 *    on what terms. What they earn is `employeeFinance`, and the record must
 *    come back without it.
 *  - **an employee sees their own pay**, because they already see the wage on
 *    the contract they signed.
 *
 * And one thing that was simply broken: the working schedule went out as the
 * raw subdocument, so `hoursPerDay` arrived as `{"$numberDecimal":"8"}` and
 * the days arrived under a key the client did not read.
 */

const COMPANY = "6a81bbf2067c36176e40aa1c";
const EMPLOYEE = "6a81bbf2067c36176e40aa2d";

const resolvePath = (id) => Module._resolveFilename(id, module);
const define = (id, exports) => {
  const path = resolvePath(id);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
};

let users = [];
let contracts = [];
let profiles = [];

const chain = (rows) => {
  const query = {
    rows,
    select: () => query,
    sort: () => query,
    then: (resolve, reject) => Promise.resolve(query.rows).then(resolve, reject),
  };
  return query;
};

const matches = (doc, filter = {}) =>
  Object.entries(filter).every(
    ([key, expected]) =>
      String(key === "_id" ? doc._id : doc[key]) === String(expected)
  );

const collection = (get) => ({
  find: (filter) => chain(get().filter((doc) => matches(doc, filter))),
  findOne: (filter) => {
    const row = get().find((doc) => matches(doc, filter)) || null;
    return chain(row ? [row] : []).then
      ? Object.assign(Promise.resolve(row), { sort: () => Promise.resolve(row) })
      : row;
  },
  findById: (id) => {
    const row = get().find((doc) => String(doc._id) === String(id)) || null;
    return Object.assign(Promise.resolve(row), {
      select: () => Promise.resolve(row),
    });
  },
});

define("mongoose", {
  Types: {
    ObjectId: { isValid: (value) => /^[a-f0-9]{24}$/i.test(String(value)) },
  },
  Schema: { Types: { ObjectId: "ObjectId", Decimal128: "Decimal128" } },
  model: () => ({}),
});

define("../users/userModel", collection(() => users));
define("./models/employmentContractModel", collection(() => contracts));
define(
  "../accounting/models/employeeFinancialProfileModel",
  collection(() => profiles)
);

// Leave and documents each have their own tests; here they only have to answer
// something back, so the assembly under test is the assembly.
define("../accounting/services/leaveService", {
  balancesFor: async () => [],
  listRequests: async () => ({ items: [] }),
});
define("./services/documentService", {
  listForEmployee: async () => [],
});
define("./services/contractService", {
  present: (row) => (row ? { ...row, status: "active" } : null),
});

const selfService = require("./services/selfServiceService");

/**
 * A `Decimal128`, as mongoose hands one back when a field is read off the
 * document rather than through its `toJSON`. The point of the fake is its
 * `toString`: anything that merely passes the object along serializes it as
 * `{"$numberDecimal":"…"}`, which is the failure these tests pin.
 */
const decimal = (value) => ({
  _bsontype: "Decimal128",
  toString: () => String(value),
});

const reset = () => {
  users = [
    {
      _id: EMPLOYEE,
      fullName: "Sara Mahmoud",
      email: "sara@example.com",
      phone: "",
      photo: null,
      role: "junior",
      jobs: [],
      status: "active",
    },
  ];
  contracts = [];
  profiles = [
    {
      _id: "p1",
      companyId: COMPANY,
      userId: EMPLOYEE,
      employeeNumber: "E-014",
      jobTitle: "Site Engineer",
      employmentStatus: "active",
      hireDate: new Date("2024-03-01"),
      confirmationDate: new Date("2024-06-01"),
      terminationDate: null,
      payFrequency: "monthly",
      currency: "EGP",
      departmentId: "dept-1",
      branchId: null,
      managerUserId: "mgr-1",
      currentGross: decimal("18500.50"),
      currentEffectiveFrom: new Date("2025-07-01"),
      workingSchedule: {
        workDays: [0, 1, 2, 3, 4],
        hoursPerDay: decimal("7.5"),
        shiftStart: "09:00",
        shiftEnd: "17:00",
      },
    },
  ];
};

test.beforeEach(reset);

test("pay is withheld from an HR reader who has not been granted it", async () => {
  const record = await selfService.employeeFile(COMPANY, EMPLOYEE);

  assert.ok(record.employment, "the employment profile is still returned");
  assert.equal(record.employment.employeeNumber, "E-014");
  assert.equal(
    record.employment.salary,
    undefined,
    "salary must not be present at all, not present and empty"
  );
});

test("pay is returned to an HR reader who may read employee finance", async () => {
  const record = await selfService.employeeFile(COMPANY, EMPLOYEE, {
    includeSalary: true,
  });

  assert.deepEqual(record.employment.salary, {
    gross: "18500.50",
    currency: "EGP",
    payFrequency: "monthly",
    effectiveFrom: new Date("2025-07-01"),
  });
});

test("an employee sees their own pay without anybody granting it", async () => {
  const record = await selfService.myEmployment(COMPANY, EMPLOYEE);

  assert.equal(record.employment.salary.gross, "18500.50");
});

test("pay goes out as a decimal string, never as a wrapped Decimal128", async () => {
  const record = await selfService.employeeFile(COMPANY, EMPLOYEE, {
    includeSalary: true,
  });

  const gross = record.employment.salary.gross;
  assert.equal(typeof gross, "string");
  assert.equal(
    JSON.parse(JSON.stringify({ gross })).gross,
    "18500.50",
    "a Decimal128 passed along would serialize as an object here"
  );
});

test("the working schedule arrives readable, under the names it is stored by", async () => {
  const record = await selfService.employeeFile(COMPANY, EMPLOYEE);

  assert.deepEqual(record.employment.workingSchedule, {
    workDays: [0, 1, 2, 3, 4],
    hoursPerDay: "7.5",
    shiftStart: "09:00",
    shiftEnd: "17:00",
  });
});

test("a profile with no salary filed answers with nulls, not with a wrapped zero", async () => {
  profiles[0].currentGross = null;
  profiles[0].currentEffectiveFrom = null;

  const record = await selfService.employeeFile(COMPANY, EMPLOYEE, {
    includeSalary: true,
  });

  assert.equal(record.employment.salary.gross, null);
  assert.equal(record.employment.salary.effectiveFrom, null);
  assert.equal(record.employment.salary.currency, "EGP");
});

test("the department, branch and manager come back for the profile tab", async () => {
  const record = await selfService.employeeFile(COMPANY, EMPLOYEE);

  assert.equal(record.employment.departmentId, "dept-1");
  assert.equal(record.employment.managerUserId, "mgr-1");
  assert.equal(record.employment.branchId, null);
});

test("a member with no profile filed is still a record, with employment null", async () => {
  profiles = [];

  const record = await selfService.employeeFile(COMPANY, EMPLOYEE, {
    includeSalary: true,
  });

  assert.equal(record.employment, null);
  assert.equal(record.user.fullName, "Sara Mahmoud");
});

test("an unknown person is a 404, not an empty record", async () => {
  users = [];

  await assert.rejects(
    () => selfService.employeeFile(COMPANY, EMPLOYEE),
    /User not found/
  );
});
