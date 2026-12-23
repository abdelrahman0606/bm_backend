/**
 * The rule that a posted journal entry is immutable, as a plain function.
 *
 * Kept out of the schema file's `pre('save')` hook so it can be exercised
 * without a database behind it. The hook is one line of plumbing over this;
 * this is the decision.
 */

/**
 * The only paths a posted entry may change.
 *
 * `status` and `reversedBy` are the reversal transition. `attachments` is
 * allowed because attaching the signed voucher to an entry that is already
 * posted is the normal way round — the entry is posted when the paperwork
 * arrives, not before — and an attachment changes no figure. The audit trail
 * records who attached what.
 */
const MUTABLE_WHEN_POSTED = Object.freeze([
  "status",
  "reversedBy",
  "reversalReason",
  "attachments",
  "updatedAt",
  "updatedBy",
]);

const _allowed = new Set(MUTABLE_WHEN_POSTED);

/**
 * The modified paths that a document loaded in `loadedStatus` may not change.
 *
 * Returns `[]` when the save is legitimate — including every save of a draft,
 * which this rule does not govern at all.
 */
const violations = (loadedStatus, modifiedPaths = []) => {
  if (loadedStatus !== "posted" && loadedStatus !== "reversed") return [];

  return modifiedPaths.filter((path) => !_allowed.has(String(path).split(".")[0]));
};

const message = (paths) =>
  `A posted journal entry is immutable; refused changes to: ${paths.join(
    ", "
  )}. Post a reversing or adjusting entry instead.`;

module.exports = { MUTABLE_WHEN_POSTED, violations, message };
