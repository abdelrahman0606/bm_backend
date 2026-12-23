const test = require("node:test");
const assert = require("node:assert/strict");

const {
  contractStatusOn,
  contractDaysRemaining,
  documentStatusOn,
  documentDaysRemaining,
} = require("./services/contractStatus");
const { asDay, addDays, daysBetween, today } = require("./services/hrDates");

/**
 * Derived status, which is the decision the whole feature rests on.
 *
 * Nothing stores "expiring": it is computed from the dates every time a
 * contract or a document is read, because a stored flag is correct on the day
 * it is written and wrong every day after unless something sweeps the
 * collection nightly — and this deployment has no such sweep.
 *
 * These tests pin both halves of that: that the arithmetic is right, and that
 * a status a **human** decided is never overwritten by it.
 */

const DAY = asDay("2026-06-15T00:00:00.000Z");

const contract = (overrides = {}) => ({
  status: "active",
  startDate: asDay("2026-01-01"),
  endDate: null,
  renewalNoticeDays: 60,
  ...overrides,
});

// ── Contracts ───────────────────────────────────────────────────────────────

test("a permanent contract never expires", () => {
  assert.equal(contractStatusOn(contract({ endDate: null }), DAY), "active");
  assert.equal(contractDaysRemaining(contract({ endDate: null }), DAY), null);
});

test("a contract whose end date has passed reads as expired", () => {
  const ended = contract({ endDate: addDays(DAY, -1) });
  assert.equal(contractStatusOn(ended, DAY), "expired");
  assert.equal(contractDaysRemaining(ended, DAY), -1);
});

test("a contract inside its own notice window reads as expiring", () => {
  const soon = contract({ endDate: addDays(DAY, 30), renewalNoticeDays: 60 });
  assert.equal(contractStatusOn(soon, DAY), "expiring");
  assert.equal(contractDaysRemaining(soon, DAY), 30);
});

test("the window is the contract's own, not a global one", () => {
  // The same end date, two different agreements about how much notice a
  // renewal needs. A system-wide window would call both the same.
  const endDate = addDays(DAY, 30);
  assert.equal(
    contractStatusOn(contract({ endDate, renewalNoticeDays: 60 }), DAY),
    "expiring"
  );
  assert.equal(
    contractStatusOn(contract({ endDate, renewalNoticeDays: 14 }), DAY),
    "active"
  );
});

test("the last day of the window still counts as expiring", () => {
  const edge = contract({ endDate: addDays(DAY, 60), renewalNoticeDays: 60 });
  assert.equal(contractStatusOn(edge, DAY), "expiring");
});

test("the day the contract ends is not yet expired", () => {
  // Ending today means it is in force today. Off by one here would terminate
  // somebody's employment a day early.
  const endsToday = contract({ endDate: DAY });
  assert.equal(contractStatusOn(endsToday, DAY), "expiring");
  assert.equal(contractDaysRemaining(endsToday, DAY), 0);
});

test("a decided status is never overwritten by the dates", () => {
  // The point of storing the decision: no amount of arithmetic recovers it,
  // and no passage of time changes it.
  const past = { endDate: addDays(DAY, -400) };
  for (const status of ["draft", "terminated", "renewed", "cancelled"]) {
    assert.equal(
      contractStatusOn(contract({ ...past, status }), DAY),
      status,
      `${status} must survive its end date passing`
    );
  }
});

test("a draft from last year is still a draft, not expired", () => {
  // An unsigned contract did not expire — it was never in force.
  const stale = contract({ status: "draft", endDate: addDays(DAY, -200) });
  assert.equal(contractStatusOn(stale, DAY), "draft");
});

test("a contract with no notice days set falls back to the default window", () => {
  const noWindow = contract({ endDate: addDays(DAY, 45) });
  delete noWindow.renewalNoticeDays;
  assert.equal(contractStatusOn(noWindow, DAY), "expiring");
});

// ── Documents ───────────────────────────────────────────────────────────────

test("a document with no expiry is valid, not unknown", () => {
  // A degree certificate never expires. Flagging it would put a warning on
  // every list and train people to ignore the warnings.
  assert.equal(documentStatusOn({ expiresAt: null }, DAY), "valid");
  assert.equal(documentDaysRemaining({ expiresAt: null }, DAY), null);
});

test("an expired document reads as expired", () => {
  const document = { expiresAt: addDays(DAY, -3) };
  assert.equal(documentStatusOn(document, DAY), "expired");
  assert.equal(documentDaysRemaining(document, DAY), -3);
});

test("a document inside the window reads as expiring soon", () => {
  assert.equal(documentStatusOn({ expiresAt: addDays(DAY, 10) }, DAY), "expiringSoon");
});

test("the expiry window is the caller's", () => {
  // A visa needs more notice than a bank letter, and the caller is the one
  // building the list that knows which it is.
  const expiresAt = addDays(DAY, 45);
  assert.equal(documentStatusOn({ expiresAt }, DAY, 30), "valid");
  assert.equal(documentStatusOn({ expiresAt }, DAY, 90), "expiringSoon");
});

// ── Dates ───────────────────────────────────────────────────────────────────

test("a date is pinned to the calendar day, whatever time it carried", () => {
  // A contract that ends on the 31st ends on the 31st wherever the reader is.
  const morning = asDay("2026-06-15T01:30:00.000Z");
  const night = asDay("2026-06-15T23:45:00.000Z");
  assert.equal(morning.getTime(), night.getTime());
  assert.equal(morning.toISOString(), "2026-06-15T00:00:00.000Z");
});

test("day arithmetic crosses a daylight saving change without drifting", () => {
  // Pinned days are UTC, so a local clock change cannot make this 89 or 91.
  const from = asDay("2026-02-01");
  assert.equal(daysBetween(from, addDays(from, 90)), 90);
});

test("an unparseable date is refused rather than becoming Invalid Date", () => {
  assert.throws(() => asDay("the fifteenth", "startDate"), /startDate is not a valid date/);
});

test("an absent date is absent, not epoch", () => {
  for (const empty of [null, undefined, ""]) {
    assert.equal(asDay(empty), null);
  }
});

test("today is itself a pinned day", () => {
  const now = today();
  assert.equal(now.getUTCHours(), 0);
  assert.equal(now.getUTCMinutes(), 0);
});
