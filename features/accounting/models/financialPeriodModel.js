const mongoose = require("mongoose");

const { accountingSchemaOptions, companyField } = require("./schemaHelpers");
const { PERIOD_KINDS, PERIOD_STATUSES } = require("../accountingConstants");

/**
 * One accounting period, and whether it is still open.
 *
 * This is the gate every posting goes through. An entry's date resolves to
 * exactly one period; if that period is `closed`, the entry cannot be posted,
 * edited or reversed inside it. The reason the period is a *record* rather
 * than a computed month is that closing is an event with an author and a
 * time, and an auditor's first question about a closed month is who closed it.
 *
 * Periods are generated from their fiscal year rather than created one by
 * one, so a company cannot end up with a gap or an overlap — the two ways a
 * period grid goes wrong and the two things a date-to-period lookup cannot
 * recover from.
 */
const financialPeriodSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    fiscalYearId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingFiscalYear",
      required: true,
      index: true,
    },

    /** `2026-03`, `2026-Q1`, `FY2026`. Generated, not typed. */
    code: { type: String, required: true, trim: true },
    name: { type: String, default: "", trim: true },

    kind: { type: String, required: true, enum: PERIOD_KINDS },

    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },

    status: {
      type: String,
      required: true,
      enum: PERIOD_STATUSES,
      default: "open",
    },

    closedBy: { type: String, default: null },
    closedAt: { type: Date, default: null },
    reopenedBy: { type: String, default: null },
    reopenedAt: { type: Date, default: null },
    closingNote: { type: String, default: "", trim: true },
  },
  accountingSchemaOptions()
);

financialPeriodSchema.index({ companyId: 1, code: 1 }, { unique: true });
// The lookup every posting performs: which period holds this date.
financialPeriodSchema.index({ companyId: 1, kind: 1, startDate: 1, endDate: 1 });

financialPeriodSchema.methods.contains = function contains(date) {
  const at = new Date(date).getTime();
  return (
    at >= new Date(this.startDate).getTime() &&
    at <= new Date(this.endDate).getTime()
  );
};

financialPeriodSchema.methods.isOpen = function isOpen() {
  return this.status === "open";
};

module.exports = mongoose.model(
  "AccountingFinancialPeriod",
  financialPeriodSchema
);
