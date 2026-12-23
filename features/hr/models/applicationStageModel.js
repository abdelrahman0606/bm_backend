const mongoose = require("mongoose");

const { hrSchemaOptions, companyField } = require("./schemaHelpers");

/**
 * One column of the hiring pipeline.
 *
 * Rows rather than an enum, because every company names these differently and
 * a company that cannot rename "Technical" to "Portfolio review" will keep its
 * pipeline in a spreadsheet instead. Odoo arrived at the same answer.
 *
 * The two flags carry more weight than the names:
 *
 *   - `isHiredStage` — something has to say which column means hired, or the
 *     hire date comes from nowhere and "how many did we hire this quarter" is
 *     a guess;
 *   - `isRefusedStage` — likewise for the count that matters most when a
 *     posting is reviewed.
 *
 * Both are enforced as at most one per company by the service, not by an
 * index: a partial unique index on a boolean would also forbid the second
 * `false`, which is every other stage.
 *
 * A stage may be scoped to one posting (`postingId`), which is how a company
 * adds a "Code test" column to engineering roles without it appearing on the
 * pipeline for a receptionist.
 */
const applicationStageSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    name: { type: String, required: true, trim: true },
    /** Shown to the candidate on their status page, when set. */
    publicName: { type: String, default: "", trim: true },

    order: { type: Number, default: 0 },

    /** Where a new application lands. At most one per company. */
    isDefaultStage: { type: Boolean, default: false },
    isHiredStage: { type: Boolean, default: false },
    isRefusedStage: { type: Boolean, default: false },

    /** Collapsed in the board by default — a "Refused" column usually is. */
    isFolded: { type: Boolean, default: false },

    /** Null means the stage applies to every posting in the company. */
    postingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HrJobPosting",
      default: null,
    },

    /** Hex colour for the board column. Cosmetic. */
    colour: { type: String, default: "", trim: true },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  hrSchemaOptions()
);

applicationStageSchema.index({ companyId: 1, order: 1 });
applicationStageSchema.index({ companyId: 1, postingId: 1, order: 1 });

module.exports = mongoose.model("HrApplicationStage", applicationStageSchema);
