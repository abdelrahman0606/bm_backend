const mongoose = require("mongoose");

const { hrSchemaOptions, companyField } = require("./schemaHelpers");
const { CAREERS_THEMES } = require("../hrConstants");

/**
 * The company's careers site: its address and everything it may customize.
 *
 * **Every field here is optional, and that is the design.** A company that has
 * never opened the customization screen still gets a correct, presentable site
 * — rendered from its own title and logo, which the `Company` document already
 * has. The brief asked for that explicitly: the default is the company itself.
 * So this document is an override layer, not a requirement.
 *
 * The one field that is not cosmetic is `slug`. It is the public address, and
 * it is **stored rather than derived from the company's title at request
 * time**: renaming a company must not break every link already printed on a
 * business card or shared with a candidate.
 */

/** How it looks. Defaults fall back to the company's own logo and a neutral theme. */
const brandingSchema = new mongoose.Schema(
  {
    /**
     * What the page calls the company.
     *
     * Empty means the company's own title, which is what almost every company
     * wants. It exists because the legal name on the company record is not
     * always the name a careers page should wear — "Nour Trading & Contracting
     * LLC" on the invoices, "Nour" on the jobs page.
     */
    displayName: { type: String, default: "", trim: true, maxlength: 120 },
    logoFileId: { type: String, default: null },
    faviconFileId: { type: String, default: null },
    coverFileId: { type: String, default: null },
    /** Hex, as typed. Validated by the service, which also rejects `javascript:`. */
    primaryColor: { type: String, default: "", trim: true },
    accentColor: { type: String, default: "", trim: true },
    theme: { type: String, enum: CAREERS_THEMES, default: "auto" },
    /** A family name from the template's short allow-list, not arbitrary CSS. */
    font: { type: String, default: "", trim: true },
  },
  { _id: false }
);

/** What it says. Plain text, escaped on render — never raw HTML. */
const contentSchema = new mongoose.Schema(
  {
    headline: { type: String, default: "", trim: true },
    tagline: { type: String, default: "", trim: true },
    about: { type: String, default: "", trim: true },
    /**
     * Deliberately not `aboutHtml`.
     *
     * An HTML field on a public page is a stored-XSS hole wearing a helpful
     * name: whoever edits it would be able to put a script on a page strangers
     * visit. Paragraph breaks survive; markup does not.
     */
    perks: { type: [String], default: [] },
    galleryFileIds: { type: [String], default: [] },
    videoUrl: { type: String, default: "", trim: true },
    /** Shown when the company has nothing open. Beats an empty page. */
    noOpeningsMessage: { type: String, default: "", trim: true },
  },
  { _id: false }
);

const contactSchema = new mongoose.Schema(
  {
    email: { type: String, default: "", trim: true },
    phone: { type: String, default: "", trim: true },
    address: { type: String, default: "", trim: true },
    website: { type: String, default: "", trim: true },
    socials: {
      type: [
        new mongoose.Schema(
          {
            platform: { type: String, default: "", trim: true },
            url: { type: String, default: "", trim: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
  },
  { _id: false }
);

const seoSchema = new mongoose.Schema(
  {
    metaTitle: { type: String, default: "", trim: true },
    metaDescription: { type: String, default: "", trim: true },
    ogImageFileId: { type: String, default: null },
    /**
     * Whether search engines may index the board.
     *
     * Defaults to **true**, unlike the shared time report, which sets
     * `noindex`. A careers page is meant to be found; a report sent over
     * WhatsApp is not.
     */
    allowIndexing: { type: Boolean, default: true },
  },
  { _id: false }
);

/** What the application form asks for, above the posting's own questions. */
const formSchema = new mongoose.Schema(
  {
    requireCv: { type: Boolean, default: true },
    requirePhone: { type: Boolean, default: true },
    requireLinkedIn: { type: Boolean, default: false },
    requireCoverLetter: { type: Boolean, default: false },
    askExpectedSalary: { type: Boolean, default: true },
    askAvailability: { type: Boolean, default: true },
    /** Shown beside the submit button. The company's wording, not ours. */
    consentText: { type: String, default: "", trim: true },
    /** Where to send the candidate after a successful submission. */
    thankYouMessage: { type: String, default: "", trim: true },
  },
  { _id: false }
);

const careersSiteSchema = new mongoose.Schema(
  {
    companyId: { ...companyField(), unique: true },

    /**
     * The company's segment of the public URL: `/careers/<slug>`.
     *
     * Unique across the deployment, not per company, because it *is* the
     * company's identity on the public surface.
     */
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      unique: true,
    },

    /** Off until somebody turns it on. A site nobody configured is not published. */
    isEnabled: { type: Boolean, default: false },

    branding: { type: brandingSchema, default: () => ({}) },
    content: { type: contentSchema, default: () => ({}) },
    contact: { type: contactSchema, default: () => ({}) },
    seo: { type: seoSchema, default: () => ({}) },
    form: { type: formSchema, default: () => ({}) },

    /** Counted on the board, not per posting. `$inc` only. */
    viewCount: { type: Number, default: 0, min: 0 },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  hrSchemaOptions()
);

module.exports = mongoose.model("HrCareersSite", careersSiteSchema);
