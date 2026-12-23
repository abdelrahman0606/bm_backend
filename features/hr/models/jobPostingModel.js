const mongoose = require("mongoose");

const {
  hrSchemaOptions,
  companyField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  CONTRACT_KINDS,
  WORK_MODES,
  POSTING_STATUSES,
  EDUCATION_LEVELS,
  FORM_FIELD_KINDS,
} = require("../hrConstants");

/**
 * A position the company is hiring for.
 *
 * Two fields decide whether the public ever sees this document, and they are
 * deliberately separate:
 *
 *   - `status` — where the position is in the company's own process;
 *   - `isPublic` — whether it may appear on the careers site at all.
 *
 * Odoo splits them the same way (its "Online Posting" switch), and the reason
 * is that a company often wants a position open internally before it is
 * advertised, or advertised through an agency and not on the site. One
 * combined field would force "published" to mean both, and the first time
 * somebody published a draft to the world it would be because the field was
 * overloaded.
 *
 * The public routes answer **404** for anything that is not published and
 * public, never 403: a 403 confirms that an unannounced position exists, which
 * is the one thing guessing a URL is good for.
 */

/**
 * An extra question on the application form.
 *
 * Per posting, because the question a designer should answer is not the one a
 * driver should. Rendered by the server-side template, validated on
 * submission, and shown in the client — which is why `FORM_FIELD_KINDS` is
 * short.
 */
const formFieldSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    kind: { type: String, enum: FORM_FIELD_KINDS, default: "text" },
    isRequired: { type: Boolean, default: false },
    /** For `select`. Ignored for every other kind. */
    options: { type: [String], default: [] },
    helpText: { type: String, default: "", trim: true },
    order: { type: Number, default: 0 },
  },
  { _id: false }
);

const jobPostingSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    /**
     * The posting's segment of its public URL.
     *
     * Stored rather than derived from the title at request time, so renaming
     * a position does not silently break every link already shared with
     * candidates.
     */
    slug: { type: String, required: true, trim: true, lowercase: true },

    title: { type: String, required: true, trim: true },
    /** A one-line summary for the board, where the full description will not fit. */
    summary: { type: String, default: "", trim: true },
    description: { type: String, default: "", trim: true },

    responsibilities: { type: [String], default: [] },
    requirements: { type: [String], default: [] },
    niceToHave: { type: [String], default: [] },
    benefits: { type: [String], default: [] },

    departmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingDepartment",
      default: null,
    },
    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AccountingBranch",
      default: null,
    },
    /** Kept as text too, so the public page needs no join to render. */
    departmentName: { type: String, default: "", trim: true },

    /** The contract this role would be on. Reuses the contract kinds. */
    employmentKind: { type: String, enum: CONTRACT_KINDS, default: "permanent" },
    workMode: { type: String, enum: WORK_MODES, default: "onsite" },

    location: { type: String, default: "", trim: true },
    country: { type: String, default: "", trim: true },
    city: { type: String, default: "", trim: true },

    experienceYearsMin: { type: Number, default: 0, min: 0 },
    /** 0 means no upper bound, which is different from "0 years of experience". */
    experienceYearsMax: { type: Number, default: 0, min: 0 },
    educationLevel: { type: String, enum: EDUCATION_LEVELS, default: "none" },

    salaryRangeMin: optionalAmountField(),
    salaryRangeMax: optionalAmountField(),
    salaryCurrency: { type: String, default: "", uppercase: true, trim: true },
    salaryPeriod: { type: String, default: "monthly", trim: true },
    /**
     * Whether the range is shown to candidates. Stored even when it is not:
     * the recruiter still needs it, and a range the company will not publish
     * is not a range the company does not have.
     */
    salaryIsPublic: { type: Boolean, default: false },

    openings: { type: Number, default: 1, min: 1 },
    filledCount: { type: Number, default: 0, min: 0 },

    recruiterUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    hiringManagerUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    status: { type: String, enum: POSTING_STATUSES, default: "draft" },
    /** The "Online Posting" switch. See the header. */
    isPublic: { type: Boolean, default: false },

    publishedAt: { type: Date, default: null },
    /** After this date the public page stops accepting applications. */
    closesAt: { type: Date, default: null },

    applicationFormFields: { type: [formFieldSchema], default: [] },

    /**
     * Counters the public surface increments.
     *
     * `$inc` only, never assigned from a client: two candidates opening the
     * page at once must not lose a view, and nothing a visitor sends should be
     * able to set a count.
     */
    viewCount: { type: Number, default: 0, min: 0 },
    applicationCount: { type: Number, default: 0, min: 0 },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  hrSchemaOptions()
);

jobPostingSchema.index({ companyId: 1, slug: 1 }, { unique: true });
jobPostingSchema.index({ companyId: 1, status: 1, isPublic: 1 });
jobPostingSchema.index({ companyId: 1, createdAt: -1 });

/** Whether a candidate may see and apply to this posting on `date`. */
jobPostingSchema.methods.isOpenOn = function isOpenOn(date) {
  if (this.status !== "published" || !this.isPublic) return false;
  if (this.closesAt && this.closesAt < date) return false;
  if (this.openings > 0 && this.filledCount >= this.openings) return false;
  return true;
};

module.exports = mongoose.model("HrJobPosting", jobPostingSchema);
