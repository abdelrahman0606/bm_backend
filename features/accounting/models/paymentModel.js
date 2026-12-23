const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  amountField,
  companyField,
} = require("./schemaHelpers");
const {
  PAYMENT_DIRECTIONS,
  PAYMENT_STATUSES,
  SETTLEMENT_SOURCES,
} = require("../accountingConstants");
const issuedGuard = require("./issuedGuard");

/**
 * Money received from a customer, or paid to a supplier.
 *
 * A receipt and a payment voucher are one document with a direction, for the
 * same reason an invoice and a bill are: the fields, the allocation rules and
 * the reversal are identical, and only the side of the posting differs.
 *
 * There is no draft. A payment records something that happened — the money
 * arrived, or it left — and a draft payment would be a claim about the world
 * rather than a work in progress. It is posted when it is recorded, and the
 * way back is a reversal, which puts the allocations back on the documents
 * they came off.
 *
 * **Allocation is the point of this document.** The amount is split across
 * the invoices or bills it settles; each allocation reduces that document's
 * balance and may take it to `paid`. What is left over is money on account —
 * a customer who paid in advance, a supplier paid ahead of their bill — and
 * it sits in the control account as a credit against that party rather than
 * being refused or quietly dropped. Over-allocating a document is refused
 * with the figures, because paying 1 200 against a 1 000 invoice is a mistake
 * worth naming.
 */

const allocationSchema = new mongoose.Schema(
  {
    /** The invoice or bill this part of the payment settles. */
    documentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingTradeDocument",
      required: true,
    },
    documentNumber: { type: String, default: "", trim: true },
    documentDate: { type: Date, default: null },
    documentTotal: amountField(),
    amount: amountField(),
  },
  { _id: false }
);

const paymentSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    number: { type: String, required: true, trim: true },

    /** `received` is money in from a customer; `paid` is money out. */
    direction: {
      type: String,
      required: true,
      enum: PAYMENT_DIRECTIONS,
      index: true,
    },

    status: {
      type: String,
      required: true,
      enum: PAYMENT_STATUSES,
      default: "posted",
      index: true,
    },

    date: { type: Date, required: true, index: true },

    partnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingBusinessPartner",
      required: true,
      index: true,
    },
    partnerName: { type: String, default: "", trim: true },

    amount: amountField(),
    /** The part of it that no document claims: money on account. */
    unallocated: amountField(),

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

    /** Cash or bank, and the account it actually moved through. */
    settledVia: {
      type: String,
      required: true,
      enum: SETTLEMENT_SOURCES,
      default: "cash",
    },
    settlementAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      default: null,
    },
    /** The receivable or payable account the other side of it hit. */
    controlAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      default: null,
    },

    allocations: { type: [allocationSchema], default: [] },

    /** A cheque number, a transfer reference. */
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
  },
  accountingSchemaOptions()
);

paymentSchema.index({ companyId: 1, number: 1 }, { unique: true });
paymentSchema.index({ companyId: 1, direction: 1, status: 1, date: -1 });
paymentSchema.index({ companyId: 1, "allocations.documentId": 1 });

/**
 * A payment is never a draft, so nothing about it is editable except the
 * reversal transition and the paperwork around it. In particular the
 * allocations are frozen: moving a payment from one invoice to another is a
 * reversal and a new payment, so both invoices' histories stay readable.
 */
const guard = issuedGuard.guardFor({
  draftStatuses: [],
  mutable: ["status", "attachments", "reversalEntryId", "reversalReason", "notes"],
});

paymentSchema.post("init", function rememberLoadedStatus(doc) {
  doc.$locals.loadedStatus = doc.status;
});

paymentSchema.pre("save", async function guardIssued() {
  if (this.isNew) return;

  const illegal = guard.violations(
    this.$locals.loadedStatus,
    this.modifiedPaths({ includeChildren: true })
  );

  if (illegal.length > 0) {
    throw new Error(issuedGuard.message(`Payment ${this.number}`, illegal));
  }
});

paymentSchema.pre(
  "deleteOne",
  { document: true, query: false },
  async function refuseDelete() {
    throw new Error(
      `Payment ${this.number} records money that moved and cannot be deleted; reverse it instead`
    );
  }
);

module.exports = mongoose.model("AccountingPayment", paymentSchema);
