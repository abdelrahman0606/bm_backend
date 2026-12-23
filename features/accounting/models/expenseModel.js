const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  amountField,
  companyField,
} = require("./schemaHelpers");
const {
  EXPENSE_STATUSES,
  SETTLEMENT_SOURCES,
  TAX_MODES,
} = require("../accountingConstants");
const issuedGuard = require("./issuedGuard");

/**
 * Money that has already gone out: a receipt, a fuel bill, a card charge.
 *
 * Kept apart from a purchase bill on purpose, and the line between them is
 * not cosmetic. A bill is a debt: it has a due date, it sits in payables
 * until somebody pays it, and "what do we owe?" counts it. An expense is
 * settled at the moment it is recorded — the money left cash or the bank —
 * and counting it as a payable would overstate the company's debts by the
 * whole of its petty cash. So an expense has no due date and no balance:
 * posting it credits the account the money came out of, and there is nothing
 * left to settle.
 *
 * Anything a supplier will be paid for later is a bill, and the API says so
 * when a caller tries to record it here with payment terms.
 *
 * `partnerId` is optional. A taxi fare has no supplier record and never
 * needs one; an expense that belongs to a known supplier can name them so it
 * shows up in their history.
 */

const expenseLineSchema = new mongoose.Schema(
  {
    lineNo: { type: Number, required: true, min: 1 },
    description: { type: String, default: "", trim: true },

    /** The expense (or asset) account this line is charged to. */
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      required: true,
    },
    accountCode: { type: String, default: "", trim: true },
    accountName: { type: String, default: "", trim: true },

    quantity: amountField({
      default: () => mongoose.Types.Decimal128.fromString("1"),
    }),
    unitPrice: amountField(),
    discountPercent: amountField(),
    taxPercent: amountField(),

    discount: amountField(),
    net: amountField(),
    tax: amountField(),
    total: amountField(),

    branchId: { type: mongoose.Schema.Types.ObjectId, default: null },
    departmentId: { type: mongoose.Schema.Types.ObjectId, default: null },
    costCenterId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { _id: false }
);

const expenseSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    number: { type: String, required: true, trim: true },

    status: {
      type: String,
      required: true,
      enum: EXPENSE_STATUSES,
      default: "draft",
      index: true,
    },

    date: { type: Date, required: true, index: true },

    /** The supplier, when there is one worth recording. */
    partnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingBusinessPartner",
      default: null,
      index: true,
    },
    partnerName: { type: String, default: "", trim: true },

    /** Who spent it, when it is an employee's claim. */
    spentBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
    },
    baseCurrency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
    },

    taxMode: { type: String, required: true, enum: TAX_MODES, default: "exclusive" },

    /** Where the money came out of. */
    paidFrom: {
      type: String,
      required: true,
      enum: SETTLEMENT_SOURCES,
      default: "cash",
    },
    /**
     * The account it actually credited.
     *
     * Resolved from `paidFrom` at posting time, or given explicitly by a
     * company that holds several bank accounts. Stored so the posting can be
     * read back without re-deriving it from settings that may since have
     * changed.
     */
    paidFromAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      default: null,
    },

    lines: {
      type: [expenseLineSchema],
      required: true,
      validate: {
        validator: (lines) => Array.isArray(lines) && lines.length >= 1,
        message: "An expense needs at least one line",
      },
    },

    subtotal: amountField(),
    discountTotal: amountField(),
    taxTotal: amountField(),
    total: amountField(),

    reference: { type: String, default: "", trim: true },
    notes: { type: String, default: "", trim: true },

    journalEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingJournalEntry",
      default: null,
    },
    reversalEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingJournalEntry",
      default: null,
    },
    reversalReason: { type: String, default: "", trim: true },

    attachments: {
      type: [
        new mongoose.Schema(
          {
            fileId: { type: String, required: true },
            fileName: { type: String, default: "", trim: true },
            mimeType: { type: String, default: "", trim: true },
            size: { type: Number, default: 0 },
            uploadedBy: { type: String, default: null },
            uploadedAt: { type: Date, default: Date.now },
          },
          { _id: false }
        ),
      ],
      default: [],
    },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
    postedBy: { type: String, default: null },
    postedAt: { type: Date, default: null },
  },
  accountingSchemaOptions()
);

expenseSchema.index({ companyId: 1, number: 1 }, { unique: true });
expenseSchema.index({ companyId: 1, status: 1, date: -1 });

const guard = issuedGuard.guardFor({
  draftStatuses: ["draft"],
  mutable: ["status", "attachments", "reversalEntryId", "reversalReason", "notes"],
});

expenseSchema.post("init", function rememberLoadedStatus(doc) {
  doc.$locals.loadedStatus = doc.status;
});

expenseSchema.pre("save", async function guardIssued() {
  if (this.isNew) return;

  const illegal = guard.violations(
    this.$locals.loadedStatus,
    this.modifiedPaths({ includeChildren: true })
  );

  if (illegal.length > 0) {
    throw new Error(issuedGuard.message(`Expense ${this.number}`, illegal));
  }
});

expenseSchema.pre(
  "deleteOne",
  { document: true, query: false },
  async function refusePostedDelete() {
    if (this.status && this.status !== "draft") {
      throw new Error(
        `Expense ${this.number} has been posted and cannot be deleted; reverse it instead`
      );
    }
  }
);

module.exports = mongoose.model("AccountingExpense", expenseSchema);
