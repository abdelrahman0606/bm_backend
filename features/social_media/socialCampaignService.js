const crypto = require("crypto");

const mongoose = require("mongoose");

const ApiError = require("../../utils/apiError");
const User = require("../users/userModel");

const events = require("./socialMediaEvents");
const platforms = require("./socialMediaPlatforms");
const { SocialCampaign, CAMPAIGN_OBJECTIVES, CAMPAIGN_STATUSES } = require("./socialCampaignModel");
const { SocialPost } = require("./socialPostModel");

/**
 * Campaigns: a name for a group of posts, and the counts that go with it.
 *
 * Membership is not stored here. A campaign's posts are the posts whose
 * `campaignId` is this one, so there is exactly one answer to "is this post in
 * that campaign" — a list on the campaign row would be a second one, and the
 * two would disagree the first time a post was deleted directly.
 *
 * `stats` is computed on read for the same reason. It is one aggregation over
 * an indexed field, and a stored count is a stored count to invalidate.
 */

const newCampaignId = () => `campaign_${crypto.randomUUID()}`;

const asDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const createdByNameOf = async (userId) => {
  try {
    const user = await User.findById(userId).select("fullName email").lean();
    if (!user) return "";
    return (user.fullName || user.email || "").trim();
  } catch {
    return "";
  }
};

const requireCampaign = async (userId, campaignId) => {
  const campaign = await SocialCampaign.findOne({ userId, campaignId });
  if (!campaign) throw new ApiError("That campaign was not found.", 404);
  return campaign;
};

/**
 * The counts for a set of campaigns, in one aggregation.
 *
 * Per campaign *and* per status, grouped once rather than queried per
 * campaign: a page of twenty-five campaigns would otherwise be fifty queries.
 */
const statsFor = async (userId, campaignIds) => {
  if (campaignIds.length === 0) return new Map();

  // `aggregate` does no casting, unlike `find`: a string id here matches
  // nothing at all and the counts come back silently zero.
  const rows = await SocialPost.aggregate([
    {
      $match: {
        userId: new mongoose.Types.ObjectId(String(userId)),
        campaignId: { $in: campaignIds },
      },
    },
    {
      $group: {
        _id: { campaignId: "$campaignId", status: "$status" },
        count: { $sum: 1 },
        postIds: { $push: "$postId" },
      },
    },
  ]);

  const byCampaign = new Map();
  rows.forEach((row) => {
    const { campaignId, status } = row._id;
    if (!byCampaign.has(campaignId)) {
      byCampaign.set(campaignId, {
        stats: { totalPosts: 0, published: 0, scheduled: 0, drafts: 0, failed: 0 },
        postIds: [],
      });
    }
    const entry = byCampaign.get(campaignId);
    entry.stats.totalPosts += row.count;
    entry.postIds.push(...row.postIds);

    if (status === "published" || status === "partiallyPublished") {
      entry.stats.published += row.count;
    } else if (status === "scheduled") {
      entry.stats.scheduled += row.count;
    } else if (status === "failed") {
      entry.stats.failed += row.count;
    } else if (
      status === "draft" ||
      status === "readyForPublishing" ||
      status === "pendingApproval"
    ) {
      entry.stats.drafts += row.count;
    }
  });

  return byCampaign;
};

const listCampaigns = async (userId, query = {}) => {
  const page = Math.max(0, Number.parseInt(query.page, 10) || 0);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 25));

  const filter = { userId };
  if (query.status && CAMPAIGN_STATUSES.includes(query.status)) {
    filter.status = query.status;
  }

  const needle = String(query.search || "").trim();
  if (needle) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { name: { $regex: escaped, $options: "i" } },
      { description: { $regex: escaped, $options: "i" } },
    ];
  }

  const [rows, total] = await Promise.all([
    SocialCampaign.find(filter)
      .sort({ updatedAt: -1 })
      .skip(page * limit)
      .limit(limit)
      .exec(),
    SocialCampaign.countDocuments(filter),
  ]);

  const stats = await statsFor(
    userId,
    rows.map((row) => row.campaignId),
  );

  return {
    campaigns: rows.map((row) => {
      const entry = stats.get(row.campaignId);
      return row.toPublicJson({
        postIds: entry?.postIds || [],
        stats: entry?.stats || {
          totalPosts: 0,
          published: 0,
          scheduled: 0,
          drafts: 0,
          failed: 0,
        },
      });
    }),
    total,
    page,
    limit,
    hasMore: page * limit + rows.length < total,
  };
};

const getCampaign = async (userId, campaignId) => {
  const campaign = await requireCampaign(userId, campaignId);
  const stats = await statsFor(userId, [campaignId]);
  const entry = stats.get(campaignId);
  return campaign.toPublicJson({
    postIds: entry?.postIds || [],
    stats: entry?.stats,
  });
};

/** The fields a client may write. An allow-list, for the usual reason. */
const normalise = (body) => {
  const next = {};

  if (body.name !== undefined) next.name = String(body.name || "").slice(0, 300);
  if (body.description !== undefined) next.description = body.description ?? null;

  if (body.objective !== undefined) {
    next.objective = CAMPAIGN_OBJECTIVES.includes(body.objective)
      ? body.objective
      : "brandAwareness";
  }
  if (body.status !== undefined) {
    next.status = CAMPAIGN_STATUSES.includes(body.status) ? body.status : "draft";
  }

  if (body.startDate !== undefined) next.startDate = asDate(body.startDate);
  if (body.endDate !== undefined) next.endDate = asDate(body.endDate);

  if (body.platforms !== undefined) {
    next.platforms = (Array.isArray(body.platforms) ? body.platforms : []).filter(
      (value) => platforms.isPlatform(value),
    );
  }
  if (body.accountIds !== undefined) {
    next.accountIds = (Array.isArray(body.accountIds) ? body.accountIds : []).map(
      String,
    );
  }

  if (body.coverMediaItemId !== undefined) {
    next.coverMediaItemId = body.coverMediaItemId ?? null;
  }
  if (body.plannedBudget !== undefined) {
    const value = Number(body.plannedBudget);
    next.plannedBudget = Number.isFinite(value) ? value : null;
  }
  if (body.budgetCurrency !== undefined) {
    next.budgetCurrency = body.budgetCurrency ?? null;
  }
  if (body.internalNotes !== undefined) {
    next.internalNotes = body.internalNotes ?? null;
  }

  return next;
};

const createCampaign = async (userId, body) => {
  const campaignId = String(body.id || newCampaignId());

  const clash = await SocialCampaign.countDocuments({ userId, campaignId });
  if (clash) throw new ApiError("A campaign with that id already exists.", 409);

  const campaign = await SocialCampaign.create({
    ...normalise(body),
    campaignId,
    userId,
    createdByName: await createdByNameOf(userId),
  });

  const payload = campaign.toPublicJson({ postIds: [] });
  events.campaignUpdated(userId, payload);
  return payload;
};

const updateCampaign = async (userId, campaignId, body) => {
  const campaign = await requireCampaign(userId, campaignId);

  Object.entries(normalise(body)).forEach(([key, value]) => {
    campaign[key] = value;
  });
  await campaign.save();

  const stats = await statsFor(userId, [campaignId]);
  const entry = stats.get(campaignId);
  const payload = campaign.toPublicJson({
    postIds: entry?.postIds || [],
    stats: entry?.stats,
  });
  events.campaignUpdated(userId, payload);
  return payload;
};

/**
 * Deletes a campaign and detaches its posts.
 *
 * The posts are kept: a campaign is a grouping, and deleting one should not
 * delete a month of content. Their `campaignId` is cleared in one update so no
 * post is left pointing at a campaign that is gone.
 */
const deleteCampaign = async (userId, campaignId) => {
  const campaign = await requireCampaign(userId, campaignId);

  await SocialPost.updateMany(
    { userId, campaignId },
    { $set: { campaignId: null } },
  );
  await campaign.deleteOne();

  events.campaignUpdated(userId, { id: campaignId, deleted: true });
  return { id: campaignId };
};

/** The posts in a campaign, paginated like any other list of posts. */
const campaignPosts = async (userId, campaignId, query = {}) => {
  await requireCampaign(userId, campaignId);

  const page = Math.max(0, Number.parseInt(query.page, 10) || 0);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 25));

  const filter = { userId, campaignId };
  const [rows, total] = await Promise.all([
    SocialPost.find(filter)
      .sort({ updatedAt: -1 })
      .skip(page * limit)
      .limit(limit)
      .exec(),
    SocialPost.countDocuments(filter),
  ]);

  return {
    posts: rows.map((row) => row.toPublicJson()),
    total,
    page,
    limit,
    hasMore: page * limit + rows.length < total,
  };
};

module.exports = {
  newCampaignId,
  requireCampaign,
  statsFor,
  listCampaigns,
  getCampaign,
  createCampaign,
  updateCampaign,
  deleteCampaign,
  campaignPosts,
};
