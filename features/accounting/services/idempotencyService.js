const Idempotency = require("../models/idempotencyModel");
const ApiError = require("../../../utils/apiError");

/**
 * Makes a financial operation safe to retry.
 *
 * Use it like this:
 *
 * ```js
 * const result = await idempotency.run(
 *   { companyId, operation: "journal.post", reference: entryId, actorId },
 *   async () => ({ resultType: "journalEntry", resultId: posted.id, value: posted })
 * );
 * ```
 *
 * The claim is inserted before `work` runs. If the key already exists:
 *
 *  - `completed` → the first attempt's `{resultType, resultId}` is returned
 *    with `replayed: true`, and `work` does not run. The caller loads and
 *    returns the existing document, so a retry is indistinguishable from the
 *    original success — which is the whole point.
 *  - `pending` → an attempt is still running or died mid-flight. Refused with
 *    409 rather than guessed at: repeating it might double-post, and skipping
 *    it might lose the operation, so the only honest answer is "ask again".
 *  - `failed` → the claim is released and the work is retried, because a
 *    failure that committed nothing is a failure worth retrying.
 */

const _key = (operation, reference) => `${operation}:${reference}`;

/**
 * Runs `work` at most once for `{companyId, operation, reference}`.
 *
 * `work` must return `{resultType, resultId, value}`. Everything it does
 * should be inside whatever transaction the caller opened — this service
 * records *that* it ran, it does not make it atomic.
 */
const run = async ({ companyId, operation, reference, actorId = null }, work) => {
  const key = _key(operation, reference);
  const company = String(companyId);

  let claim;
  try {
    claim = await Idempotency.create({
      companyId: company,
      key,
      operation,
      status: "pending",
      actorId: actorId ? String(actorId) : null,
    });
  } catch (error) {
    // 11000 is the unique index: somebody got here first.
    if (error && error.code === 11000) {
      const existing = await Idempotency.findOne({ companyId: company, key });

      if (existing && existing.status === "completed") {
        return {
          replayed: true,
          resultType: existing.resultType,
          resultId: existing.resultId,
          value: null,
        };
      }

      if (existing && existing.status === "pending") {
        throw new ApiError(
          "The same operation is already in progress. Wait for it to finish and check the result before retrying.",
          409
        );
      }

      // `failed`: release the claim and fall through to retry.
      if (existing) await Idempotency.deleteOne({ _id: existing._id });
      return run({ companyId, operation, reference, actorId }, work);
    }
    throw error;
  }

  try {
    const outcome = await work();
    claim.status = "completed";
    claim.resultType = outcome && outcome.resultType ? outcome.resultType : null;
    claim.resultId = outcome && outcome.resultId ? String(outcome.resultId) : null;
    claim.completedAt = new Date();
    await claim.save();

    return {
      replayed: false,
      resultType: claim.resultType,
      resultId: claim.resultId,
      value: outcome ? outcome.value : null,
    };
  } catch (error) {
    // The work failed, so the key must not block a corrected retry. The row
    // is kept (rather than deleted) with the reason, because "this failed
    // before, and why" is worth having; `run` releases it on the next attempt.
    claim.status = "failed";
    claim.error = String(error && error.message ? error.message : error);
    claim.completedAt = new Date();
    await claim.save().catch(() => null);
    throw error;
  }
};

/** Whether this operation has already completed, without claiming it. */
const completedResult = async ({ companyId, operation, reference }) => {
  const existing = await Idempotency.findOne({
    companyId: String(companyId),
    key: _key(operation, reference),
    status: "completed",
  });
  return existing
    ? { resultType: existing.resultType, resultId: existing.resultId }
    : null;
};

module.exports = { run, completedResult, _key };
