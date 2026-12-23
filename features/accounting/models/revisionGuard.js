/**
 * The rule that a salary revision is history, as a plain function.
 *
 * Kept out of the schema file for the same reason `postedGuard` is: the hook
 * is one line of plumbing, this is the decision, and a decision that can be
 * tested without a database gets tested.
 *
 * `updatedAt` is excluded because mongoose maintains it; a document that only
 * has its timestamp touched has not been rewritten.
 */
const IGNORED = Object.freeze(["updatedAt"]);

const _ignored = new Set(IGNORED);

/**
 * The modified paths that may not be changed on a saved revision.
 *
 * Returns `[]` for a brand-new document — appending is the only write this
 * collection allows, and it is allowed in full.
 */
const violations = (isNew, modifiedPaths = []) => {
  if (isNew) return [];
  return (modifiedPaths || []).filter((path) => !_ignored.has(String(path)));
};

/** The message a refused rewrite answers with. */
const message = (changed) =>
  `A salary revision is a historical record and cannot be changed (tried to change: ${changed.join(
    ", "
  )}). Record a new revision instead.`;

module.exports = { violations, message, IGNORED };
