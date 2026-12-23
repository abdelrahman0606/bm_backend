const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
  optionalAmountField,
} = require("./schemaHelpers");
const { LEAVE_PAY_KINDS, LEAVE_ACCRUALS } = require("../accountingConstants");

/**
 * A kind of time off: annual leave, sick leave, unpaid leave, hajj leave.
 *
 * Phase 0 found no leave module anywhere in this project, and payroll cannot
 * work without one: with attendance alone, a day somebody was on approved
 * paid leave looks exactly like a day they did not turn up. The brief forbids
 * treating the two the same, so leave types carry the one fact payroll needs
 * — whether the day is paid, and at what fraction.
 *
 * Balances and carry-over are policy, so they are stated per type and per
 * company. Nothing here assumes 21 days, or that leave accrues monthly, or
 * that weekends inside a leave period are counted.
 */
const leaveTypeSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    code: { type: String, required: true, trim: true, maxlength: 32 },
    name: { type: String, required: true, trim: true },
    alternateName: { type: String, default: "", trim: true },

    payKind: { type: String, required: true, enum: LEAVE_PAY_KINDS },

    /**
     * For `partiallyPaid`: the percent of a day's pay the employee keeps.
     * Percent as typed — 75 means 75 %. Required by the service when the pay
     * kind is partial, because a partial payment with no fraction is not a
     * policy, it is a gap.
     */
    paidPercent: optionalAmountField(),

    accrual: { type: String, required: true, enum: LEAVE_ACCRUALS, default: "annualGrant" },

    /** For `annualGrant`: the days granted at the start of each year. */
    daysPerYear: amountField({ default: () => mongoose.Types.Decimal128.fromString("0") }),

    /** For `monthlyAccrual`: the days added each month. */
    daysPerMonth: amountField({ default: () => mongoose.Types.Decimal128.fromString("0") }),

    /** The most days that may be carried into the next year. */
    maxCarryOverDays: amountField({ default: () => mongoose.Types.Decimal128.fromString("0") }),

    /** Whether a balance may go negative — some companies allow borrowing. */
    allowNegativeBalance: { type: Boolean, default: false },

    /** Whether weekends and holidays inside the period are counted as leave. */
    countsWeekends: { type: Boolean, default: false },
    countsHolidays: { type: Boolean, default: false },

    requiresApproval: { type: Boolean, default: true },
    /** A sick note, for instance. Enforced by the service when set. */
    requiresAttachment: { type: Boolean, default: false },

    /** The most consecutive days one request may cover. 0 means no limit. */
    maxConsecutiveDays: { type: Number, default: 0, min: 0 },

    isActive: { type: Boolean, default: true },
    isReferenced: { type: Boolean, default: false },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

leaveTypeSchema.index({ companyId: 1, code: 1 }, { unique: true });

module.exports = mongoose.model("AccountingLeaveType", leaveTypeSchema);
