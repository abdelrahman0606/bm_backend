const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  optionalAmountField,
} = require("./schemaHelpers");
const { PARTY_KINDS } = require("../accountingConstants");

/**
 * Somebody this company trades with: a customer, a supplier, or both.
 *
 * One collection rather than two, because the distinction is a role and not a
 * species. The firm that prints your invoices is a supplier; the day it buys
 * a service from you it is also a customer, and if that were a second record
 * there would be two addresses, two tax numbers and two balances to keep in
 * step — which in practice means one of them is wrong. `kind` says which
 * part or parts a party plays, every list filters by the part it needs, and
 * `both` is simply a party that plays both.
 *
 * What the party does **not** carry is a balance. "How much does this
 * customer owe?" is answered by summing their open invoices, and ultimately
 * by their receivable account in the ledger — never by a number stored here
 * and incremented by hand, which is the classic way a subsidiary ledger
 * drifts away from the books it is supposed to reconcile with.
 *
 * `receivableAccountId` and `payableAccountId` are overrides, not
 * requirements: a company that wants one customer's receivable held in its
 * own account can say so, and everybody else falls back to the configured
 * default. The service checks that an override is postable before it is
 * stored.
 */
const businessPartnerSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /** How the company refers to them. Free text, theirs, not generated. */
    code: { type: String, default: "", trim: true },

    name: { type: String, required: true, trim: true },
    /** The name on the contract, where it differs from the name in use. */
    legalName: { type: String, default: "", trim: true },

    kind: {
      type: String,
      required: true,
      enum: PARTY_KINDS,
      default: "customer",
      index: true,
    },

    taxIdentifier: { type: String, default: "", trim: true },
    registrationNumber: { type: String, default: "", trim: true },

    email: { type: String, default: "", trim: true, lowercase: true },
    phone: { type: String, default: "", trim: true },
    contactPerson: { type: String, default: "", trim: true },
    addressLine: { type: String, default: "", trim: true },
    city: { type: String, default: "", trim: true },
    country: { type: String, default: "", trim: true },

    /**
     * The currency their documents are usually drawn in.
     *
     * A default for the form, not a restriction: a document states its own
     * currency, and a party invoiced in two currencies is a normal thing
     * rather than an error to prevent.
     */
    currency: {
      type: String,
      default: "",
      uppercase: true,
      trim: true,
    },

    /**
     * How long they have to pay, in days from the document date.
     *
     * Used to propose a due date when one is not given. Zero means due on
     * receipt, which is different from "no terms agreed" — hence the default
     * of zero and not null.
     */
    paymentTermsDays: { type: Number, default: 0, min: 0, max: 3650 },

    /** What the company is willing to be owed. Reported, never enforced here. */
    creditLimit: optionalAmountField(),

    /** Overrides for where this party's balance is held. */
    receivableAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      default: null,
    },
    payableAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      default: null,
    },

    notes: { type: String, default: "", trim: true },

    /**
     * Deactivated rather than deleted once anything has been billed to them.
     *
     * A party with posted documents cannot be removed — the documents point
     * at it and a report that cannot name who an invoice was for is not a
     * report. The service refuses the delete and offers this instead.
     */
    isActive: { type: Boolean, default: true, index: true },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

businessPartnerSchema.index({ companyId: 1, name: 1 });
businessPartnerSchema.index({ companyId: 1, kind: 1, isActive: 1, name: 1 });
// A code is optional, but two parties with the same non-empty code would make
// a reference ambiguous; partial so the blanks do not collide with each other.
businessPartnerSchema.index(
  { companyId: 1, code: 1 },
  { unique: true, partialFilterExpression: { code: { $gt: "" } } }
);

/** Whether this party plays a given part. */
businessPartnerSchema.methods.playsRole = function playsRole(role) {
  return this.kind === "both" || this.kind === role;
};

businessPartnerSchema.virtual("isCustomer").get(function isCustomer() {
  return this.kind === "customer" || this.kind === "both";
});

businessPartnerSchema.virtual("isSupplier").get(function isSupplier() {
  return this.kind === "supplier" || this.kind === "both";
});

module.exports = mongoose.model(
  "AccountingBusinessPartner",
  businessPartnerSchema
);
