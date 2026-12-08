/**
 * The server's platform catalogue.
 *
 * One place for everything that differs between networks: the OAuth endpoints
 * and scopes, which environment variables hold the credentials, the API host
 * publishing goes to, whether publishing happens through a Page/channel asset
 * rather than a personal profile, and which metrics the network reports.
 *
 * It mirrors `SocialPlatformRegistry` in the Flutter client
 * (`lib/features/social_media/domain/models/social_platform.dart`) and the two
 * must agree on three things, because the client renders from its copy and the
 * server acts on this one:
 *
 *   * the platform keys (`facebook`, `instagram`, `x`, `tiktok`, `linkedin`,
 *     `youtube`), which are the wire names on every request and event;
 *   * `publishesThroughPage`, which is what makes choosing a Page part of
 *     connecting an account rather than an afterthought;
 *   * the metric names, which are the keys of the `metrics` maps the analytics
 *     endpoints return.
 *
 * Deliberately *not* here: the client id and secret themselves. They are read
 * from the environment at the moment they are used, so nothing in this file is
 * a secret and nothing ships one. A platform whose credentials are missing is
 * `configured: false`, and the account endpoints say so plainly instead of
 * starting a consent flow that cannot finish.
 */

/** Metric names, identical to `PostMetric` in the Flutter client. */
const METRICS = Object.freeze({
  reach: "reach",
  impressions: "impressions",
  engagement: "engagement",
  likes: "likes",
  comments: "comments",
  shares: "shares",
  saves: "saves",
  clicks: "clicks",
  videoViews: "videoViews",
  watchTime: "watchTime",
  engagementRate: "engagementRate",
});

/** Post shapes, identical to `PostFormat` in the Flutter client. */
const FORMATS = Object.freeze({
  text: "text",
  singleImage: "singleImage",
  multiImage: "multiImage",
  video: "video",
  reel: "reel",
  story: "story",
  shortVideo: "shortVideo",
  link: "link",
});

/** The Graph API version every Meta call uses. One place to bump it. */
const GRAPH_VERSION = process.env.META_GRAPH_VERSION || "v21.0";

const firstEnv = (...names) => {
  for (const name of names) {
    const value = String(process.env[name] || "").trim();
    if (value) return value;
  }
  return "";
};

const DEFINITIONS = Object.freeze({
  facebook: {
    platform: "facebook",
    label: "Facebook",
    /**
     * A Facebook post is published to a Page, with the Page's own access
     * token — which is why consent returns a list of Pages and an account is
     * not publishable until one is chosen.
     */
    publishesThroughPage: true,
    assetKind: "page",
    captionMaxLength: 63206,
    supportsScheduling: true,
    supportedFormats: [
      FORMATS.text,
      FORMATS.link,
      FORMATS.singleImage,
      FORMATS.multiImage,
      FORMATS.video,
      FORMATS.reel,
      FORMATS.story,
    ],
    requiredScopes: [
      "pages_manage_posts",
      "pages_read_engagement",
      "pages_show_list",
    ],
    optionalScopes: ["read_insights", "business_management"],
    availableMetrics: [
      METRICS.reach,
      METRICS.impressions,
      METRICS.engagement,
      METRICS.likes,
      METRICS.comments,
      METRICS.shares,
      METRICS.clicks,
      METRICS.videoViews,
      METRICS.engagementRate,
    ],
    oauth: {
      authorizeUrl: `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`,
      tokenUrl: `https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`,
      scopeSeparator: ",",
      usesPkce: false,
      sendsSecretInBody: true,
      clientIdEnv: ["FACEBOOK_APP_ID", "META_APP_ID"],
      clientSecretEnv: ["FACEBOOK_APP_SECRET", "META_APP_SECRET"],
      extraAuthParams: {},
    },
    apiBase: `https://graph.facebook.com/${GRAPH_VERSION}`,
  },

  instagram: {
    platform: "instagram",
    label: "Instagram",
    /**
     * Instagram publishing goes through an Instagram *Business* account that
     * is linked to a Facebook Page, so the asset list is the set of linked
     * professional accounts. A personal account appears and is marked
     * ineligible rather than hidden — "why is my account not here" is a worse
     * question than "why can I not select it".
     */
    publishesThroughPage: true,
    assetKind: "business_account",
    captionMaxLength: 2200,
    supportsScheduling: true,
    supportedFormats: [
      FORMATS.singleImage,
      FORMATS.multiImage,
      FORMATS.video,
      FORMATS.reel,
      FORMATS.story,
    ],
    requiredScopes: [
      "instagram_basic",
      "instagram_content_publish",
      "pages_show_list",
    ],
    optionalScopes: ["instagram_manage_insights", "pages_read_engagement"],
    availableMetrics: [
      METRICS.reach,
      METRICS.impressions,
      METRICS.engagement,
      METRICS.likes,
      METRICS.comments,
      METRICS.saves,
      METRICS.shares,
      METRICS.videoViews,
      METRICS.engagementRate,
    ],
    oauth: {
      authorizeUrl: `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`,
      tokenUrl: `https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`,
      scopeSeparator: ",",
      usesPkce: false,
      sendsSecretInBody: true,
      clientIdEnv: ["INSTAGRAM_APP_ID", "FACEBOOK_APP_ID", "META_APP_ID"],
      clientSecretEnv: [
        "INSTAGRAM_APP_SECRET",
        "FACEBOOK_APP_SECRET",
        "META_APP_SECRET",
      ],
      extraAuthParams: {},
    },
    apiBase: `https://graph.facebook.com/${GRAPH_VERSION}`,
  },

  x: {
    platform: "x",
    label: "X",
    publishesThroughPage: false,
    assetKind: null,
    captionMaxLength: 280,
    supportsScheduling: true,
    supportedFormats: [
      FORMATS.text,
      FORMATS.link,
      FORMATS.singleImage,
      FORMATS.multiImage,
      FORMATS.video,
    ],
    requiredScopes: ["tweet.write", "tweet.read", "users.read"],
    /**
     * `offline_access` is what makes a refresh token come back. Without it the
     * grant lasts two hours, which is useless for a scheduler that publishes
     * tomorrow morning — so it is requested always, not optionally.
     */
    optionalScopes: ["offline.access"],
    availableMetrics: [
      METRICS.impressions,
      METRICS.likes,
      METRICS.comments,
      METRICS.shares,
      METRICS.clicks,
      METRICS.engagement,
      METRICS.engagementRate,
    ],
    oauth: {
      authorizeUrl: "https://twitter.com/i/oauth2/authorize",
      tokenUrl: "https://api.twitter.com/2/oauth2/token",
      scopeSeparator: " ",
      /** X requires PKCE on every confidential and public client alike. */
      usesPkce: true,
      usesBasicAuth: true,
      /** The wire spelling X uses; our catalogue spells it with a dot. */
      scopeAliases: { "offline.access": "offline_access" },
      clientIdEnv: ["X_CLIENT_ID", "TWITTER_CLIENT_ID"],
      clientSecretEnv: ["X_CLIENT_SECRET", "TWITTER_CLIENT_SECRET"],
      extraAuthParams: {},
    },
    apiBase: "https://api.twitter.com/2",
    uploadBase: "https://upload.twitter.com/1.1",
  },

  tiktok: {
    platform: "tiktok",
    label: "TikTok",
    publishesThroughPage: false,
    assetKind: null,
    captionMaxLength: 2200,
    /**
     * TikTok's Content Posting API publishes now; it has no "publish at" of
     * its own. A scheduled TikTok post is therefore held by our scheduler and
     * posted when its time comes, which is the same observable behaviour and
     * the reason scheduling is the server's everywhere.
     */
    supportsScheduling: true,
    supportedFormats: [FORMATS.video, FORMATS.shortVideo, FORMATS.singleImage],
    requiredScopes: ["video.publish", "video.upload", "user.info.basic"],
    optionalScopes: [],
    availableMetrics: [
      METRICS.videoViews,
      METRICS.likes,
      METRICS.comments,
      METRICS.shares,
      METRICS.engagement,
      METRICS.engagementRate,
    ],
    oauth: {
      authorizeUrl: "https://www.tiktok.com/v2/auth/authorize/",
      tokenUrl: "https://open.tiktokapis.com/v2/oauth/token/",
      scopeSeparator: ",",
      usesPkce: true,
      sendsSecretInBody: true,
      /** TikTok calls the client id `client_key` on both endpoints. */
      clientIdParam: "client_key",
      clientIdEnv: ["TIKTOK_CLIENT_KEY", "TIKTOK_CLIENT_ID"],
      clientSecretEnv: ["TIKTOK_CLIENT_SECRET"],
      extraAuthParams: {},
    },
    apiBase: "https://open.tiktokapis.com/v2",
  },

  linkedin: {
    platform: "linkedin",
    label: "LinkedIn",
    /**
     * A LinkedIn account can post as the member or as a company page, and the
     * two are different author URNs. The asset list offers the member plus
     * every organisation they administer, so "post as" is an explicit choice.
     */
    publishesThroughPage: true,
    assetKind: "organization",
    captionMaxLength: 3000,
    supportsScheduling: true,
    supportedFormats: [
      FORMATS.text,
      FORMATS.link,
      FORMATS.singleImage,
      FORMATS.multiImage,
      FORMATS.video,
    ],
    requiredScopes: ["w_member_social"],
    optionalScopes: [
      "r_organization_social",
      "w_organization_social",
      "rw_organization_admin",
      "openid",
      "profile",
    ],
    availableMetrics: [
      METRICS.impressions,
      METRICS.clicks,
      METRICS.likes,
      METRICS.comments,
      METRICS.shares,
      METRICS.engagement,
      METRICS.engagementRate,
    ],
    oauth: {
      authorizeUrl: "https://www.linkedin.com/oauth/v2/authorization",
      tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
      scopeSeparator: " ",
      usesPkce: false,
      sendsSecretInBody: true,
      clientIdEnv: ["LINKEDIN_CLIENT_ID"],
      clientSecretEnv: ["LINKEDIN_CLIENT_SECRET"],
      extraAuthParams: {},
    },
    apiBase: "https://api.linkedin.com",
    /** Every REST call needs a version header; one place to bump it. */
    restVersion: process.env.LINKEDIN_REST_VERSION || "202411",
  },

  youtube: {
    platform: "youtube",
    label: "YouTube",
    publishesThroughPage: true,
    assetKind: "channel",
    captionMaxLength: 5000,
    supportsScheduling: true,
    supportedFormats: [FORMATS.video, FORMATS.shortVideo],
    requiredScopes: ["https://www.googleapis.com/auth/youtube.upload"],
    optionalScopes: [
      "https://www.googleapis.com/auth/youtube.readonly",
      "https://www.googleapis.com/auth/yt-analytics.readonly",
    ],
    availableMetrics: [
      METRICS.videoViews,
      METRICS.watchTime,
      METRICS.likes,
      METRICS.comments,
      METRICS.shares,
      METRICS.engagement,
      METRICS.engagementRate,
    ],
    oauth: {
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scopeSeparator: " ",
      usesPkce: true,
      sendsSecretInBody: true,
      clientIdEnv: ["YOUTUBE_CLIENT_ID", "GOOGLE_CLIENT_ID"],
      clientSecretEnv: ["YOUTUBE_CLIENT_SECRET", "GOOGLE_CLIENT_SECRET"],
      /**
       * `access_type=offline` plus `prompt=consent` is the only combination
       * Google reliably returns a refresh token for. Without one the grant
       * dies in an hour and nothing scheduled ever goes out.
       */
      extraAuthParams: { access_type: "offline", prompt: "consent" },
    },
    apiBase: "https://www.googleapis.com/youtube/v3",
    uploadBase: "https://www.googleapis.com/upload/youtube/v3",
  },
});

/** Every platform key, in the order the UI shows them. */
const PLATFORMS = Object.freeze(Object.keys(DEFINITIONS));

const isPlatform = (value) =>
  typeof value === "string" && Object.hasOwn(DEFINITIONS, value);

/** The definition for `platform`, or null. Never throws: callers decide. */
const definitionOf = (platform) =>
  isPlatform(platform) ? DEFINITIONS[platform] : null;

/**
 * The OAuth client for `platform`, read from the environment now rather than
 * at require time, so an operator can add credentials and restart one process
 * instead of rebuilding anything.
 */
const credentialsOf = (platform) => {
  const definition = definitionOf(platform);
  if (!definition) return { clientId: "", clientSecret: "" };
  return {
    clientId: firstEnv(...definition.oauth.clientIdEnv),
    clientSecret: firstEnv(...definition.oauth.clientSecretEnv),
  };
};

/** Whether this deployment can run a consent flow for `platform` at all. */
const isConfigured = (platform) => {
  const { clientId, clientSecret } = credentialsOf(platform);
  return Boolean(clientId && clientSecret);
};

/**
 * Every scope a consent flow asks for: the ones publishing cannot work
 * without, the optional ones this deployment benefits from, and anything the
 * client asked to add when it is a scope we recognise.
 *
 * Extra scopes are filtered against the catalogue on purpose. A client that
 * can name arbitrary scopes can widen a grant beyond what the feature needs,
 * and the consent screen would show the user permissions nothing here asks
 * for.
 */
const scopesFor = (platform, extraScopes = []) => {
  const definition = definitionOf(platform);
  if (!definition) return [];

  const known = new Set([
    ...definition.requiredScopes,
    ...definition.optionalScopes,
  ]);
  const extra = (Array.isArray(extraScopes) ? extraScopes : []).filter(
    (scope) => known.has(scope),
  );

  return [
    ...new Set([
      ...definition.requiredScopes,
      ...definition.optionalScopes,
      ...extra,
    ]),
  ];
};

/** The wire spelling of a scope, where the network differs from our name. */
const wireScope = (platform, scope) => {
  const aliases = definitionOf(platform)?.oauth?.scopeAliases || {};
  return aliases[scope] || scope;
};

/** Our name for a scope the network returned. */
const catalogueScope = (platform, scope) => {
  const aliases = definitionOf(platform)?.oauth?.scopeAliases || {};
  const entry = Object.entries(aliases).find(([, wire]) => wire === scope);
  return entry ? entry[0] : scope;
};

/**
 * Scopes publishing needs that `granted` does not contain.
 *
 * This is what puts an account into `insufficientPermissions` rather than
 * letting it fail at publish time with the network's own wording, which is
 * usually a numeric code.
 */
const missingScopesFor = (platform, granted = []) => {
  const definition = definitionOf(platform);
  if (!definition) return [];
  const held = new Set(
    (Array.isArray(granted) ? granted : []).map((scope) =>
      catalogueScope(platform, scope),
    ),
  );
  return definition.requiredScopes.filter((scope) => !held.has(scope));
};

/** The public description of a platform, safe to hand to a client. */
const describe = (platform) => {
  const definition = definitionOf(platform);
  if (!definition) return null;
  return {
    platform: definition.platform,
    label: definition.label,
    configured: isConfigured(platform),
    publishesThroughPage: definition.publishesThroughPage,
    assetKind: definition.assetKind,
    captionMaxLength: definition.captionMaxLength,
    supportedFormats: definition.supportedFormats,
    requiredScopes: definition.requiredScopes,
    availableMetrics: definition.availableMetrics,
    supportsAnalytics: definition.availableMetrics.length > 0,
    /** False everywhere: this feature publishes organically, it buys nothing. */
    supportsPaidAds: false,
  };
};

module.exports = {
  METRICS,
  FORMATS,
  PLATFORMS,
  GRAPH_VERSION,
  DEFINITIONS,
  isPlatform,
  definitionOf,
  credentialsOf,
  isConfigured,
  scopesFor,
  wireScope,
  catalogueScope,
  missingScopesFor,
  describe,
};
