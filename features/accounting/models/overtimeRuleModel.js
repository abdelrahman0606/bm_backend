const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
} = require("./schemaHelpers");
const { OVERTIME_KINDS } = require("../accountingConstants");

/**
 * What an hour of overtime is worth, by kind of day.
 *
 * One rule per kind per company. The multiplier is stored because it is law
 * or contract, and differs by country: 1.5 on a weekday and 2 on a public
 * holiday is common, and neither is something to hardcode.
 *
 * `minimumMinutes` and `roundingMinutes` exist because overtime is claimed in
 * real minutes and paid in policy units — a company that pays in half hours
 * says so here rather than having the payroll engine round silently.
 */
const overtimeRuleSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    kind: { type: String, required: true, enum: OVERTIME_KINDS },

    /** Applied to the hourly rate derived from the overtime base components. */
    multiplier: amountField({
      default: () => mongoose.Types.Decimal128.fromString("1.5"),
    }),

    /** Claims shorter than this are not paid. 0 pays every minute. */
    minimumMinutes: { type: Number, default: 0, min: 0 },

    /** Claims are rounded up to a multiple of this. 0 does not round. */
    roundingMinutes: { type: Number, default: 0, min: 0 },

    /** The most hours one day may be claimed for. 0 means no cap. */
    maxHoursPerDay: amountField({
      default: () => mongoose.Types.Decimal128.fromString("0"),
    }),

    requiresApproval: { type: Boolean, default: true },

    isActive: { type: Boolean, default: true },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

overtimeRuleSchema.index({ companyId: 1, kind: 1 }, { unique: true });

module.exports = mongoose.model("AccountingOvertimeRule", overtimeRuleSchema);
