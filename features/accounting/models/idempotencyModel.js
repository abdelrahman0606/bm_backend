const mongoose = require("mongoose");

/**
 * The record that makes a financial operation safe to retry.
 *
 * A client whose connection drops after the server committed has no way to
 * know whether the payroll posted. It retries, and without this it posts
 * twice. So every operation that creates money movement claims a key first:
 * the unique index makes the second claim fail, and the service answers the
 * retry with the first attempt's result instead of doing the work again.
 *
 * The claim is inserted *before* the work and completed after, so a crash in
 * the middle leaves a `pending` row rather than a `completed` one — a retry
 * then sees an operation that may or may not have finished and says so,
 * instead of silently repeating it or silently skipping it.
 *
 * Rows expire after 30 days: long enough that no realistic retry outlives
 * them, short enough that the collection does not grow for ever.
 */
const idempotencySchema = new mongoose.Schema(
  {
    companyId: { type: String, required: true },

    /** `{operation}:{caller-supplied or derived reference}`. */
    key: { type: String, required: true },

    operation: { type: String, required: true, trim: true },

    status: {
      type: String,
      required: true,
      enum: ["pending", "completed", "failed"],
      default: "pending",
    },

    /** What the first attempt produced, so a retry can return it. */
    resultType: { type: String, default: null, trim: true },
    resultId: { type: String, default: null, trim: true },

    /** Why the first attempt failed, when it did. */
    error: { type: String, default: null },

    actorId: { type: String, default: null },

    createdAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
  },
  { timestamps: false }
);

idempotencySchema.index({ companyId: 1, key: 1 }, { unique: true });
idempotencySchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });

module.exports = mongoose.model("AccountingIdempotency", idempotencySchema);
