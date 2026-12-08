const fsp = require("fs/promises");
const path = require("path");

const asyncHandler = require("express-async-handler");

const ApiError = require("../../utils/apiError");

const accountService = require("./socialAccountService");
const browserLoginService = require("./socialBrowserLoginService");
const analyticsService = require("./socialAnalyticsService");
const campaignService = require("./socialCampaignService");
const historyService = require("./socialHistoryService");
const overviewService = require("./socialOverviewService");
const postService = require("./socialPostService");
const publicUrl = require("./socialMediaPublicUrl");
const publishService = require("./socialPublishService");
const storage = require("./socialMediaStorage");

/**
 * HTTP for the social media publishing API.
 *
 * Thin by design, the same way `boxController` and `gmailController` are: every
 * handler reads `req.userId` — the id the verified token carried, never
 * anything from a body or a query — calls one service function, and shapes the
 * response. No authorization rule lives here, so there is no route that
 * reaches a post or an account without passing the checks in the services.
 *
 * Responses follow this backend's shape: `{success, data, message}`, with
 * `meta` carrying `{total, page, limit, hasMore}` on the paginated lists —
 * which is where the Flutter client's `Paged<T>` reads them from.
 */

const ok = (res, data, message, extra) =>
  res.status(200).json({ success: true, data, ...(extra || {}), message });

const created = (res, data, message) =>
  res.status(201).json({ success: true, data, message });

const paged = (res, items, result, message) =>
  res.status(200).json({
    success: true,
    data: items,
    meta: {
      total: result.total,
      page: result.page,
      limit: result.limit,
      hasMore: result.hasMore,
    },
    message,
  });

// ──────────────────────────────── accounts ─────────────────────────────────

/** POST /accounts/oauth/url */
exports.startConsent = asyncHandler(async (req, res) => {
  const result = await accountService.startConsent(req.userId, {
    platform: req.body.platform,
    client: req.body.client,
    redirectUri: req.body.redirectUri,
    accountId: req.body.accountId,
    scopes: req.body.scopes,
  });
  ok(res, result, "Sign-in link created");
});

/** POST /accounts/oauth/exchange */
exports.completeConsent = asyncHandler(async (req, res) => {
  const result = await accountService.completeConsent(req.userId, {
    state: req.body.state,
    code: req.body.code,
  });
  ok(res, result, "Account connected");
});

/**
 * POST /accounts/browser/start
 *
 * Returns where to sign in and what counts as signed in. The client opens
 * that page in its own webview; nothing is created here but the handle the
 * client quotes back.
 */
exports.startBrowserLogin = asyncHandler(async (req, res) => {
  const result = await browserLoginService.startLogin(req.userId, {
    platform: req.body.platform,
    accountId: req.body.accountId,
    client: req.body.client,
    userAgent: req.body.userAgent,
  });
  ok(res, result, "Sign-in started");
});

/**
 * POST /accounts/browser/complete
 *
 * Takes the captured session. The server replays it, confirms it is signed
 * in, reads who it is, and saves the account — so a 200 here means the
 * server itself has used the session, not that the client claimed it worked.
 */
exports.completeBrowserLogin = asyncHandler(async (req, res) => {
  const result = await browserLoginService.completeLogin(req.userId, {
    sessionId: req.body.sessionId,
    cookies: req.body.cookies,
    storage: req.body.storage,
    userAgent: req.body.userAgent,
  });
  ok(res, result, "Account connected");
});

/** GET /accounts */
exports.listAccounts = asyncHandler(async (req, res) => {
  const result = await accountService.listAccounts(req.userId, {
    page: req.query.page,
    limit: req.query.limit,
    search: req.query.search,
    platform: req.query.platform,
    publishable: req.query.publishable,
  });
  paged(res, result.accounts, result, "Accounts fetched");
});

/** GET /accounts/:id */
exports.getAccount = asyncHandler(async (req, res) => {
  ok(
    res,
    await accountService.getAccount(req.userId, req.params.id),
    "Account fetched",
  );
});

/** GET /accounts/:id/assets */
exports.listAssets = asyncHandler(async (req, res) => {
  ok(
    res,
    await accountService.listAssets(req.userId, req.params.id),
    "Publishing targets fetched",
  );
});

/** PATCH /accounts/:id — choosing the Page, organisation or channel. */
exports.updateAccount = asyncHandler(async (req, res) => {
  ok(
    res,
    await accountService.selectAsset(req.userId, req.params.id, req.body.assetId),
    "Account updated",
  );
});

/** POST /accounts/:id/verify */
exports.verifyAccount = asyncHandler(async (req, res) => {
  ok(
    res,
    await accountService.verifyAccount(req.userId, req.params.id),
    "Account checked",
  );
});

/** POST /accounts/:id/default */
exports.setDefaultAccount = asyncHandler(async (req, res) => {
  ok(
    res,
    await accountService.setDefault(req.userId, req.params.id),
    "Default account set",
  );
});

/** POST /accounts/:id/disconnect */
exports.disconnectAccount = asyncHandler(async (req, res) => {
  ok(
    res,
    await accountService.disconnectAccount(req.userId, req.params.id),
    "Account disconnected",
  );
});

/** DELETE /accounts/:id */
exports.deleteAccount = asyncHandler(async (req, res) => {
  ok(
    res,
    await accountService.deleteAccount(req.userId, req.params.id),
    "Account removed",
  );
});

// ───────────────────────────────── posts ───────────────────────────────────

/** GET /posts */
exports.listPosts = asyncHandler(async (req, res) => {
  const result = await postService.listPosts(req.userId, req.query);
  paged(res, result.posts, result, "Posts fetched");
});

/** GET /posts/:id */
exports.getPost = asyncHandler(async (req, res) => {
  ok(res, await postService.getPost(req.userId, req.params.id), "Post fetched");
});

/** POST /posts */
exports.createPost = asyncHandler(async (req, res) => {
  created(
    res,
    await postService.createPost(req.userId, req.body),
    "Post created",
  );
});

/** PATCH /posts/:id */
exports.updatePost = asyncHandler(async (req, res) => {
  ok(
    res,
    await postService.updatePost(req.userId, req.params.id, req.body),
    "Post saved",
  );
});

/** DELETE /posts/:id */
exports.deletePost = asyncHandler(async (req, res) => {
  ok(
    res,
    await postService.deletePost(req.userId, req.params.id),
    "Post deleted",
  );
});

/** POST /posts/:id/duplicate */
exports.duplicatePost = asyncHandler(async (req, res) => {
  created(
    res,
    await postService.duplicatePost(req.userId, req.params.id),
    "Post duplicated",
  );
});

/** POST /posts/:id/approval */
exports.setApproval = asyncHandler(async (req, res) => {
  ok(
    res,
    await postService.setApproval(req.userId, req.params.id, {
      status: req.body.status,
      note: req.body.note,
    }),
    "Approval recorded",
  );
});

/** GET /posts/:id/targets */
exports.listTargets = asyncHandler(async (req, res) => {
  ok(
    res,
    await postService.listTargets(req.userId, req.params.id),
    "Targets fetched",
  );
});

/**
 * POST /posts/:id/media
 *
 * Multipart: `file` plus `mediaId`, an optional `platform`, and an optional
 * `spec`. `spec` arrives as a JSON string because multipart form data has no
 * notion of a nested object — parsed here, and a malformed one is a 400 rather
 * than a publish that silently ignores the user's crop.
 */
exports.uploadMedia = asyncHandler(async (req, res) => {
  if (!req.file) {
    throw new ApiError("No file was uploaded.", 400);
  }

  let spec = null;
  if (req.body.spec) {
    if (typeof req.body.spec === "object") {
      spec = req.body.spec;
    } else {
      try {
        spec = JSON.parse(req.body.spec);
      } catch {
        throw new ApiError("The media edit spec is not valid JSON.", 400);
      }
    }
  }

  const result = await postService.storePostMedia(req.userId, req.params.id, {
    mediaId: req.body.mediaId,
    platform: req.body.platform || null,
    spec,
    file: req.file,
  });

  ok(res, result, "Media uploaded");
});

// ─────────────────────────────── publishing ────────────────────────────────

/** POST /posts/:id/publish */
exports.publish = asyncHandler(async (req, res) => {
  const result = await publishService.submit(req.userId, req.params.id, {
    targetIds: req.body.targetIds,
    idempotencyKeys: req.body.idempotencyKeys,
    scheduledAt: req.body.scheduledAt,
    timezone: req.body.timezone,
    // A `scheduledAt` on the publish endpoint schedules: the client's
    // `publish()` passes one when the composer was set to a future time, and
    // answering "accepted, queued for then" is more useful than refusing.
    schedule: Boolean(req.body.scheduledAt),
  });
  ok(res, result, "Handed to the publishing pipeline");
});

/** POST /posts/:id/schedule */
exports.schedule = asyncHandler(async (req, res) => {
  const result = await publishService.submit(req.userId, req.params.id, {
    targetIds: req.body.targetIds,
    idempotencyKeys: req.body.idempotencyKeys,
    scheduledAt: req.body.scheduledAt,
    timezone: req.body.timezone,
    schedule: true,
  });
  ok(res, result, "Scheduled");
});

/** POST /posts/:id/cancel */
exports.cancel = asyncHandler(async (req, res) => {
  ok(
    res,
    await publishService.cancel(req.userId, req.params.id, req.body.targetIds),
    "Cancelled",
  );
});

/** POST /posts/:id/retry */
exports.retry = asyncHandler(async (req, res) => {
  const result = await publishService.retry(req.userId, req.params.id, {
    targetIds: req.body.targetIds,
    idempotencyKeys: req.body.idempotencyKeys,
  });
  ok(res, result, "Retrying");
});

// ──────────────────────────────── calendar ─────────────────────────────────

/** GET /calendar */
exports.calendar = asyncHandler(async (req, res) => {
  ok(res, await postService.calendar(req.userId, req.query), "Calendar fetched");
});

// ──────────────────────────────── campaigns ────────────────────────────────

/** GET /campaigns */
exports.listCampaigns = asyncHandler(async (req, res) => {
  const result = await campaignService.listCampaigns(req.userId, req.query);
  paged(res, result.campaigns, result, "Campaigns fetched");
});

/** POST /campaigns */
exports.createCampaign = asyncHandler(async (req, res) => {
  created(
    res,
    await campaignService.createCampaign(req.userId, req.body),
    "Campaign created",
  );
});

/** GET /campaigns/:id */
exports.getCampaign = asyncHandler(async (req, res) => {
  ok(
    res,
    await campaignService.getCampaign(req.userId, req.params.id),
    "Campaign fetched",
  );
});

/** PATCH /campaigns/:id */
exports.updateCampaign = asyncHandler(async (req, res) => {
  ok(
    res,
    await campaignService.updateCampaign(req.userId, req.params.id, req.body),
    "Campaign saved",
  );
});

/** DELETE /campaigns/:id */
exports.deleteCampaign = asyncHandler(async (req, res) => {
  ok(
    res,
    await campaignService.deleteCampaign(req.userId, req.params.id),
    "Campaign deleted",
  );
});

/** GET /campaigns/:id/posts */
exports.campaignPosts = asyncHandler(async (req, res) => {
  const result = await campaignService.campaignPosts(
    req.userId,
    req.params.id,
    req.query,
  );
  paged(res, result.posts, result, "Posts fetched");
});

// ───────────────────── history, overview, analytics, settings ──────────────

/** GET /history */
exports.history = asyncHandler(async (req, res) => {
  const result = await historyService.history(req.userId, req.query);
  paged(res, result.entries, result, "History fetched");
});

/** GET /overview */
exports.overview = asyncHandler(async (req, res) => {
  ok(res, await overviewService.overview(req.userId), "Overview fetched");
});

/** GET /settings */
exports.settings = asyncHandler(async (req, res) => {
  ok(res, await overviewService.settings(req.userId), "Settings fetched");
});

/** PATCH /settings */
exports.updateSettings = asyncHandler(async (req, res) => {
  ok(
    res,
    await overviewService.updateSettings(req.userId, req.body),
    "Settings saved",
  );
});

/** GET /platforms — which networks this deployment can actually publish to. */
exports.platforms = asyncHandler(async (req, res) => {
  ok(res, overviewService.platformStatus(), "Platforms fetched");
});

/** GET /analytics */
exports.analytics = asyncHandler(async (req, res) => {
  ok(
    res,
    await analyticsService.summary(req.userId, req.query),
    "Analytics fetched",
  );
});

/** GET /posts/:id/analytics */
exports.postAnalytics = asyncHandler(async (req, res) => {
  ok(
    res,
    await analyticsService.postAnalytics(req.userId, req.params.id, {
      refresh: req.query.refresh === true || req.query.refresh === "true",
    }),
    "Analytics fetched",
  );
});

// ───────────────────────────── public media ────────────────────────────────

/**
 * GET /social-public/media/:token
 *
 * The one endpoint in this feature with no bearer token, because the caller is
 * Instagram's or TikTok's fetcher and it has no session. The link *is* the
 * credential: a signed, short-lived token naming one file inside the social
 * media upload directory. See `socialMediaPublicUrl` for why that is safe and
 * what it deliberately does not reveal.
 *
 * Mounted separately from the rest of the router so it can never end up behind
 * the user-token middleware, and so nothing behind that middleware can ever
 * end up here.
 */
exports.publicMedia = asyncHandler(async (req, res) => {
  const storedPath = publicUrl.verify(req.params.token);
  const absolute = storage.toAbsolute(storedPath);

  const stat = await fsp.stat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new ApiError("Not found.", 404);
  }

  const extension = path.extname(absolute).toLowerCase();
  const types = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".m4v": "video/x-m4v",
    ".webm": "video/webm",
  };

  res.setHeader("Content-Type", types[extension] || "application/octet-stream");
  res.setHeader("Content-Length", String(stat.size));
  // Not cached: the link expires, and a cached copy outliving it would defeat
  // the expiry.
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  res.status(200).end(await fsp.readFile(absolute));
});
