const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  LOAN_STATUSES,
  RECOVERY_METHODS,
} = require("../accountingConstants");

/**
 * Money the company has lent an employee and expects back out of pay: a loan
 * repaid over installments, or a salary advance recovered from the next run.
 *
 * **Why one model for both.** A loan and an advance differ in two things: the
 * account they post to, and how many installments they are recovered over.
 * Everything else — approval, disbursement, an outstanding balance that only
 * repayments may move, refusing to over-recover, the journal entry that must
 * be posted exactly once — is identical. Two collections would mean two
 * implementations of those rules and, in time, two different answers to
 * "what is outstanding?". `kind` chooses the account
 * (`employeeLoans` / `employeeAdvances`) and the default installment count;
 * the rules are written once. The client still shows them as two lists.
 *
 * **Interest is stated, not derived.** `interestAmount` is a figure an
 * administrator enters, not a rate this code compounds. The brief forbids
 * assuming formulas, and interest conventions (flat, reducing balance, with
 * or without fees, rounded how) are not something to guess inside a schema.
 * `interestRatePercent` is kept beside it purely as the documentation of how
 * that figure was arrived at.
 */
const installmentSchema = new mongoose.Schema(
  {
    /** 1-based, so an installment can be named in a message. */
    sequence: { type: Number, required: true, min: 1 },
    dueOn: { type: Date, required: true },
    amount: amountField(),
    paidAmount: amountField(),
    status: {
      type: String,
      enum: ["pending", "partial", "paid", "waived"],
      default: "pending",
    },
    /** The payroll item that settled it, once Phase 3 does the deducting. */
    payrollItemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingPayrollItem",
      default: null,
    },
  },
  { _id: false }
);

const repaymentSchema = new mongoose.Schema(
  {
    on: { type: Date, required: true },
    amount: amountField(),
    /** Where the money came from. `payroll` is written by the payroll run. */
    source: {
      type: String,
      enum: ["payroll", "cash", "bank", "waiver", "adjustment"],
      default: "payroll",
    },
    reference: { type: String, default: "", trim: true },
    /** The journal entry this repayment posted, when it posted one. */
    journalEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingJournalEntry",
      default: null,
    },
    recordedBy: { type: String, default: null },
    note: { type: String, default: "", trim: true },
  },
  { _id: false }
);

const employeeObligationSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    kind: { type: String, required: true, enum: ["loan", "advance"] },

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

    /** The company's own reference, if it uses one. Free text by design. */
    reference: { type: String, default: "", trim: true },

    principal: amountField(),
    interestAmount: amountField(),
    /** How `interestAmount` was arrived at. Never used to recompute it. */
    interestRatePercent: optionalAmountField(),

    currency: { type: String, required: true, uppercase: true, trim: true },

    status: { type: String, enum: LOAN_STATUSES, default: "draft" },

    requestedOn: { type: Date, required: true },
    purpose: { type: String, default: "", trim: true },

    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: "", trim: true },

    disbursedOn: { type: Date, default: null },
    /** The entry the disbursement posted. Set once, by the posting path only. */
    journalEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingJournalEntry",
      default: null,
    },

    recoveryMethod: {
      type: String,
      enum: RECOVERY_METHODS,
      default: "equalInstallments",
    },
    installmentCount: { type: Number, default: 1, min: 1, max: 600 },
    /** For `fixedAmountPerRun`. */
    installmentAmount: optionalAmountField(),
    /** For `percentOfNetPay`. Percent as typed: 10 means 10 %. */
    percentOfNetPay: optionalAmountField(),
    /** The first run that may recover from this. */
    recoveryStartsOn: { type: Date, default: null },

    schedule: { type: [installmentSchema], default: [] },
    repayments: { type: [repaymentSchema], default: [] },

    /** Both denormalized, and only the service's repayment path moves them. */
    totalRepaid: amountField(),
    outstanding: amountField(),

    settledOn: { type: Date, default: null },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

employeeObligationSchema.index({ companyId: 1, userId: 1, status: 1 });
employeeObligationSchema.index({ companyId: 1, kind: 1, status: 1 });
employeeObligationSchema.index(
  { companyId: 1, reference: 1 },
  { unique: true, partialFilterExpression: { reference: { $gt: "" } } }
);

/** What was lent, including interest: the figure recovery works against. */
employeeObligationSchema.methods.totalPayable = function totalPayable() {
  const money = require("../money");
  return money
    .decimal(this.principal)
    .plus(money.decimal(this.interestAmount))
    .toString();
};

/**
 * Whether anything may still be recovered.
 *
 * A cancelled or settled obligation is closed, and a draft one has not been
 * lent yet — neither may take a repayment.
 */
employeeObligationSchema.methods.isRecoverable = function isRecoverable() {
  return this.status === "disbursed";
};

module.exports = mongoose.model(
  "AccountingEmployeeObligation",
  employeeObligationSchema
);
