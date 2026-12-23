const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  amountField,
  companyField,
} = require("./schemaHelpers");
const {
  ENTRY_STATUSES,
  ENTRY_KINDS,
  SOURCE_TYPES,
} = require("../accountingConstants");
const { decimal, sum } = require("../money");
const postedGuard = require("./postedGuard");

/**
 * A journal entry: the only thing in this system that changes the books.
 *
 * Nothing else writes a balance. An invoice does not make the ledger move; the
 * entry it posts does. That is what makes the statements reconcilable — every
 * figure in them is the sum of lines that are all in one place, each pointing
 * back at the document that produced it through `source`.
 *
 * Three invariants, all enforced here as well as in the service, because the
 * service is a place a future caller can bypass and the schema is not:
 *
 *  1. **It balances.** Total base debit equals total base credit. Checked on
 *     every validate, not only on post, so a draft cannot be saved in a state
 *     that could never be posted.
 *  2. **A line is a debit or a credit, never both.** A line with both is
 *     ambiguous about what it did; a line with neither is noise in a ledger.
 *  3. **A posted entry is immutable.** The pre-save hook below refuses any
 *     change to a posted document except the one transition that is allowed:
 *     being marked `reversed` by its reversing entry. Corrections go through
 *     a reversal or an adjusting entry, which leave both documents readable.
 *
 * Amounts are `Decimal128`. Each line carries both its own currency amount and
 * its base-currency translation, with the rate that was used: re-running a
 * report next year has to give the same answer, which it cannot do if the
 * translation is recomputed from whatever today's rate happens to be.
 */

const journalLineSchema = new mongoose.Schema(
  {
    /** Position in the entry, so the order a bookkeeper typed stays put. */
    lineNo: { type: Number, required: true, min: 1 },

    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      required: true,
    },

    /** Denormalized for the ledger view, which would otherwise join per row. */
    accountCode: { type: String, default: "", trim: true },
    accountName: { type: String, default: "", trim: true },

    /** In `currency`. Exactly one of the two is non-zero. */
    debit: amountField(),
    credit: amountField(),

    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
    },

    /** The rate applied, and the resulting base-currency amounts. */
    fxRate: amountField({
      default: () => mongoose.Types.Decimal128.fromString("1"),
    }),
    baseDebit: amountField(),
    baseCredit: amountField(),

    /** Analytical dimensions. All optional, all filterable. */
    branchId: { type: mongoose.Schema.Types.ObjectId, default: null },
    departmentId: { type: mongoose.Schema.Types.ObjectId, default: null },
    costCenterId: { type: mongoose.Schema.Types.ObjectId, default: null },

    /** The employee a payroll or advance line is about, when there is one. */
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    memo: { type: String, default: "", trim: true },
  },
  { _id: false }
);

const entrySourceSchema = new mongoose.Schema(
  {
    type: { type: String, required: true, enum: SOURCE_TYPES, default: "manual" },
    id: { type: mongoose.Schema.Types.ObjectId, default: null },
    /** The document's own human reference — invoice number, payroll code. */
    reference: { type: String, default: "", trim: true },
  },
  { _id: false }
);

const journalEntrySchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** Allocated from the `journalEntry` sequence when the entry is created. */
    number: { type: String, required: true, trim: true },

    /** The accounting date. Decides the period, and therefore postability. */
    date: { type: Date, required: true },

    periodId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingFinancialPeriod",
      required: true,
      index: true,
    },
    fiscalYearId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingFiscalYear",
      required: true,
    },

    status: {
      type: String,
      required: true,
      enum: ENTRY_STATUSES,
      default: "draft",
      index: true,
    },
    kind: {
      type: String,
      required: true,
      enum: ENTRY_KINDS,
      default: "manual",
    },

    /** The currency the entry was written in; lines may still differ. */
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

    description: { type: String, default: "", trim: true },
    /** A free external reference: a cheque number, a contract. */
    reference: { type: String, default: "", trim: true },

    lines: {
      type: [journalLineSchema],
      required: true,
      validate: {
        validator: (lines) => Array.isArray(lines) && lines.length >= 2,
        message: "A journal entry needs at least two lines",
      },
    },

    /** Base-currency totals, stored so a listing need not sum lines. */
    totalDebit: amountField(),
    totalCredit: amountField(),

    source: { type: entrySourceSchema, default: () => ({ type: "manual" }) },

    /** The entry this one reverses, and the one that reversed this one. */
    reversalOf: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingJournalEntry",
      default: null,
    },
    reversedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingJournalEntry",
      default: null,
    },
    reversalReason: { type: String, default: "", trim: true },

    /**
     * The retry guard. Set by whatever automatic process produced the entry,
     * unique within the company, so a repeated payroll post or a retried
     * invoice cannot create a second set of entries. Sparse because manual
     * entries have no key.
     */
    idempotencyKey: { type: String, default: null },

    attachments: {
      type: [
        new mongoose.Schema(
          {
            fileId: { type: String, required: true },
            fileName: { type: String, default: "", trim: true },
            mimeType: { type: String, default: "", trim: true },
            size: { type: Number, default: 0 },
            description: { type: String, default: "", trim: true },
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

journalEntrySchema.index({ companyId: 1, number: 1 }, { unique: true });
journalEntrySchema.index({ companyId: 1, status: 1, date: -1 });
journalEntrySchema.index({ companyId: 1, "source.type": 1, "source.id": 1 });
journalEntrySchema.index(
  { companyId: 1, idempotencyKey: 1 },
  { unique: true, sparse: true }
);
// The general ledger's own query: one account, posted only, in a date window.
journalEntrySchema.index({
  companyId: 1,
  status: 1,
  "lines.accountId": 1,
  date: 1,
});

/** The base-currency totals, summed exactly from the lines. */
journalEntrySchema.methods.computeTotals = function computeTotals() {
  const lines = this.lines || [];
  return {
    debit: sum(lines.map((line) => line.baseDebit)),
    credit: sum(lines.map((line) => line.baseCredit)),
  };
};

journalEntrySchema.methods.isBalanced = function isBalanced() {
  const totals = this.computeTotals();
  return totals.debit.equals(totals.credit);
};

/**
 * Line-level and entry-level validation.
 *
 * Runs on drafts too: a draft that could never be posted is a trap, not a
 * work in progress.
 */
// Mongoose 9 dropped callback-style middleware: a document hook returns a
// promise and signals refusal by throwing.
journalEntrySchema.pre("validate", async function validateEntry() {
  const lines = this.lines || [];

  for (const line of lines) {
    const debit = decimal(line.debit);
    const credit = decimal(line.credit);

    if (debit.isNegative() || credit.isNegative()) {
      throw new Error(
        `Line ${line.lineNo}: amounts are never negative — put the amount on the other side instead`
      );
    }
    if (!debit.isZero() && !credit.isZero()) {
      throw new Error(
        `Line ${line.lineNo}: a line is either a debit or a credit, not both`
      );
    }
    if (debit.isZero() && credit.isZero()) {
      throw new Error(`Line ${line.lineNo}: has no amount`);
    }
  }

  const totals = this.computeTotals();
  if (!totals.debit.equals(totals.credit)) {
    throw new Error(
      `Entry does not balance: debit ${totals.debit.toString()} against credit ${totals.credit.toString()}`
    );
  }

  this.totalDebit = totals.debit.toDecimal128();
  this.totalCredit = totals.credit.toDecimal128();
});

/**
 * Immutability of posted entries.
 *
 * The only change a posted entry may undergo is being marked `reversed`, with
 * the reversing entry recorded on it. Everything else — a line, an amount, a
 * date, a description — is refused here, so an accidental `save()` somewhere
 * in a later phase cannot quietly rewrite history.
 */
// The status the document was loaded with, which is the authority on whether
// this save is editing history. Captured on `init` so it cannot be spoofed by
// the same save that is being guarded.
journalEntrySchema.post("init", function rememberLoadedStatus(doc) {
  doc.$locals.loadedStatus = doc.status;
});

journalEntrySchema.pre("save", async function guardPostedEntry() {
  if (this.isNew) return;

  const illegal = postedGuard.violations(
    this.$locals.loadedStatus,
    this.modifiedPaths({ includeChildren: true })
  );

  if (illegal.length > 0) throw new Error(postedGuard.message(illegal));
});

/** Rejects the whole class of accidental deletion of history. */
const refusePostedDelete = async function refusePostedDelete() {
  if (this.status && this.status !== "draft") {
    throw new Error(
      "A posted journal entry cannot be deleted; reverse it instead"
    );
  }
};

journalEntrySchema.pre("deleteOne", { document: true, query: false }, refusePostedDelete);

const JournalEntry = mongoose.model(
  "AccountingJournalEntry",
  journalEntrySchema
);

module.exports = JournalEntry;
