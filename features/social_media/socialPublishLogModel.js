const mongoose = require("mongoose");

const { PLATFORMS } = require("./socialMediaPlatforms");
const { TARGET_STATUSES } = require("./socialPostModel");

/**
 * One row of publishing history: what was sent where, and what came back.
 *
 * Append-only, one row per *attempt* rather than per target. That is what
 * makes "it failed twice and then worked" readable, which is the only way to
 * tell a flaky network from a post the network keeps refusing.
 *
 * Nothing here carries a token or a credential. `socialNetworkPublisher`
 * redacts before it returns an error, so the history is safe to show and safe
 * to export — which it has to be, because the client renders `error`
 * verbatim.
 *
 * The denormalised names (`postName`, `accountLabel`, `campaignName`) are
 * deliberate: history must still read correctly after a post is renamed, an
 * account is disconnected or a campaign is deleted. They are display only —
 * `postId`, `accountId` and `campaignId` are what anything resolves by.
 */
const socialPublishLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    postId: { type: String, required: true, trim: true, index: true },
    postName: { type: String, default: "", trim: true },
    targetId: { type: String, default: "", trim: true },

    platform: { type: String, enum: PLATFORMS, required: true, index: true },
    accountId: { type: String, default: "", trim: true, index: true },
    accountLabel: { type: String, default: null },

    campaignId: { type: String, default: null, trim: true, index: true },
    campaignName: { type: String, default: null },

    status: { type: String, enum: TARGET_STATUSES, required: true, index: true },

    /** When the attempt finished. */
    at: { type: Date, default: Date.now, index: true },

    externalPostId: { type: String, default: null },
    externalUrl: { type: String, default: null },

    error: { type: String, default: null },
    errorCode: { type: String, default: null },
    attempt: { type: Number, default: 1 },
    isRetryable: { type: Boolean, default: false },

    /** The operation this attempt belongs to, which is what a retry reuses. */
    operationId: { type: String, default: null, index: true },

    mediaCount: { type: Number, default: 0 },
    /** The Files Box items that went out, so "which picture" stays answerable. */
    mediaItemIds: { type: [String], default: [] },

    /** How long the network took. Useful when a platform starts timing out. */
    durationMs: { type: Number, default: null },

    triggeredByName: { type: String, default: null },
  },
  { timestamps: true },
);

socialPublishLogSchema.index({ userId: 1, at: -1 });
socialPublishLogSchema.index({ userId: 1, status: 1, at: -1 });

const iso = (value) => (value ? new Date(value).toISOString() : null);

socialPublishLogSchema.methods.toPublicJson = function toPublicJson() {
  return {
    id: String(this._id),
    postId: this.postId,
    postName: this.postName || "",
    platform: this.platform,
    accountId: this.accountId || "",
    ...(this.accountLabel ? { accountLabel: this.accountLabel } : {}),
    ...(this.campaignId ? { campaignId: this.campaignId } : {}),
    ...(this.campaignName ? { campaignName: this.campaignName } : {}),
    status: this.status,
    at: iso(this.at),
    ...(this.externalPostId ? { externalPostId: this.externalPostId } : {}),
    ...(this.externalUrl ? { externalUrl: this.externalUrl } : {}),
    ...(this.error ? { error: this.error } : {}),
    ...(this.errorCode ? { errorCode: this.errorCode } : {}),
    attempt: this.attempt || 1,
    isRetryable: Boolean(this.isRetryable),
    ...(this.operationId ? { operationId: this.operationId } : {}),
    mediaCount: this.mediaCount || 0,
    mediaItemIds: this.mediaItemIds || [],
    ...(this.durationMs != null ? { durationMs: this.durationMs } : {}),
    ...(this.triggeredByName ? { triggeredByName: this.triggeredByName } : {}),
  };
};

const SocialPublishLog =
  mongoose.models.SocialPublishLog ||
  mongoose.model("SocialPublishLog", socialPublishLogSchema);

module.exports = { SocialPublishLog };
