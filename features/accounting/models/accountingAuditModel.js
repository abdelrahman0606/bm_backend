const mongoose = require("mongoose");

const { normalizeDecimals } = require("./schemaHelpers");
const { ACTOR_KINDS, AUDIT_ACTIONS } = require("../accountingConstants");

/**
 * An append-only record of who changed what in the books.
 *
 * Accounting answers to people who were not in the room: an auditor, a tax
 * authority, a new finance manager asking why last March's figure moved. So
 * every administrative action — a setting, an account, a period close, a
 * posting, a reversal — is written here before the caller is told it worked,
 * and nothing in this feature updates or deletes a row.
 *
 * `before`/`after` hold only the fields that changed. An audit trail that
 * copies whole documents is unreadable by the time somebody needs it, and for
 * a journal entry it would also duplicate the entry itself, which is already
 * immutable and already the record.
 *
 * Deliberately a feature-local collection in the shape Device Control
 * established, rather than a new shared service: there is no shared audit
 * infrastructure in this project to join, and inventing one as a side effect
 * of the accounting work would put a migration in front of a feature.
 */
const accountingAuditSchema = new mongoose.Schema(
  {
    companyId: { type: String, required: true, index: true },

    actorId: { type: String, default: null },
    actorKind: { type: String, required: true, enum: ACTOR_KINDS },

    action: { type: String, required: true, enum: AUDIT_ACTIONS },

    targetType: { type: String, required: true, trim: true },
    targetId: { type: String, required: true, trim: true },

    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },

    /** Why, when a diff cannot say it — a reversal reason, a closing note. */
    note: { type: String, default: "", trim: true },

    at: { type: Date, required: true, default: Date.now },
  },
  {
    timestamps: false,
    toJSON: {
      virtuals: true,
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return normalizeDecimals(ret);
      },
    },
  }
);

accountingAuditSchema.index({ companyId: 1, at: -1 });
accountingAuditSchema.index({ companyId: 1, targetType: 1, targetId: 1, at: -1 });
accountingAuditSchema.index({ companyId: 1, action: 1, at: -1 });

module.exports = mongoose.model("AccountingAuditEvent", accountingAuditSchema);
