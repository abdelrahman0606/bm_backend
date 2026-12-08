const test = require("node:test");
const assert = require("node:assert/strict");
const nodePath = require("node:path");
const fsp = require("node:fs/promises");

// Set before the browser modules are required below: they read these once, and
// a test that waited the production twenty seconds for an element that will
// never appear is a test nobody runs.
process.env.SOCIAL_BROWSER_STEP_TIMEOUT_MS = "300";
process.env.SOCIAL_BROWSER_SUBMIT_TIMEOUT_MS = "300";
process.env.SOCIAL_BROWSER_UPLOAD_TIMEOUT_MS = "300";

const {
  createEventDispatcher,
  setEventDispatcher,
} = require("../../core/events/eventDispatcher");
const { EVENT_TYPES } = require("../../core/events/eventTypes");

const events = require("./socialMediaEvents");
const http = require("./socialHttp");
const platforms = require("./socialMediaPlatforms");
const postContent = require("./socialPostContent");
const publicUrl = require("./socialMediaPublicUrl");
const accountService = require("./socialAccountService");
const browserProfiles = require("./socialBrowserProfiles");
const browserLogin = require("./socialBrowserLoginService");
const browserSessions = require("./socialBrowserSessionManager");
const browserComposer = require("./socialBrowserComposer");
const browserIdentity = require("./socialBrowserIdentity");
const browserPublisher = require("./socialBrowserPublisher");
const storage = require("./socialMediaStorage");
const overviewService = require("./socialOverviewService");
const analyticsService = require("./socialAnalyticsService");
const postService = require("./socialPostService");
const publishService = require("./socialPublishService");
const publisher = require("./socialNetworkPublisher");
const router = require("./socialMediaRoute");
const { SocialAccount } = require("./socialAccountModel");
const {
  APPROVAL_STATUSES,
  POST_FORMATS,
  POST_STATUSES,
  TARGET_STATUSES,
  mediaToPublicJson,
} = require("./socialPostModel");

/**
 * The social media feature, tested where it can be tested without a database.
 *
 * Four kinds of risk, and they are the reason each group exists rather than a
 * wish for coverage:
 *
 * **The contract with the Flutter client.** The client renders from its own
 * copy of the platform list, the statuses and the metric names. If the two
 * drift, a user is shown one thing and the server does another — so the
 * expected values below are written out literally, copied from the client's
 * enums, rather than derived from the server's own constants. A test that
 * compared the server to itself would pass through any drift.
 *
 * **Publishing twice.** The idempotency rules and the status arithmetic are
 * what stand between a dropped connection and a duplicate post on somebody's
 * feed. They are exercised directly.
 *
 * **What leaks.** An account's public JSON, a publish error and a socket
 * payload all leave this process, and none of them may carry a token.
 *
 * **The public media endpoint**, which is the only part of the feature
 * reachable with no session at all.
 */

// ───────────────────────── the contract with the client ────────────────────

test("the platform keys are exactly the client's SocialPlatform values", () => {
  // From lib/features/social_media/domain/models/social_platform.dart.
  assert.deepEqual(platforms.PLATFORMS, [
    "facebook",
    "instagram",
    "x",
    "tiktok",
    "linkedin",
    "youtube",
  ]);
});

test("post statuses are exactly the client's PostStatus values", () => {
  assert.deepEqual(POST_STATUSES, [
    "draft",
    "readyForPublishing",
    "pendingApproval",
    "scheduled",
    "publishing",
    "published",
    "partiallyPublished",
    "failed",
    "cancelled",
    "archived",
  ]);
});

test("target statuses are exactly the client's TargetPublishStatus values", () => {
  assert.deepEqual(TARGET_STATUSES, [
    "pending",
    "queued",
    "publishing",
    "published",
    "failed",
    "cancelled",
    "skipped",
  ]);
});

test("approval states and formats match the client's enums", () => {
  assert.deepEqual(APPROVAL_STATUSES, [
    "notRequired",
    "pending",
    "approved",
    "rejected",
  ]);
  assert.deepEqual(POST_FORMATS, [
    "text",
    "singleImage",
    "multiImage",
    "video",
    "reel",
    "story",
    "shortVideo",
    "link",
  ]);
});

test("metric names are exactly the client's PostMetric values", () => {
  assert.deepEqual(Object.keys(platforms.METRICS), [
    "reach",
    "impressions",
    "engagement",
    "likes",
    "comments",
    "shares",
    "saves",
    "clicks",
    "videoViews",
    "watchTime",
    "engagementRate",
  ]);
});

test("the asset-mediated platforms are the ones the client expects", () => {
  // `publishesThroughPage` decides whether choosing a Page is part of
  // connecting. The client hides or shows that step from its own copy.
  const mediated = platforms.PLATFORMS.filter(
    (platform) => platforms.definitionOf(platform).publishesThroughPage,
  );
  assert.deepEqual(mediated, ["facebook", "instagram", "linkedin", "youtube"]);
});

test("no platform claims to manage paid advertising", () => {
  // Campaigns here organise organic publishing. Nothing in this feature can
  // spend money, and the catalogue must not imply otherwise.
  platforms.PLATFORMS.forEach((platform) => {
    assert.equal(platforms.describe(platform).supportsPaidAds, false);
  });
});

test("every route the client calls exists on the router", () => {
  // Copied from ApiConstants in lib/core/constants/api_constants.dart, with
  // `:id` where the client interpolates. A path that disappears here is a
  // feature the app calls and gets a 400 "can't find this route" for.
  const expected = [
    ["post", "/accounts/oauth/url"],
    ["post", "/accounts/oauth/exchange"],
    ["post", "/accounts/browser/start"],
    ["post", "/accounts/browser/complete"],
    ["get", "/accounts"],
    ["get", "/accounts/:id/assets"],
    ["post", "/accounts/:id/verify"],
    ["post", "/accounts/:id/disconnect"],
    ["post", "/accounts/:id/default"],
    ["patch", "/accounts/:id"],
    ["delete", "/accounts/:id"],
    ["get", "/posts"],
    ["post", "/posts"],
    ["get", "/posts/:id"],
    ["patch", "/posts/:id"],
    ["delete", "/posts/:id"],
    ["post", "/posts/:id/duplicate"],
    ["post", "/posts/:id/approval"],
    ["post", "/posts/:id/publish"],
    ["post", "/posts/:id/schedule"],
    ["post", "/posts/:id/cancel"],
    ["post", "/posts/:id/retry"],
    ["get", "/posts/:id/targets"],
    ["post", "/posts/:id/media"],
    ["get", "/posts/:id/analytics"],
    ["get", "/calendar"],
    ["get", "/campaigns"],
    ["post", "/campaigns"],
    ["patch", "/campaigns/:id"],
    ["delete", "/campaigns/:id"],
    ["get", "/campaigns/:id/posts"],
    ["get", "/history"],
    ["get", "/overview"],
    ["get", "/analytics"],
    ["get", "/settings"],
  ];

  const mounted = new Set();
  (router.stack || []).forEach((layer) => {
    if (!layer.route) return;
    const paths = Array.isArray(layer.route.path)
      ? layer.route.path
      : [layer.route.path];
    const methods = layer.route.methods || {};
    paths.forEach((path) => {
      Object.keys(methods)
        .filter((method) => methods[method])
        .forEach((method) => mounted.add(`${method} ${path}`));
    });
  });

  const missing = expected
    .map(([method, path]) => `${method} ${path}`)
    .filter((entry) => !mounted.has(entry));

  assert.deepEqual(missing, [], `routes the client calls are not mounted: ${missing}`);
});

test("the consent routes are declared before /accounts/:id", () => {
  // Express 5 matches in order. `/accounts/:id` first would swallow
  // `/accounts/oauth/url` and every consent request would arrive as "fetch
  // the account called oauth".
  const paths = (router.stack || [])
    .filter((layer) => layer.route)
    .map((layer) => layer.route.path);

  assert.ok(
    paths.indexOf("/accounts/oauth/url") < paths.indexOf("/accounts/:id"),
    "/accounts/oauth/url must be declared first",
  );
  assert.ok(
    paths.indexOf("/accounts/browser/start") < paths.indexOf("/accounts/:id"),
    "/accounts/browser/start must be declared first",
  );
  assert.ok(
    paths.indexOf("/accounts/browser/complete") < paths.indexOf("/accounts/:id"),
    "/accounts/browser/complete must be declared first",
  );
  assert.ok(
    paths.indexOf("/posts/:id/publish") < paths.indexOf("/posts/:id"),
    "/posts/:id/publish must be declared first",
  );
});

// ─────────────────────────── the redirect allow list ───────────────────────

test("loopback redirects are allowed on any port", () => {
  // A desktop app binds an ephemeral port, so the port cannot be pinned.
  assert.equal(accountService.isAllowedRedirect("http://127.0.0.1:51234"), true);
  assert.equal(accountService.isAllowedRedirect("http://localhost:8080/cb"), true);
});

test("a redirect we were not configured for is refused", () => {
  // This is what stops our consent endpoint being used to deliver somebody's
  // authorization code somewhere else.
  const before = process.env.SOCIAL_OAUTH_REDIRECT_URIS;
  delete process.env.SOCIAL_OAUTH_REDIRECT_URIS;

  assert.equal(accountService.isAllowedRedirect("https://evil.example/cb"), false);
  assert.equal(accountService.isAllowedRedirect("not a url"), false);
  assert.equal(accountService.isAllowedRedirect("ftp://127.0.0.1/x"), false);

  if (before === undefined) delete process.env.SOCIAL_OAUTH_REDIRECT_URIS;
  else process.env.SOCIAL_OAUTH_REDIRECT_URIS = before;
});

test("a configured redirect is allowed only on its own host and path", () => {
  const before = process.env.SOCIAL_OAUTH_REDIRECT_URIS;
  process.env.SOCIAL_OAUTH_REDIRECT_URIS = "https://app.example.com/oauth";

  assert.equal(
    accountService.isAllowedRedirect("https://app.example.com/oauth/social"),
    true,
  );
  assert.equal(
    accountService.isAllowedRedirect("https://app.example.com/elsewhere"),
    false,
  );
  assert.equal(
    accountService.isAllowedRedirect("https://app.evil.com/oauth"),
    false,
  );
  // A downgrade to http is a different URI, not a near miss.
  assert.equal(
    accountService.isAllowedRedirect("http://app.example.com/oauth"),
    false,
  );

  if (before === undefined) delete process.env.SOCIAL_OAUTH_REDIRECT_URIS;
  else process.env.SOCIAL_OAUTH_REDIRECT_URIS = before;
});

// ──────────────────────────── the public media link ───────────────────────

test("a signed media link resolves, and a tampered one does not", () => {
  process.env.SOCIAL_PUBLIC_MEDIA_SECRET = "test-secret";
  process.env.SOCIAL_PUBLIC_BASE_URL = "https://api.example.com";

  const stored = "uploads/social_media/u1/p1/__public/m1__instagram.jpg";
  const url = publicUrl.urlFor(stored);
  const token = url.split("/").pop();

  assert.equal(publicUrl.verify(token), stored);

  const tampered = `${token.slice(0, -4)}aaaa`;
  assert.throws(() => publicUrl.verify(tampered));
});

test("an expired media link is refused", () => {
  process.env.SOCIAL_PUBLIC_MEDIA_SECRET = "test-secret";
  const stored = "uploads/social_media/u1/p1/__public/m1__instagram.jpg";
  const token = publicUrl.sign(stored, { ttlMs: -1000 });

  assert.throws(() => publicUrl.verify(token), /expired/i);
});

test("a signed link cannot name a file outside the upload directory", () => {
  process.env.SOCIAL_PUBLIC_MEDIA_SECRET = "test-secret";

  assert.throws(() => publicUrl.sign("config.env"));
  assert.throws(() =>
    publicUrl.sign("uploads/social_media/../../config.env"),
  );
});

// ──────────────────────── content resolution, shared vs override ──────────

test("a target with no override publishes the shared content", () => {
  const post = {
    caption: "Shared caption",
    hashtags: ["one"],
    media: [],
    defaultFormat: "text",
  };
  const target = { id: "t1", platform: "x", format: "text", override: null };

  assert.equal(postContent.captionFor(post, target), "Shared caption");
  assert.deepEqual(postContent.hashtagsFor(post, target), ["one"]);
});

test("an override's field wins, and its absent fields still fall back", () => {
  // The rule that keeps editing the shared caption from undoing a platform's
  // own wording: the shared value is read only where no override exists.
  const post = {
    caption: "Shared",
    hashtags: ["shared"],
    mentions: ["@shared"],
    media: [],
  };
  const target = {
    id: "t1",
    platform: "x",
    format: "text",
    override: { caption: "Just for X", hashtags: null, mentions: null },
  };

  assert.equal(postContent.captionFor(post, target), "Just for X");
  assert.deepEqual(postContent.hashtagsFor(post, target), ["shared"]);
  assert.deepEqual(postContent.mentionsFor(post, target), ["@shared"]);
});

test("an empty override list is honoured rather than treated as absent", () => {
  // "no hashtags on LinkedIn" is a real instruction and must not fall back.
  const post = { caption: "Shared", hashtags: ["a", "b"], media: [] };
  const target = {
    id: "t1",
    platform: "linkedin",
    format: "text",
    override: { hashtags: [] },
  };
  assert.deepEqual(postContent.hashtagsFor(post, target), []);
});

test("the rendered caption matches the client's composeCaption, blank line and all", () => {
  // The composer previews this exact string. A different spacing here means
  // the preview was a lie.
  assert.equal(
    postContent.composeCaption("Hello", ["one", "#two"]),
    "Hello\n\n#one #two",
  );
  assert.equal(postContent.composeCaption("", ["one"]), "#one");
  assert.equal(postContent.composeCaption("Hello", []), "Hello");
});

test("an override's media order is honoured and missing ids are dropped", () => {
  // A removed picture must not make the post unpublishable.
  const post = {
    media: [
      { id: "a", role: "attachment", order: 0, type: "image" },
      { id: "b", role: "attachment", order: 1, type: "image" },
    ],
  };
  const target = {
    id: "t1",
    platform: "facebook",
    override: { mediaIds: ["b", "gone", "a"] },
  };
  assert.deepEqual(
    postContent.mediaFor(post, target).map((item) => item.id),
    ["b", "a"],
  );
});

test("a caption longer than the platform allows is refused before the call", () => {
  const post = {
    caption: "x".repeat(300),
    hashtags: [],
    media: [],
    defaultFormat: "text",
  };
  const target = { id: "t1", platform: "x", format: "text", override: null };

  const problems = postContent.problemsFor(post, target);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /280/);
});

test("Instagram with no media is refused, with a reason", () => {
  const post = { caption: "Hi", hashtags: [], media: [], defaultFormat: "text" };
  const target = {
    id: "t1",
    platform: "instagram",
    format: "singleImage",
    override: null,
  };
  const problems = postContent.problemsFor(post, target);
  assert.ok(problems.some((problem) => /picture or a video/i.test(problem)));
});

// ───────────────────── a stale client cannot undo a publish ────────────────

test("saving a post keeps the server's publishing state for an existing target", () => {
  // The composer sends the whole post on every save, publish state included.
  // Taking it at face value would roll a published target back to pending and
  // the next publish would post a second copy.
  const existing = [
    {
      id: "t1",
      platform: "facebook",
      accountId: "acc1",
      format: "singleImage",
      publish: {
        status: "published",
        externalPostId: "123_456",
        operationId: "op_1",
        idempotencyKey: "key-1",
      },
    },
  ];
  const incoming = [
    {
      id: "t1",
      platform: "facebook",
      accountId: "acc1",
      format: "singleImage",
      enabled: true,
      publish: { status: "pending", attempts: [] },
    },
  ];

  const merged = postService.mergeTargets(incoming, existing, new Set(["acc1"]));

  assert.equal(merged.length, 1);
  assert.equal(merged[0].publish.status, "published");
  assert.equal(merged[0].publish.externalPostId, "123_456");
  assert.equal(merged[0].publish.idempotencyKey, "key-1");
});

test("a target naming an account the caller does not own is dropped, not saved", () => {
  const incoming = [
    { id: "t1", platform: "x", accountId: "mine", format: "text" },
    { id: "t2", platform: "x", accountId: "somebody-elses", format: "text" },
  ];
  const merged = postService.mergeTargets(incoming, [], new Set(["mine"]));
  assert.deepEqual(merged.map((target) => target.id), ["t1"]);
});

test("an uploaded variant survives a save that does not mention it", () => {
  const existing = [
    {
      id: "m1",
      itemId: "item1",
      fileName: "a.jpg",
      type: "image",
      storedPath: "uploads/social_media/u/p/m1__source.jpg",
      variants: [
        {
          platform: "instagram",
          status: "rendered",
          storedPath: "uploads/social_media/u/p/m1__instagram.jpg",
          storedMimeType: "image/jpeg",
        },
      ],
    },
  ];
  const incoming = [
    {
      id: "m1",
      itemId: "item1",
      fileName: "a.jpg",
      type: "image",
      variants: [{ platform: "instagram", status: "rendered", spec: {} }],
    },
  ];

  const merged = postService.mergeMedia(incoming, existing);
  assert.equal(merged[0].storedPath, existing[0].storedPath);
  assert.equal(
    merged[0].variants[0].storedPath,
    existing[0].variants[0].storedPath,
  );
});

test("a media reference says whether this server holds its bytes", () => {
  const media = {
    id: "m1",
    itemId: "item1",
    fileName: "a.jpg",
    type: "image",
    variants: [],
  };

  // An item id is a reference, not a copy: an item can be registered in Files
  // Box with nothing on this server, so the client cannot read "publishable"
  // off the id. Without this the composer uploaded only prepared variants and
  // a platform publishing the source failed at the point of no return.
  assert.equal(mediaToPublicJson(media).uploaded, false);
  assert.equal(
    mediaToPublicJson({
      ...media,
      storedPath: "uploads/social_media/u/p/m1__source.jpg",
    }).uploaded,
    true,
  );

  // The per-variant flag is a separate question and stays its own answer:
  // bytes prepared for Instagram are not the source every other platform
  // publishes.
  const [variant] = mediaToPublicJson({
    ...media,
    variants: [{ platform: "instagram", status: "rendered", spec: {} }],
  }).variants;
  assert.equal(variant.uploaded, false);
});

test("only the statuses a user may choose are client-settable", () => {
  // `published`, `publishing`, `failed` and `partiallyPublished` are
  // conclusions the pipeline draws, not choices.
  assert.deepEqual(postService.CLIENT_SETTABLE_STATUSES, [
    "draft",
    "readyForPublishing",
    "pendingApproval",
    "archived",
    "cancelled",
  ]);
  ["published", "publishing", "failed", "partiallyPublished", "scheduled"].forEach(
    (status) =>
      assert.equal(
        postService.CLIENT_SETTABLE_STATUSES.includes(status),
        false,
        `${status} must not be client-settable`,
      ),
  );
});

// ─────────────────────── the post's status, from its targets ───────────────

const postWith = (statuses) => ({
  targets: statuses.map((status, index) => ({
    id: `t${index}`,
    enabled: true,
    publish: { status },
  })),
  scheduledAt: null,
  status: "draft",
});

test("three published and one failed is partially published, not failed", () => {
  // Calling it a failure would invite a retry that posts three duplicates.
  const post = postWith(["published", "published", "published", "failed"]);
  publishService.recomputePostStatus(post);
  assert.equal(post.status, "partiallyPublished");
});

test("all published is published, all failed is failed", () => {
  const published = postWith(["published", "published"]);
  publishService.recomputePostStatus(published);
  assert.equal(published.status, "published");

  const failed = postWith(["failed", "failed"]);
  publishService.recomputePostStatus(failed);
  assert.equal(failed.status, "failed");
});

test("anything still in flight makes the post publishing", () => {
  const post = postWith(["published", "queued"]);
  publishService.recomputePostStatus(post);
  assert.equal(post.status, "publishing");
});

test("a queued target with a future time reads as scheduled, not publishing", () => {
  const post = postWith(["queued"]);
  post.scheduledAt = new Date(Date.now() + 3600 * 1000);
  publishService.recomputePostStatus(post);
  assert.equal(post.status, "scheduled");
});

// ───────────────────── what a network failure is taken to mean ─────────────

test("a dead Meta grant needs consent and is not retried", () => {
  // Retrying a revoked grant forever is the failure mode this prevents.
  const failure = http.classify({
    status: 400,
    body: { error: { code: 190, error_subcode: 460, message: "Session expired" } },
  });
  assert.equal(failure.needsConsent, true);
  assert.equal(failure.isRetryable, false);
  assert.equal(failure.message, "Session expired");
});

test("a rate limit is retryable and does not touch the grant", () => {
  const failure = http.classify({
    status: 429,
    body: { error: { code: 4, message: "Application request limit reached" } },
  });
  assert.equal(failure.isRetryable, true);
  assert.equal(failure.needsConsent, false);
});

test("a refused caption is permanent: no retry is offered", () => {
  const failure = http.classify({
    status: 400,
    body: { error: { code: 100, message: "Invalid parameter" } },
  });
  assert.equal(failure.isRetryable, false);
  assert.equal(failure.needsConsent, false);
});

test("a missing permission is told apart from a dead grant", () => {
  const failure = http.classify({
    status: 403,
    body: { error: { code: 200, message: "Permissions error" } },
  });
  assert.equal(failure.needsWiderAccess, true);
  assert.equal(failure.needsConsent, false);
  assert.equal(failure.isRetryable, false);
});

test("a transport failure is retryable", () => {
  const failure = http.classify({
    status: 0,
    body: { error: "ECONNRESET", error_description: "socket hang up" },
  });
  assert.equal(failure.isRetryable, true);
});

test("a token in an error message is redacted before it can be logged", () => {
  const redacted = http.redact(
    "GET /me?access_token=EAAG123secret failed; refresh_token: abc.def",
  );
  assert.equal(redacted.includes("EAAG123secret"), false);
  assert.equal(redacted.includes("abc.def"), false);
});

// ──────────────────────── metrics: absent, never zero ──────────────────────

test("engagement and its rate are derived only when their inputs exist", () => {
  const metrics = analyticsService.withDerived({
    likes: 10,
    comments: 5,
    shares: 5,
    reach: 400,
  });
  assert.equal(metrics.engagement, 20);
  assert.equal(metrics.engagementRate, 5);
});

test("a metric the network did not report stays absent", () => {
  // A zero reads as "nobody engaged", which is a different and wrong
  // statement from "this network does not measure that".
  const metrics = analyticsService.withDerived({ impressions: 1000 });
  assert.equal("likes" in metrics, false);
  assert.equal("engagement" in metrics, false);
  assert.equal("engagementRate" in metrics, false);
});

test("a rate is not computed from a zero denominator", () => {
  const metrics = analyticsService.withDerived({ likes: 3, reach: 0 });
  assert.equal(metrics.engagement, 3);
  assert.equal("engagementRate" in metrics, false);
});

// ──────────────────────────── what leaves the server ──────────────────────

test("an account's public JSON carries no token, ever", () => {
  const account = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "facebook",
    remoteId: "123",
    displayName: "Acme",
    assetId: "page1",
    assetName: "Acme Page",
    accessToken: "v1.sealed.access",
    refreshToken: "v1.sealed.refresh",
    grantedScopes: ["pages_manage_posts"],
  });

  const json = JSON.stringify(account.toPublicJson());
  assert.equal(json.includes("accessToken"), false);
  assert.equal(json.includes("refreshToken"), false);
  assert.equal(json.includes("sealed"), false);
  // And it does carry what the client needs.
  assert.equal(account.toPublicJson().platform, "facebook");
  assert.equal(account.toPublicJson().assetId, "page1");
});

test("an asset's own token never goes out with the asset list", () => {
  const account = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "facebook",
    assets: [
      { id: "p1", name: "Page One", kind: "page", token: "v1.sealed.page" },
    ],
  });
  const json = JSON.stringify(account.toPublicAssets());
  assert.equal(json.includes("token"), false);
  assert.equal(json.includes("sealed"), false);
});

test("an asset-mediated account with no asset chosen is not publishable", () => {
  // Consent succeeded and no Page was chosen: connected, but not publishable.
  const account = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "facebook",
    status: "connected",
  });
  assert.equal(account.isPublishable(), false);

  account.assetId = "page1";
  assert.equal(account.isPublishable(), true);

  account.status = "expired";
  assert.equal(account.isPublishable(), false);
});

test("a platform that publishes as the profile needs no asset", () => {
  const account = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "x",
    status: "connected",
  });
  assert.equal(account.isPublishable(), true);
});

// ──────────────────────────────── the live feed ───────────────────────────

/** A gateway that writes down what it was asked to send. */
const recorder = () => {
  const sent = [];
  return {
    sent,
    gateway: {
      publish: (event) => sent.push({ to: null, event }),
      broadcast: (event) => sent.push({ to: null, event }),
      sendToUser: (userId, event) => sent.push({ to: String(userId), event }),
      sendToRoom: (roomId, event) => sent.push({ to: String(roomId), event }),
    },
  };
};

test("a target event goes to one user, on the social_media channel", () => {
  const { sent, gateway } = recorder();
  setEventDispatcher(createEventDispatcher(gateway));

  events.targetChanged("user-1", events.ACTIONS.targetPublished, {
    postId: "post_1",
    target: {
      id: "t1",
      platform: "facebook",
      accountId: "acc1",
      publish: { status: "published", externalPostId: "123_456" },
    },
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "user-1");
  assert.equal(sent[0].event.type, EVENT_TYPES.SOCIAL_MEDIA);
  assert.equal(sent[0].event.action, "target.published");
  assert.equal(sent[0].event.payload.postId, "post_1");
  assert.equal(sent[0].event.payload.targetId, "t1");
  assert.equal(sent[0].event.payload.externalPostId, "123_456");
});

test("the action names are the ones the client parses", () => {
  // SocialEventAction.fromName in the client accepts these exact strings.
  assert.deepEqual(Object.values(events.ACTIONS), [
    "post.created",
    "post.updated",
    "post.deleted",
    "target.queued",
    "target.publishing",
    "target.published",
    "target.failed",
    "target.cancelled",
    "schedule.fired",
    "account.updated",
    "account.needs_attention",
    "campaign.updated",
    "analytics.updated",
  ]);
});

test("a socket failure never propagates into the publish", () => {
  // The database is the record; the event is a courtesy. A publish must not
  // fail because a frame could not be delivered.
  setEventDispatcher(
    createEventDispatcher({
      publish: () => {
        throw new Error("socket is gone");
      },
      broadcast: () => {
        throw new Error("socket is gone");
      },
      sendToUser: () => {
        throw new Error("socket is gone");
      },
      sendToRoom: () => {
        throw new Error("socket is gone");
      },
    }),
  );

  assert.doesNotThrow(() =>
    events.targetChanged("user-1", events.ACTIONS.targetFailed, {
      postId: "post_1",
      target: { id: "t1", platform: "x", publish: { status: "failed" } },
    }),
  );
});

test("an event without a user is not sent at all", () => {
  const { sent, gateway } = recorder();
  setEventDispatcher(createEventDispatcher(gateway));

  events.postUpdated(null, { id: "post_1" });
  assert.equal(sent.length, 0);
});

// ─────────────────────────── configuration honesty ────────────────────────

test("a platform with no credentials reports itself unconfigured", () => {
  // The account endpoints refuse before a consent screen appears, rather than
  // after the user has granted permissions the exchange then cannot spend.
  const before = process.env.TIKTOK_CLIENT_KEY;
  delete process.env.TIKTOK_CLIENT_KEY;
  assert.equal(platforms.isConfigured("tiktok"), false);

  process.env.TIKTOK_CLIENT_KEY = "key";
  process.env.TIKTOK_CLIENT_SECRET = "secret";
  assert.equal(platforms.isConfigured("tiktok"), true);

  if (before === undefined) delete process.env.TIKTOK_CLIENT_KEY;
  else process.env.TIKTOK_CLIENT_KEY = before;
  delete process.env.TIKTOK_CLIENT_SECRET;
});

test("a scope the client invented is not requested", () => {
  // A client that could name arbitrary scopes could widen a grant beyond what
  // this feature needs, and the consent screen would show the user
  // permissions nothing here asks for.
  const scopes = platforms.scopesFor("x", ["tweet.moderate.write", "offline.access"]);
  assert.equal(scopes.includes("tweet.moderate.write"), false);
  assert.equal(scopes.includes("offline.access"), true);
});

test("a missing required scope is what makes an account insufficient", () => {
  const missing = platforms.missingScopesFor("facebook", [
    "pages_show_list",
    "pages_read_engagement",
  ]);
  assert.deepEqual(missing, ["pages_manage_posts"]);

  assert.deepEqual(
    platforms.missingScopesFor("facebook", [
      "pages_manage_posts",
      "pages_read_engagement",
      "pages_show_list",
    ]),
    [],
  );
});

test("X's wire spelling of offline access is used on the request", () => {
  // Our catalogue spells it with a dot; X requires an underscore, and a wrong
  // spelling silently returns no refresh token at all.
  assert.equal(platforms.wireScope("x", "offline.access"), "offline_access");
  assert.equal(platforms.catalogueScope("x", "offline_access"), "offline.access");
});

// ───────────────────────── signing in through a browser ────────────────────
//
// The second way to connect an account: the user signs in to the network in
// the application's own browser and the session is replayed on the server.
// None of this can be tested against the real networks here, so what is
// tested is everything that decides whether a captured session survives the
// move — and the one rule that matters more than any of it: a session is as
// sensitive as a password and must never come back out of this server.

test("every network the client offers can be connected by signing in", () => {
  // The client shows one Connect button per platform. A platform with no
  // login description would render a button that cannot work.
  assert.deepEqual(
    [...browserProfiles.BROWSER_PLATFORMS],
    ["facebook", "instagram", "x", "tiktok", "linkedin", "youtube"],
  );

  for (const platform of platforms.PLATFORMS) {
    const login = browserProfiles.browserLoginOf(platform);
    assert.ok(login, `${platform} has no browser login description`);
    assert.ok(login.loginUrl.startsWith("https://"), `${platform} login URL`);
    assert.ok(login.homeUrl.startsWith("https://"), `${platform} home URL`);
    assert.ok(login.cookieOrigins.length > 0, `${platform} cookie origins`);
    assert.ok(login.requiredCookies.length > 0, `${platform} required cookies`);
  }
});

test("the cookies that prove a session are the real ones", () => {
  // Written out literally rather than read back from the catalogue: this is
  // the one place the feature asserts something about the outside world, and
  // a test that asked the catalogue what it contained would assert nothing.
  // Getting one of these wrong means capturing a jar that is not a session,
  // which fails at the server with no way to tell why.
  const expected = {
    facebook: ["c_user", "xs"],
    instagram: ["sessionid", "ds_user_id"],
    x: ["auth_token", "ct0"],
    tiktok: ["sessionid"],
    linkedin: ["li_at", "JSESSIONID"],
    youtube: ["SID", "SAPISID"],
  };

  for (const [platform, cookies] of Object.entries(expected)) {
    assert.deepEqual(
      [...browserProfiles.browserLoginOf(platform).requiredCookies],
      cookies,
      `${platform} required cookies`,
    );
  }
});

test("X and Google sessions are harvested from every host they use", () => {
  // X still serves cookies on twitter.com and Google splits a session across
  // three hosts. Harvesting one origin would hand over a jar that is missing
  // half the session and dies on arrival.
  assert.deepEqual(browserProfiles.browserLoginOf("x").cookieOrigins, [
    "https://x.com",
    "https://twitter.com",
  ]);
  assert.equal(
    browserProfiles.browserLoginOf("youtube").cookieOrigins.length,
    3,
  );
});

test("a half-finished sign-in is named, not guessed at", () => {
  // Facebook sets c_user partway through its login flow, so c_user alone is
  // a sign-in in progress. The names come back so the user can be told what
  // is still missing instead of "that did not work".
  assert.deepEqual(
    browserProfiles.missingRequiredCookies("facebook", [
      { name: "c_user", value: "123" },
      { name: "datr", value: "x" },
    ]),
    ["xs"],
  );
  assert.deepEqual(
    browserProfiles.missingRequiredCookies("facebook", [
      { name: "c_user", value: "123" },
      { name: "xs", value: "y" },
    ]),
    [],
  );
});

test("a webview's cookie becomes one Chrome will accept", () => {
  const [cookie] = browserProfiles.normaliseCookieJar([
    {
      name: "sessionid",
      value: "abc",
      // A webview reports the expiry in milliseconds, and puppeteer wants
      // seconds. Sending milliseconds sets a cookie expiring in the year
      // 56,000 — which Chrome quietly refuses.
      expiresDate: 1800000000000,
      sameSite: "none",
      origin: "https://www.instagram.com",
    },
  ]);

  assert.equal(cookie.expires, 1800000000);
  assert.equal(cookie.sameSite, "None");
  // Chrome rejects SameSite=None that is not also secure, and rejecting it
  // would cost us the session silently.
  assert.equal(cookie.secure, true);
  // No domain was reported, so the origin it was harvested from stands in.
  assert.equal(cookie.domain, "www.instagram.com");
  assert.equal(cookie.path, "/");
});

test("a cookie with no name or no value is dropped", () => {
  // Neither can contribute to a session, and both would be noise in a jar
  // that is stored sealed and replayed into a browser.
  const jar = browserProfiles.normaliseCookieJar([
    { name: "", value: "x", origin: "https://x.com" },
    { name: "ct0", value: "", origin: "https://x.com" },
    { name: "auth_token", value: "real", origin: "https://x.com" },
    null,
    "not a cookie",
  ]);
  assert.deepEqual(
    jar.map((cookie) => cookie.name),
    ["auth_token"],
  );
});

test("the same cookie from two origins is one cookie, freshest wins", () => {
  const jar = browserProfiles.normaliseCookieJar([
    { name: "auth_token", value: "old", domain: ".x.com", origin: "https://x.com" },
    {
      name: "auth_token",
      value: "new",
      domain: ".x.com",
      origin: "https://twitter.com",
    },
    // Same name, different domain: Google's session really is shaped like
    // this, and collapsing these two would break it.
    { name: "SID", value: "a", domain: ".google.com", origin: "https://www.google.com" },
    { name: "SID", value: "b", domain: ".youtube.com", origin: "https://www.youtube.com" },
  ]);

  assert.equal(jar.length, 3);
  assert.equal(jar.find((c) => c.name === "auth_token").value, "new");
});

test("X's account id is decoded out of its compound cookie", () => {
  // `twid` is `u%3D<id>`, not the id. Four of the six networks carry the id
  // in a cookie, which is what keeps a second sign-in updating the same row
  // instead of adding another claiming the same profile.
  assert.equal(
    browserProfiles.remoteIdFromCookies("x", [
      { name: "twid", value: "u%3D987654321" },
    ]),
    "987654321",
  );
  assert.equal(
    browserProfiles.remoteIdFromCookies("facebook", [
      { name: "c_user", value: "100001234567890" },
    ]),
    "100001234567890",
  );
  // LinkedIn has no such cookie, so its identity has to be read from the
  // page — and a null here is what makes the login refuse rather than save
  // an account nobody can attribute.
  assert.equal(browserProfiles.remoteIdFromCookies("linkedin", []), null);
});

test("a redirect back to a login page is recognised as a dead session", () => {
  assert.equal(
    browserProfiles.looksLoggedOut("instagram", "https://www.instagram.com/accounts/login/?next=/"),
    true,
  );
  assert.equal(
    browserProfiles.looksLoggedOut("facebook", "https://www.facebook.com/checkpoint/1234"),
    true,
  );
  assert.equal(
    browserProfiles.looksLoggedOut("facebook", "https://www.facebook.com/?sk=h_chr"),
    false,
  );
});

test("what the client is told about a sign-in contains no secret", () => {
  // The client gets a page to open and a list of cookie names. Everything
  // that decides whether an account is saved stays here.
  const described = browserProfiles.describeBrowserLogin("facebook");
  assert.deepEqual(Object.keys(described).sort(), [
    "cookieOrigins",
    "homeUrl",
    "label",
    "loginUrl",
    "platform",
    "requiredCookies",
    "storageOrigins",
    "userAgent",
  ]);
});

test("one Chrome profile per user and per network", () => {
  // Per user, or one person's session publishes as another. Per network, or
  // six networks share a cookie jar and signing out of one takes the rest.
  const a = browserSessions.profileDirFor("user-a", "facebook");
  const b = browserSessions.profileDirFor("user-b", "facebook");
  const c = browserSessions.profileDirFor("user-a", "instagram");

  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.ok(a.includes("user-a"));
  assert.ok(a.includes("facebook"));
});

test("a session never comes back out of the server", () => {
  // The single most important assertion in this file. The jar is a live web
  // session for somebody's account — strictly more than a scoped token — and
  // the allow-list in `toPublicJson` is what keeps it here.
  const account = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "instagram",
    remoteId: "1234",
    displayName: "Example",
    authMethod: "browserSession",
    assetId: "self:1234",
    browserSession: {
      cookies: "sealed-jar",
      storage: "sealed-storage",
      userAgent: "Mozilla/5.0",
      cookieNames: ["sessionid", "ds_user_id"],
      capturedAt: new Date(),
    },
  });

  const json = JSON.stringify(account.toPublicJson());
  assert.ok(!json.includes("sealed-jar"), "the cookie jar went out");
  assert.ok(!json.includes("sealed-storage"), "localStorage went out");
  assert.ok(!json.includes("sessionid"), "a cookie name went out");

  // What the client does get: how it was connected, and when — which is what
  // it renders instead of an expiry a session does not have.
  const payload = account.toPublicJson();
  // Checked as an absent key rather than absent text: `browserSession` is
  // also the value of `authMethod`, so a substring search here would pass
  // for the wrong reason and fail for the wrong reason.
  assert.equal(
    Object.prototype.hasOwnProperty.call(payload, "browserSession"),
    false,
    "the session subdocument went out",
  );
  assert.equal(payload.authMethod, "browserSession");
  assert.ok(payload.sessionCapturedAt);
});

test("a browser-session account on a Page network can still publish", () => {
  // The OAuth rule is that a Page network needs a Page token. A browser
  // session publishes as whoever is signed in, so the rule would otherwise
  // mark every one of these connected-and-unusable.
  const withSession = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "facebook",
    remoteId: "1",
    authMethod: "browserSession",
    browserSession: { capturedAt: new Date() },
  });
  assert.equal(withSession.isPublishable(), true);

  // No captured session is a different thing: a row mid-connect.
  const without = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "facebook",
    remoteId: "2",
    authMethod: "browserSession",
  });
  assert.equal(without.isPublishable(), false);

  // And the OAuth rule is untouched for OAuth accounts.
  const oauth = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "facebook",
    remoteId: "3",
    authMethod: "oauth",
  });
  assert.equal(oauth.isPublishable(), false);
});

test("accounts connected before this existed are still OAuth accounts", () => {
  // A row written by the previous version has no authMethod in the document.
  // Defaulting it to `browserSession` would send the publisher looking for a
  // session that was never captured.
  const legacy = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "x",
    remoteId: "9",
  });
  assert.equal(legacy.authMethod, "oauth");
  assert.equal(accountService.isBrowserAccount(legacy), false);
});

test("a dead session says which cookie the network dropped", () => {
  // The difference between "sign in again" and "this will never work from
  // here" is the whole value of this message, so it names the cookie.
  const dropped = browserLogin.deadSessionMessage("facebook", {
    reason: "cookiesDropped",
    missing: ["xs"],
  });
  assert.ok(dropped.includes("xs"));
  assert.ok(/sign(ing)? in again/i.test(dropped));

  const redirected = browserLogin.deadSessionMessage("instagram", {
    reason: "redirectedToLogin",
  });
  assert.ok(redirected.includes("Instagram"));
  assert.notEqual(redirected, dropped);
});

test("connecting by browser is reported independently of an OAuth client", () => {
  // A deployment with no Facebook app can still sign in to Facebook. Saying
  // "not configured" for both would send the user to an operator who has
  // nothing to do.
  for (const row of overviewService.platformStatus()) {
    assert.equal(
      row.supportsBrowserLogin,
      true,
      `${row.platform} should be connectable by signing in`,
    );
    assert.equal(typeof row.configured, "boolean");
  }
});

test("a platform that cannot be connected this way is refused", () => {
  assert.equal(browserProfiles.isBrowserPlatform("myspace"), false);
  assert.equal(browserProfiles.browserLoginOf("myspace"), null);
  assert.deepEqual(browserProfiles.missingRequiredCookies("myspace", []), []);
});

test("a browser-session account is never published through the API path", async () => {
  // The defect this prevents: a session account is publishable, so the
  // composer offers it — and the token path would then fail with something
  // about an unreadable grant, sending the user to reconnect an account
  // whose session is fine. It fails with what is true instead, and is not
  // retried, because retrying cannot build a feature.
  const account = new SocialAccount({
    userId: "6a81bbf2067c36176e40aa1c",
    platform: "linkedin",
    remoteId: "abc",
    authMethod: "browserSession",
    browserSession: { capturedAt: new Date() },
  });

  // `publish` is async, so the refusal arrives as a rejection.
  await assert.rejects(
    () =>
      publisher.publish({
        account,
        token: null,
        post: {},
        target: { platform: "linkedin" },
        userId: account.userId,
      }),
    (error) => {
      assert.equal(error.code, "browser_publishing_unavailable");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /signing in to a browser/i);
      return true;
    },
  );
});

test("a browser-session target is not judged by the OAuth configuration", () => {
  // The bug this pins down: the gate checked whether the network's app
  // credentials were configured before it knew how the account had been
  // connected, so a user who had just signed in to Facebook in the browser
  // was told "Facebook is not set up on this server". That sent them to an
  // operator with nothing to do and hid the real reason.
  //
  // The gate itself needs a database, so what is asserted here is the thing
  // that was actually wrong: the reason a session account is given must be
  // about the session, not about configuration — and the gate and the worker
  // must give the same reason, which is why they share one function.
  const reason = publishService.browserPublishingUnavailable("facebook");

  assert.match(reason, /signing in to a browser/i);
  assert.match(reason, /not available yet/i);
  assert.doesNotMatch(reason, /not set up on this server/i);
  // Names the network, so a post with five targets says which one this is.
  assert.match(reason, /Facebook/);

  // Unknown platforms still produce a sentence rather than "undefined".
  assert.match(
    publishService.browserPublishingUnavailable("myspace"),
    /^This myspace account/,
  );
});

// ──────────────── publishing by driving the signed-in page ─────────────────

/**
 * A stand-in for a puppeteer page.
 *
 * The composer helpers were written against a deliberately small surface —
 * `$`, `goto`, `url` and the keyboard — precisely so the flows could be
 * exercised without Chrome, because the one thing that cannot be tested here
 * is Facebook itself. What these tests do check is everything that is this
 * feature's own doing: the order of the steps, that the caption is typed
 * before the file is attached, that nothing is submitted until the attachment
 * is visible, and that the signal for "it published" is the one the flow
 * claims it is.
 *
 * `script.present` is the set of selectors on the page. `onClick` and
 * `onUpload` mutate it, which is how a fake page models a composer opening
 * and closing.
 */
const fakePage = (script = {}) => {
  const present = new Set(script.present || []);
  const log = [];

  const page = {
    present,
    log,
    clicks: () => log.filter((row) => row[0] === "click").map((row) => row[1]),
    url: () => script.url || "https://www.facebook.com/",
    goto: async (url) => {
      log.push(["goto", url]);
      if (script.onGoto) script.onGoto(present);
      return { status: () => 200 };
    },
    $: async (selector) => {
      if ((script.throwOn || []).includes(selector)) {
        throw new Error(`unsupported selector: ${selector}`);
      }
      if (!present.has(selector)) return null;
      return {
        selector,
        click: async () => {
          log.push(["click", selector]);
          if (script.onClick) script.onClick(selector, present);
        },
        uploadFile: async (...paths) => {
          log.push(["upload", paths.join("|")]);
          if (script.onUpload) script.onUpload(selector, present);
        },
        focus: async () => {},
        // Reading an attribute off the element, which only YouTube does.
        evaluate: async (fn, ...args) =>
          fn(
            {
              getAttribute: (name) =>
                (script.attributes || {})[selector]?.[name] ?? null,
            },
            ...args,
          ),
      };
    },
    keyboard: {
      type: async (text) => log.push(["type", text]),
      press: async (key) => log.push(["press", key]),
      down: async (key) => log.push(["down", key]),
      up: async (key) => log.push(["up", key]),
    },
  };

  return page;
};

const FB = browserComposer.SELECTORS.facebook;
const FEED_BOX = FB.openComposer[0];
const FEED_TEXTBOX = FB.composerDialog[0];
const FEED_FILE = FB.fileInput[1];
const FEED_SUBMIT = FB.submit[0];
const FEED_PREVIEW = FB.mediaAttached[0];

/** A composer that opens on a click and closes when Post is pressed. */
const facebookComposerScript = ({ closes = true, attaches = true } = {}) => ({
  present: [FEED_BOX],
  onClick: (selector, present) => {
    if (selector === FEED_BOX) {
      present.add('div[role="dialog"]');
      present.add(FEED_TEXTBOX);
      present.add(FB.attachMedia[0]);
      present.add(FEED_FILE);
      present.add(FEED_SUBMIT);
    }
    if (selector === FEED_SUBMIT && closes) {
      present.delete('div[role="dialog"]');
      present.delete(FEED_TEXTBOX);
      present.delete(FEED_SUBMIT);
    }
  },
  onUpload: (selector, present) => {
    if (attaches) present.add(FEED_PREVIEW);
  },
});

const IG = browserComposer.SELECTORS.instagram;
const IG_CREATE = IG.openComposer[0];
const IG_MENU_POST = IG.createMenuPost[0];
const IG_PICKER = IG.picker[0];
const IG_FILE = IG.fileInput[0];
const IG_NEXT = IG.next[0];
const IG_CAPTION = IG.captionBox[0];
const IG_SHARE = IG.submit[0];
const IG_SHARED = IG.shared[0];

/**
 * Instagram's create wizard: a picker, `screens` crop/filter screens, a
 * caption box, then a confirmation.
 *
 * `screens` is a parameter and not a constant because the number of screens
 * is the thing most likely to change under us, and the flow is supposed to
 * cope with either — which is only a claim until a test sets it to 3.
 */
const instagramWizardScript = ({
  screens = 2,
  attaches = true,
  shares = true,
  menu = false,
} = {}) => {
  let remaining = screens;

  return {
    url: "https://www.instagram.com/",
    present: [IG_CREATE],
    onClick: (selector, present) => {
      if (selector === IG_CREATE && !menu) {
        present.add(IG_PICKER);
        // Hidden behind the "Select from computer" button, and there from the
        // moment the dialog opens.
        present.add(IG_FILE);
      }
      if (selector === IG_CREATE && menu) present.add(IG_MENU_POST);
      if (selector === IG_MENU_POST) {
        present.delete(IG_MENU_POST);
        present.add(IG_PICKER);
        present.add(IG_FILE);
      }
      if (selector === IG_NEXT) {
        remaining -= 1;
        if (remaining <= 0) {
          present.delete(IG_NEXT);
          present.add(IG_CAPTION);
          present.add(IG_SHARE);
        }
      }
      if (selector === IG_SHARE && shares) {
        present.delete(IG_CAPTION);
        present.delete(IG_SHARE);
        present.add(IG_SHARED);
      }
    },
    onUpload: (unused, present) => {
      present.delete(IG_PICKER);
      present.delete(IG_FILE);
      // The crop screen, whose Next button is also the proof the files landed.
      if (attaches) present.add(IG_NEXT);
    },
  };
};

const X = browserComposer.SELECTORS.x;
const X_BOX = X.composerDialog[0];
const X_FILE = X.fileInput[0];
const X_TRAY = X.mediaAttached[0];
const X_PROGRESS = X.uploading[0];
const X_SUBMIT = X.submit[0];
const X_TOAST = X.sent[0];
const X_TOAST_LINK = X.postLink[0];
const X_ERROR = X.error[0];
const X_PERMALINK = "https://x.com/acme.supplies/status/1829900001";

/**
 * X's composer: one box, a tray, a Post button, and a toast that links to the
 * post. `sends` decides whether pressing Post does anything at all, which is
 * how the refused and uncertain cases are staged.
 */
const xComposerScript = ({
  sends = true,
  toast = true,
  link = true,
  attaches = true,
  stalls = false,
} = {}) => {
  const script = {
    url: "https://x.com/compose/post",
    present: [X_BOX, X_FILE, X_SUBMIT],
    onUpload: (unused, present) => {
      if (!attaches) return;
      present.add(X_TRAY);
      // X uploads in the background and ignores Post until it is done.
      if (stalls) present.add(X_PROGRESS);
    },
    onClick: (selector, present) => {
      if (selector === X_SUBMIT && sends) {
        // A sent post clears the composer, which a failed one does not.
        present.delete(X_BOX);
        present.delete(X_SUBMIT);
        if (toast) present.add(X_TOAST);
        if (toast && link) present.add(X_TOAST_LINK);
      }
      if (selector === X_TOAST_LINK) script.url = X_PERMALINK;
    },
  };

  return script;
};

const LI = browserComposer.SELECTORS.linkedin;
const LI_DIALOG = LI.closed[0];
const LI_START = LI.openComposer[0];
const LI_BOX = LI.composerDialog[0];
const LI_ADD = LI.attachMedia[0];
const LI_FILE = LI.fileInput[0];
const LI_NEXT = LI.editorNext[0];
const LI_PREVIEW = LI.mediaAttached[0];
const LI_SUBMIT = LI.submit[0];
const LI_TOAST = LI.sent[0];
const LI_TOAST_LINK = LI.postLink[0];
const LI_ERROR = LI.error[0];
const LI_PERMALINK =
  "https://www.linkedin.com/feed/update/urn:li:activity:7212345678901234567";

/**
 * LinkedIn's composer: a box that opens on a click, an image editor between
 * the files and the post, a Post button, and a toast that links to the post.
 */
const linkedinComposerScript = ({
  publishes = true,
  toast = true,
  link = true,
  attaches = true,
  editor = true,
} = {}) => {
  const script = {
    url: "https://www.linkedin.com/feed/",
    present: [LI_START],
    onClick: (selector, present) => {
      if (selector === LI_START) {
        present.add(LI_DIALOG);
        present.add(LI_BOX);
        present.add(LI_ADD);
        present.add(LI_FILE);
        present.add(LI_SUBMIT);
      }
      if (selector === LI_NEXT) {
        // Next closes the image editor and carries the previews back.
        present.delete(LI_NEXT);
        if (attaches) present.add(LI_PREVIEW);
      }
      if (selector === LI_SUBMIT && publishes) {
        present.delete(LI_DIALOG);
        present.delete(LI_BOX);
        present.delete(LI_SUBMIT);
        if (toast) present.add(LI_TOAST);
        if (toast && link) present.add(LI_TOAST_LINK);
      }
      if (selector === LI_TOAST_LINK) script.url = LI_PERMALINK;
    },
    onUpload: (unused, present) => {
      if (editor) present.add(LI_NEXT);
      else if (attaches) present.add(LI_PREVIEW);
    },
  };

  return script;
};

const TT = browserComposer.SELECTORS.tiktok;
const TT_ZONE = TT.uploadPage[0];
const TT_PROGRESS = TT.uploading[0];
const TT_PREVIEW = TT.mediaAttached[0];
const TT_CAPTION = TT.captionBox[0];
const TT_SUBMIT = TT.submit[0];
const TT_SENT = TT.sent[0];
const TT_ERROR = TT.error[0];

/**
 * TikTok's upload page: a drop zone that becomes a form once the video is up.
 *
 * Nothing but the file input exists to begin with, which is the point — the
 * caption box and the Post button appear only after an upload, so a flow that
 * looked for them first would find nothing.
 */
const tiktokUploadScript = ({
  posts = true,
  confirms = true,
  attaches = true,
  stalls = false,
} = {}) => ({
  url: "https://www.tiktok.com/tiktokstudio/upload",
  present: [TT_ZONE],
  onUpload: (unused, present) => {
    if (stalls) {
      // A progress bar that never goes away.
      present.add(TT_PROGRESS);
      return;
    }
    if (!attaches) return;
    present.add(TT_PREVIEW);
    present.add(TT_CAPTION);
    present.add(TT_SUBMIT);
  },
  onClick: (selector, present) => {
    if (selector !== TT_SUBMIT || !posts) return;
    // A submitted video clears the form; a failed one keeps it.
    present.delete(TT_CAPTION);
    present.delete(TT_SUBMIT);
    if (confirms) present.add(TT_SENT);
  },
});

const YT = browserComposer.SELECTORS.youtube;
const YT_PICKER = YT.uploadDialog[0];
const YT_CREATE = YT.openCreate[0];
const YT_CREATE_UPLOAD = YT.createUpload[0];
const YT_PROGRESS = YT.uploading[0];
const YT_TITLE = YT.titleBox[0];
const YT_DESCRIPTION = YT.descriptionBox[0];
const YT_KIDS = YT.notMadeForKids[0];
const YT_NEXT = YT.next[0];
const YT_VISIBILITY = YT.visibilityStep[0];
const YT_PUBLIC = YT.visibility.public[0];
const YT_SUBMIT = YT.submit[0];
const YT_SENT = YT.sent[0];
const YT_LINK = YT.postLink[0];
const YT_ERROR = YT.error[0];
const YT_VIDEO_ID = "dQw4w9WgXcQ";

/**
 * YouTube Studio's upload dialog: a picker, then a four-step stepper with the
 * video uploading behind it.
 *
 * `steps` is how many Next buttons stand between the details and the
 * visibility choice — a parameter because a Short skips the video-elements
 * step, so the flow has to cope with either and that is only a claim until a
 * test sets it to 1.
 */
const youtubeStudioScript = ({
  steps = 3,
  publishes = true,
  confirms = true,
  link = true,
  dashboard = false,
  stalls = false,
  reachesEnd = true,
} = {}) => {
  let remaining = steps;

  return {
    url: "https://studio.youtube.com/",
    present: dashboard ? [YT_CREATE] : [YT_PICKER],
    attributes: { [YT_LINK]: { href: `https://youtu.be/${YT_VIDEO_ID}` } },
    onUpload: (unused, present) => {
      // Studio opens the details step as soon as the bytes start moving, and
      // keeps uploading behind it.
      present.add(YT_PROGRESS);
      present.add(YT_TITLE);
      present.add(YT_DESCRIPTION);
      present.add(YT_KIDS);
      present.add(YT_NEXT);
      if (!stalls) present.delete(YT_PROGRESS);
    },
    onClick: (selector, present) => {
      if (selector === YT_CREATE) present.add(YT_CREATE_UPLOAD);
      if (selector === YT_CREATE_UPLOAD) {
        present.delete(YT_CREATE_UPLOAD);
        present.add(YT_PICKER);
      }
      if (selector === YT_NEXT) {
        remaining -= 1;
        if (remaining <= 0) {
          present.delete(YT_NEXT);
          if (reachesEnd) {
            present.add(YT_VISIBILITY);
            present.add(YT_SUBMIT);
          }
        }
      }
      if (selector === YT_SUBMIT && publishes) {
        // A published video takes the stepper away and leaves a panel.
        present.delete(YT_TITLE);
        present.delete(YT_SUBMIT);
        if (confirms) present.add(YT_SENT);
        if (confirms && link) present.add(YT_LINK);
      }
    },
  };
};

const browserContent = (overrides = {}) => ({
  format: "text",
  caption: "Hello",
  hashtags: [],
  mentions: [],
  renderedCaption: "Hello",
  link: null,
  firstComment: null,
  title: "",
  media: [],
  images: [],
  videos: [],
  cover: null,
  ...overrides,
});

const linkedinImagePost = () =>
  browserContent({
    format: "singleImage",
    renderedCaption: "A post",
    link: "https://example.com/x",
    media: [{ id: "m1", type: "image" }],
    images: [{ id: "m1", type: "image" }],
  });

test("the web composer's limits are not the API's", () => {
  // Said once, in data, because this is the whole reason a browser-session
  // account publishes less than the same account would with an app
  // permission — and the refusal has to name the format and what to do.
  const reel = browserComposer.refusalFor("facebook", browserContent({ format: "reel" }));
  assert.match(reel, /phone app/i);
  assert.match(reel, /Reel/);

  assert.match(
    browserComposer.refusalFor("facebook", browserContent({ format: "story" })),
    /Stories are created in its phone app/i,
  );

  // What Facebook's own composer does take comes back as no refusal at all.
  for (const format of ["text", "link", "singleImage", "multiImage", "video"]) {
    assert.equal(
      browserComposer.refusalFor("facebook", browserContent({ format })),
      null,
      `${format} should be publishable`,
    );
  }

  // Instagram's web composer is the mirror image: it cannot publish text at
  // all, because its create dialog begins with a file picker.
  for (const format of ["text", "link"]) {
    assert.match(
      browserComposer.refusalFor("instagram", browserContent({ format })),
      /picture or a video/i,
      format,
    );
  }
  assert.match(
    browserComposer.refusalFor("instagram", browserContent({ format: "story" })),
    /phone app/i,
  );
  for (const format of ["singleImage", "multiImage", "video", "shortVideo", "reel"]) {
    assert.equal(
      browserComposer.refusalFor("instagram", browserContent({ format })),
      null,
      `${format} should be publishable on instagram`,
    );
  }

  // TikTok's web upload takes video and nothing else, which is a different
  // sentence from "not built yet" and now that it has a flow, the one the
  // user actually gets.
  for (const format of ["singleImage", "multiImage"]) {
    assert.match(
      browserComposer.refusalFor("tiktok", browserContent({ format })),
      /video only/i,
      format,
    );
  }
  for (const format of ["text", "link"]) {
    assert.match(
      browserComposer.refusalFor("tiktok", browserContent({ format })),
      /needs a video/i,
      format,
    );
  }
  for (const format of ["video", "shortVideo"]) {
    assert.equal(
      browserComposer.refusalFor("tiktok", browserContent({ format })),
      null,
      `${format} should be publishable on tiktok`,
    );
  }

  // X's web composer takes everything its API does, and the two formats it
  // has no concept of are refused by name rather than by silence.
  for (const format of ["text", "link", "singleImage", "multiImage", "video", "shortVideo"]) {
    assert.equal(
      browserComposer.refusalFor("x", browserContent({ format })),
      null,
      `${format} should be publishable on x`,
    );
  }
  assert.match(
    browserComposer.refusalFor("x", browserContent({ format: "reel" })),
    /no Reels/i,
  );
  assert.equal(browserComposer.WEB_CAPABILITIES.x.maxImages, 4);

  // LinkedIn's web composer takes what its API does, minus the two formats
  // LinkedIn has no concept of.
  for (const format of ["text", "link", "singleImage", "multiImage", "video", "shortVideo"]) {
    assert.equal(
      browserComposer.refusalFor("linkedin", browserContent({ format })),
      null,
      `${format} should be publishable on linkedin`,
    );
  }
  assert.match(
    browserComposer.refusalFor("linkedin", browserContent({ format: "story" })),
    /no longer has Stories/i,
  );

  // YouTube publishes video and only video, which is the same sentence its
  // API publisher gives for the same post — the difference between the two
  // paths is Studio's dialog, not what YouTube accepts.
  for (const format of ["video", "shortVideo"]) {
    assert.equal(
      browserComposer.refusalFor("youtube", browserContent({ format })),
      null,
      `${format} should be publishable on youtube`,
    );
  }
  for (const format of ["singleImage", "multiImage"]) {
    assert.match(
      browserComposer.refusalFor("youtube", browserContent({ format })),
      /video, not pictures/i,
      format,
    );
  }
  for (const format of ["text", "link"]) {
    assert.match(
      browserComposer.refusalFor("youtube", browserContent({ format })),
      /this post has none/i,
      format,
    );
  }

  // Nothing is in the "not built yet" state any more, and the sentence for it
  // is kept all the same: it is what a seventh network would say on the day
  // its login lands and its flow has not, and the gate, the worker and this
  // file have to go on agreeing about it.
  assert.equal(
    browserComposer.notBuiltYet("youtube"),
    publishService.browserPublishingUnavailable("youtube"),
  );
  assert.match(browserComposer.notBuiltYet("youtube"), /not available yet/i);

  // A platform that is not one of the six is refused by name rather than by
  // a missing capability map.
  assert.match(
    browserComposer.refusalFor("threads", browserContent({ format: "text" })),
    /cannot be published to from a signed-in browser/i,
  );
});

test("all six networks can be published by browser", () => {
  const all = ["facebook", "instagram", "x", "linkedin", "tiktok", "youtube"];
  for (const platform of all) {
    assert.equal(browserPublisher.canPublish(platform), true, platform);
  }

  // Every one of the six has a flow and an entry in the capability map, and
  // neither is enough on its own: a flow for a network whose map said
  // `flow: false` would be offered and then refused by the gate.
  for (const platform of all) {
    assert.equal(typeof browserPublisher.FLOWS[platform], "function", platform);
    assert.equal(browserComposer.capabilitiesOf(platform).flow, true, platform);
  }
  assert.equal(browserPublisher.canPublish("threads"), false);

  // And the overview says the same thing, so a client never offers a publish
  // that the server will refuse.
  const status = overviewService.platformStatus();
  for (const platform of all) {
    const row = status.find((entry) => entry.platform === platform);
    assert.equal(row.supportsBrowserLogin, true, platform);
    assert.equal(row.supportsBrowserPublishing, true, platform);
  }
});

test("the media plan trims to what the composer takes, and says so", () => {
  const image = (id) => ({ id, type: "image", role: "attachment", order: 0 });

  const eleven = browserComposer.mediaPlanFor(
    "facebook",
    browserContent({
      format: "multiImage",
      media: Array.from({ length: 11 }, (unused, index) => image(`m${index}`)),
    }),
  );
  assert.equal(eleven.items.length, 10);
  assert.match(eleven.notes.join(" "), /takes 10 pictures/i);

  // A video wins and the rest are dropped: no composer of the six accepts a
  // video and pictures in one post.
  const mixed = browserComposer.mediaPlanFor(
    "facebook",
    browserContent({
      format: "video",
      media: [image("a"), { id: "v", type: "video", role: "attachment", order: 1 }],
    }),
  );
  assert.deepEqual(mixed.items.map((item) => item.id), ["v"]);
  assert.match(mixed.notes.join(" "), /one video per post/i);

  // Nothing to trim, nothing to say.
  const one = browserComposer.mediaPlanFor(
    "facebook",
    browserContent({ format: "singleImage", media: [image("only")] }),
  );
  assert.deepEqual(one.notes, []);
});

test("a step looks through its candidates and survives a bad one", async () => {
  const page = fakePage({
    present: ["div.second"],
    throwOn: ["div.first"],
  });

  // The first candidate throws (an unsupported selector on this Chrome), which
  // must not take the step with it.
  const found = await browserComposer.waitForAny(
    page,
    ["div.first", "div.second"],
    { step: "the thing", timeout: 50 },
  );
  assert.equal(found.selector, "div.second");

  // Nothing matching is a failure that names the step and is retryable: a
  // page that had not finished rendering is the common cause.
  await assert.rejects(
    () =>
      browserComposer.waitForAny(page, ["div.missing"], {
        step: "the Post button",
        timeout: 50,
      }),
    (error) => {
      assert.match(error.message, /the Post button/);
      assert.equal(error.code, "browser_selector_missing");
      assert.equal(error.isRetryable, true);
      return true;
    },
  );

  // Optional steps are allowed to be absent.
  assert.equal(
    await browserComposer.waitForAny(page, ["div.missing"], {
      timeout: 50,
      optional: true,
    }),
    null,
  );
});

test("a caption's line breaks are shift+enter, not enter", async () => {
  // Enter submits in some of these composers: a caption with a line break
  // would post its first line and leave the rest behind.
  const page = fakePage({ present: ["box"] });
  const box = await page.$("box");

  await browserComposer.typeInto(page, box, "one\ntwo");

  assert.deepEqual(page.log, [
    ["click", "box"],
    ["type", "one"],
    ["down", "Shift"],
    ["press", "Enter"],
    ["up", "Shift"],
    ["type", "two"],
  ]);
});

test("facebook: the composer is driven in the order a person would use", async () => {
  const page = fakePage(facebookComposerScript());

  const result = await browserPublisher.publishFacebook({
    page,
    account: { assetId: "self:7", assets: [] },
    content: browserContent({
      format: "singleImage",
      renderedCaption: "A caption",
      link: "https://example.com/x",
      media: [{ id: "m1", type: "image" }],
      images: [{ id: "m1", type: "image" }],
    }),
    files: ["C:/staged/m1__facebook.jpg"],
  });

  const steps = page.log.map((row) => row[0]);
  const typed = steps.indexOf("type");
  const uploaded = steps.indexOf("upload");

  // The caption first: the composer moves focus to the media tray once a file
  // is attached, and text typed after that lands on the picture.
  assert.ok(typed >= 0 && uploaded > typed, "caption must be typed first");

  // The link is in the text, which is where Facebook's own preview comes from.
  assert.match(
    page.log.filter((row) => row[0] === "type").map((row) => row[1]).join("\n"),
    /example\.com/,
  );

  assert.deepEqual(
    page.log.find((row) => row[0] === "upload"),
    ["upload", "C:/staged/m1__facebook.jpg"],
  );
  assert.ok(page.clicks().includes(FEED_SUBMIT), "the post must be submitted");

  // No id to report, said plainly rather than left as an empty field.
  assert.equal(result.externalPostId, null);
  assert.equal(result.externalUrl, null);
  assert.match(result.notes.join(" "), /your own profile/);
  assert.match(result.notes.join(" "), /does not report the new post's address/);
});

test("facebook: nothing is submitted until the attachment is visible", async () => {
  // Submitting early publishes the caption on its own, and no network lets
  // you add the picture to a post afterwards.
  const page = fakePage(facebookComposerScript({ attaches: false }));

  await assert.rejects(
    () =>
      browserPublisher.publishFacebook({
        page,
        account: { assetId: "self:7", assets: [] },
        content: browserContent({
          format: "singleImage",
          media: [{ id: "m1", type: "image" }],
          images: [{ id: "m1", type: "image" }],
        }),
        files: ["C:/staged/m1__facebook.jpg"],
      }),
    (error) => {
      assert.equal(error.code, "fb_media_not_attached");
      assert.match(error.message, /nothing was published/i);
      return true;
    },
  );

  assert.ok(
    !page.clicks().includes(FEED_SUBMIT),
    "the post must not have been submitted",
  );
});

test("facebook: a composer still open is read two different ways", async () => {
  // This is the one failure where being wrong is expensive: an automatic
  // retry of a post that did go out is a duplicate on somebody's feed that
  // the server cannot take back.

  // Facebook's own error on screen: the post was refused, so a retry is safe.
  const refused = fakePage({
    ...facebookComposerScript({ closes: false }),
    present: [FEED_BOX, 'div[role="dialog"] div[role="alert"]'],
  });

  await assert.rejects(
    () =>
      browserPublisher.publishFacebook({
        page: refused,
        account: { assetId: "self:7", assets: [] },
        content: browserContent({ renderedCaption: "text only" }),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "fb_composer_open");
      assert.equal(error.isRetryable, true);
      assert.match(error.message, /Nothing was published/i);
      return true;
    },
  );

  // No error, composer still there: nobody can say whether it went. The
  // target fails, is *not* retried, and says to check the account.
  const unclear = fakePage(facebookComposerScript({ closes: false }));

  await assert.rejects(
    () =>
      browserPublisher.publishFacebook({
        page: unclear,
        account: { assetId: "self:7", assets: [] },
        content: browserContent({ renderedCaption: "text only" }),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "fb_composer_not_closed");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /not certain/i);
      assert.match(error.message, /Check the account/i);
      return true;
    },
  );
});

test("facebook: a Page goes through business suite, and says so when it cannot", async () => {
  const account = {
    assetId: "4321",
    assets: [{ id: "4321", name: "Acme Supplies" }],
  };

  const where = browserPublisher.facebookComposerFor(account);
  assert.equal(where.group, "facebookBusiness");
  assert.match(where.url, /business\.facebook\.com.*asset_id=4321/);
  assert.match(where.as, /Acme Supplies/);

  // A personal profile is the feed composer: posting as the person is not the
  // same composer as posting as a Page.
  assert.equal(
    browserPublisher.facebookComposerFor({ assetId: "self:9" }).group,
    "facebook",
  );
  assert.equal(browserPublisher.facebookComposerFor({}).group, "facebook");

  // Business Suite is the one part of this flow that cannot be checked
  // without a Page, so when its composer is not there the user is told the
  // two things that do work instead of being retried into the same wall.
  await assert.rejects(
    () =>
      browserPublisher.publishFacebook({
        page: fakePage({ present: [] }),
        account,
        content: browserContent({ renderedCaption: "hello" }),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "fb_business_composer_missing");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /own profile|app permission/i);
      return true;
    },
  );
});

/**
 * A page whose `evaluate` runs the function here, against a document built
 * from `anchors`.
 *
 * The Pages scrape is a function that runs inside the browser, so the only
 * way to test what it accepts is to give it a document. Everything it touches
 * is here and nothing else: the anchors, their hrefs and text, and the base
 * the relative ones resolve against.
 */
const fakePagesScreen = (anchors) => ({
  url: () => "https://www.facebook.com/pages/?category=your_pages",
  goto: async () => ({ status: () => 200 }),
  evaluate: async (fn, ...args) => {
    const previous = global.document;
    global.document = {
      baseURI: "https://www.facebook.com/pages/?category=your_pages",
      querySelectorAll: () =>
        anchors.map(([href, text]) => ({
          getAttribute: (name) => (name === "href" ? href : null),
          textContent: text,
        })),
    };
    try {
      return await fn(...args);
    } finally {
      global.document = previous;
    }
  },
});

test("facebook: the Pages scrape takes Pages and leaves Facebook's own menus", async () => {
  const found = await browserIdentity.discoverAssets(
    fakePagesScreen([
      // The one that caused this: Business Suite is promoted on the Pages
      // screen, and its URL reads as a Page called "latest".
      ["https://business.facebook.com/latest/home", "Meta Business Suite"],
      // Site chrome, on facebook.com itself.
      ["https://www.facebook.com/pages/?category=your_pages", "Pages"],
      ["https://www.facebook.com/policies/pages", "Policies"],
      ["/marketplace/", "Marketplace"],
      ["https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.com", "A link"],
      // Two real Pages: one with a vanity name, one addressed by id.
      ["https://www.facebook.com/AcmeSupplies/?ref=pages_you_manage", "Acme Supplies"],
      ["/profile.php?id=100064912345678", "Bright Side Cafe"],
    ]),
    "facebook",
    { jar: [], identity: { remoteId: "9" } },
  );

  assert.deepEqual(
    found.assets.map((asset) => asset.id).sort(),
    ["100064912345678", "AcmeSupplies"],
  );
  assert.equal(found.warning, null);
  assert.ok(found.assets.every((asset) => asset.kind === "page"));
});

test("facebook: a screen with no Pages on it offers none", async () => {
  const found = await browserIdentity.discoverAssets(
    fakePagesScreen([
      ["https://business.facebook.com/latest/home", "Meta Business Suite"],
      ["https://www.facebook.com/business/help", "Help"],
      ["/settings", "Settings"],
    ]),
    "facebook",
    { jar: [], identity: { remoteId: "9" } },
  );

  // Nothing, and a sentence saying what will be published through instead —
  // which is what makes the caller save the profile as the target. Saving one
  // of the links above was what made every post to the account fail.
  assert.deepEqual(found.assets, []);
  assert.match(found.warning, /signed-in profile/i);
});

test("facebook: an asset that is not a Page is refused before a browser opens", () => {
  assert.equal(browserIdentity.isFacebookPageId("latest"), false);
  assert.equal(browserIdentity.isFacebookPageId("business"), false);
  assert.equal(browserIdentity.isFacebookPageId("profile.php"), false);
  assert.equal(browserIdentity.isFacebookPageId("AcmeSupplies"), true);
  assert.equal(browserIdentity.isFacebookPageId("100064912345678"), true);
  assert.equal(browserIdentity.isFacebookPageId("self:9"), true);

  // An account saved before the scrape was fixed still carries the bad id.
  // It fails with what to do about it, rather than on a composer that was
  // never going to open — and it is not published to the profile instead,
  // because that is a different audience than the account says.
  assert.throws(
    () =>
      browserPublisher.facebookComposerFor({
        assetId: "latest",
        assetName: "Meta Business Suite",
        assets: [{ id: "latest", name: "Meta Business Suite" }],
      }),
    (error) => {
      assert.equal(error.code, "fb_asset_not_a_page");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /Meta Business Suite/);
      assert.match(error.message, /publishing targets/i);
      return true;
    },
  );
});

test("instagram: the caption is typed last, because that is the only place it exists", async () => {
  const page = fakePage(instagramWizardScript());

  const result = await browserPublisher.publishInstagram({
    page,
    account: { assetId: "self:9", handle: "acme.supplies", assets: [] },
    content: browserContent({
      format: "singleImage",
      renderedCaption: "A caption",
      media: [{ id: "m1", type: "image" }],
      images: [{ id: "m1", type: "image" }],
    }),
    files: ["C:/staged/m1__instagram.jpg"],
  });

  const steps = page.log.map((row) => row[0]);
  const uploaded = steps.indexOf("upload");
  const typed = steps.indexOf("type");

  // The opposite order to Facebook's, and not a preference: Instagram's
  // caption box does not exist until the files are in and the wizard walked.
  assert.ok(uploaded >= 0 && typed > uploaded, "the caption must be typed last");

  assert.deepEqual(
    page.log.find((row) => row[0] === "upload"),
    ["upload", "C:/staged/m1__instagram.jpg"],
  );

  // Create → picker → upload → Next, Next → caption → Share.
  assert.deepEqual(page.clicks(), [
    IG_CREATE,
    IG_NEXT,
    IG_NEXT,
    IG_CAPTION,
    IG_SHARE,
  ]);

  assert.equal(result.externalPostId, null);
  assert.match(result.notes.join(" "), /@acme\.supplies/);
  assert.match(result.notes.join(" "), /does not report the new post's address/);
});

test("instagram: the wizard is walked by its own screens, not a fixed count", async () => {
  // Instagram has shipped this with two screens between the files and the
  // caption, and with three. Pressing Next while there is a Next to press
  // works for both; counting clicks works for one of them.
  for (const screens of [1, 2, 3]) {
    const page = fakePage(instagramWizardScript({ screens }));

    // eslint-disable-next-line no-await-in-loop
    await browserPublisher.publishInstagram({
      page,
      account: { assetId: "self:9", assets: [] },
      content: browserContent({
        format: "singleImage",
        renderedCaption: "x",
        media: [{ id: "m1", type: "image" }],
        images: [{ id: "m1", type: "image" }],
      }),
      files: ["C:/staged/m1__instagram.jpg"],
    });

    assert.equal(
      page.clicks().filter((selector) => selector === IG_NEXT).length,
      screens,
      `${screens} screens`,
    );
    assert.ok(page.clicks().includes(IG_SHARE), `${screens} screens: shared`);
  }

  // A rollout that puts Post/Reel/Live in a menu first is one extra click,
  // and the flow only makes it when the picker did not open by itself.
  const menu = fakePage(instagramWizardScript({ menu: true }));
  await browserPublisher.publishInstagram({
    page: menu,
    account: { assetId: "self:9", assets: [] },
    content: browserContent({
      format: "singleImage",
      renderedCaption: "x",
      media: [{ id: "m1", type: "image" }],
      images: [{ id: "m1", type: "image" }],
    }),
    files: ["C:/staged/m1__instagram.jpg"],
  });
  assert.deepEqual(menu.clicks().slice(0, 2), [IG_CREATE, IG_MENU_POST]);
  assert.ok(menu.clicks().includes(IG_SHARE));
});

test("instagram: nothing is shared until the upload is on the crop screen", async () => {
  const page = fakePage(instagramWizardScript({ attaches: false }));

  await assert.rejects(
    () =>
      browserPublisher.publishInstagram({
        page,
        account: { assetId: "self:9", assets: [] },
        content: browserContent({
          format: "singleImage",
          media: [{ id: "m1", type: "image" }],
          images: [{ id: "m1", type: "image" }],
        }),
        files: ["C:/staged/m1__instagram.jpg"],
      }),
    (error) => {
      assert.equal(error.code, "ig_media_not_attached");
      assert.match(error.message, /nothing was published/i);
      return true;
    },
  );

  assert.ok(!page.clicks().includes(IG_SHARE), "the post must not be shared");

  // And a post whose files could not be staged never opens the wizard at all:
  // Instagram's first screen is a file picker, so there is nothing to begin.
  await assert.rejects(
    () =>
      browserPublisher.publishInstagram({
        page: fakePage(instagramWizardScript()),
        account: { assetId: "self:9", assets: [] },
        content: browserContent({ format: "singleImage" }),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "ig_no_media");
      assert.equal(error.isRetryable, false);
      return true;
    },
  );
});

test("instagram: a share with no confirmation is read two different ways", async () => {
  // Instagram's own error on screen: the share was refused, so a retry is
  // safe. Silence: nobody can say whether it went, so it is not retried.
  const refused = fakePage({
    ...instagramWizardScript({ shares: false }),
    present: [IG_CREATE, IG.error[0]],
  });

  const content = () =>
    browserContent({
      format: "singleImage",
      renderedCaption: "x",
      media: [{ id: "m1", type: "image" }],
      images: [{ id: "m1", type: "image" }],
    });

  await assert.rejects(
    () =>
      browserPublisher.publishInstagram({
        page: refused,
        account: { assetId: "self:9", assets: [] },
        content: content(),
        files: ["C:/staged/m1__instagram.jpg"],
      }),
    (error) => {
      assert.equal(error.code, "ig_share_refused");
      assert.equal(error.isRetryable, true);
      assert.match(error.message, /Nothing was published/i);
      return true;
    },
  );

  const unclear = fakePage(instagramWizardScript({ shares: false }));

  await assert.rejects(
    () =>
      browserPublisher.publishInstagram({
        page: unclear,
        account: { assetId: "self:9", assets: [] },
        content: content(),
        files: ["C:/staged/m1__instagram.jpg"],
      }),
    (error) => {
      assert.equal(error.code, "ig_share_not_confirmed");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /not certain/i);
      assert.match(error.message, /Check the account/i);
      return true;
    },
  );
});

test("instagram: what the web cannot carry is said in the notes", async () => {
  const page = fakePage(instagramWizardScript());

  const result = await browserPublisher.publishInstagram({
    page,
    account: { assetId: "self:9", displayName: "Acme Supplies", assets: [] },
    content: browserContent({
      format: "video",
      renderedCaption: "watch this",
      link: "https://example.com/x",
      firstComment: "#more",
      media: [{ id: "v1", type: "video" }],
      videos: [{ id: "v1", type: "video" }],
    }),
    files: ["C:/staged/v1__instagram.mp4"],
  });

  const notes = result.notes.join(" ");

  // The caption is what the API path would have sent, with no URL glued on:
  // a link in an Instagram caption is not a link, so it is left out and the
  // omission is reported rather than silently dropped.
  assert.deepEqual(
    page.log.filter((row) => row[0] === "type").map((row) => row[1]),
    ["watch this"],
  );
  assert.match(notes, /link in an Instagram caption is plain text/i);

  // A video shared from the web becomes a Reel. The user did not ask for a
  // Reel, so they are told they got one.
  assert.match(notes, /as a Reel/);

  // And the first comment is the API path's feature, not this one's.
  assert.match(notes, /first comment was not posted/i);

  // Posting as the account that is signed in, named from what was saved.
  assert.match(notes, /Acme Supplies/);
});

test("x: the post's own address is read back from its confirmation", async () => {
  const page = fakePage(xComposerScript());

  const result = await browserPublisher.publishX({
    page,
    account: { assetId: "self:3", handle: "@acme.supplies", assets: [] },
    content: browserContent({
      format: "singleImage",
      renderedCaption: "A post",
      link: "https://example.com/x",
      media: [{ id: "m1", type: "image" }],
      images: [{ id: "m1", type: "image" }],
    }),
    files: ["C:/staged/m1__x.jpg"],
  });

  const steps = page.log.map((row) => row[0]);
  assert.ok(steps.indexOf("type") >= 0, "the text must be typed");
  assert.ok(
    steps.indexOf("upload") > steps.indexOf("type"),
    "x is Facebook's shape: text first, then the files",
  );

  // The link goes in the text, which is where X builds its card from.
  assert.match(
    page.log.filter((row) => row[0] === "type").map((row) => row[1]).join("\n"),
    /example\.com/,
  );

  // X is the one network here whose confirmation says where the post went, so
  // it is the one that reports an id and a URL instead of a note explaining
  // their absence.
  assert.equal(result.externalUrl, X_PERMALINK);
  assert.equal(result.externalPostId, "1829900001");
  assert.deepEqual(page.clicks().slice(-2), [X_SUBMIT, X_TOAST_LINK]);
  assert.match(result.notes.join(" "), /@acme\.supplies/);
  assert.ok(
    !result.notes.join(" ").includes("no address"),
    "nothing should apologise for a link that was read",
  );
});

test("x: a confirmation with no link is a note, not a failure", async () => {
  // The toast is short-lived and its contents vary; by the time it is read
  // the post is already out, so nothing here may fail the target.
  const page = fakePage(xComposerScript({ link: false }));

  const result = await browserPublisher.publishX({
    page,
    account: { assetId: "self:3", displayName: "Acme", assets: [] },
    content: browserContent({ renderedCaption: "text only", firstComment: "more" }),
    files: [],
  });

  assert.equal(result.externalPostId, null);
  assert.equal(result.externalUrl, null);
  assert.match(result.notes.join(" "), /did not include a link/i);

  // A reply is not a post: the first comment is the API path's feature.
  assert.match(result.notes.join(" "), /not a reply to it/i);

  // And a toast that was missed entirely still leaves the cleared composer,
  // which X does not clear when a post fails.
  const quiet = fakePage(xComposerScript({ toast: false }));
  const second = await browserPublisher.publishX({
    page: quiet,
    account: { assetId: "self:3", assets: [] },
    content: browserContent({ renderedCaption: "text only" }),
    files: [],
  });
  assert.match(second.notes.join(" "), /composer was cleared/i);
});

test("x: nothing is posted while the upload is still running", async () => {
  // X accepts the files, shows a progress bar, and silently ignores a Post
  // pressed before it finishes — which would look exactly like a post that
  // vanished.
  const stalled = fakePage(xComposerScript({ stalls: true }));

  await assert.rejects(
    () =>
      browserPublisher.publishX({
        page: stalled,
        account: { assetId: "self:3", assets: [] },
        content: browserContent({
          format: "video",
          media: [{ id: "v1", type: "video" }],
          videos: [{ id: "v1", type: "video" }],
        }),
        files: ["C:/staged/v1__x.mp4"],
      }),
    (error) => {
      assert.equal(error.code, "x_upload_unfinished");
      assert.match(error.message, /nothing was published/i);
      return true;
    },
  );
  assert.ok(!stalled.clicks().includes(X_SUBMIT), "Post must not be pressed");

  // And an upload X never showed at all is the same refusal as Facebook's.
  const empty = fakePage(xComposerScript({ attaches: false }));
  await assert.rejects(
    () =>
      browserPublisher.publishX({
        page: empty,
        account: { assetId: "self:3", assets: [] },
        content: browserContent({
          format: "singleImage",
          media: [{ id: "m1", type: "image" }],
          images: [{ id: "m1", type: "image" }],
        }),
        files: ["C:/staged/m1__x.jpg"],
      }),
    (error) => {
      assert.equal(error.code, "x_media_not_attached");
      return true;
    },
  );
  assert.ok(!empty.clicks().includes(X_SUBMIT), "Post must not be pressed");
});

test("x: a refused post and an uncertain one are told apart", async () => {
  const refused = fakePage({
    ...xComposerScript({ sends: false }),
    present: [X_BOX, X_FILE, X_SUBMIT, X_ERROR],
  });

  await assert.rejects(
    () =>
      browserPublisher.publishX({
        page: refused,
        account: { assetId: "self:3", assets: [] },
        content: browserContent({ renderedCaption: "text only" }),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "x_post_refused");
      assert.equal(error.isRetryable, true);
      assert.match(error.message, /Nothing was published/i);
      return true;
    },
  );

  // Composer still full, no error: the post may or may not have gone, so it
  // is not retried. Same rule as Facebook's and Instagram's, because the
  // cost of being wrong is the same duplicate.
  const unclear = fakePage(xComposerScript({ sends: false }));

  await assert.rejects(
    () =>
      browserPublisher.publishX({
        page: unclear,
        account: { assetId: "self:3", assets: [] },
        content: browserContent({ renderedCaption: "text only" }),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "x_post_not_confirmed");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /not certain/i);
      assert.match(error.message, /Check the account/i);
      return true;
    },
  );
});

test("linkedin: the image editor is passed through on the way to the post", async () => {
  const page = fakePage(linkedinComposerScript());

  const result = await browserPublisher.publishLinkedin({
    page,
    account: { assetId: "self:4", assets: [] },
    content: linkedinImagePost(),
    files: ["C:/staged/m1__linkedin.jpg"],
  });

  const steps = page.log.map((row) => row[0]);
  assert.ok(
    steps.indexOf("upload") > steps.indexOf("type"),
    "linkedin is Facebook's order: text first, then the files",
  );

  // Start a post → Add media → the editor's Next → Post → the toast's link.
  assert.deepEqual(page.clicks(), [
    LI_START,
    LI_BOX,
    LI_ADD,
    LI_NEXT,
    LI_SUBMIT,
    LI_TOAST_LINK,
  ]);

  // The link belongs in the text, where LinkedIn builds its preview card.
  assert.match(
    page.log.filter((row) => row[0] === "type").map((row) => row[1]).join("\n"),
    /example[.]com/,
  );

  // LinkedIn reports the same address its API publisher does, read from the
  // page instead of a response body.
  assert.equal(result.externalUrl, LI_PERMALINK);
  assert.equal(result.externalPostId, "urn:li:activity:7212345678901234567");
  assert.match(result.notes.join(" "), /as yourself/);

  // A rollout with no image editor is the same post with one click fewer.
  const direct = fakePage(linkedinComposerScript({ editor: false }));
  const second = await browserPublisher.publishLinkedin({
    page: direct,
    account: { assetId: "self:4", assets: [] },
    content: linkedinImagePost(),
    files: ["C:/staged/m1__linkedin.jpg"],
  });
  assert.ok(!direct.clicks().includes(LI_NEXT), "there was no editor to pass");
  assert.equal(second.externalUrl, LI_PERMALINK);
});

test("linkedin: nothing is published until the attachment is in the composer", async () => {
  const page = fakePage(linkedinComposerScript({ attaches: false }));

  await assert.rejects(
    () =>
      browserPublisher.publishLinkedin({
        page,
        account: { assetId: "self:4", assets: [] },
        content: linkedinImagePost(),
        files: ["C:/staged/m1__linkedin.jpg"],
      }),
    (error) => {
      assert.equal(error.code, "li_media_not_attached");
      assert.match(error.message, /nothing was published/i);
      return true;
    },
  );

  assert.ok(!page.clicks().includes(LI_SUBMIT), "the post must not be sent");
});

test("linkedin: a Page goes through its admin view, and says so when it cannot", async () => {
  const account = {
    assetId: "urn:li:organization:9876",
    assets: [{ id: "urn:li:organization:9876", name: "Acme Supplies" }],
  };

  const where = browserPublisher.linkedinComposerFor(account);
  assert.equal(where.asPage, true);
  assert.match(where.url, /linkedin[.]com[/]company[/]9876[/]admin/);
  assert.match(where.as, /Acme Supplies/);

  // Publishing as the member is the feed, and that is the default.
  assert.equal(browserPublisher.linkedinComposerFor({}).asPage, false);
  assert.match(
    browserPublisher.linkedinComposerFor({ assetId: "self:4" }).url,
    /linkedin[.]com[/]feed/,
  );

  // The admin view cannot be exercised without a Page, so a composer that is
  // not there says what does work instead of being retried into it.
  await assert.rejects(
    () =>
      browserPublisher.publishLinkedin({
        page: fakePage({ present: [] }),
        account,
        content: browserContent({ renderedCaption: "hello" }),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "li_page_composer_missing");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /as yourself|app permission/i);
      return true;
    },
  );
});

test("linkedin: a refused post and an uncertain one are told apart", async () => {
  const refused = fakePage(linkedinComposerScript({ publishes: false }));
  refused.present.add(LI_ERROR);

  await assert.rejects(
    () =>
      browserPublisher.publishLinkedin({
        page: refused,
        account: { assetId: "self:4", assets: [] },
        content: browserContent({ renderedCaption: "text only" }),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "li_post_refused");
      assert.equal(error.isRetryable, true);
      assert.match(error.message, /Nothing was published/i);
      return true;
    },
  );

  const unclear = fakePage(linkedinComposerScript({ publishes: false }));

  await assert.rejects(
    () =>
      browserPublisher.publishLinkedin({
        page: unclear,
        account: { assetId: "self:4", assets: [] },
        content: browserContent({ renderedCaption: "text only" }),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "li_post_not_confirmed");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /not certain/i);
      assert.match(error.message, /Check the account/i);
      return true;
    },
  );

  // A toast that was missed still leaves a closed composer, which LinkedIn
  // does not do while a post is unsent.
  const quiet = fakePage(linkedinComposerScript({ toast: false }));
  const result = await browserPublisher.publishLinkedin({
    page: quiet,
    account: { assetId: "self:4", assets: [] },
    content: browserContent({ renderedCaption: "text only", firstComment: "more" }),
    files: [],
  });
  assert.equal(result.externalUrl, null);
  assert.match(result.notes.join(" "), /composer closed/i);
  assert.match(result.notes.join(" "), /not a comment on it/i);
});

const tiktokVideoPost = (overrides = {}) =>
  browserContent({
    format: "video",
    renderedCaption: "A caption",
    media: [{ id: "v1", type: "video" }],
    videos: [{ id: "v1", type: "video" }],
    ...overrides,
  });

test("tiktok: the video comes first and the caption is replaced, not added to", async () => {
  const page = fakePage(tiktokUploadScript());

  const result = await browserPublisher.publishTiktok({
    page,
    account: { assetId: "self:5", handle: "acme", assets: [] },
    content: tiktokVideoPost({ link: "https://example.com/x" }),
    files: ["C:/staged/v1__tiktok.mp4"],
  });

  const steps = page.log.map((row) => row[0]);
  // Upside down compared with Facebook: there is no caption box until the
  // video is on its way, so the upload has to come first.
  assert.ok(
    steps.indexOf("type") > steps.indexOf("upload"),
    "the video must be uploaded before the caption is written",
  );

  // TikTok pre-fills the caption with the file's name, so the box is cleared
  // before anything is typed — otherwise the post reads "v1__tiktokA caption".
  const typedAt = page.log.findIndex((row) => row[0] === "type");
  assert.deepEqual(page.log.slice(typedAt - 4, typedAt), [
    ["down", "Control"],
    ["press", "a"],
    ["up", "Control"],
    ["press", "Backspace"],
  ]);
  assert.deepEqual(
    page.log.filter((row) => row[0] === "type").map((row) => row[1]),
    ["A caption"],
  );

  assert.ok(page.clicks().includes(TT_SUBMIT), "the video must be submitted");

  const notes = result.notes.join(" ");
  assert.equal(result.externalPostId, null);
  assert.equal(result.externalUrl, null);
  // Submitted, not published: TikTok processes afterwards, and the note is
  // the same sentence the API publisher uses.
  assert.match(notes, /Submitted to TikTok as @?acme/);
  assert.match(notes, /finishes processing after the upload/i);
  // A URL in a TikTok caption is not a link, so it is left out and said so.
  assert.match(notes, /plain text rather than a link/i);
});

test("tiktok: nothing is submitted while the video is still uploading", async () => {
  const stalled = fakePage(tiktokUploadScript({ stalls: true }));

  await assert.rejects(
    () =>
      browserPublisher.publishTiktok({
        page: stalled,
        account: { assetId: "self:5", assets: [] },
        content: tiktokVideoPost(),
        files: ["C:/staged/v1__tiktok.mp4"],
      }),
    (error) => {
      assert.equal(error.code, "tt_upload_unfinished");
      assert.match(error.message, /nothing was published/i);
      return true;
    },
  );
  assert.ok(!stalled.clicks().includes(TT_SUBMIT), "Post must not be pressed");

  // A video TikTok never showed back is not submitted either: the whole post
  // is the video, so there is nothing left to publish without it.
  const empty = fakePage(tiktokUploadScript({ attaches: false }));
  await assert.rejects(
    () =>
      browserPublisher.publishTiktok({
        page: empty,
        account: { assetId: "self:5", assets: [] },
        content: tiktokVideoPost(),
        files: ["C:/staged/v1__tiktok.mp4"],
      }),
    (error) => {
      assert.equal(error.code, "tt_video_not_attached");
      return true;
    },
  );

  // And a post whose video could not be staged never opens the page at all.
  await assert.rejects(
    () =>
      browserPublisher.publishTiktok({
        page: fakePage(tiktokUploadScript()),
        account: { assetId: "self:5", assets: [] },
        content: tiktokVideoPost(),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "tt_no_video");
      assert.equal(error.isRetryable, false);
      return true;
    },
  );

  // A session TikTok redirected somewhere else lands on a page with no
  // uploader on it, and the failure names the step rather than the selector.
  await assert.rejects(
    () =>
      browserPublisher.publishTiktok({
        page: fakePage({ present: [] }),
        account: { assetId: "self:5", assets: [] },
        content: tiktokVideoPost(),
        files: ["C:/staged/v1__tiktok.mp4"],
      }),
    (error) => {
      assert.match(error.message, /TikTok's upload page/);
      assert.equal(error.code, "browser_selector_missing");
      return true;
    },
  );
});

test("tiktok: a refused upload and an unconfirmed one are told apart", async () => {
  const refused = fakePage(tiktokUploadScript({ posts: false }));
  refused.present.add(TT_ERROR);

  await assert.rejects(
    () =>
      browserPublisher.publishTiktok({
        page: refused,
        account: { assetId: "self:5", assets: [] },
        content: tiktokVideoPost(),
        files: ["C:/staged/v1__tiktok.mp4"],
      }),
    (error) => {
      assert.equal(error.code, "tt_post_refused");
      assert.equal(error.isRetryable, true);
      assert.match(error.message, /Nothing was published/i);
      return true;
    },
  );

  const unclear = fakePage(tiktokUploadScript({ posts: false }));
  await assert.rejects(
    () =>
      browserPublisher.publishTiktok({
        page: unclear,
        account: { assetId: "self:5", assets: [] },
        content: tiktokVideoPost(),
        files: ["C:/staged/v1__tiktok.mp4"],
      }),
    (error) => {
      assert.equal(error.code, "tt_post_not_confirmed");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /not certain/i);
      assert.match(error.message, /Check the account/i);
      return true;
    },
  );

  // The confirmation missed, but the form cleared — which TikTok does only
  // after a submitted video.
  const quiet = fakePage(tiktokUploadScript({ confirms: false }));
  const result = await browserPublisher.publishTiktok({
    page: quiet,
    account: { assetId: "self:5", assets: [] },
    content: tiktokVideoPost({ firstComment: "more" }),
    files: ["C:/staged/v1__tiktok.mp4"],
  });
  assert.match(result.notes.join(" "), /upload form was cleared/i);
  assert.match(result.notes.join(" "), /not a comment on it/i);
});

const youtubeVideoPost = (overrides = {}) =>
  browserContent({
    format: "video",
    title: "A title",
    renderedCaption: "A caption",
    media: [{ id: "v1", type: "video" }],
    videos: [{ id: "v1", type: "video" }],
    ...overrides,
  });

test("youtube: the details are filled in while the video uploads", async () => {
  const page = fakePage(youtubeStudioScript());

  const result = await browserPublisher.publishYoutube({
    page,
    account: { assetId: "self:9", handle: "acme", assets: [] },
    post: { name: "ignored while there is a title" },
    content: youtubeVideoPost({ link: "https://example.com/x" }),
    files: ["C:/staged/v1__youtube.mp4"],
  });

  const steps = page.log.map((row) => row[0]);
  assert.ok(
    steps.indexOf("type") > steps.indexOf("upload"),
    "Studio shows no details step until the upload has started",
  );

  // Studio pre-fills the title with the file's name, so the box is cleared
  // before anything is typed — the same reason TikTok's caption is.
  const typedAt = page.log.findIndex((row) => row[0] === "type");
  assert.deepEqual(page.log.slice(typedAt - 4, typedAt), [
    ["down", "Control"],
    ["press", "a"],
    ["up", "Control"],
    ["press", "Backspace"],
  ]);

  const typed = page.log.filter((row) => row[0] === "type").map((row) => row[1]);
  // The title first, then the description — and the link belongs in the
  // description, which is where YouTube makes it clickable.
  assert.equal(typed[0], "A title");
  assert.match(typed.join("\n"), /A caption/);
  assert.match(typed.join("\n"), /example\.com/);

  // The audience question has no default and Studio will not publish past it.
  assert.ok(
    page.clicks().includes(YT_KIDS),
    "the made-for-kids question must be answered",
  );
  assert.ok(page.clicks().includes(YT_PUBLIC), "a visibility must be chosen");
  assert.ok(page.clicks().includes(YT_SUBMIT), "the video must be published");

  // Studio's confirmation shows the address instead of going to it, so this
  // is the one flow that reads a link rather than following it — and the one
  // that returns the id its API counterpart would have returned.
  assert.equal(result.externalPostId, YT_VIDEO_ID);
  assert.equal(result.externalUrl, `https://youtu.be/${YT_VIDEO_ID}`);
  assert.ok(
    !page.clicks().includes(YT_LINK),
    "the link is read, not clicked: clicking it would open the video",
  );

  const notes = result.notes.join(" ");
  assert.match(notes, /Published to YouTube as @?acme/);
  assert.match(notes, /public/);
  // A declaration made on the user's behalf is on the record.
  assert.match(notes, /not made for kids/i);
  assert.ok(!notes.includes("no link to it here"));

  // A Short walks one step fewer, and the flow recognises the last step
  // rather than counting to it.
  const short = fakePage(youtubeStudioScript({ steps: 1 }));
  const second = await browserPublisher.publishYoutube({
    page: short,
    account: { assetId: "self:9", assets: [] },
    post: { name: "Untitled" },
    content: youtubeVideoPost({ format: "shortVideo", cover: { id: "c1" } }),
    files: ["C:/staged/v1__youtube.mp4"],
  });
  assert.equal(second.externalPostId, YT_VIDEO_ID);
  assert.match(second.notes.join(" "), /no separate upload for Shorts/i);
  // The thumbnail is the API path's feature, and the difference is said.
  assert.match(second.notes.join(" "), /custom thumbnail was not set/i);
});

test("youtube: nothing is published before the upload and the dialog finish", async () => {
  const stalled = fakePage(youtubeStudioScript({ stalls: true }));

  await assert.rejects(
    () =>
      browserPublisher.publishYoutube({
        page: stalled,
        account: { assetId: "self:9", assets: [] },
        post: {},
        content: youtubeVideoPost(),
        files: ["C:/staged/v1__youtube.mp4"],
      }),
    (error) => {
      assert.equal(error.code, "yt_upload_unfinished");
      assert.match(error.message, /nothing was published/i);
      return true;
    },
  );
  assert.ok(
    !stalled.clicks().includes(YT_SUBMIT),
    "Publish must not be pressed with the video half uploaded",
  );

  // A stepper that never reaches the visibility choice is not published from
  // the middle: the failure names the step it could not reach.
  const stuck = fakePage(youtubeStudioScript({ reachesEnd: false }));
  await assert.rejects(
    () =>
      browserPublisher.publishYoutube({
        page: stuck,
        account: { assetId: "self:9", assets: [] },
        post: {},
        content: youtubeVideoPost(),
        files: ["C:/staged/v1__youtube.mp4"],
      }),
    (error) => {
      assert.match(error.message, /Studio's visibility step/);
      assert.equal(error.code, "browser_selector_missing");
      return true;
    },
  );

  // A post whose video could not be staged never opens Studio at all.
  await assert.rejects(
    () =>
      browserPublisher.publishYoutube({
        page: fakePage(youtubeStudioScript()),
        account: { assetId: "self:9", assets: [] },
        post: {},
        content: youtubeVideoPost(),
        files: [],
      }),
    (error) => {
      assert.equal(error.code, "yt_no_video");
      assert.equal(error.isRetryable, false);
      return true;
    },
  );

  // And a session YouTube sent to the dashboard instead gets there through
  // Create → Upload videos, which is a rollout and not a failure.
  const viaDashboard = fakePage(youtubeStudioScript({ dashboard: true }));
  const result = await browserPublisher.publishYoutube({
    page: viaDashboard,
    account: { assetId: "self:9", assets: [] },
    post: { name: "From the dashboard" },
    content: youtubeVideoPost({ title: "" }),
    files: ["C:/staged/v1__youtube.mp4"],
  });
  assert.deepEqual(viaDashboard.clicks().slice(0, 2), [YT_CREATE, YT_CREATE_UPLOAD]);
  assert.equal(result.externalPostId, YT_VIDEO_ID);
  // No title on the post: the video is titled the way the API path titles it.
  assert.equal(
    viaDashboard.log.filter((row) => row[0] === "type")[0][1],
    "From the dashboard",
  );
});

test("youtube: a refused upload and an unconfirmed one are told apart", async () => {
  const refused = fakePage(youtubeStudioScript({ publishes: false }));
  refused.present.add(YT_ERROR);

  await assert.rejects(
    () =>
      browserPublisher.publishYoutube({
        page: refused,
        account: { assetId: "self:9", assets: [] },
        post: {},
        content: youtubeVideoPost(),
        files: ["C:/staged/v1__youtube.mp4"],
      }),
    (error) => {
      assert.equal(error.code, "yt_publish_refused");
      assert.equal(error.isRetryable, true);
      assert.match(error.message, /Nothing was published/i);
      return true;
    },
  );

  const unclear = fakePage(youtubeStudioScript({ publishes: false }));
  await assert.rejects(
    () =>
      browserPublisher.publishYoutube({
        page: unclear,
        account: { assetId: "self:9", assets: [] },
        post: {},
        content: youtubeVideoPost(),
        files: ["C:/staged/v1__youtube.mp4"],
      }),
    (error) => {
      // Not retryable: a video that may be on the channel is not uploaded a
      // second time to find out.
      assert.equal(error.code, "yt_publish_not_confirmed");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /Check the channel/i);
      return true;
    },
  );

  // The panel missed entirely, but the dialog gone — which Studio does not do
  // while a video is unpublished.
  const quiet = fakePage(youtubeStudioScript({ confirms: false }));
  const result = await browserPublisher.publishYoutube({
    page: quiet,
    account: { assetId: "self:9", displayName: "Acme TV", assets: [] },
    post: {},
    content: youtubeVideoPost({ firstComment: "more" }),
    files: ["C:/staged/v1__youtube.mp4"],
  });
  assert.equal(result.externalPostId, null);
  assert.equal(result.externalUrl, null);
  assert.match(result.notes.join(" "), /Acme TV/);
  assert.match(result.notes.join(" "), /upload dialog closed/i);
  assert.match(result.notes.join(" "), /no link to it here/i);
  assert.match(result.notes.join(" "), /not a comment on it/i);

  // A confirmation with no link in it is a note, not a failure: by then the
  // video is on the channel.
  const noLink = fakePage(youtubeStudioScript({ link: false }));
  const second = await browserPublisher.publishYoutube({
    page: noLink,
    account: { assetId: "self:9", assets: [] },
    post: {},
    content: youtubeVideoPost(),
    files: ["C:/staged/v1__youtube.mp4"],
  });
  assert.equal(second.externalPostId, null);
  assert.match(second.notes.join(" "), /did not show the video's address/i);
});

test("publish refuses a format the website cannot take before opening a browser", async () => {
  // The order matters: staging media and launching Chrome for a Reel that was
  // never going to be accepted costs a minute and a gigabyte of profile.
  await assert.rejects(
    () =>
      browserPublisher.publish({
        account: { platform: "facebook", userId: "u1", assetId: "self:1" },
        post: {
          userId: "u1",
          postId: "p1",
          caption: "x",
          hashtags: [],
          media: [{ id: "m1", type: "video", role: "attachment", order: 0 }],
        },
        target: { platform: "facebook", format: "reel" },
        userId: "u1",
      }),
    (error) => {
      assert.equal(error.code, "browser_format_unsupported");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /phone app/i);
      return true;
    },
  );

  // YouTube is the one of the six whose website takes exactly what its API
  // takes, so it has no refusal of its own — and a picture sent to it is
  // caught one gate earlier, by the content check both paths share. Which is
  // the order that matters: the cheapest refusal first.
  await assert.rejects(
    () =>
      browserPublisher.publish({
        account: { platform: "youtube", userId: "u1" },
        post: {
          userId: "u1",
          postId: "p1",
          caption: "x",
          hashtags: [],
          media: [{ id: "m1", type: "image", role: "attachment", order: 0 }],
        },
        target: { platform: "youtube", format: "singleImage" },
        userId: "u1",
      }),
    (error) => {
      assert.equal(error.code, "content_rejected");
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /does not support singleImage/i);
      assert.match(error.message, /this post has none/i);
      return true;
    },
  );
});

test("a browser upload is staged as a file and cleaned up afterwards", async () => {
  // A file input takes a path and nothing else, which is the one thing the
  // API publishers never need — they are handed a buffer.
  const absolute = await storage.stageForUpload({
    userId: "user-staging-test",
    postId: "post-staging-test",
    mediaId: "m1",
    platform: "facebook",
    buffer: Buffer.from("not really a jpeg"),
    fileName: "holiday.jpg",
    mimeType: "image/jpeg",
  });

  assert.match(absolute, /__browser/);
  assert.match(absolute, /m1__facebook\.jpg$/);
  assert.equal(await storage.exists(absolute), true);

  await storage.discardUploads([absolute]);
  assert.equal(await storage.exists(absolute), false);

  // And the staging folder it made, so a server that browser-publishes for a
  // year is not left with an empty `__browser` directory per post.
  assert.equal(await storage.exists(nodePath.dirname(absolute)), false);

  // Removing a file that is already gone is not a failure: the post may have
  // been deleted while the publish was in flight.
  await storage.discardUploads([absolute]);

  // This test's own directory: nothing of a run should stay in uploads/.
  await storage.discardPost({
    userId: "user-staging-test",
    postId: "post-staging-test",
  });
  await fsp.rm(nodePath.join(storage.rootDir(), "user-staging-test"), {
    recursive: true,
    force: true,
  });

  // Bytes whose own name carried no extension still get one the composer's
  // file input will accept.
  assert.equal(storage.extensionForMimeType("video/mp4"), ".mp4");
  assert.equal(storage.extensionForMimeType("image/png"), ".png");
  assert.equal(storage.extensionForMimeType(null), ".bin");
});
