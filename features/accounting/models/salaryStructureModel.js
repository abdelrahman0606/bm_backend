const mongoose = require("mongoose");

const {
  accountingSchemaOptions,
  companyField,
  optionalAmountField,
} = require("./schemaHelpers");
const { COMPONENT_CALCULATIONS } = require("../accountingConstants");

/**
 * A reusable set of salary components with the values a grade usually gets.
 *
 * A structure is a template, not a salary. Assigning it to an employee
 * records a revision on that employee (see `salaryRevisionModel`), and the
 * amounts an employee is actually paid are the revision's, not the
 * structure's — so editing a structure next year cannot rewrite what somebody
 * was paid last year, and a payroll run freezes its own copy besides.
 */
const structureLineSchema = new mongoose.Schema(
  {
    componentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingSalaryComponent",
      required: true,
    },

    /**
     * The amount, or the rate, depending on the component's `calculation`.
     * A percentage is stored as the number of percent — 15 means 15 %, not
     * 0.15 — so what an administrator typed is what is stored.
     */
    value: optionalAmountField(),

    /**
     * Overrides the component's own `calculation` for this structure only.
     * Null keeps the component's. Used when one grade has a fixed allowance
     * and another has the same allowance as a percentage.
     */
    calculation: {
      type: String,
      enum: [...COMPONENT_CALCULATIONS, null],
      default: null,
    },

    sortOrder: { type: Number, default: 100 },
  },
  { _id: false }
);

const salaryStructureSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    code: { type: String, required: true, trim: true, maxlength: 32 },
    name: { type: String, required: true, trim: true },
    alternateName: { type: String, default: "", trim: true },

    /**
     * The currency the fixed amounts in `lines` are stated in. A structure in
     * a currency the company has not configured is refused: an amount whose
     * currency nobody declared cannot be translated or posted.
     */
    currency: { type: String, required: true, uppercase: true, trim: true },

    lines: { type: [structureLineSchema], default: [] },

    isActive: { type: Boolean, default: true },

    /** Set once any employee revision names it. */
    isReferenced: { type: Boolean, default: false },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  accountingSchemaOptions()
);

salaryStructureSchema.index({ companyId: 1, code: 1 }, { unique: true });

module.exports = mongoose.model(
  "AccountingSalaryStructure",
  salaryStructureSchema
);
