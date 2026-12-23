const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  amountField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  REQUEST_STATUSES,
  LEAVE_PAY_KINDS,
} = require("../accountingConstants");

/**
 * One period of time off, and what happened to the request for it.
 *
 * The payroll engine reads approved requests to decide which scheduled days
 * were paid leave, which were unpaid, and which were plain absences. So the
 * pay policy is **copied onto the request when it is approved**: a leave type
 * whose policy changes next year must not retroactively change what an
 * approved absence was worth, exactly as a salary revision keeps its own copy
 * of the component names.
 *
 * `dayCount` is computed by the service from the employee's working schedule
 * and the holiday calendar — not from the plain difference between two dates,
 * which would charge somebody for the weekend in the middle of their week off
 * unless their leave type says to.
 */
const leaveRequestSchema = new mongoose.Schema(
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

    leaveTypeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingLeaveType",
      required: true,
    },
    /** Copied at creation so a list reads without joining. */
    leaveTypeCode: { type: String, required: true, trim: true },
    leaveTypeName: { type: String, required: true, trim: true },

    /** UTC calendar days, inclusive of both ends. */
    fromDate: { type: Date, required: true },
    toDate: { type: Date, required: true },

    /**
     * Working days the request actually consumes, as a decimal: a half day is
     * 0.5. Computed by the service; a client cannot set it, because the
     * number of days somebody is away is not a matter of opinion.
     */
    dayCount: amountField(),

    /** A single half day, which is the common case worth naming. */
    isHalfDay: { type: Boolean, default: false },

    reason: { type: String, default: "", trim: true },

    /** File ids in the project's existing file store. Never file bytes. */
    attachments: {
      type: [
        new mongoose.Schema(
          {
            fileId: { type: String, required: true },
            name: { type: String, default: "", trim: true },
            size: { type: Number, default: 0 },
          },
          { _id: false }
        ),
      ],
      default: [],
    },

    status: { type: String, enum: REQUEST_STATUSES, default: "pending" },

    /** The policy as it stood when this was approved. Frozen on purpose. */
    payKind: { type: String, enum: LEAVE_PAY_KINDS, default: "paid" },
    paidPercent: optionalAmountField(),

    submittedBy: { type: String, default: null },
    decidedBy: { type: String, default: null },
    decidedAt: { type: Date, default: null },
    decisionNote: { type: String, default: "", trim: true },

    /** Set when a payroll run has already consumed this request. */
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

leaveRequestSchema.index({ companyId: 1, userId: 1, fromDate: -1 });
leaveRequestSchema.index({ companyId: 1, status: 1, fromDate: -1 });
leaveRequestSchema.index({ companyId: 1, leaveTypeId: 1, status: 1 });

/** Whether this request is still the employee's or the approver's to change. */
leaveRequestSchema.methods.isOpen = function isOpen() {
  return this.status === "draft" || this.status === "pending";
};

module.exports = mongoose.model("AccountingLeaveRequest", leaveRequestSchema);
