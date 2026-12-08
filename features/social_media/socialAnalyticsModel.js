const mongoose = require("mongoose");

const { PLATFORMS } = require("./socialMediaPlatforms");

/**
 * The metrics a network reported for one published target.
 *
 * A snapshot, replaced in place rather than appended to: the analytics screen
 * asks "how is this post doing", not "how did its reach change hour by hour".
 * `fetchedAt` is returned with every figure, because metrics lag and a number
 * with no timestamp invites being read as live.
 *
 * `metrics` is a sparse map keyed by the metric names in
 * `socialMediaPlatforms.METRICS`. **A metric a platform does not report is
 * absent, never zero** — a zero reads as "nobody engaged", which is a
 * different and wrong statement. `unavailableReason` carries the server's
 * wording for the case where nothing came back at all.
 */
const socialPostAnalyticsSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    postId: { type: String, required: true, trim: true, index: true },
    targetId: { type: String, default: "", trim: true },
    platform: { type: String, enum: PLATFORMS, required: true, index: true },
    accountId: { type: String, default: "", trim: true, index: true },

    externalPostId: { type: String, default: null },
    externalUrl: { type: String, default: null },

    campaignId: { type: String, default: null, trim: true, index: true },

    /** Sparse by design. Keys are `METRICS` names. */
    metrics: { type: Map, of: Number, default: {} },

    fetchedAt: { type: Date, default: Date.now, index: true },
    unavailableReason: { type: String, default: null },

    /** When the target went live, so a period query can bucket it. */
    publishedAt: { type: Date, default: null, index: true },
  },
  { timestamps: true },
);

/** One snapshot per target. A second row for the same target is a bug. */
socialPostAnalyticsSchema.index(
  { userId: 1, postId: 1, targetId: 1 },
  { unique: true },
);

socialPostAnalyticsSchema.index({ userId: 1, publishedAt: -1 });

socialPostAnalyticsSchema.methods.toPublicJson = function toPublicJson() {
  const metrics = this.metrics
    ? Object.fromEntries(
        this.metrics instanceof Map
          ? this.metrics.entries()
          : Object.entries(this.metrics),
      )
    : {};
  return {
    platform: this.platform,
    accountId: this.accountId || "",
    postId: this.postId,
    ...(this.externalPostId ? { externalPostId: this.externalPostId } : {}),
    ...(this.externalUrl ? { externalUrl: this.externalUrl } : {}),
    metrics,
    fetchedAt: this.fetchedAt ? this.fetchedAt.toISOString() : null,
    ...(this.unavailableReason
      ? { unavailableReason: this.unavailableReason }
      : {}),
  };
};

const SocialPostAnalytics =
  mongoose.models.SocialPostAnalytics ||
  mongoose.model("SocialPostAnalytics", socialPostAnalyticsSchema);

module.exports = { SocialPostAnalytics };
