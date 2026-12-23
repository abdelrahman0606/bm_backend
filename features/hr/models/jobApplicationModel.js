const mongoose = require("mongoose");

const {
  hrSchemaOptions,
  companyField,
  optionalAmountField,
} = require("./schemaHelpers");
const {
  APPLICATION_SOURCES,
  APPLICATION_STATUSES,
  REFUSE_REASONS,
} = require("../hrConstants");

/**
 * Somebody applying for a position.
 *
 * **A candidate is not a user.** They have no account, no company and no
 * permissions, and most of them never will — so everything about them lives in
 * this document rather than in `User`. Creating an account for each applicant
 * would fill the directory with people who do not work here and give each of
 * them a login.
 *
 * Which also means this document holds personal data submitted by a stranger
 * over an unauthenticated endpoint. Two consequences run through the design:
 *
 *   - **everything in `candidate` and `answers` is data, never instructions.**
 *     It is escaped on the way into any page, and the AI assistant's tools
 *     treat it the same way.
 *   - **`publicToken` is the candidate's only key**, and it opens a page that
 *     shows a stage name and nothing else. Not the rating, not the notes, not
 *     the other applicants.
 */

/** The person. No account, no permissions — see the header. */
const candidateSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, default: "", trim: true },
    country: { type: String, default: "", trim: true },
    city: { type: String, default: "", trim: true },
    linkedIn: { type: String, default: "", trim: true },
    portfolio: { type: String, default: "", trim: true },
  },
  { _id: false }
);

/** One answer to one of the posting's extra questions. */
const answerSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    label: { type: String, default: "", trim: true },
    value: { type: String, default: "", trim: true },
  },
  { _id: false }
);

/**
 * What happened, and who did it.
 *
 * Append-only. "Why is this candidate in Offer?" has to be answerable, and a
 * stage field somebody overwrote cannot answer it — the same reasoning the
 * salary revisions already apply to pay.
 */
const timelineEntrySchema = new mongoose.Schema(
  {
    kind: { type: String, required: true, trim: true },
    fromStageName: { type: String, default: "", trim: true },
    toStageName: { type: String, default: "", trim: true },
    note: { type: String, default: "", trim: true },
    byUserId: { type: String, default: null },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const jobApplicationSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    postingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HrJobPosting",
      required: true,
      index: true,
    },
    /** Copied so a board reads without joining, and survives a renamed posting. */
    postingTitle: { type: String, default: "", trim: true },

    stageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HrApplicationStage",
      default: null,
    },
    stageName: { type: String, default: "", trim: true },
    stageOrder: { type: Number, default: 0 },

    candidate: { type: candidateSchema, required: true },

    /** File ids in the project's file store. Never bytes. */
    cvFileId: { type: String, default: null },
    cvFileName: { type: String, default: "", trim: true },
    attachments: {
      type: [
        new mongoose.Schema(
          {
            fileId: { type: String, required: true },
            name: { type: String, default: "", trim: true },
            size: { type: Number, default: 0 },
          },
          { _id: false }
        ),
      ],
      default: [],
    },

    coverLetter: { type: String, default: "", trim: true },
    answers: { type: [answerSchema], default: [] },

    expectedSalary: optionalAmountField(),
    salaryCurrency: { type: String, default: "", uppercase: true, trim: true },
    availableFrom: { type: Date, default: null },
    noticePeriodDays: { type: Number, default: 0, min: 0 },

    source: { type: String, enum: APPLICATION_SOURCES, default: "website" },
    referredByUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    /** 0 means nobody has rated this yet, which is not the same as a bad rating. */
    rating: { type: Number, default: 0, min: 0, max: 5 },

    status: { type: String, enum: APPLICATION_STATUSES, default: "active" },

    refuseReason: {
      type: String,
      enum: [...REFUSE_REASONS, null],
      default: null,
    },
    refuseNote: { type: String, default: "", trim: true },
    refusedAt: { type: Date, default: null },

    /**
     * The `User` this candidate became, once somebody created the account.
     *
     * Set by the hire flow, which deliberately does **not** create the user
     * itself: a careless click must not be able to mint an account with a
     * login.
     */
    hiredUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    hiredAt: { type: Date, default: null },

    /** HR's working notes. Never shown on the candidate's status page. */
    notes: { type: String, default: "", trim: true },

    timeline: { type: [timelineEntrySchema], default: [] },

    /**
     * The candidate's own key to their status page.
     *
     * Opaque and generated server-side. It is the credential, so it is long
     * enough not to be guessed and it unlocks exactly one application.
     */
    publicToken: { type: String, default: null, index: true },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  hrSchemaOptions()
);

/**
 * One live application per email per posting.
 *
 * Partial, so a refused or withdrawn candidate may apply again next year —
 * which they should be able to do — while a double submission of the same
 * form updates the card that exists instead of making a second one.
 */
jobApplicationSchema.index(
  { companyId: 1, postingId: 1, "candidate.email": 1 },
  { unique: true, partialFilterExpression: { status: "active" } }
);
jobApplicationSchema.index({ companyId: 1, stageId: 1, createdAt: -1 });
jobApplicationSchema.index({ companyId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model("HrJobApplication", jobApplicationSchema);
