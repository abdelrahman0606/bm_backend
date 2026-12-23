/**
 * The rule that an issued document is immutable, as a plain function.
 *
 * `postedGuard` says it for journal entries, where the mutable set is fixed.
 * Invoices, bills, expenses and payments need the same rule with their own
 * sets: once a document has posted there is a ledger entry behind it, and
 * editing the document would leave the two disagreeing with nobody to say
 * which is right. What stays mutable is only what the posting does not
 * assert — how much of it has been paid, what was attached, and the reversal
 * transition itself.
 *
 * Kept free of mongoose so it can be exercised without a database.
 */

/** A guard for a document whose drafts are editable and whose rest is not. */
const guardFor = ({ draftStatuses, mutable }) => {
  const drafts = new Set(draftStatuses);
  const allowed = new Set([...mutable, "updatedAt", "updatedBy"]);

  /**
   * The modified paths a document loaded in `loadedStatus` may not change.
   * Returns `[]` for every save of a draft, which this rule does not govern.
   */
  const violations = (loadedStatus, modifiedPaths = []) => {
    if (!loadedStatus || drafts.has(loadedStatus)) return [];
    return modifiedPaths.filter(
      (path) => !allowed.has(String(path).split(".")[0])
    );
  };

  return { violations, allowed: [...allowed] };
};

const message = (label, paths) =>
  `${label} has been issued and is immutable; refused changes to: ${paths.join(
    ", "
  )}. Reverse it and issue a corrected one instead.`;

module.exports = { guardFor, message };
