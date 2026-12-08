const platforms = require("./socialMediaPlatforms");
const { SocialPublishLog } = require("./socialPublishLogModel");
const { TARGET_STATUSES } = require("./socialPostModel");

/**
 * Reading the publishing history.
 *
 * Only reads. Rows are written by `socialPublishService` at the moment an
 * attempt finishes, which is the only place that knows what happened — a
 * history assembled afterwards from post state would lose every attempt but
 * the last, and the last attempt is the least interesting one.
 *
 * The filter mirrors `PublishHistoryFilter.toQuery()` in the Flutter client,
 * repeated query keys included.
 */

const list = (value) =>
  Array.isArray(value) ? value : value === undefined ? [] : [value];

const asDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const buildFilter = (userId, query = {}) => {
  const filter = { userId };

  const wanted = list(query.platform).filter((value) =>
    platforms.isPlatform(value),
  );
  if (wanted.length) filter.platform = { $in: wanted };

  const accountIds = list(query.accountId).filter(Boolean).map(String);
  if (accountIds.length) filter.accountId = { $in: accountIds };

  const statuses = list(query.status).filter((value) =>
    TARGET_STATUSES.includes(value),
  );
  if (statuses.length) filter.status = { $in: statuses };

  // `failuresOnly` is a shorthand the client sends instead of a status list,
  // and it wins: a filter bar that says "failures only" must not be widened
  // by a stale status chip.
  if (String(query.failuresOnly) === "true" || query.failuresOnly === true) {
    filter.status = "failed";
  }

  if (query.postId) filter.postId = String(query.postId);
  if (query.campaignId) filter.campaignId = String(query.campaignId);

  const from = asDate(query.from);
  const to = asDate(query.to);
  if (from || to) {
    filter.at = {};
    if (from) filter.at.$gte = from;
    if (to) filter.at.$lte = to;
  }

  const needle = String(query.search || "").trim();
  if (needle) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { postName: { $regex: escaped, $options: "i" } },
      { accountLabel: { $regex: escaped, $options: "i" } },
      { error: { $regex: escaped, $options: "i" } },
      { campaignName: { $regex: escaped, $options: "i" } },
    ];
  }

  return filter;
};

const history = async (userId, query = {}) => {
  const page = Math.max(0, Number.parseInt(query.page, 10) || 0);
  const limit = Math.min(200, Math.max(1, Number.parseInt(query.limit, 10) || 30));

  const filter = buildFilter(userId, query);

  const [rows, total] = await Promise.all([
    SocialPublishLog.find(filter)
      .sort({ at: -1 })
      .skip(page * limit)
      .limit(limit)
      .exec(),
    SocialPublishLog.countDocuments(filter),
  ]);

  return {
    entries: rows.map((row) => row.toPublicJson()),
    total,
    page,
    limit,
    hasMore: page * limit + rows.length < total,
  };
};

/** The last few rows, for the dashboard. */
const recent = async (userId, limit = 10) => {
  const rows = await SocialPublishLog.find({ userId })
    .sort({ at: -1 })
    .limit(limit)
    .exec();
  return rows.map((row) => row.toPublicJson());
};

module.exports = { buildFilter, history, recent };
