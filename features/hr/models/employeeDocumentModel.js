const mongoose = require("mongoose");

const { hrSchemaOptions, companyField } = require("./schemaHelpers");
const { DOCUMENT_KINDS } = require("../hrConstants");

/**
 * One piece of an employee's paperwork: what it is, and when it stops counting.
 *
 * The survey found the only place a user's files are recorded is
 * `User.files`, a bare `[String]`. A list of file ids cannot answer the two
 * questions HR actually asks — *which* document is this, and *is it still
 * valid* — so a passport that expired last month is indistinguishable from a
 * degree certificate that never will.
 *
 * This model answers both and holds nothing else. The bytes stay in the
 * project's existing file store; `fileId` points at them.
 *
 * `status` is **not a field**. It is computed from `expiresAt` when the
 * document is read, for the same reason a contract's is: a stored
 * "expiringSoon" is wrong the day after it is written, and this deployment
 * has no nightly sweep to correct it.
 */
const employeeDocumentSchema = new mongoose.Schema(
  {
    companyId: companyField(),

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    kind: { type: String, required: true, enum: DOCUMENT_KINDS },

    /**
     * Required even for a known kind, because "Passport" is not a title and
     * an employee can hold two of the same kind — a renewed passport and the
     * old one with a live visa in it.
     */
    title: { type: String, required: true, trim: true },

    /** The document's own number, as printed on it. */
    number: { type: String, default: "", trim: true },

    issuedAt: { type: Date, default: null },
    /** Null means it does not expire, which reads as `valid`, not unknown. */
    expiresAt: { type: Date, default: null },
    issuingAuthority: { type: String, default: "", trim: true },
    issuingCountry: { type: String, default: "", trim: true },

    /** A file id in the project's file store. Never file bytes. */
    fileId: { type: String, default: null },
    fileName: { type: String, default: "", trim: true },
    fileSize: { type: Number, default: 0 },

    /**
     * Who checked the document against the original, and when. A scan nobody
     * verified is still worth storing; pretending it was checked is not.
     */
    verifiedBy: { type: String, default: null },
    verifiedAt: { type: Date, default: null },

    /**
     * Whether the employee may see this document in their own profile. Some
     * paperwork is about an employee without being theirs to read — a
     * disciplinary note, a reference. Defaults to visible, because most of it
     * is their own passport.
     */
    isVisibleToEmployee: { type: Boolean, default: true },

    notes: { type: String, default: "", trim: true },

    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  hrSchemaOptions()
);

employeeDocumentSchema.index({ companyId: 1, userId: 1, kind: 1 });
employeeDocumentSchema.index({ companyId: 1, expiresAt: 1 });

module.exports = mongoose.model("HrEmployeeDocument", employeeDocumentSchema);
