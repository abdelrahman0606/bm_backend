const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  amountField,
  companyField,
} = require("./schemaHelpers");
const {
  DOCUMENT_STATUSES,
  TAX_MODES,
} = require("../accountingConstants");
const issuedGuard = require("./issuedGuard");

/**
 * A sales invoice or a purchase bill: the two documents that create a debt.
 *
 * One schema for both, and that is not a shortcut. A sales invoice and a
 * purchase bill are the same document seen from the two ends of the same
 * transaction: a party, a date, a due date, priced lines, tax, a total, and
 * a balance that payments reduce. What differs is which way the posting goes
 * and which control account holds the balance — receivable for an invoice,
 * payable for a bill — and that difference lives in the service, in one
 * table, rather than in two near-identical files that drift apart the first
 * time somebody fixes a rounding bug in only one of them.
 *
 * The invariants:
 *
 *  1. **Figures are computed, never accepted.** `net`, `tax` and the totals
 *     are worked out by `documentMath` from quantity, price, discount and tax
 *     rate. A client that sends a total is ignored; a client that disagrees
 *     with the arithmetic is wrong.
 *  2. **A posted document is immutable.** The guard below refuses any change
 *     to anything but the settlement fields, the attachments and the
 *     reversal transition. A correction is a reversal and a new document.
 *  3. **`amountPaid` only moves through a payment.** There is no path that
 *     sets it, because a balance somebody can type is a balance nobody can
 *     reconcile. `status` is derived from it.
 *  4. **The ledger is the authority.** `journalEntryId` is the link; the
 *     document never holds a figure the entry contradicts, which is what
 *     makes the receivables report and the trial balance agree.
 */

const tradeLineSchema = new mongoose.Schema(
  {
    lineNo: { type: Number, required: true, min: 1 },

    description: { type: String, default: "", trim: true },

    /**
     * Where this line posts: a revenue account on an invoice, an expense or
     * asset account on a bill. Required, because "which account?" is the
     * whole question a line answers.
     */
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

    /** Percentages as typed: 15 means 15 %. */
    discountPercent: amountField(),
    taxPercent: amountField(),

    /** Computed. The service writes these; nothing else may. */
    discount: amountField(),
    net: amountField(),
    tax: amountField(),
    total: amountField(),

    /** Analytical dimensions, carried through onto the journal lines. */
    branchId: { type: mongoose.Schema.Types.ObjectId, default: null },
    departmentId: { type: mongoose.Schema.Types.ObjectId, default: null },
    costCenterId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { _id: false }
);

const tradeDocumentSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** `invoice` is money owed to us; `bill` is money we owe. */
    kind: {
      type: String,
      required: true,
      enum: ["invoice", "bill"],
      index: true,
    },

    /** Allocated from the `invoice` or `purchaseBill` sequence on creation. */
    number: { type: String, required: true, trim: true },

    status: {
      type: String,
      required: true,
      enum: DOCUMENT_STATUSES,
      default: "draft",
      index: true,
    },

    partnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingBusinessPartner",
      required: true,
      index: true,
    },
    /** Denormalized so a listing need not join, and so history keeps the
     * name the document was issued to even if the party is renamed later. */
    partnerName: { type: String, default: "", trim: true },

    /** The accounting date. Decides the period, exactly as an entry's does. */
    date: { type: Date, required: true, index: true },

    /**
     * When it falls due.
     *
     * Proposed from the party's payment terms when the caller does not give
     * one, never silently set to the document date: "due immediately" and
     * "we never agreed" look the same in a report and mean different things
     * in a conversation with the customer.
     */
    dueDate: { type: Date, required: true, index: true },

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

    lines: {
      type: [tradeLineSchema],
      required: true,
      validate: {
        validator: (lines) => Array.isArray(lines) && lines.length >= 1,
        message: "A document needs at least one line",
      },
    },

    /** Computed from the lines. */
    subtotal: amountField(),
    discountTotal: amountField(),
    taxTotal: amountField(),
    total: amountField(),

    /** The sum of the payments allocated to it, and what is left. */
    amountPaid: amountField(),
    amountDue: amountField(),

    /**
     * The rate used when it posted, and the total it produced in the base
     * currency.
     *
     * Stored rather than recomputed, and stored as *the rate the journal
     * entry used*, so that a receivables report drawn in the base currency
     * agrees with the receivable account in the ledger down to the unit.
     * Re-translating at today's rate would make last March's ageing report
     * change every morning, and would make it disagree with the trial
     * balance, which never moves.
     */
    exchangeRate: amountField({
      default: () => mongoose.Types.Decimal128.fromString("1"),
    }),
    baseTotal: amountField(),

    /** Their reference: a purchase order, the supplier's own invoice number. */
    reference: { type: String, default: "", trim: true },
    notes: { type: String, default: "", trim: true },

    /** Which account the balance is held in, resolved when it posted. */
    controlAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      default: null,
    },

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

tradeDocumentSchema.index({ companyId: 1, kind: 1, number: 1 }, { unique: true });
tradeDocumentSchema.index({ companyId: 1, kind: 1, status: 1, date: -1 });
// The ageing report's own query: what is still owed, oldest due date first.
tradeDocumentSchema.index({ companyId: 1, kind: 1, status: 1, dueDate: 1 });
tradeDocumentSchema.index({ companyId: 1, partnerId: 1, status: 1 });

/**
 * What stays mutable after a document has been issued.
 *
 * The settlement fields, because payments are the one thing that legitimately
 * keeps changing about a posted invoice; the attachments, because the signed
 * copy usually arrives after the posting; and the reversal transition.
 */
const guard = issuedGuard.guardFor({
  draftStatuses: ["draft"],
  mutable: [
    "status",
    "amountPaid",
    "amountDue",
    "attachments",
    "reversalEntryId",
    "reversalReason",
    "notes",
  ],
});

tradeDocumentSchema.post("init", function rememberLoadedStatus(doc) {
  doc.$locals.loadedStatus = doc.status;
});

tradeDocumentSchema.pre("save", async function guardIssued() {
  if (this.isNew) return;

  const illegal = guard.violations(
    this.$locals.loadedStatus,
    this.modifiedPaths({ includeChildren: true })
  );

  if (illegal.length > 0) {
    throw new Error(
      issuedGuard.message(
        `${this.kind === "invoice" ? "Invoice" : "Bill"} ${this.number}`,
        illegal
      )
    );
  }
});

tradeDocumentSchema.pre(
  "deleteOne",
  { document: true, query: false },
  async function refusePostedDelete() {
    if (this.status && this.status !== "draft") {
      throw new Error(
        `${this.kind === "invoice" ? "Invoice" : "Bill"} ${this.number} has been issued and cannot be deleted; reverse it instead`
      );
    }
  }
);

module.exports = mongoose.model("AccountingTradeDocument", tradeDocumentSchema);
