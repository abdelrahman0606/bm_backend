const {
  DEFAULT_RENEWAL_NOTICE_DAYS,
  DEFAULT_EXPIRY_WINDOW_DAYS,
} = require("../hrConstants");
const { today, daysBetween } = require("./hrDates");

/**
 * Derived status, for contracts and for documents.
 *
 * Both answer the same question — *is this still good, and for how much
 * longer* — and both answer it from a date rather than from a stored flag.
 *
 * The reason is worth stating once, because it is the design decision this
 * feature rests on: a stored `expiring` is a claim about the relationship
 * between a date and *now*, and `now` moves. Writing it means it is correct
 * on the day it is written and wrong every day after, unless something sweeps
 * the whole collection nightly to rewrite it. This deployment has no such
 * sweep, and adding one would mean a contract's status depended on whether a
 * cron job ran. Deriving it means the answer is right every time it is read,
 * at the cost of a few arithmetic operations the database was going to spend
 * on an index lookup anyway.
 *
 * What **is** stored is the part a human decided: a contract was terminated,
 * cancelled, or superseded by a renewal. No amount of arithmetic recovers
 * that, and no passage of time changes it.
 */

/**
 * The status to show for `contract`, as of `asOf`.
 *
 * A decided status always wins. A `draft` stays a draft however old it is —
 * an unsigned contract from last year did not "expire", it was never in
 * force — and a `terminated` contract does not become `expired` when its
 * original end date passes.
 *
 * Only an `active` contract is re-read from its dates:
 *
 *  - no end date (a permanent contract) → `active`, forever;
 *  - end date in the past → `expired`;
 *  - end date within the contract's own notice window → `expiring`;
 *  - otherwise → `active`.
 *
 * The window is the contract's `renewalNoticeDays`, because how long a
 * renewal takes to agree is a property of that contract, not of the system.
 */
const contractStatusOn = (contract, asOf = today()) => {
  const stored = String(contract?.status || "draft");
  if (stored !== "active") return stored;

  const endDate = contract.endDate ? new Date(contract.endDate) : null;
  if (!endDate) return "active";

  const remaining = daysBetween(asOf, endDate);
  if (remaining < 0) return "expired";

  const window = Number.isFinite(Number(contract.renewalNoticeDays))
    ? Number(contract.renewalNoticeDays)
    : DEFAULT_RENEWAL_NOTICE_DAYS;

  return remaining <= window ? "expiring" : "active";
};

/**
 * Days until `contract` ends, or null for one with no end date.
 *
 * Negative once it has ended, which is what a list wants: "47 days overdue"
 * and "47 days left" are not the same row.
 */
const contractDaysRemaining = (contract, asOf = today()) => {
  if (!contract?.endDate) return null;
  return daysBetween(asOf, new Date(contract.endDate));
};

/**
 * The status to show for a document, as of `asOf`.
 *
 * A document with no expiry reads `valid`, not "unknown": a degree
 * certificate never expires, and flagging it would put a warning on a list
 * that is supposed to draw the eye to the passport that actually needs one.
 *
 * `windowDays` is the caller's, because what counts as soon depends on what
 * the document is — a visa needs more notice than a bank letter — and the
 * caller is the one who knows which list is being built.
 */
const documentStatusOn = (
  document,
  asOf = today(),
  windowDays = DEFAULT_EXPIRY_WINDOW_DAYS
) => {
  const expiresAt = document?.expiresAt ? new Date(document.expiresAt) : null;
  if (!expiresAt) return "valid";

  const remaining = daysBetween(asOf, expiresAt);
  if (remaining < 0) return "expired";
  return remaining <= Number(windowDays) ? "expiringSoon" : "valid";
};

/** Days until a document expires, or null when it does not. */
const documentDaysRemaining = (document, asOf = today()) => {
  if (!document?.expiresAt) return null;
  return daysBetween(asOf, new Date(document.expiresAt));
};

module.exports = {
  contractStatusOn,
  contractDaysRemaining,
  documentStatusOn,
  documentDaysRemaining,
};
