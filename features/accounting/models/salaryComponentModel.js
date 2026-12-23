const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  COMPONENT_KINDS,
  COMPONENT_CALCULATIONS,
} = require("../accountingConstants");

/**
 * One line a salary can be made of: basic pay, a housing allowance, a
 * pension deduction, an employer's share of insurance.
 *
 * Nothing about a component is inferred from its name. Whether it is taxable,
 * whether it is prorated for a part-month, and whether it counts towards the
 * overtime base are stored, because they are company policy and differ by
 * country, contract and component. The brief forbids assuming a tax rate or a
 * proration formula, and that starts here.
 *
 * `calculation` says how a value becomes an amount; the value itself lives on
 * the structure line or the employee's profile, so the same "housing
 * allowance" component can be 1 000 for one employee and 15 % of basic for
 * another without two definitions of housing allowance.
 */
const salaryComponentSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    code: { type: String, required: true, trim: true, maxlength: 32 },
    name: { type: String, required: true, trim: true },
    alternateName: { type: String, default: "", trim: true },

    kind: { type: String, required: true, enum: COMPONENT_KINDS },

    calculation: {
      type: String,
      required: true,
      enum: COMPONENT_CALCULATIONS,
      default: "fixed",
    },

    /**
     * The company's usual value for this component, used when a structure
     * line or a profile does not state one. Null means "there is no usual
     * value" — payroll then refuses rather than treating absence as zero.
     */
    defaultValue: optionalAmountField(),

    /** Counts towards taxable pay. Never derived from the component's name. */
    isTaxable: { type: Boolean, default: false },

    /**
     * Reduced for a part-month — a joiner, a leaver, unpaid leave. The
     * proration *basis* is company policy on `AccountingSettings`; this flag
     * only says whether the component takes part at all.
     */
    isProratable: { type: Boolean, default: true },

    /** Part of the base an overtime multiplier applies to. */
    isPartOfOvertimeBase: { type: Boolean, default: false },

    /** Part of the base an end-of-service or gratuity calculation uses. */
    isPartOfEndOfServiceBase: { type: Boolean, default: false },

    /**
     * Where this component posts. Optional: payroll falls back to the
     * default-account slots on `AccountingSettings`, and refuses when neither
     * is configured rather than posting somewhere arbitrary.
     */
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingChartOfAccount",
      default: null,
    },

    /** The order a slip lists components in. */
    sortOrder: { type: Number, default: 100 },

    /**
     * `basic` is the one component payroll needs by name, because
     * `percentOfBasic` has to resolve to something. Exactly one component per
     * company may carry it, enforced in the service.
     */
    isBasic: { type: Boolean, default: false },

    isActive: { type: Boolean, default: true },

    /** Set once a structure, profile or payroll snapshot names it. */
    isReferenced: { type: Boolean, default: false },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

salaryComponentSchema.index({ companyId: 1, code: 1 }, { unique: true });
salaryComponentSchema.index({ companyId: 1, kind: 1, isActive: 1 });

module.exports = mongoose.model(
  "AccountingSalaryComponent",
  salaryComponentSchema
);
