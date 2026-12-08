const http = require("./socialHttp");
const platforms = require("./socialMediaPlatforms");
const tokens = require("./socialTokenService");
const events = require("./socialMediaEvents");
const { SocialAccount } = require("./socialAccountModel");
const { SocialPost } = require("./socialPostModel");
const { SocialPostAnalytics } = require("./socialAnalyticsModel");

/**
 * Metrics, read from each network and mirrored here.
 *
 * The rule the whole file is built around: **a metric a platform does not
 * report is absent, not zero.** A zero reads as "nobody engaged", which is a
 * different and much worse statement than "this network does not measure
 * that", and the Flutter client renders the two differently —
 * `TargetAnalytics.missing` exists precisely so a gap can be named.
 *
 * So every fetcher below returns a sparse map. It writes a metric only when
 * the network returned a number for it, and `unavailableReason` carries the
 * explanation when nothing came back at all: the integration does not provide
 * it, the post is too new, or the grant is missing the insights scope.
 *
 * `engagementRate` is the one derived figure, and it is only derived when its
 * inputs are present — engagement over reach, falling back to impressions.
 * Computed here rather than in the client so every screen agrees on what the
 * denominator was.
 */

const { METRICS } = platforms;

const num = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Writes `key` only when there is a number for it. */
const put = (metrics, key, value) => {
  const parsed = num(value);
  if (parsed !== null) metrics[key] = parsed;
  return metrics;
};

/** Sum of the engagement components we have, or null if we have none. */
const engagementOf = (metrics) => {
  const parts = [
    metrics[METRICS.likes],
    metrics[METRICS.comments],
    metrics[METRICS.shares],
    metrics[METRICS.saves],
  ].filter((value) => typeof value === "number");
  if (parts.length === 0) return null;
  return parts.reduce((total, value) => total + value, 0);
};

const withDerived = (metrics) => {
  if (metrics[METRICS.engagement] === undefined) {
    const engagement = engagementOf(metrics);
    if (engagement !== null) metrics[METRICS.engagement] = engagement;
  }

  const engagement = metrics[METRICS.engagement];
  const base = metrics[METRICS.reach] ?? metrics[METRICS.impressions];
  if (typeof engagement === "number" && typeof base === "number" && base > 0) {
    metrics[METRICS.engagementRate] = Number(
      ((engagement / base) * 100).toFixed(2),
    );
  }

  return metrics;
};

// ───────────────────────────────── Meta ────────────────────────────────────

const FACEBOOK_INSIGHTS = [
  "post_impressions",
  "post_impressions_unique",
  "post_clicks",
  "post_video_views",
];

const fetchFacebook = async ({ token, externalPostId }) => {
  const base = platforms.definitionOf("facebook").apiBase;
  const metrics = {};
  let reason = null;

  const counts = await http.request({
    method: "GET",
    url: `${base}/${externalPostId}`,
    params: {
      fields:
        "likes.summary(true).limit(0),comments.summary(true).limit(0),shares,permalink_url",
      access_token: token,
    },
  });

  if (counts.ok) {
    put(metrics, METRICS.likes, counts.data?.likes?.summary?.total_count);
    put(metrics, METRICS.comments, counts.data?.comments?.summary?.total_count);
    put(metrics, METRICS.shares, counts.data?.shares?.count);
  } else {
    reason = counts.failure.message;
  }

  const insights = await http.request({
    method: "GET",
    url: `${base}/${externalPostId}/insights`,
    params: { metric: FACEBOOK_INSIGHTS.join(","), access_token: token },
  });

  if (insights.ok) {
    (insights.data?.data || []).forEach((row) => {
      const value = row.values?.[0]?.value;
      if (row.name === "post_impressions") put(metrics, METRICS.impressions, value);
      if (row.name === "post_impressions_unique") put(metrics, METRICS.reach, value);
      if (row.name === "post_clicks") put(metrics, METRICS.clicks, value);
      if (row.name === "post_video_views") put(metrics, METRICS.videoViews, value);
    });
  } else if (!Object.keys(metrics).length) {
    reason =
      `Facebook did not return insights (${insights.failure.message}). ` +
      "Insights need the read_insights permission and appear a few hours " +
      "after publishing.";
  }

  return { metrics: withDerived(metrics), unavailableReason: Object.keys(metrics).length ? null : reason };
};

const INSTAGRAM_INSIGHTS = ["impressions", "reach", "saved", "shares"];

const fetchInstagram = async ({ token, externalPostId }) => {
  const base = platforms.definitionOf("instagram").apiBase;
  const metrics = {};
  let reason = null;

  const counts = await http.request({
    method: "GET",
    url: `${base}/${externalPostId}`,
    params: {
      fields: "like_count,comments_count,media_product_type",
      access_token: token,
    },
  });

  if (counts.ok) {
    put(metrics, METRICS.likes, counts.data?.like_count);
    put(metrics, METRICS.comments, counts.data?.comments_count);
  } else {
    reason = counts.failure.message;
  }

  const insights = await http.request({
    method: "GET",
    url: `${base}/${externalPostId}/insights`,
    params: { metric: INSTAGRAM_INSIGHTS.join(","), access_token: token },
  });

  if (insights.ok) {
    (insights.data?.data || []).forEach((row) => {
      const value = row.values?.[0]?.value;
      if (row.name === "impressions") put(metrics, METRICS.impressions, value);
      if (row.name === "reach") put(metrics, METRICS.reach, value);
      if (row.name === "saved") put(metrics, METRICS.saves, value);
      if (row.name === "shares") put(metrics, METRICS.shares, value);
    });
  } else if (!Object.keys(metrics).length) {
    reason =
      `Instagram did not return insights (${insights.failure.message}). ` +
      "Insights need the instagram_manage_insights permission.";
  }

  return {
    metrics: withDerived(metrics),
    unavailableReason: Object.keys(metrics).length ? null : reason,
  };
};

// ───────────────────────────────────  X  ───────────────────────────────────

const fetchX = async ({ token, externalPostId }) => {
  const base = platforms.definitionOf("x").apiBase;
  const metrics = {};

  const result = await http.request({
    method: "GET",
    url: `${base}/tweets/${externalPostId}`,
    params: { "tweet.fields": "public_metrics,non_public_metrics" },
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!result.ok) {
    return { metrics, unavailableReason: result.failure.message };
  }

  const pub = result.data?.data?.public_metrics || {};
  const nonPublic = result.data?.data?.non_public_metrics || {};

  put(metrics, METRICS.likes, pub.like_count);
  put(metrics, METRICS.comments, pub.reply_count);
  put(metrics, METRICS.shares, pub.retweet_count + (pub.quote_count || 0));
  // Only the author's own grant sees impressions, which is exactly the grant
  // we hold — but a post published through a different app will not have them.
  put(metrics, METRICS.impressions, nonPublic.impression_count ?? pub.impression_count);
  put(metrics, METRICS.clicks, nonPublic.url_link_clicks);

  return { metrics: withDerived(metrics), unavailableReason: null };
};

// ─────────────────────────────────  TikTok  ────────────────────────────────

const fetchTiktok = async ({ token, externalPostId }) => {
  const base = platforms.definitionOf("tiktok").apiBase;
  const metrics = {};

  // TikTok's publish id is not a video id: the video has to be looked up by
  // the publish, and the query endpoint takes ids. A publish whose video id we
  // never learned reports nothing rather than guessing.
  const result = await http.request({
    method: "POST",
    url: `${base}/video/query/`,
    params: {
      fields: "id,view_count,like_count,comment_count,share_count,title",
    },
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
    },
    data: { filters: { video_ids: [String(externalPostId)] } },
  });

  if (!result.ok) {
    return { metrics, unavailableReason: result.failure.message };
  }

  const video = (result.data?.data?.videos || [])[0];
  if (!video) {
    return {
      metrics,
      unavailableReason:
        "TikTok has not finished processing this video, or it was removed.",
    };
  }

  put(metrics, METRICS.videoViews, video.view_count);
  put(metrics, METRICS.likes, video.like_count);
  put(metrics, METRICS.comments, video.comment_count);
  put(metrics, METRICS.shares, video.share_count);

  if (metrics[METRICS.videoViews] !== undefined) {
    metrics[METRICS.impressions] = metrics[METRICS.videoViews];
  }

  return { metrics: withDerived(metrics), unavailableReason: null };
};

// ────────────────────────────────  LinkedIn  ───────────────────────────────

const fetchLinkedin = async ({ token, externalPostId, account }) => {
  const base = platforms.definitionOf("linkedin").apiBase;
  const headers = {
    Authorization: `Bearer ${token}`,
    "LinkedIn-Version": platforms.definitionOf("linkedin").restVersion,
    "X-Restli-Protocol-Version": "2.0.0",
  };
  const metrics = {};
  let reason = null;

  const social = await http.request({
    method: "GET",
    url: `${base}/rest/socialActions/${encodeURIComponent(externalPostId)}`,
    headers,
  });

  if (social.ok) {
    put(metrics, METRICS.likes, social.data?.likesSummary?.totalLikes);
    put(metrics, METRICS.comments, social.data?.commentsSummary?.totalFirstLevelComments);
  } else {
    reason = social.failure.message;
  }

  // Impressions and clicks are organisation-level statistics and only exist
  // for a company page. A member post simply has none, which is stated rather
  // than reported as zero.
  const owner = account?.assetId;
  if (owner && String(owner).includes(":organization:")) {
    const stats = await http.request({
      method: "GET",
      url: `${base}/rest/organizationalEntityShareStatistics`,
      params: {
        q: "organizationalEntity",
        organizationalEntity: owner,
        shares: `List(${encodeURIComponent(externalPostId)})`,
      },
      headers,
    });
    if (stats.ok) {
      const row = (stats.data?.elements || [])[0]?.totalShareStatistics || {};
      put(metrics, METRICS.impressions, row.impressionCount);
      put(metrics, METRICS.clicks, row.clickCount);
      put(metrics, METRICS.shares, row.shareCount);
    }
  } else if (Object.keys(metrics).length) {
    reason = null;
  }

  return {
    metrics: withDerived(metrics),
    unavailableReason: Object.keys(metrics).length ? null : reason,
  };
};

// ────────────────────────────────  YouTube  ────────────────────────────────

const fetchYoutube = async ({ token, externalPostId }) => {
  const base = platforms.definitionOf("youtube").apiBase;
  const metrics = {};

  const result = await http.request({
    method: "GET",
    url: `${base}/videos`,
    params: { part: "statistics", id: externalPostId },
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!result.ok) {
    return { metrics, unavailableReason: result.failure.message };
  }

  const stats = (result.data?.items || [])[0]?.statistics;
  if (!stats) {
    return {
      metrics,
      unavailableReason:
        "YouTube has not published statistics for this video yet.",
    };
  }

  put(metrics, METRICS.videoViews, stats.viewCount);
  put(metrics, METRICS.likes, stats.likeCount);
  put(metrics, METRICS.comments, stats.commentCount);
  if (metrics[METRICS.videoViews] !== undefined) {
    metrics[METRICS.impressions] = metrics[METRICS.videoViews];
  }

  // Watch time is YouTube Analytics, a different API and a different scope.
  // Left absent rather than approximated.
  return { metrics: withDerived(metrics), unavailableReason: null };
};

const FETCHERS = {
  facebook: fetchFacebook,
  instagram: fetchInstagram,
  x: fetchX,
  tiktok: fetchTiktok,
  linkedin: fetchLinkedin,
  youtube: fetchYoutube,
};

// ──────────────────────────────── refreshing ───────────────────────────────

/**
 * Reads the metrics for one published target and stores the snapshot.
 *
 * Never throws. A network that will not answer is a missing figure, not a
 * failed request: the analytics screen has to render for the five platforms
 * that did answer.
 */
const refreshTarget = async ({ post, target }) => {
  const externalPostId = target.publish?.externalPostId;
  if (!externalPostId) return null;

  const definition = platforms.definitionOf(target.platform);
  if (!definition || definition.availableMetrics.length === 0) {
    return null;
  }

  const filter = {
    userId: post.userId,
    postId: post.postId,
    targetId: target.id,
  };

  let metrics = {};
  let unavailableReason = null;

  try {
    const account = await SocialAccount.findOne({
      _id: target.accountId,
      userId: post.userId,
    }).select("+accessToken +refreshToken +assets.token");

    if (!account) {
      unavailableReason =
        "The account this post was published through is no longer connected.";
    } else {
      const token = await tokens.assetTokenFor(account);
      const result = await FETCHERS[target.platform]({
        token,
        externalPostId,
        account,
        post,
        target,
      });
      metrics = result.metrics || {};
      unavailableReason = result.unavailableReason || null;
    }
  } catch (error) {
    unavailableReason = http.redact(error.message);
  }

  await SocialPostAnalytics.findOneAndUpdate(
    filter,
    {
      $set: {
        ...filter,
        platform: target.platform,
        accountId: target.accountId,
        externalPostId,
        externalUrl: target.publish?.externalUrl || null,
        campaignId: post.campaignId || null,
        metrics,
        fetchedAt: new Date(),
        unavailableReason,
        publishedAt: target.publish?.publishedAt || null,
      },
    },
    { upsert: true, new: true },
  );

  return { platform: target.platform, metrics, unavailableReason };
};

/** Every published target of one post. */
const refreshPost = async ({ userId, postId }) => {
  const post = await SocialPost.findOne({ userId, postId });
  if (!post) return [];

  const results = [];
  for (const target of post.targets || []) {
    if (target.publish?.status !== "published") continue;
    // eslint-disable-next-line no-await-in-loop
    const result = await refreshTarget({ post, target });
    if (result) results.push(result);
  }

  if (results.length) {
    events.analyticsUpdated(userId, { postId, platform: null });
  }
  return results;
};

/**
 * The posts whose metrics are stale, for the scheduler.
 *
 * Bounded by recency as well as by staleness: a post from last March does not
 * need its numbers re-read every six hours forever, and spending a network's
 * rate limit on it is what makes today's post's numbers late.
 */
const staleTargets = async ({ now = new Date(), limit = 20, maxAgeDays = 90 } = {}) => {
  const publishedAfter = new Date(now.getTime() - maxAgeDays * 24 * 3600 * 1000);

  const rows = await SocialPost.find({
    "targets.publish.status": "published",
    updatedAt: { $gte: publishedAfter },
  })
    .sort({ updatedAt: -1 })
    .limit(200)
    .select("postId userId targets")
    .lean();

  const candidates = [];
  rows.forEach((row) => {
    (row.targets || []).forEach((target) => {
      if (target.publish?.status !== "published") return;
      if (!target.publish?.externalPostId) return;
      const publishedAt = target.publish?.publishedAt;
      if (publishedAt && new Date(publishedAt) < publishedAfter) return;
      candidates.push({
        userId: String(row.userId),
        postId: row.postId,
        targetId: target.id,
      });
    });
  });

  if (candidates.length === 0) return [];

  const existing = await SocialPostAnalytics.find({
    postId: { $in: [...new Set(candidates.map((item) => item.postId))] },
  })
    .select("postId targetId fetchedAt")
    .lean();

  const fetchedAt = new Map(
    existing.map((row) => [`${row.postId}|${row.targetId}`, row.fetchedAt]),
  );

  const refreshHours = Number(process.env.SOCIAL_ANALYTICS_REFRESH_HOURS || 6);
  const cutoff = new Date(now.getTime() - refreshHours * 3600 * 1000);

  return candidates
    .filter((item) => {
      const at = fetchedAt.get(`${item.postId}|${item.targetId}`);
      return !at || new Date(at) < cutoff;
    })
    .slice(0, limit);
};

/** One sweep for the scheduler. Each target's failure stays its own. */
const refreshStale = async (options = {}) => {
  const stale = await staleTargets(options);
  const done = [];

  for (const item of stale) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const post = await SocialPost.findOne({
        userId: item.userId,
        postId: item.postId,
      });
      if (!post) continue;
      const target = (post.targets || []).find(
        (candidate) => candidate.id === item.targetId,
      );
      if (!target) continue;
      // eslint-disable-next-line no-await-in-loop
      await refreshTarget({ post, target });
      done.push(item);
    } catch (error) {
      console.error(
        `[social-media] analytics refresh failed for ${item.postId}: ${error.message}`,
      );
    }
  }

  return done;
};

// ──────────────────────────────── reading ──────────────────────────────────

/** One post's analytics, in the shape `PostAnalytics.fromJson` expects. */
const postAnalytics = async (userId, postId, { refresh = false } = {}) => {
  const post = await SocialPost.findOne({ userId, postId });
  if (!post) {
    const error = new Error("That post was not found.");
    error.statusCode = 404;
    throw error;
  }

  if (refresh) await refreshPost({ userId, postId });

  const rows = await SocialPostAnalytics.find({ userId, postId }).exec();
  const byTarget = new Map(rows.map((row) => [row.targetId, row]));

  const targets = (post.targets || [])
    .filter((target) => target.publish?.status === "published")
    .map((target) => {
      const row = byTarget.get(target.id);
      if (row) return row.toPublicJson();

      const definition = platforms.definitionOf(target.platform);
      return {
        platform: target.platform,
        accountId: target.accountId,
        postId: post.postId,
        externalPostId: target.publish?.externalPostId || null,
        externalUrl: target.publish?.externalUrl || null,
        metrics: {},
        fetchedAt: null,
        unavailableReason:
          definition && definition.availableMetrics.length === 0
            ? `${definition.label} does not report metrics through its API.`
            : "The metrics for this post have not been read yet.",
      };
    });

  return { postId: post.postId, postName: post.name, targets };
};

/**
 * The analytics screen's summary over a period.
 *
 * Totals per platform, which posts did best, and — the part that matters —
 * which platforms in the period report nothing at all, so the screen can name
 * them rather than implying they performed at zero.
 */
const summary = async (userId, query = {}) => {
  const from = query.from ? new Date(query.from) : null;
  const to = query.to ? new Date(query.to) : null;

  const filter = { userId };
  if (from || to) {
    filter.publishedAt = {};
    if (from) filter.publishedAt.$gte = from;
    if (to) filter.publishedAt.$lte = to;
  }

  const list = (value) =>
    Array.isArray(value) ? value : value === undefined ? [] : [value];

  const wanted = list(query.platform).filter((value) =>
    platforms.isPlatform(value),
  );
  if (wanted.length) filter.platform = { $in: wanted };

  const accountIds = list(query.accountId).filter(Boolean).map(String);
  if (accountIds.length) filter.accountId = { $in: accountIds };

  if (query.campaignId) filter.campaignId = String(query.campaignId);

  const rows = await SocialPostAnalytics.find(filter).exec();

  const perPlatform = {};
  const perPost = new Map();
  let fetchedAt = null;

  rows.forEach((row) => {
    const metrics =
      row.metrics instanceof Map
        ? Object.fromEntries(row.metrics.entries())
        : row.metrics || {};

    if (!perPlatform[row.platform]) perPlatform[row.platform] = {};
    Object.entries(metrics).forEach(([key, value]) => {
      if (typeof value !== "number") return;
      // Rates are averaged where everything else is summed: adding two
      // percentages together produces a number that means nothing.
      if (key === METRICS.engagementRate) return;
      perPlatform[row.platform][key] =
        (perPlatform[row.platform][key] || 0) + value;
    });

    if (!perPost.has(row.postId)) perPost.set(row.postId, []);
    perPost.get(row.postId).push(row.toPublicJson());

    if (!fetchedAt || (row.fetchedAt && row.fetchedAt > fetchedAt)) {
      fetchedAt = row.fetchedAt;
    }
  });

  // The rate, recomputed from the totals rather than averaged from the parts.
  Object.values(perPlatform).forEach((metrics) => withDerived(metrics));

  // Which posts did best, by engagement over the period.
  const topPosts = [...perPost.entries()]
    .map(([postId, targets]) => ({
      postId,
      targets,
      score: targets.reduce(
        (total, target) => total + (target.metrics?.engagement || 0),
        0,
      ),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);

  const names = await SocialPost.find({
    userId,
    postId: { $in: topPosts.map((entry) => entry.postId) },
  })
    .select("postId name")
    .lean();
  const nameOf = new Map(names.map((row) => [row.postId, row.name]));

  // Platforms that were published to in the period but report nothing. Named,
  // because "no data" and "zero engagement" are different answers.
  const publishedPlatforms = new Set(rows.map((row) => row.platform));
  const platformsWithoutAnalytics = [...publishedPlatforms].filter(
    (platform) => {
      const definition = platforms.definitionOf(platform);
      if (!definition || definition.availableMetrics.length === 0) return true;
      const totals = perPlatform[platform] || {};
      return Object.keys(totals).length === 0;
    },
  );

  return {
    from: from ? from.toISOString() : null,
    to: to ? to.toISOString() : null,
    perPlatform,
    postsCounted: perPost.size,
    topPosts: topPosts.map((entry) => ({
      postId: entry.postId,
      postName: nameOf.get(entry.postId) || null,
      targets: entry.targets,
    })),
    platformsWithoutAnalytics,
    fetchedAt: fetchedAt ? fetchedAt.toISOString() : null,
  };
};

module.exports = {
  withDerived,
  engagementOf,
  refreshTarget,
  refreshPost,
  staleTargets,
  refreshStale,
  postAnalytics,
  summary,
  FETCHERS,
};
