const mongoose = require("mongoose");

const { accountingSchemaOptions, companyField } = require("./schemaHelpers");
const { FISCAL_YEAR_STATUSES } = require("../accountingConstants");

/**
 * A fiscal year, and the window its periods are cut from.
 *
 * Its dates come from the company's configured fiscal year start, not from
 * the calendar: a company whose year opens on 1 April has a 2026 fiscal year
 * running to 31 March 2027, and every period, statement and closing entry in
 * the module is bounded by these two dates rather than by January and
 * December.
 */
const fiscalYearSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** How people refer to it — `FY2026`, `2026/27`. The company's wording. */
    code: { type: String, required: true, trim: true },

    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },

    status: {
      type: String,
      required: true,
      enum: FISCAL_YEAR_STATUSES,
      default: "open",
    },

    closedBy: { type: String, default: null },
    closedAt: { type: Date, default: null },

    createdBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

fiscalYearSchema.index({ companyId: 1, code: 1 }, { unique: true });
fiscalYearSchema.index({ companyId: 1, startDate: 1 });

/** Whether `date` falls inside this year, inclusive of both ends. */
fiscalYearSchema.methods.contains = function contains(date) {
  const at = new Date(date).getTime();
  return (
    at >= new Date(this.startDate).getTime() &&
    at <= new Date(this.endDate).getTime()
  );
};

module.exports = mongoose.model("AccountingFiscalYear", fiscalYearSchema);
