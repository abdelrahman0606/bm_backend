const mongoose = require("mongoose");

const revisionGuard = require("./revisionGuard");
const {
  accountingSchemaOptions,
  companyField,
  amountField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  COMPONENT_KINDS,
  COMPONENT_CALCULATIONS,
  REVISION_REASONS,
} = require("../accountingConstants");

/**
 * What an employee's pay was, from a date, and why it changed.
 *
 * This collection is **append-only**, and that is enforced rather than
 * documented: the hook below refuses any save that modifies an existing
 * document. The brief's rule is "never overwrite previous salary records",
 * and a schema that merely *intends* that is one careless `findOneAndUpdate`
 * away from losing somebody's salary history.
 *
 * A correction is a new revision with `reason: "correction"`, which is the
 * same shape as a raise and leaves both figures visible — exactly as the
 * ledger corrects a posted entry with a reversal rather than an edit.
 *
 * Each line carries the component's code, name and kind **copied at the time
 * of the revision**. A component renamed next year must not silently rewrite
 * what last year's revision said, and a slip reprinted from history reads
 * without joining to anything.
 */
const revisionLineSchema = new mongoose.Schema(
  {
    componentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingSalaryComponent",
      required: true,
    },
    code: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    kind: { type: String, required: true, enum: COMPONENT_KINDS },
    calculation: {
      type: String,
      required: true,
      enum: COMPONENT_CALCULATIONS,
    },

    /** An amount for `fixed`, a percent for the percentage calculations. */
    value: amountField(),

    /** The flags as they stood, for the same reason the names are copied. */
    isTaxable: { type: Boolean, default: false },
    isProratable: { type: Boolean, default: true },
    isPartOfOvertimeBase: { type: Boolean, default: false },
    isPartOfEndOfServiceBase: { type: Boolean, default: false },

    sortOrder: { type: Number, default: 100 },
  },
  { _id: false }
);

const salaryRevisionSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    profileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingEmployeeFinancialProfile",
      required: true,
    },

    /**
     * The UTC calendar day this pay takes effect. Two revisions may not share
     * one for the same employee: "which was in force on the 1st?" has to have
     * one answer.
     */
    effectiveFrom: { type: Date, required: true },

    /** The structure it was built from, when it was built from one. */
    structureId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingSalaryStructure",
      default: null,
    },
    /** The structure's code and name as they stood, for the same reason. */
    structureCode: { type: String, default: "", trim: true },
    structureName: { type: String, default: "", trim: true },

    currency: { type: String, required: true, uppercase: true, trim: true },

    lines: { type: [revisionLineSchema], default: [] },

    /**
     * The sum of the fixed earning lines, for listings and comparisons.
     * Percentage and per-day lines cannot be summed without a payroll run's
     * inputs, so `grossIsComplete` says whether this figure is the whole
     * story — a number that silently omits half the pay would be worse than
     * no number.
     */
    gross: amountField(),
    grossIsComplete: { type: Boolean, default: true },

    reason: { type: String, required: true, enum: REVISION_REASONS },
    note: { type: String, default: "", trim: true },

    /** What the previous gross was, so a history reads as a sequence of changes. */
    previousGross: optionalAmountField(),
    previousRevisionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingSalaryRevision",
      default: null,
    },

    recordedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

salaryRevisionSchema.index(
  { companyId: 1, userId: 1, effectiveFrom: -1 },
  { unique: true }
);

/**
 * Append-only, enforced.
 *
 * Mongoose 9 removed callback-style document middleware, so this is an async
 * hook that throws — the same shape the journal entry's posted guard uses.
 */
salaryRevisionSchema.pre("save", async function refuseRewrite() {
  const changed = revisionGuard.violations(this.isNew, this.modifiedPaths());
  if (changed.length === 0) return;
  throw new Error(revisionGuard.message(changed));
});

module.exports = mongoose.model(
  "AccountingSalaryRevision",
  salaryRevisionSchema
);
