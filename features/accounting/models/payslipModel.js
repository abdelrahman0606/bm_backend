const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  PAYSLIP_LINE_KINDS,
  COMPONENT_CALCULATIONS,
  LEAVE_PAY_KINDS,
  OVERTIME_KINDS,
} = require("../accountingConstants");

/**
 * One line on a payslip.
 *
 * Every figure the engine arrived at is a line, including the ones no
 * component defined: proration, absence, unpaid leave, overtime, loan
 * recovery, tax and rounding. A payslip whose net cannot be re-derived by
 * adding up its own lines is a payslip nobody can check, so the engine
 * writes a line for every step and `payslipModel.recompute` adds them back
 * up to prove it.
 *
 * `basis` and `rate` are kept beside `amount` because "SAR 1,200" answers
 * nothing. "25% of a basic of SAR 4,800" answers the question the employee
 * actually asks.
 */
const payslipLineSchema = new mongoose.Schema(
  {
    kind: { type: String, required: true, enum: PAYSLIP_LINE_KINDS },

    /** Null for the lines the engine produces rather than a component. */
    componentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingSalaryComponent",
      default: null,
    },

    /** Copied, never joined — the slip must read on its own in ten years. */
    code: { type: String, default: "", trim: true },
    name: { type: String, default: "", trim: true },

    calculation: {
      type: String,
      enum: [...COMPONENT_CALCULATIONS, "engine"],
      default: "engine",
    },

    /** What the rate was applied to. Null when the line is a flat amount. */
    basis: optionalAmountField(),
    /** A percentage, a daily rate, an hourly rate, or a multiplier. */
    rate: optionalAmountField(),
    /** Days or hours, when the line is counted rather than stated. */
    quantity: optionalAmountField(),

    /**
     * The amount, positive for every kind but one.
     *
     * The `kind` says which way a line pulls, so the figure itself does not
     * need a sign: a deduction of 500 is written 500, not −500. Signed amounts
     * invite a sum that is accidentally right and a presentation that is
     * accidentally wrong.
     *
     * `rounding` is the exception, and has to be. Its name does not say which
     * way it went — a net of 5217.39 rounds *down* to 5217 and up from
     * 5216.61 — so the sign is the only thing that can carry the direction,
     * and `recompute` below adds it as it finds it.
     */
    amount: amountField(),

    isTaxable: { type: Boolean, default: false },
    isProratable: { type: Boolean, default: true },

    /** What the engine did, in words, for the slip's own explanation column. */
    note: { type: String, default: "", trim: true },

    sortOrder: { type: Number, default: 100 },
  },
  { _id: false }
);

/** Approved leave inside the period, as it was counted. */
const leaveTakenSchema = new mongoose.Schema(
  {
    requestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingLeaveRequest",
      required: true,
    },
    leaveTypeCode: { type: String, default: "", trim: true },
    leaveTypeName: { type: String, default: "", trim: true },
    payKind: { type: String, enum: LEAVE_PAY_KINDS, default: "paid" },
    paidPercent: optionalAmountField(),
    /** The days of this request that fall inside *this* period. */
    days: amountField(),
    unpaidDays: amountField(),
  },
  { _id: false }
);

/** Approved overtime inside the period, grouped by kind as it was priced. */
const overtimeTakenSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: OVERTIME_KINDS, required: true },
    hours: amountField(),
    multiplier: amountField(),
    hourlyRate: amountField(),
    amount: amountField(),
    recordIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId }],
      default: [],
    },
  },
  { _id: false }
);

/** A loan or advance installment this run recovered. */
const recoverySchema = new mongoose.Schema(
  {
    obligationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingEmployeeObligation",
      required: true,
    },
    kind: { type: String, enum: ["loan", "advance"], required: true },
    reference: { type: String, default: "", trim: true },
    /** Null when the method is not installment-based. */
    installmentSequence: { type: Number, default: null },
    amount: amountField(),
    /** What was still owed before this run took its share. */
    outstandingBefore: amountField(),
    outstandingAfter: amountField(),
  },
  { _id: false }
);

/**
 * How many days of the period this employee was actually due, and for what.
 *
 * The divisor is here because it is the single most contested number on a
 * payslip. A company on `scheduledWorkingDays` and one on a fixed divisor of
 * 30 pay different amounts for the same two days of unpaid leave, and the
 * slip has to say which was used.
 */
const attendanceSchema = new mongoose.Schema(
  {
    calendarDays: { type: Number, default: 0 },
    scheduledDays: amountField(),
    weekendDays: { type: Number, default: 0 },
    holidayDays: { type: Number, default: 0 },

    /** Days the employee was employed for, inside the period. */
    employedDays: amountField(),
    paidLeaveDays: amountField(),
    unpaidLeaveDays: amountField(),
    absentDays: amountField(),
    payableDays: amountField(),

    /** The proration divisor, and the basis that produced it. */
    prorationBasis: { type: String, default: "" },
    prorationDivisor: amountField(),
    /** True when the employee was due the whole period and nothing is prorated. */
    isFullPeriod: { type: Boolean, default: true },
  },
  { _id: false }
);

/**
 * One employee's pay for one period: the frozen snapshot.
 *
 * This is the document the brief's rule is about — "finalized payroll keeps
 * its own snapshot; a later salary change cannot alter a historical payslip".
 * Everything needed to reprint it is copied in: the employee's name and
 * number, the revision it was computed from **and that revision's lines**,
 * the working schedule, the policy's divisor, the leave and overtime that
 * fed it, and the loan installments it recovered. Reprinting joins to
 * nothing.
 *
 * A slip is never edited. It belongs to a run, and a run that has posted is
 * immutable; correcting a slip means reversing the run's entry and running
 * the period again, which leaves both slips readable side by side.
 */
const payslipSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    runId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingPayrollRun",
      required: true,
      index: true,
    },

    /** Copied from the run so a slip can be read without loading it. */
    periodFrom: { type: Date, required: true },
    periodTo: { type: Date, required: true },
    payDate: { type: Date, required: true },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      minlength: 3,
      maxlength: 3,
    },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    profileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingEmployeeFinancialProfile",
      required: true,
    },

    /** The employee as they were. Not a join: a name can change. */
    employeeNumber: { type: String, default: "", trim: true },
    employeeName: { type: String, default: "", trim: true },
    jobTitle: { type: String, default: "", trim: true },
    branchName: { type: String, default: "", trim: true },
    departmentName: { type: String, default: "", trim: true },
    hireDate: { type: Date, default: null },
    terminationDate: { type: Date, default: null },

    /**
     * The salary this was computed from, and its lines copied in.
     *
     * The pointer alone would not be enough: a revision is append-only, but
     * a slip that has to join to it to be printed is a slip that breaks if
     * the revision is ever archived. Both are kept.
     */
    revisionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingSalaryRevision",
      default: null,
    },
    revisionEffectiveFrom: { type: Date, default: null },
    structureCode: { type: String, default: "", trim: true },
    structureName: { type: String, default: "", trim: true },

    /** The working week this was computed against. */
    workDays: { type: [Number], default: [] },
    hoursPerDay: amountField(),

    attendance: { type: attendanceSchema, default: () => ({}) },

    lines: { type: [payslipLineSchema], default: [] },

    leaveTaken: { type: [leaveTakenSchema], default: [] },
    overtimeTaken: { type: [overtimeTakenSchema], default: [] },
    recoveries: { type: [recoverySchema], default: [] },

    /** The totals, each the sum of the lines of its kinds. */
    grossEarnings: amountField(),
    totalDeductions: amountField(),
    employerContributions: amountField(),
    taxableGross: amountField(),
    taxAmount: amountField(),
    overtimeAmount: amountField(),
    absenceDeduction: amountField(),
    unpaidLeaveDeduction: amountField(),
    loanRecovery: amountField(),
    roundingAdjustment: amountField(),
    netPay: amountField(),

    /** The rate used to price an overtime hour, derived and kept. */
    hourlyRate: amountField(),
    dailyRate: amountField(),

    payoutMethod: { type: String, default: "bank" },
    payoutBankName: { type: String, default: "", trim: true },
    /** The tail only, as the profile stores it. Never a full account number. */
    payoutAccountTail: { type: String, default: "", trim: true },

    /** Anything the engine could not settle, in words, for the operator. */
    warnings: { type: [String], default: [] },

    note: { type: String, default: "", trim: true },
  },
  accountingSchemaOptions()
);

payslipSchema.index({ companyId: 1, runId: 1, userId: 1 }, { unique: true });
payslipSchema.index({ companyId: 1, userId: 1, periodFrom: -1 });

/**
 * Adds the slip's own lines back up.
 *
 * The engine computes the totals as it goes; this re-derives them from the
 * lines, so a test — and the service, before it writes — can assert that the
 * slip explains itself. A slip whose stated net does not equal the net its
 * lines imply is a bug, and this is how it is caught rather than shipped.
 *
 * Pure, and takes plain line objects, so it runs without a database.
 */
payslipSchema.statics.recompute = function recompute(lines = [], decimalOf) {
  const zero = decimalOf("0");
  const totals = {
    grossEarnings: zero,
    totalDeductions: zero,
    employerContributions: zero,
    overtimeAmount: zero,
    absenceDeduction: zero,
    unpaidLeaveDeduction: zero,
    loanRecovery: zero,
    taxAmount: zero,
    roundingAdjustment: zero,
  };

  for (const line of lines) {
    const amount = decimalOf(line.amount);
    switch (line.kind) {
      case "earning":
        totals.grossEarnings = totals.grossEarnings.plus(amount);
        break;
      case "overtime":
        totals.grossEarnings = totals.grossEarnings.plus(amount);
        totals.overtimeAmount = totals.overtimeAmount.plus(amount);
        break;
      case "deduction":
        totals.totalDeductions = totals.totalDeductions.plus(amount);
        break;
      case "tax":
        totals.totalDeductions = totals.totalDeductions.plus(amount);
        totals.taxAmount = totals.taxAmount.plus(amount);
        break;
      case "absence":
        totals.totalDeductions = totals.totalDeductions.plus(amount);
        totals.absenceDeduction = totals.absenceDeduction.plus(amount);
        break;
      case "unpaidLeave":
        totals.totalDeductions = totals.totalDeductions.plus(amount);
        totals.unpaidLeaveDeduction =
          totals.unpaidLeaveDeduction.plus(amount);
        break;
      case "loanRecovery":
      case "advanceRecovery":
        totals.totalDeductions = totals.totalDeductions.plus(amount);
        totals.loanRecovery = totals.loanRecovery.plus(amount);
        break;
      case "employerContribution":
        // Not the employee's money, so it is not in the gross and not in the
        // deductions. It is a cost to the company and posts as one.
        totals.employerContributions =
          totals.employerContributions.plus(amount);
        break;
      case "rounding":
        totals.roundingAdjustment = totals.roundingAdjustment.plus(amount);
        break;
      default:
        break;
    }
  }

  return {
    ...totals,
    netPay: totals.grossEarnings
      .minus(totals.totalDeductions)
      .plus(totals.roundingAdjustment),
  };
};

module.exports = mongoose.model(
  "AccountingPayslip",
  payslipSchema,
  "accounting_payslips"
);
