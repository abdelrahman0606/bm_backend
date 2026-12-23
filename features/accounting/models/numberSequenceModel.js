const mongoose = require("mongoose");

const { accountingSchemaOptions, companyField } = require("./schemaHelpers");
const { SEQUENCE_KEYS, SEQUENCE_RESETS } = require("../accountingConstants");

/**
 * A document-numbering sequence.
 *
 * Financial documents need numbers that are unique, gapless within their
 * reset window and allocated under concurrency — two people posting at the
 * same instant must not both get `JE-000041`. So allocation is a single
 * atomic `findOneAndUpdate` with `$inc` (see `sequenceService`), never a
 * read-then-write, and the uniqueness is also enforced by a unique index on
 * the document itself so a bug here cannot produce a duplicate number.
 *
 * `periodKey` is what makes `yearly` and `monthly` resets work: the key is
 * part of the document's identity, so a new year simply allocates from a new
 * counter rather than resetting a shared one.
 */
const numberSequenceSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    key: { type: String, required: true, enum: SEQUENCE_KEYS },

    /**
     * The reset window this counter belongs to: `""` when the sequence never
     * resets, `"2026"` when yearly, `"2026-03"` when monthly.
     */
    periodKey: { type: String, required: true, default: "" },

    prefix: { type: String, default: "", trim: true },
    suffix: { type: String, default: "", trim: true },

    /** Zero padding of the numeric part. `4` gives `0041`. */
    padding: { type: Number, default: 5, min: 1, max: 12 },

    /** The next number to hand out. */
    nextValue: { type: Number, required: true, default: 1, min: 1 },

    resetPolicy: {
      type: String,
      required: true,
      enum: SEQUENCE_RESETS,
      default: "yearly",
    },
  },
  accountingSchemaOptions()
);

numberSequenceSchema.index(
  { companyId: 1, key: 1, periodKey: 1 },
  { unique: true }
);

module.exports = mongoose.model("AccountingNumberSequence", numberSequenceSchema);
