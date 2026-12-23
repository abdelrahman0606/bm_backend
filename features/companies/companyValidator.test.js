const test = require("node:test");
const assert = require("node:assert/strict");
const { validationResult } = require("express-validator");

const {
  validateCompanyCreate,
  validateCompanyUpdate,
} = require("./companyValidator");

/**
 * The company validators, run against what the client actually sends.
 *
 * The app saves a company by sending the whole company back, nulls included,
 * so "optional" has to mean "may be absent *or* empty" for the fields the
 * schema stores as null. It did not: a company with no description
 * round-tripped `description: null`, which was validated as a string, and
 * every save of that company came back 400 "Invalid value" — edits and
 * deletes alike, since a delete is a save of `isDeleted: true`.
 */

const run = async (chains, body) => {
  const req = { body, cookies: {}, headers: {}, params: {}, query: {} };
  for (const chain of chains) {
    await chain.run(req);
  }
  return validationResult(req)
    .array()
    .map((error) => ({ path: error.path, msg: error.msg }));
};

const runUpdate = (body) => run(validateCompanyUpdate, body);
const runCreate = (body) => run(validateCompanyCreate, body);

/** The payload the app sends, as captured from the wire. */
const wholeCompany = (overrides = {}) => ({
  id: "6af8e6de14e8460d40694693",
  title: "Share Company 1794696922121",
  description: null,
  logo: null,
  createdBy: "6af8e6dc14e8460d40694690",
  createdAt: "2026-11-14T22:55:26.604Z",
  updatedAt: "2026-12-22T15:31:47.822800",
  isPrimary: true,
  index: 1,
  ...overrides,
});

test("deleting a company is accepted", async () => {
  // The request that was refused: the whole company back with the flag set.
  const errors = await runUpdate(wholeCompany({ isDeleted: true }));
  assert.deepEqual(errors, []);
});

test("editing a company with no description is accepted", async () => {
  const errors = await runUpdate(
    wholeCompany({ title: "Renamed", isDeleted: false }),
  );
  assert.deepEqual(errors, []);
});

test("creating a company with no description is accepted", async () => {
  // The same null, the same mistake: create was refused on the same payload.
  const errors = await runCreate(wholeCompany());
  assert.deepEqual(errors, []);
});

test("a description that is neither absent nor null is still checked", async () => {
  // The point is to accept "empty", not to stop checking the field.
  const errors = await runUpdate(wholeCompany({ description: 42 }));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].path, "description");
});

test("a logo that is not an object is still checked", async () => {
  const errors = await runUpdate(wholeCompany({ logo: "logo.png" }));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].path, "logo");
});

test("isDeleted has to be a boolean", async () => {
  const errors = await runUpdate(wholeCompany({ isDeleted: "yes" }));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].path, "isDeleted");
});
