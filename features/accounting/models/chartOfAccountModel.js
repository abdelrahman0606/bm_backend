const mongoose = require("mongoose");

const { accountingSchemaOptions, companyField } = require("./schemaHelpers");
const {
  ACCOUNT_TYPE_NAMES,
  NORMAL_BALANCES,
  normalBalanceOf,
} = require("../accountingConstants");

/**
 * One account in the chart of accounts.
 *
 * The chart is a tree: `parentId` is the edge and `path` is the materialized
 * ancestry, root first, which is what makes "the balance of Expenses" a
 * single indexed query rather than a recursive walk. Both are maintained by
 * the service; nothing writes `path` directly.
 *
 * Two rules the schema exists to hold:
 *
 *  - **Only leaves are postable.** A parent account summarizes its children;
 *    posting to both a parent and its children double-counts the parent's
 *    subtotal, which is the classic way a chart of accounts stops adding up.
 *    `isPostable` is maintained by the service as children appear.
 *  - **An account with posted entries is never deleted.** `hasPostedEntries`
 *    is set the first time something posts to it and never cleared. It can be
 *    deactivated, which stops new postings while leaving history readable.
 */
const chartOfAccountSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** The company's own code. Unique within the company. */
    code: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "", trim: true },

    parentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      default: null,
      index: true,
    },

    /** Ancestor ids, root first, excluding this account. */
    path: {
      type: [mongoose.Schema.Types.ObjectId],
      default: [],
    },

    /** Depth in the tree; 0 for a root account. */
    depth: { type: Number, default: 0, min: 0 },

    type: { type: String, required: true, enum: ACCOUNT_TYPE_NAMES },

    /**
     * Derived from `type` and stored, so a report never has to look the type
     * up to know which way a debit moves this account — and so that changing
     * the type table later cannot silently flip the sign of history.
     */
    normalBalance: { type: String, required: true, enum: NORMAL_BALANCES },

    /**
     * The currency this account is held in, when it is a currency-specific
     * account such as a foreign bank account. Null means the base currency.
     */
    currency: {
      type: String,
      default: null,
      uppercase: true,
      trim: true,
    },

    /**
     * Restricts postings to one branch, for accounts that only make sense
     * there — a branch's own till. Null means any branch.
     */
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    /** Whether a journal line may name this account. */
    isPostable: { type: Boolean, default: true },

    isActive: { type: Boolean, default: true },

    /**
     * Set once, the first time a posted entry references this account, and
     * never cleared. What makes "do not delete accounts that have posted
     * transactions" cheap to enforce.
     */
    hasPostedEntries: { type: Boolean, default: false },

    /** Protects the accounts the module's own automatic entries depend on. */
    isSystem: { type: Boolean, default: false },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

chartOfAccountSchema.index({ companyId: 1, code: 1 }, { unique: true });
chartOfAccountSchema.index({ companyId: 1, type: 1, isActive: 1 });
chartOfAccountSchema.index({ companyId: 1, path: 1 });
chartOfAccountSchema.index({ companyId: 1, parentId: 1, code: 1 });

/** Keeps `normalBalance` honest even if a caller forgets to set it. */
chartOfAccountSchema.pre("validate", async function setNormalBalance() {
  if (!this.normalBalance && this.type) {
    this.normalBalance = normalBalanceOf(this.type);
  }
});

module.exports = mongoose.model(
  "AccountingChartOfAccount",
  chartOfAccountSchema
);
