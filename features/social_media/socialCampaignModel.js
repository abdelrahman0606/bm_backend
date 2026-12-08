const mongoose = require("mongoose");

const { PLATFORMS } = require("./socialMediaPlatforms");

/**
 * A group of posts around one marketing objective.
 *
 * This is an **organic publishing** campaign, and the schema is written to
 * keep it that way: `plannedBudget` is a figure the team records for itself,
 * nothing here can spend it, and no field targets an audience or buys
 * delivery. Paid delivery needs each network's Ads API, which is a separate
 * integration — see `supportsPaidAds`, false for every platform in
 * `socialMediaPlatforms`.
 *
 * Mirrors `Campaign` in the Flutter client, including the client-minted
 * `campaign_<uuid>` id, for the same reason posts do: the client keeps its own
 * id after a create.
 */

const CAMPAIGN_OBJECTIVES = Object.freeze([
  "brandAwareness",
  "productPromotion",
  "engagement",
  "traffic",
  "leads",
  "sales",
  "eventPromotion",
  "announcement",
]);

const CAMPAIGN_STATUSES = Object.freeze([
  "draft",
  "active",
  "paused",
  "completed",
  "archived",
]);

const iso = (value) => (value ? new Date(value).toISOString() : null);

const socialCampaignSchema = new mongoose.Schema(
  {
    campaignId: { type: String, required: true, trim: true, index: true },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    name: { type: String, default: "", trim: true },
    description: { type: String, default: null },

    objective: {
      type: String,
      enum: CAMPAIGN_OBJECTIVES,
      default: "brandAwareness",
    },
    status: { type: String, enum: CAMPAIGN_STATUSES, default: "draft" },

    startDate: { type: Date, default: null },
    endDate: { type: Date, default: null },

    platforms: { type: [String], enum: PLATFORMS, default: [] },
    accountIds: { type: [String], default: [] },

    /** A Files Box item id used as the cover. A reference, never a copy. */
    coverMediaItemId: { type: String, default: null },

    /** A planning figure, not a spend. Nothing here can spend money. */
    plannedBudget: { type: Number, default: null },
    budgetCurrency: { type: String, default: null, trim: true },

    internalNotes: { type: String, default: null },
    createdByName: { type: String, default: "", trim: true },
  },
  { timestamps: true },
);

socialCampaignSchema.index({ userId: 1, campaignId: 1 }, { unique: true });
socialCampaignSchema.index({ userId: 1, status: 1, updatedAt: -1 });

/**
 * The campaign as the client reads it.
 *
 * `postIds` and `stats` are not stored on the row: a campaign's membership is
 * `SocialPost.campaignId`, so keeping a second list here would be a second
 * thing to keep in step. The service passes them in, computed from the posts
 * that actually reference this campaign.
 */
socialCampaignSchema.methods.toPublicJson = function toPublicJson(extra = {}) {
  return {
    id: this.campaignId,
    name: this.name || "",
    ...(this.description ? { description: this.description } : {}),
    objective: this.objective,
    status: this.status,
    ...(this.startDate ? { startDate: iso(this.startDate) } : {}),
    ...(this.endDate ? { endDate: iso(this.endDate) } : {}),
    platforms: this.platforms || [],
    accountIds: this.accountIds || [],
    postIds: extra.postIds || [],
    ...(this.coverMediaItemId
      ? { coverMediaItemId: this.coverMediaItemId }
      : {}),
    ...(this.plannedBudget != null ? { plannedBudget: this.plannedBudget } : {}),
    ...(this.budgetCurrency ? { budgetCurrency: this.budgetCurrency } : {}),
    ...(this.internalNotes ? { internalNotes: this.internalNotes } : {}),
    createdAt: iso(this.createdAt),
    updatedAt: iso(this.updatedAt),
    ...(this.createdByName ? { createdByName: this.createdByName } : {}),
    ...(extra.stats ? { stats: extra.stats } : {}),
  };
};

const SocialCampaign =
  mongoose.models.SocialCampaign ||
  mongoose.model("SocialCampaign", socialCampaignSchema);

module.exports = { SocialCampaign, CAMPAIGN_OBJECTIVES, CAMPAIGN_STATUSES };
