const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  PERIOD_LENGTHS,
  DEFAULT_ACCOUNT_KEYS,
  MAX_CURRENCY_PRECISION,
} = require("../accountingConstants");

/**
 * One company's accounting configuration.
 *
 * Everything a calculation would otherwise be tempted to assume lives here:
 * the base currency and its precision, where the fiscal year starts, how
 * periods are cut, the date before which nothing may be touched, which
 * account each kind of automatic entry posts to, and the payroll policies
 * that decide how a month's salary is prorated.
 *
 * There is deliberately **no default base currency** and no default fiscal
 * year start. A company that has not configured accounting cannot post, and
 * that is the correct behaviour: a ledger opened with a guessed currency is
 * worse than no ledger.
 */

/**
 * The accounts automatic entries use.
 *
 * A map rather than named fields, because the set grows with each phase and
 * a company configures only the ones its workflows actually reach. Values are
 * `ChartOfAccount` ids; keys are checked against [DEFAULT_ACCOUNT_KEYS] by
 * the service, so a typo cannot create a silent third account slot.
 */
const defaultAccountsSchema = new mongoose.Schema(
  {},
  { _id: false, strict: false }
);

/**
 * Payroll policy. Read by the payroll engine in Phase 3; stored here from
 * Phase 1 so that nothing in the engine ever has a constant of its own.
 *
 * `prorationBasis` is the one that matters most. "Divide by 30" is a
 * convention, not a law, and a company that pays by actual calendar days,
 * by scheduled working days, or by a fixed divisor all get a different
 * answer for the same absence.
 */
/**
 * One band of a progressive payroll tax.
 *
 * `upTo` null is the top band, which has no ceiling. Amounts are in the
 * base currency and the bands are read in order.
 */
const taxBracketSchema = new mongoose.Schema(
  {
    upTo: optionalAmountField(),
    percent: amountField(),
  },
  { _id: false }
);

/**
 * How payroll tax is worked out — or that it is not.
 *
 * The default is `none`, and that is deliberate. The brief's rule is "never
 * assume fixed tax percentages", and a default rate of any value would be
 * this code deciding a thing that is law in the company's own jurisdiction.
 * A company that owes payroll tax configures it; one that does not is not
 * quietly charged.
 *
 * `bracketPeriod` exists because progressive bands are usually stated per
 * year while a run is usually a month. Annualising silently would be the
 * same mistake as dividing a salary by 30, so the company says which it
 * means and `periodsPerYear` says how to get between them.
 */
const payrollTaxSchema = new mongoose.Schema(
  {
    mode: {
      type: String,
      enum: ["none", "flatPercent", "brackets"],
      default: "none",
    },
    /** Percent, as typed: 14 means 14 %. Used only when mode is flatPercent. */
    flatPercent: amountField(),
    brackets: { type: [taxBracketSchema], default: [] },
    bracketPeriod: {
      type: String,
      enum: ["perRun", "annual"],
      default: "annual",
    },
    periodsPerYear: { type: Number, default: 12, min: 1, max: 366 },
    /**
     * Whether a component's `isTaxable` flag is honoured.
     *
     * `taxableGross` is the point of the flag. `gross` is for a jurisdiction
     * that taxes everything, and is a choice the company makes rather than
     * one this code makes for it.
     */
    basis: {
      type: String,
      enum: ["taxableGross", "gross"],
      default: "taxableGross",
    },
  },
  { _id: false }
);

const payrollPolicySchema = new mongoose.Schema(
  {
    prorationBasis: {
      type: String,
      enum: ["calendarDays", "scheduledWorkingDays", "fixedDivisor"],
      default: "scheduledWorkingDays",
    },
    /** Used only when `prorationBasis` is `fixedDivisor`. */
    fixedDivisor: { type: Number, default: 30, min: 1, max: 31 },
    /** Whether an unexcused absence is deducted at all, and at what multiple. */
    deductAbsence: { type: Boolean, default: true },
    absenceDeductionMultiplier: { type: Number, default: 1, min: 0 },
    /** Whether unpaid leave is deducted using the same basis. */
    deductUnpaidLeave: { type: Boolean, default: true },
    /** Rounding applied to each payroll line, then to the net. */
    roundingMode: {
      type: String,
      enum: ["HALF_UP", "HALF_EVEN", "ROUND_DOWN"],
      default: "HALF_UP",
    },
    /**
     * Whether the net is rounded to a whole unit, and the difference posted.
     *
     * Some companies pay round numbers. The difference is a real amount and
     * goes to the rounding-difference account rather than vanishing.
     */
    roundNetToWholeUnit: { type: Boolean, default: false },
    tax: { type: payrollTaxSchema, default: () => ({}) },
  },
  { _id: false }
);

const accountingSettingsSchema = new mongoose.Schema(
  {
    companyId: { ...companyField(), unique: true },

    /** Shown on invoices, payslips and statements. */
    legalName: { type: String, default: "", trim: true },
    taxIdentifier: { type: String, default: "", trim: true },
    registrationNumber: { type: String, default: "", trim: true },
    addressLine: { type: String, default: "", trim: true },
    country: { type: String, default: "", trim: true },

    /**
     * The currency every posted amount is also expressed in, and the only
     * currency the statements are drawn in. Required, with no default.
     */
    baseCurrency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
    },

    /** Fractional digits amounts are rounded and displayed at. */
    currencyPrecision: {
      type: Number,
      required: true,
      default: 2,
      min: 0,
      max: MAX_CURRENCY_PRECISION,
    },

    /** Which calendar month and day the fiscal year opens on. */
    fiscalYearStartMonth: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
      max: 12,
    },
    fiscalYearStartDay: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
      max: 28, // 28 so a start day is valid in every month, February included.
    },

    periodLength: {
      type: String,
      required: true,
      enum: PERIOD_LENGTHS,
      default: "monthly",
    },

    /**
     * Nothing may be posted, edited or reversed with a date on or before
     * this. Separate from period closing: a company can lock everything up to
     * a date without having formally closed each period, which is what an
     * auditor's cut-off actually is.
     */
    lockDate: { type: Date, default: null },

    /** `ChartOfAccount` ids, keyed by [DEFAULT_ACCOUNT_KEYS]. */
    defaultAccounts: {
      type: defaultAccountsSchema,
      default: () => ({}),
    },

    payrollPolicy: { type: payrollPolicySchema, default: () => ({}) },

    /**
     * The payment methods this company offers. Free-form by design: a method
     * is a label plus whether it settles through cash or a bank account, and
     * hardcoding a list would be wrong in the first country that has another.
     */
    paymentMethods: {
      type: [
        new mongoose.Schema(
          {
            code: { type: String, required: true, trim: true },
            name: { type: String, required: true, trim: true },
            settlesVia: {
              type: String,
              enum: ["cash", "bank", "other"],
              default: "bank",
            },
            isActive: { type: Boolean, default: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },

    /**
     * Whether a manual journal entry needs a second person to post it.
     * Off by default, because a one-bookkeeper company would otherwise be
     * unable to post anything at all.
     */
    requireJournalApproval: { type: Boolean, default: false },

    /** Whether the default chart of accounts has been installed. */
    chartSeededAt: { type: Date, default: null },

    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

/** Whether `date` falls on or before the configured lock date. */
accountingSettingsSchema.methods.isLocked = function isLocked(date) {
  if (!this.lockDate) return false;
  return new Date(date).getTime() <= new Date(this.lockDate).getTime();
};

/** The configured account for `key`, or null when the company has not set it. */
accountingSettingsSchema.methods.defaultAccount = function defaultAccount(key) {
  if (!DEFAULT_ACCOUNT_KEYS.includes(key)) return null;
  const accounts = this.defaultAccounts || {};
  const raw =
    typeof accounts.get === "function" ? accounts.get(key) : accounts[key];
  return raw ? String(raw) : null;
};

module.exports = mongoose.model(
  "AccountingSettings",
  accountingSettingsSchema
);
