const mongoose = require("mongoose");

const { accountingSchemaOptions, companyField } = require("./schemaHelpers");

/**
 * A place the company operates from.
 *
 * Phase 0 found no branch record anywhere in this project: the only
 * "branches" in the client were a marketing page about bank branches. Yet
 * almost everything the accounting brief asks for is reported *by branch* —
 * the dashboard, the ledger, budgets, cost centres, and which employees a
 * branch manager may see. A hard-coded client list cannot carry an id onto a
 * journal line, so branches are records here.
 *
 * Deliberately thin. A branch is an identity and a label, not an address
 * book: anything a later phase needs (a bank account, a cost centre, a tax
 * registration) references the branch rather than living inside it.
 */
const branchSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** Short, stable, and what a report groups by. Unique within a company. */
    code: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      maxlength: 16,
    },

    name: { type: String, required: true, trim: true },

    /**
     * The company's own second name for the branch, when it keeps one. Not
     * assumed to be Arabic and not translated here: whatever is stored is
     * shown as-is beside the primary name.
     */
    alternateName: { type: String, default: "", trim: true },

    address: { type: String, default: "", trim: true },
    phone: { type: String, default: "", trim: true },

    /**
     * Exactly one branch may be the head office, enforced in the service
     * rather than the schema, because moving it is two writes and a unique
     * partial index would refuse the intermediate state.
     */
    isHeadOffice: { type: Boolean, default: false },

    isActive: { type: Boolean, default: true },

    /**
     * Set once a journal line, employee profile or any other record names
     * this branch. Deactivation is then the only way out — the same rule the
     * chart of accounts uses, for the same reason: deleting a branch would
     * orphan figures that are already in the books.
     */
    isReferenced: { type: Boolean, default: false },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

branchSchema.index({ companyId: 1, code: 1 }, { unique: true });
branchSchema.index({ companyId: 1, isActive: 1, name: 1 });

module.exports = mongoose.model("AccountingBranch", branchSchema);
