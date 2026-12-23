const test = require("node:test");
const assert = require("node:assert/strict");
const { validationResult } = require("express-validator");

const {
  validateContractCreate,
  validateContractUpdate,
  validateContractTerminate,
  validateDocumentCreate,
  validateDocumentUpdate,
} = require("./hrValidator");

/**
 * The HR validators, run against what a Flutter client actually sends.
 *
 * This project has shipped the same validation bug twice — in `userValidator`
 * and then in `companyValidator` — and both times the symptom was identical: a
 * 400 "Invalid value" on a field the user left blank. The cause is that
 * `.optional()` skips `undefined` and nothing else, while the client sends the
 * whole model back, every empty field of which is `null`.
 *
 * So these tests send **whole objects with nulls in them**, the way the app
 * does, rather than minimal bodies that would pass either way. The second half
 * checks the validators did not simply stop checking: accepting "empty" must
 * not mean accepting "wrong".
 */

const run = async (chains, { body = {}, params = {}, query = {} } = {}) => {
  const req = { body, params, query, cookies: {}, headers: {} };
  for (const chain of chains) await chain.run(req);
  return validationResult(req)
    .array()
    .map((error) => ({ path: error.path, msg: error.msg }));
};

/** A contract as the client round-trips it: every unset field an explicit null. */
const wholeContract = (overrides = {}) => ({
  id: "6af8e6de14e8460d40694693",
  userId: "6af8e6dc14e8460d40694690",
  profileId: null,
  contractNumber: null,
  kind: "fixedTerm",
  jobTitle: null,
  departmentId: null,
  branchId: null,
  managerUserId: null,
  startDate: "2026-01-01T00:00:00.000Z",
  endDate: "2026-12-31T00:00:00.000Z",
  probationEndDate: null,
  noticePeriodDays: null,
  renewal: null,
  renewalNoticeDays: null,
  renewedFromContractId: null,
  renewedToContractId: null,
  status: null,
  wageReference: null,
  workingHoursPerWeek: null,
  annualLeaveDays: null,
  attachments: null,
  terminationDate: null,
  terminationReason: null,
  terminationNote: null,
  signedAt: null,
  signedByEmployee: false,
  signedByCompany: false,
  notes: null,
  ...overrides,
});

/** A document, likewise. */
const wholeDocument = (overrides = {}) => ({
  id: "6af8e6de14e8460d40694695",
  userId: "6af8e6dc14e8460d40694690",
  kind: "passport",
  title: "Passport",
  number: null,
  issuedAt: null,
  expiresAt: null,
  issuingAuthority: null,
  issuingCountry: null,
  fileId: null,
  fileName: null,
  fileSize: null,
  notes: null,
  isVisibleToEmployee: true,
  ...overrides,
});

// ── The nulls the client really sends ───────────────────────────────────────

test("creating a contract with every optional field null is accepted", async () => {
  assert.deepEqual(await run(validateContractCreate, { body: wholeContract() }), []);
});

test("updating a contract by sending the whole contract back is accepted", async () => {
  // The shape that broke companies: a save is the whole object, nulls included.
  assert.deepEqual(
    await run(validateContractUpdate, {
      body: wholeContract({ jobTitle: "Senior Engineer" }),
      params: { id: "6af8e6de14e8460d40694693" },
    }),
    []
  );
});

test("a permanent contract with a null end date is accepted", async () => {
  // The one contract kind that is open-ended by design. If `endDate: null`
  // were refused here, no permanent contract could ever be written.
  assert.deepEqual(
    await run(validateContractCreate, {
      body: wholeContract({ kind: "permanent", endDate: null }),
    }),
    []
  );
});

test("filing a document with no number and no expiry is accepted", async () => {
  assert.deepEqual(await run(validateDocumentCreate, { body: wholeDocument() }), []);
});

test("updating a document by sending the whole document back is accepted", async () => {
  assert.deepEqual(
    await run(validateDocumentUpdate, {
      body: wholeDocument({ expiresAt: "2030-01-01T00:00:00.000Z" }),
      params: { id: "6af8e6de14e8460d40694695" },
    }),
    []
  );
});

// ── Still checking ──────────────────────────────────────────────────────────

test("a contract kind that is not a kind is refused", async () => {
  const errors = await run(validateContractCreate, {
    body: wholeContract({ kind: "whatever" }),
  });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].path, "kind");
});

test("a missing start date is refused", async () => {
  const errors = await run(validateContractCreate, {
    body: wholeContract({ startDate: null }),
  });
  assert.ok(errors.some((error) => error.path === "startDate"));
});

test("a start date that is not a date is refused", async () => {
  const errors = await run(validateContractCreate, {
    body: wholeContract({ startDate: "next Tuesday" }),
  });
  assert.ok(errors.some((error) => error.path === "startDate"));
});

test("a negative notice period is refused", async () => {
  const errors = await run(validateContractCreate, {
    body: wholeContract({ noticePeriodDays: -30 }),
  });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].path, "noticePeriodDays");
});

test("a client cannot set the statuses the server decides", async () => {
  // terminated / renewed / cancelled are outcomes of operations. A PUT that
  // could write one would let a client mark a contract renewed with no
  // renewal behind it.
  for (const status of ["terminated", "renewed", "cancelled", "expired"]) {
    const errors = await run(validateContractUpdate, {
      body: wholeContract({ status }),
      params: { id: "6af8e6de14e8460d40694693" },
    });
    assert.ok(
      errors.some((error) => error.path === "status"),
      `${status} must not be settable by a client`
    );
  }
});

test("draft and active are settable", async () => {
  for (const status of ["draft", "active"]) {
    const errors = await run(validateContractCreate, {
      body: wholeContract({ status }),
    });
    assert.deepEqual(errors, [], `${status} should be accepted`);
  }
});

test("terminating without a reason is refused", async () => {
  const errors = await run(validateContractTerminate, {
    body: {},
    params: { id: "6af8e6de14e8460d40694693" },
  });
  assert.ok(errors.some((error) => error.path === "terminationReason"));
});

test("terminating with a reason that is not one of the reasons is refused", async () => {
  const errors = await run(validateContractTerminate, {
    body: { terminationReason: "because" },
    params: { id: "6af8e6de14e8460d40694693" },
  });
  assert.ok(errors.some((error) => error.path === "terminationReason"));
});

test("a document with no title is refused", async () => {
  // Required even for a known kind: "Passport" is not a title, and an employee
  // can hold two of the same kind.
  const errors = await run(validateDocumentCreate, {
    body: wholeDocument({ title: "   " }),
  });
  assert.ok(errors.some((error) => error.path === "title"));
});

test("a document kind that is not a kind is refused", async () => {
  const errors = await run(validateDocumentCreate, {
    body: wholeDocument({ kind: "scribbles" }),
  });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].path, "kind");
});

test("an expiry date that is not a date is refused", async () => {
  const errors = await run(validateDocumentCreate, {
    body: wholeDocument({ expiresAt: "soon" }),
  });
  assert.ok(errors.some((error) => error.path === "expiresAt"));
});
