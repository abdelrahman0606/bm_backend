const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
} = require("./schemaHelpers");
const {
  PAYROLL_RUN_STATUSES,
  PAYROLL_EXCLUSION_REASONS,
  PAY_FREQUENCIES,
} = require("../accountingConstants");

/**
 * One employee left out of a run, and why.
 *
 * Stored on the run rather than inferred later. "Why was this person not
 * paid in March?" has to be answerable from the March run itself, long after
 * the profile that caused it has changed.
 */
const exclusionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    profileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingEmployeeFinancialProfile",
      default: null,
    },
    employeeNumber: { type: String, default: "", trim: true },
    name: { type: String, default: "", trim: true },
    reason: { type: String, required: true, enum: PAYROLL_EXCLUSION_REASONS },
    /** What the engine saw, in words, for the cases a reason cannot carry. */
    detail: { type: String, default: "", trim: true },
    excludedBy: { type: String, default: null },
  },
  { _id: false }
);

/**
 * The company-wide policy a run was computed under.
 *
 * Copied in, not referenced. A company that changes its proration basis in
 * July must not change what June's payslips say they were computed from —
 * and a payroll officer asked to justify a figure needs the policy that
 * produced it, not today's.
 */
const policySnapshotSchema = new mongoose.Schema(
  {
    prorationBasis: { type: String, required: true },
    fixedDivisor: { type: Number, default: 30 },
    deductAbsence: { type: Boolean, default: true },
    absenceDeductionMultiplier: { type: Number, default: 1 },
    deductUnpaidLeave: { type: Boolean, default: true },
    roundingMode: { type: String, default: "HALF_UP" },
    currencyPrecision: { type: Number, default: 2 },
    baseCurrency: { type: String, required: true, uppercase: true },
  },
  { _id: false }
);

/**
 * The accounts a run posts to, as they stood when it posted.
 *
 * Same reasoning as the policy: the chart can be re-pointed, and a posted
 * entry has to remain explicable from the run that made it.
 */
const accountMapSchema = new mongoose.Schema(
  {
    salaryExpense: { type: mongoose.Schema.Types.ObjectId, default: null },
    allowanceExpense: { type: mongoose.Schema.Types.ObjectId, default: null },
    overtimeExpense: { type: mongoose.Schema.Types.ObjectId, default: null },
    salaryPayable: { type: mongoose.Schema.Types.ObjectId, default: null },
    taxPayable: { type: mongoose.Schema.Types.ObjectId, default: null },
    employeeLoans: { type: mongoose.Schema.Types.ObjectId, default: null },
    employeeAdvances: { type: mongoose.Schema.Types.ObjectId, default: null },
    roundingDifference: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
  },
  { _id: false }
);

/**
 * A payroll run: one pay period, one currency, many payslips.
 *
 * The run is the document; the payslips are their own collection, because a
 * company with two thousand employees would otherwise have a document that
 * cannot be read, updated or indexed sensibly. The totals here are the sum
 * of the slips, written in the same transaction that writes them.
 *
 * **What makes a run safe to trust.** Three things, and they are enforced
 * rather than described:
 *
 *  1. A run in `draft` can be recomputed freely. Nothing depends on it.
 *  2. From `posted` onwards the run and its slips are immutable — the hook
 *     below refuses any save that touches a figure after posting. A mistake
 *     found later is corrected by reversing the entry and running again,
 *     which leaves both runs and both entries visible.
 *  3. The policy and the accounts are snapshotted, so a posted run explains
 *     itself without depending on settings that have since moved.
 */
const payrollRunSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** Allocated from the `payrollRun` sequence when the run is created. */
    number: { type: String, default: "", trim: true },

    /** What this run is for, in the operator's words. */
    title: { type: String, default: "", trim: true },

    /**
     * The pay period. Inclusive at both ends, stored as UTC days, because a
     * period that shifts with the reader's timezone would pay a different
     * number of days to the same person.
     */
    periodFrom: { type: Date, required: true },
    periodTo: { type: Date, required: true },

    /** The date the entry posts under, which decides the accounting period. */
    payDate: { type: Date, required: true },

    frequency: {
      type: String,
      enum: PAY_FREQUENCIES,
      default: "monthly",
    },

    /**
     * One currency per run.
     *
     * An employee paid in another currency is excluded with
     * `currencyMismatch` rather than converted: a payroll run that silently
     * applies an exchange rate to somebody's salary is a run nobody can
     * check.
     */
    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
    },

    /** Narrowing filters, kept so a recompute reproduces the same population. */
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingBranch",
      default: null,
    },
    departmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingDepartment",
      default: null,
    },

    status: {
      type: String,
      enum: PAYROLL_RUN_STATUSES,
      default: "draft",
      index: true,
    },

    policy: { type: policySnapshotSchema, required: true },
    accounts: { type: accountMapSchema, default: () => ({}) },

    /** Sums of the slips. Written with them, never computed on read. */
    employeeCount: { type: Number, default: 0, min: 0 },
    totalGross: amountField(),
    totalEarnings: amountField(),
    totalDeductions: amountField(),
    totalEmployerContributions: amountField(),
    totalTax: amountField(),
    totalLoanRecovery: amountField(),
    totalNet: amountField(),

    excluded: { type: [exclusionSchema], default: [] },

    /**
     * Employees the operator took out by hand, by user id.
     *
     * Held on the run so a recompute keeps the decision: recomputing a draft
     * must not quietly pay somebody the operator removed.
     */
    excludedUserIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },

    computedAt: { type: Date, default: null },
    computedBy: { type: String, default: null },

    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    approvalNote: { type: String, default: "", trim: true },

    /** The accrual entry: expense recognised, net owed to employees. */
    journalEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingJournalEntry",
      default: null,
    },
    postedBy: { type: String, default: null },
    postedAt: { type: Date, default: null },

    /** The payment entry: the net actually leaving cash or bank. */
    paymentEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingJournalEntry",
      default: null,
    },
    paidFrom: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      default: null,
    },
    paidBy: { type: String, default: null },
    paidAt: { type: Date, default: null },

    /** The reversal of the accrual entry, when a posted run is undone. */
    reversalEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingJournalEntry",
      default: null,
    },
    reversedBy: { type: String, default: null },
    reversedAt: { type: Date, default: null },
    reversalReason: { type: String, default: "", trim: true },

    cancelledBy: { type: String, default: null },
    cancelledAt: { type: Date, default: null },
    cancellationReason: { type: String, default: "", trim: true },

    note: { type: String, default: "", trim: true },
  },
  accountingSchemaOptions()
);

payrollRunSchema.index(
  { companyId: 1, periodFrom: 1, periodTo: 1, currency: 1, status: 1 },
  { name: "payroll_period_currency_status" }
);
payrollRunSchema.index({ companyId: 1, status: 1, payDate: -1 });
payrollRunSchema.index(
  { companyId: 1, number: 1 },
  { unique: true, partialFilterExpression: { number: { $gt: "" } } }
);

/**
 * Whether a run may still be recomputed.
 *
 * Only a draft. An approved run could in principle be recomputed and
 * re-approved, but then the figures somebody approved would not be the
 * figures that posted, and the approval would mean nothing.
 */
payrollRunSchema.methods.isRecomputable = function isRecomputable() {
  return this.status === "draft";
};

/** Whether the ledger already answers for this run. */
payrollRunSchema.methods.hasPosted = function hasPosted() {
  return (
    this.status === "posted" ||
    this.status === "paid" ||
    this.status === "reversed"
  );
};

/**
 * The paths a run that has already posted may still change.
 *
 * Everything that records what happened *after* the posting, and nothing that
 * changes what was posted. The same shape as `postedGuard` for entries and
 * `revisionGuard` for salary history, for the same reason: a rule that only
 * lives in a service is one careless update away from being bypassed.
 */
const POSTED_MUTABLE = Object.freeze([
  "status",
  "paymentEntryId",
  "paidFrom",
  "paidBy",
  "paidAt",
  "reversalEntryId",
  "reversedBy",
  "reversedAt",
  "reversalReason",
  "note",
  "updatedAt",
]);

payrollRunSchema.statics.POSTED_MUTABLE = POSTED_MUTABLE;

/**
 * Names the modified paths a posted run is not allowed to touch.
 *
 * Exported as a pure function so it is testable without a database, which is
 * the only way a guard like this gets tested at all.
 */
payrollRunSchema.statics.violations = function violations(
  status,
  modifiedPaths = []
) {
  if (status !== "posted" && status !== "paid" && status !== "reversed") {
    return [];
  }
  return modifiedPaths.filter((path) => {
    const root = String(path).split(".")[0];
    return !POSTED_MUTABLE.includes(root);
  });
};

/**
 * Remembers the status the run was loaded with.
 *
 * The guard has to judge a save by the status the run *had*, not the one it
 * is being given: the save that posts a run is the save that writes its
 * figures, and it arrives with `status: "posted"` already set. `$locals` is
 * the documented place for this, rather than reaching into mongoose's
 * internals for the prior document.
 */
payrollRunSchema.post("init", function rememberStatus() {
  this.$locals.loadedStatus = this.status;
});

payrollRunSchema.pre("save", function guardPosted(next) {
  if (this.isNew) return next();

  const offending = payrollRunSchema.statics.violations(
    this.$locals.loadedStatus ?? this.status,
    this.modifiedPaths()
  );

  if (offending.length > 0) {
    return next(
      new Error(
        "A posted payroll run is immutable. Reverse its journal entry and " +
          `run the period again instead of editing: ${offending.join(", ")}`
      )
    );
  }
  return next();
});

module.exports = mongoose.model(
  "AccountingPayrollRun",
  payrollRunSchema,
  "accounting_payroll_runs"
);
