const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
} = require("./schemaHelpers");
const {
  OVERTIME_KINDS,
  REQUEST_STATUSES,
} = require("../accountingConstants");

/**
 * Hours somebody worked beyond their schedule on one day.
 *
 * The brief is explicit that overtime must be calculated from **approved
 * overtime records**, and Phase 0 found why that is the only option here: the
 * attendance record is a single check-in timestamp with no check-out, so
 * hours worked cannot be derived from it at all, let alone hours beyond a
 * shift. So overtime is claimed, approved and recorded.
 *
 * The multiplier in force is copied onto the record when it is approved. A
 * company that changes its holiday multiplier in June must not change what
 * May's approved overtime was worth.
 */
const overtimeRecordSchema = new mongoose.Schema(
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

    /** The UTC calendar day the hours were worked on. */
    date: { type: Date, required: true },

    kind: { type: String, required: true, enum: OVERTIME_KINDS },

    /** As claimed, before the rule's minimum and rounding are applied. */
    claimedHours: amountField(),

    /**
     * What the rule makes of the claim: the hours payroll will actually pay.
     * Written by the service when the record is approved, so a client cannot
     * state its own payable hours.
     */
    payableHours: amountField(),

    /** The rule as it stood at approval. */
    multiplier: amountField({
      default: () => mongoose.Types.Decimal128.fromString("1.5"),
    }),

    reason: { type: String, default: "", trim: true },

    status: { type: String, enum: REQUEST_STATUSES, default: "pending" },

    submittedBy: { type: String, default: null },
    decidedBy: { type: String, default: null },
    decidedAt: { type: Date, default: null },
    decisionNote: { type: String, default: "", trim: true },

    /** Set when a payroll run has already paid for these hours. */
    consumedByRunId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingPayrollRun",
      default: null,
    },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

overtimeRecordSchema.index({ companyId: 1, userId: 1, date: -1 });
overtimeRecordSchema.index({ companyId: 1, status: 1, date: -1 });

module.exports = mongoose.model(
  "AccountingOvertimeRecord",
  overtimeRecordSchema
);
