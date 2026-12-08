const mongoose = require("mongoose");

const history = require("./socialHistoryService");
const { NEEDS_ATTENTION, SocialAccount } = require("./socialAccountModel");
const { SocialCampaign } = require("./socialCampaignModel");
const { SocialPost } = require("./socialPostModel");
const { SocialSettings } = require("./socialSettingsModel");

/**
 * The dashboard's counts, and the publishing settings beside them.
 *
 * Counted on the server rather than derived from a page of posts the client
 * happens to hold: a dashboard that says "12 scheduled" because twelve of the
 * twenty-five posts it loaded are scheduled is wrong in a way nobody notices
 * until it matters.
 *
 * One aggregation for the post statuses, then three counts that cannot share
 * it. `partiallyPublished` is counted as published *and* as failed, because it
 * is both and the dashboard's job is to make somebody look at it.
 */

const countsFor = async (userId) => {
  const objectId = new mongoose.Types.ObjectId(String(userId));

  const [byStatus, accounts, campaigns] = await Promise.all([
    SocialPost.aggregate([
      { $match: { userId: objectId } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    SocialAccount.find({ userId }).select("status platform assetId").lean(),
    SocialCampaign.countDocuments({ userId, status: "active" }),
  ]);

  const status = Object.fromEntries(
    byStatus.map((row) => [row._id, row.count]),
  );

  const totalPosts = byStatus.reduce((total, row) => total + row.count, 0);

  const connected = accounts.filter(
    (account) => account.status === "connected",
  ).length;
  const needingAttention = accounts.filter((account) =>
    NEEDS_ATTENTION.includes(account.status),
  ).length;

  return {
    totalPosts,
    drafts: (status.draft || 0) + (status.readyForPublishing || 0),
    scheduled: status.scheduled || 0,
    published: (status.published || 0) + (status.partiallyPublished || 0),
    failed: (status.failed || 0) + (status.partiallyPublished || 0),
    pendingApproval: status.pendingApproval || 0,
    connectedAccounts: connected,
    accountsNeedingAttention: needingAttention,
    activeCampaigns: campaigns,
  };
};

/**
 * The next few scheduled posts.
 *
 * Only ones still ahead: a scheduled post whose time has passed and which has
 * not published is a problem, and it shows up in the failed count rather than
 * sitting in "upcoming" looking fine.
 */
const upcomingFor = async (userId, limit = 5) => {
  const rows = await SocialPost.find({
    userId,
    status: "scheduled",
    scheduledAt: { $gte: new Date() },
  })
    .sort({ scheduledAt: 1 })
    .limit(limit)
    .exec();
  return rows.map((row) => row.toPublicJson());
};

const overview = async (userId) => {
  const [counts, upcoming, recentActivity] = await Promise.all([
    countsFor(userId),
    upcomingFor(userId),
    history.recent(userId, 10),
  ]);

  return { counts, upcoming, recentActivity };
};

/**
 * The publishing settings, as the client reads them.
 *
 * `schedulerActive` is answered from the running process, not from a stored
 * flag: whether scheduled posts will actually go out is a fact about this
 * server right now. The client shows it plainly before somebody schedules
 * twenty posts against a worker that is switched off.
 */
const settings = async (userId) => {
  // eslint-disable-next-line global-require
  const scheduler = require("./socialScheduler");

  const row = await SocialSettings.findOne({ userId }).lean();

  return {
    requireApproval: Boolean(row?.requireApproval),
    timezone: row?.timezone || null,
    defaultCategories: row?.defaultCategories || [],
    schedulerActive: scheduler.isActive(),
    analyticsRefreshHours:
      row?.analyticsRefreshHours ??
      Number(process.env.SOCIAL_ANALYTICS_REFRESH_HOURS || 6),
  };
};

/** The settings a user may change. `schedulerActive` is not one of them. */
const updateSettings = async (userId, body = {}) => {
  const next = {};

  if (body.requireApproval !== undefined) {
    next.requireApproval = Boolean(body.requireApproval);
  }
  if (body.timezone !== undefined) next.timezone = body.timezone ?? null;
  if (body.defaultCategories !== undefined) {
    next.defaultCategories = Array.isArray(body.defaultCategories)
      ? body.defaultCategories.map(String).slice(0, 50)
      : [];
  }
  if (body.analyticsRefreshHours !== undefined) {
    const hours = Number(body.analyticsRefreshHours);
    next.analyticsRefreshHours = Number.isFinite(hours)
      ? Math.min(168, Math.max(1, hours))
      : 6;
  }

  await SocialSettings.findOneAndUpdate(
    { userId },
    { $set: { ...next, userId } },
    { upsert: true, new: true },
  );

  return settings(userId);
};

/**
 * The platform catalogue, as the server sees it.
 *
 * Not something the client needs to render — it has its own copy — but it is
 * what answers "why can I not connect TikTok": a platform whose credentials
 * are missing comes back `configured: false`, which is a configuration
 * problem with a name rather than a consent flow that fails halfway.
 */
const platformStatus = () => {
  // eslint-disable-next-line global-require
  const platforms = require("./socialMediaPlatforms");
  // eslint-disable-next-line global-require
  const browser = require("./socialBrowserProfiles");
  // eslint-disable-next-line global-require
  const browserPublisher = require("./socialBrowserPublisher");

  // Two independent ways in, reported independently: a network with no OAuth
  // client configured can still be connected by signing in to it, and saying
  // "not configured" for both would send the user to an operator they do not
  // need.
  return platforms.PLATFORMS.map((platform) => ({
    ...platforms.describe(platform),
    supportsBrowserLogin: browser.isBrowserPlatform(platform),
    // Signing in and publishing are separate capabilities: every one of the
    // six can be connected this way, and the automation that drives their
    // composers is being written one network at a time. A client that reads
    // only the first would offer a publish that cannot happen.
    supportsBrowserPublishing: browserPublisher.canPublish(platform),
  }));
};

module.exports = {
  countsFor,
  upcomingFor,
  overview,
  settings,
  updateSettings,
  platformStatus,
};
