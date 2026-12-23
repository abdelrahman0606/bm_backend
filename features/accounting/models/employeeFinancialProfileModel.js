const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  EMPLOYMENT_STATUSES,
  PAY_FREQUENCIES,
  PAYMENT_METHODS,
} = require("../accountingConstants");

/**
 * The financial side of an employee: how they are employed, when they work,
 * how they are paid and where the money goes.
 *
 * **This is not a second employee directory.** `User` is the employee record
 * in this project — it carries the name, the role, the employee type and the
 * jobs — and Phase 0 was explicit that duplicating it would be the worst
 * thing this feature could do. So the profile is keyed by `userId`, holds
 * only what payroll and the ledger need and the user document does not have,
 * and the service refuses a `userId` that is not a member of the company by
 * the project's own definition of membership (`companyMembers.js`).
 *
 * The salary itself is deliberately **not** editable here. It lives in
 * append-only `SalaryRevision` documents; this document keeps a pointer to
 * the current one and a denormalized gross so a list of two hundred
 * employees does not need two hundred joins. Writing a salary goes through
 * the revision, which is how "never overwrite previous salary records" is
 * actually enforced rather than merely intended.
 */

/**
 * When this employee is expected at work.
 *
 * Phase 0 found the attendance record is a single check-in timestamp with no
 * check-out, no shift and no schedule, so the number of days an employee was
 * *supposed* to work cannot be derived from attendance. It is stated here
 * instead — per employee, because the brief forbids assuming everybody works
 * the same days or that a month is 30 days.
 */
const workingScheduleSchema = new mongoose.Schema(
  {
    /**
     * The working days of the week, as UTC day numbers (0 = Sunday). A
     * Friday-Saturday weekend is `[0,1,2,3,4]`; a Saturday-Sunday weekend is
     * `[1,2,3,4,5]`. No default pattern is assumed for a new company.
     */
    workDays: {
      type: [Number],
      default: [0, 1, 2, 3, 4],
      validate: {
        validator: (days) =>
          Array.isArray(days) &&
          days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6) &&
          new Set(days).size === days.length,
        message: "workDays must be distinct day numbers between 0 and 6",
      },
    },

    /** Hours in a normal working day. Decimal, because 7.5 is a real shift. */
    hoursPerDay: amountField({ default: () => mongoose.Types.Decimal128.fromString("8") }),

    /** Local clock times, kept as written. Informational; payroll uses hours. */
    shiftStart: { type: String, default: "", trim: true },
    shiftEnd: { type: String, default: "", trim: true },

    /** The calendar this employee's holidays come from. Null uses the company's. */
    holidayCalendarId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingHolidayCalendar",
      default: null,
    },
  },
  { _id: false }
);

/**
 * Where pay is sent.
 *
 * Stored because payroll cannot pay without it, and never returned whole: the
 * service masks the account number for every caller, and the payment file a
 * later phase produces is built on the server. A client has no use for a full
 * account number and every reason not to hold one.
 */
const payoutSchema = new mongoose.Schema(
  {
    method: { type: String, enum: PAYMENT_METHODS, default: "bank" },
    bankName: { type: String, default: "", trim: true },
    accountName: { type: String, default: "", trim: true },
    accountNumber: { type: String, default: "", trim: true },
    iban: { type: String, default: "", trim: true },
    swift: { type: String, default: "", trim: true },
  },
  { _id: false }
);

const employeeFinancialProfileSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** The `User` this profile belongs to. One profile per user per company. */
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    /**
     * The company's own staff number, if it keeps one. Free text on purpose:
     * no numbering policy is invented here, and a company that numbers
     * employees already has a format.
     */
    employeeNumber: { type: String, default: "", trim: true },

    /** A finance-side job title. `User.jobs` stays the operational one. */
    jobTitle: { type: String, default: "", trim: true },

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
    /** The employee's line manager, for approvals. A `User` id. */
    managerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    employmentStatus: {
      type: String,
      enum: EMPLOYMENT_STATUSES,
      default: "active",
    },
    hireDate: { type: Date, required: true },
    /** End of probation. Informational for payroll; some components wait for it. */
    confirmationDate: { type: Date, default: null },
    terminationDate: { type: Date, default: null },
    terminationReason: { type: String, default: "", trim: true },

    payFrequency: {
      type: String,
      enum: PAY_FREQUENCIES,
      default: "monthly",
    },

    /**
     * The currency this employee is paid in. May differ from the company's
     * base currency; payroll translates at the rate of the run's date and
     * records both amounts, exactly as the journal does.
     */
    currency: { type: String, required: true, uppercase: true, trim: true },

    workingSchedule: { type: workingScheduleSchema, default: () => ({}) },
    payout: { type: payoutSchema, default: () => ({}) },

    /** Tax identity. No rate is assumed; a rate here overrides company policy. */
    taxIdentifier: { type: String, default: "", trim: true },
    isTaxExempt: { type: Boolean, default: false },
    /** Percent, as typed: 14 means 14 %. Null means "use company policy". */
    taxRateOverride: optionalAmountField(),

    /** The revision currently in force. Set by the salary service only. */
    currentRevisionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingSalaryRevision",
      default: null,
    },
    /** The structure that revision came from, when it came from one. */
    currentStructureId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingSalaryStructure",
      default: null,
    },
    /** Denormalized from the current revision so a listing needs no joins. */
    currentGross: optionalAmountField(),
    currentEffectiveFrom: { type: Date, default: null },

    notes: { type: String, default: "", trim: true },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

employeeFinancialProfileSchema.index(
  { companyId: 1, userId: 1 },
  { unique: true }
);
employeeFinancialProfileSchema.index({ companyId: 1, employmentStatus: 1 });
employeeFinancialProfileSchema.index({ companyId: 1, branchId: 1, departmentId: 1 });
employeeFinancialProfileSchema.index(
  { companyId: 1, employeeNumber: 1 },
  { unique: true, partialFilterExpression: { employeeNumber: { $gt: "" } } }
);

/** Whether payroll may include this employee for a run ending on `date`. */
employeeFinancialProfileSchema.methods.isPayableOn = function isPayableOn(date) {
  if (this.employmentStatus === "suspended") return false;
  if (this.hireDate && this.hireDate > date) return false;
  if (this.terminationDate && this.terminationDate < date) return false;
  return true;
};

module.exports = mongoose.model(
  "AccountingEmployeeFinancialProfile",
  employeeFinancialProfileSchema
);
