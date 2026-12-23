const mongoose = require("mongoose");

const {
  hrSchemaOptions,
  companyField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  CONTRACT_KINDS,
  CONTRACT_RENEWALS,
  CONTRACT_STATUSES,
  TERMINATION_REASONS,
  DEFAULT_RENEWAL_NOTICE_DAYS,
} = require("../hrConstants");

/**
 * One employment contract: its term, its conditions, and the paper for it.
 *
 * **A contract is a record, not a set of fields on the employee.** An employee
 * has many contracts over their time at a company — hired on probation,
 * confirmed, renewed, renewed again — and exactly one of them is in force. The
 * survey found `AccountingEmployeeFinancialProfile` already carries
 * `hireDate`, `confirmationDate` and `terminationDate`, which answer "when did
 * they start"; they cannot answer "what are they on now, and when does it end",
 * and overwriting them to make them answer it would destroy the history.
 *
 * This is the same reasoning `AccountingSalaryRevision` already applies to pay,
 * and the reason a renewal here creates a new document linked to the old one
 * rather than editing dates in place.
 *
 * **The wage here is a copy.** `wageReference` is denormalized from the salary
 * revision in force when the contract was written, so a contract reads and
 * prints without joining payroll. The revision remains the only place a salary
 * is actually set; nothing in this feature writes one.
 */

/**
 * The wage as the contract states it.
 *
 * Frozen at the moment the contract is written, like the pay policy a leave
 * request copies on approval: a raise next year must not silently rewrite what
 * last year's contract said, and a printed contract has to match the document
 * that was signed.
 */
const wageReferenceSchema = new mongoose.Schema(
  {
    revisionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingSalaryRevision",
      default: null,
    },
    gross: optionalAmountField(),
    currency: { type: String, default: "", uppercase: true, trim: true },
    /** The cycle as the contract words it. Payroll reads the profile's. */
    payFrequency: { type: String, default: "", trim: true },
  },
  { _id: false }
);

/**
 * A file attached to the contract.
 *
 * Ids in the project's existing file store, never bytes — the same shape a
 * leave request's attachments already use, so one uploader serves both.
 */
const attachmentSchema = new mongoose.Schema(
  {
    fileId: { type: String, required: true },
    name: { type: String, default: "", trim: true },
    size: { type: Number, default: 0 },
    /** `signed`, `draft`, `amendment`, `annex` — free text, not a policy. */
    kind: { type: String, default: "", trim: true },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const employmentContractSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** The `User` this contract is with. */
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    /**
     * The finance profile, when the employee has one. Optional on purpose: a
     * contract can be written for somebody payroll has not been set up for
     * yet, and refusing it would make HR wait on accounting.
     */
    profileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingEmployeeFinancialProfile",
      default: null,
    },

    /** The company's own contract number, if it keeps one. Free text. */
    contractNumber: { type: String, default: "", trim: true },

    kind: { type: String, required: true, enum: CONTRACT_KINDS },

    jobTitle: { type: String, default: "", trim: true },
    departmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingDepartment",
      default: null,
    },
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingBranch",
      default: null,
    },
    managerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    startDate: { type: Date, required: true },
    /** Null only for `permanent`. The service enforces that; a schema cannot. */
    endDate: { type: Date, default: null },

    probationEndDate: { type: Date, default: null },
    /** Days of notice either side must give. 0 means none was agreed. */
    noticePeriodDays: { type: Number, default: 0, min: 0 },

    renewal: { type: String, enum: CONTRACT_RENEWALS, default: "none" },
    /**
     * How long before `endDate` the renewal has to be decided. Drives the
     * derived `expiring` status and the expiring list — which is what actually
     * makes somebody act, since nothing here sweeps the collection nightly.
     */
    renewalNoticeDays: {
      type: Number,
      default: DEFAULT_RENEWAL_NOTICE_DAYS,
      min: 0,
    },

    /** The contract this one replaced, and the one that replaced it. */
    renewedFromContractId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HrEmploymentContract",
      default: null,
    },
    renewedToContractId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HrEmploymentContract",
      default: null,
    },

    /**
     * The **stored** status. Only `draft`, `active`, `terminated`, `renewed`
     * and `cancelled` are ever written here. `expiring` and `expired` are
     * computed from the dates when the document is read, so they are never
     * stale, and the enum still lists them because a caller may filter by one.
     */
    status: { type: String, enum: CONTRACT_STATUSES, default: "draft" },

    wageReference: { type: wageReferenceSchema, default: () => ({}) },

    /** Contractual hours. Informational here; payroll reads the schedule. */
    workingHoursPerWeek: { type: Number, default: 0, min: 0 },
    /** Leave days this contract grants. The leave types still hold policy. */
    annualLeaveDays: { type: Number, default: 0, min: 0 },

    attachments: { type: [attachmentSchema], default: [] },

    terminationDate: { type: Date, default: null },
    terminationReason: {
      type: String,
      enum: [...TERMINATION_REASONS, null],
      default: null,
    },
    terminationNote: { type: String, default: "", trim: true },
    terminationNoticeGivenAt: { type: Date, default: null },

    signedAt: { type: Date, default: null },
    signedByEmployee: { type: Boolean, default: false },
    signedByCompany: { type: Boolean, default: false },

    notes: { type: String, default: "", trim: true },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  hrSchemaOptions()
);

employmentContractSchema.index({ companyId: 1, userId: 1, startDate: -1 });
employmentContractSchema.index({ companyId: 1, status: 1, endDate: 1 });
employmentContractSchema.index({ companyId: 1, endDate: 1 });
employmentContractSchema.index(
  { companyId: 1, contractNumber: 1 },
  { unique: true, partialFilterExpression: { contractNumber: { $gt: "" } } }
);

/**
 * Whether this contract is the one in force on `date`.
 *
 * A terminated, cancelled or superseded contract never is, whatever its dates
 * say — that is the whole point of recording the decision.
 */
employmentContractSchema.methods.isInForceOn = function isInForceOn(date) {
  if (this.status !== "active") return false;
  if (this.startDate && this.startDate > date) return false;
  if (this.endDate && this.endDate < date) return false;
  return true;
};

module.exports = mongoose.model(
  "HrEmploymentContract",
  employmentContractSchema
);
