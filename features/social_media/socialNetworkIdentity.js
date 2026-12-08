const http = require("./socialHttp");
const platforms = require("./socialMediaPlatforms");

/**
 * Who a fresh grant belongs to, and what it can publish to.
 *
 * Run once at the end of consent and again whenever an account is verified.
 * Two questions, both answered per network:
 *
 *   **identity** — the network's own id for the authorising user, plus a name
 *   and a picture to show. The id is what makes re-consenting update the
 *   existing row instead of creating a second one for the same account.
 *
 *   **assets** — the Pages, organisations, business accounts or channels this
 *   grant may publish through. On four of the six networks publishing happens
 *   through one of these rather than through the profile, which is why
 *   connecting is two steps there: consent, then choose.
 *
 * An asset that cannot be published to is returned and marked ineligible
 * rather than hidden. "Why is my account not in the list" is a worse question
 * than "why can I not select it", and the second one comes with its answer.
 */

const asList = (value) => (Array.isArray(value) ? value : []);

/** Treats a failed discovery as "no assets", with the reason kept. */
const softFail = (failure, what) => ({
  assets: [],
  warning: `${what} could not be read (${failure.message}).`,
});

// ───────────────────────────────── Meta ────────────────────────────────────

const metaIdentity = async ({ platform, accessToken }) => {
  const base = platforms.definitionOf(platform).apiBase;

  const me = await http.requestOrThrow({
    method: "GET",
    url: `${base}/me`,
    params: {
      fields: "id,name,picture.type(large)",
      access_token: accessToken,
    },
  });

  return {
    remoteId: String(me.id || ""),
    displayName: me.name || "Account",
    handle: null,
    avatarUrl: me.picture?.data?.url || null,
  };
};

/**
 * The Pages this grant administers.
 *
 * `tasks` is what says whether the user may actually post to a Page, as
 * opposed to merely seeing it in the list — an analyst role returns the Page
 * and cannot publish to it, which is exactly the case worth marking.
 */
const facebookAssets = async ({ accessToken }) => {
  const base = platforms.definitionOf("facebook").apiBase;

  const result = await http.request({
    method: "GET",
    url: `${base}/me/accounts`,
    params: {
      fields: "id,name,access_token,picture.type(large),tasks",
      limit: 100,
      access_token: accessToken,
    },
  });

  if (!result.ok) return softFail(result.failure, "Your Facebook Pages");

  const assets = asList(result.data?.data).map((page) => {
    const tasks = asList(page.tasks);
    const canPublish = tasks.length === 0 || tasks.includes("CREATE_CONTENT");
    return {
      id: String(page.id),
      name: page.name || "Page",
      kind: "page",
      avatarUrl: page.picture?.data?.url || null,
      isEligible: canPublish,
      ineligibleReason: canPublish
        ? null
        : "Your role on this Page does not allow creating posts.",
      token: page.access_token || null,
    };
  });

  return {
    assets,
    warning: assets.length
      ? null
      : "This Facebook account does not administer any Pages, so there is " +
        "nothing to publish to. Facebook does not allow posting to a personal " +
        "profile from an application.",
  };
};

/**
 * The Instagram professional accounts linked to this user's Pages.
 *
 * Instagram publishing is Page-mediated: the asset is the Instagram Business
 * account, and the token that publishes to it is the *Page's*. A personal
 * Instagram account has no linked business account and so cannot appear at
 * all — which is why the warning names that rather than listing nothing.
 */
const instagramAssets = async ({ accessToken }) => {
  const base = platforms.definitionOf("instagram").apiBase;

  const result = await http.request({
    method: "GET",
    url: `${base}/me/accounts`,
    params: {
      fields:
        "id,name,access_token,instagram_business_account{id,username,profile_picture_url}",
      limit: 100,
      access_token: accessToken,
    },
  });

  if (!result.ok) {
    return softFail(result.failure, "Your Instagram professional accounts");
  }

  const assets = [];
  asList(result.data?.data).forEach((page) => {
    const ig = page.instagram_business_account;
    if (!ig?.id) return;
    assets.push({
      id: String(ig.id),
      name: ig.username ? `@${ig.username}` : page.name || "Instagram",
      kind: "business_account",
      avatarUrl: ig.profile_picture_url || null,
      isEligible: true,
      ineligibleReason: null,
      // The Page's token, not the user's: this is what Instagram's publishing
      // endpoints accept.
      token: page.access_token || null,
    });
  });

  return {
    assets,
    warning: assets.length
      ? null
      : "No Instagram professional account is linked to a Facebook Page on " +
        "this login. Instagram only allows publishing from a Business or " +
        "Creator account linked to a Page.",
  };
};

// ─────────────────────────────────── X ─────────────────────────────────────

const xIdentity = async ({ accessToken }) => {
  const base = platforms.definitionOf("x").apiBase;

  const data = await http.requestOrThrow({
    method: "GET",
    url: `${base}/users/me`,
    params: { "user.fields": "profile_image_url,username,name" },
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  const user = data.data || {};
  return {
    remoteId: String(user.id || ""),
    displayName: user.name || user.username || "Account",
    handle: user.username || null,
    avatarUrl: user.profile_image_url || null,
  };
};

// ───────────────────────────────── TikTok ──────────────────────────────────

const tiktokIdentity = async ({ accessToken }) => {
  const base = platforms.definitionOf("tiktok").apiBase;

  const data = await http.requestOrThrow({
    method: "GET",
    url: `${base}/user/info/`,
    params: { fields: "open_id,union_id,display_name,avatar_url,username" },
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  const user = data.data?.user || {};
  return {
    remoteId: String(user.open_id || ""),
    displayName: user.display_name || "Account",
    handle: user.username || null,
    avatarUrl: user.avatar_url || null,
  };
};

// ──────────────────────────────── LinkedIn ─────────────────────────────────

const linkedinHeaders = (accessToken) => ({
  Authorization: `Bearer ${accessToken}`,
  "LinkedIn-Version": platforms.definitionOf("linkedin").restVersion,
  "X-Restli-Protocol-Version": "2.0.0",
});

const linkedinIdentity = async ({ accessToken }) => {
  const base = platforms.definitionOf("linkedin").apiBase;

  const data = await http.requestOrThrow({
    method: "GET",
    url: `${base}/v2/userinfo`,
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  return {
    remoteId: String(data.sub || ""),
    displayName: data.name || "Account",
    handle: null,
    avatarUrl: data.picture || null,
    /** The author URN a member post is attributed to. */
    urn: data.sub ? `urn:li:person:${data.sub}` : null,
  };
};

/**
 * Posting as the member, plus every organisation they administer.
 *
 * The member is offered as an asset of its own because "post as me" and "post
 * as the company" are different author URNs on LinkedIn, and picking between
 * them is a decision, not a default.
 */
const linkedinAssets = async ({ accessToken, identity }) => {
  const base = platforms.definitionOf("linkedin").apiBase;

  const assets = [];
  if (identity?.urn) {
    assets.push({
      id: identity.urn,
      name: `${identity.displayName} (personal)`,
      kind: "person",
      avatarUrl: identity.avatarUrl || null,
      isEligible: true,
      ineligibleReason: null,
      urn: identity.urn,
      token: null,
    });
  }

  const result = await http.request({
    method: "GET",
    url: `${base}/rest/organizationAcls`,
    params: {
      q: "roleAssignee",
      role: "ADMINISTRATOR",
      state: "APPROVED",
      count: 100,
    },
    headers: linkedinHeaders(accessToken),
  });

  if (!result.ok) {
    // Very common and not an error: the grant simply has no organisation
    // scope, so the member can post and no company can. Said plainly.
    return {
      assets,
      warning:
        "Your LinkedIn company pages could not be read " +
        `(${result.failure.message}). You can still publish as yourself.`,
    };
  }

  const urns = asList(result.data?.elements)
    .map((element) => element.organization)
    .filter(Boolean);

  // Names in one call rather than one per organisation.
  let names = {};
  if (urns.length) {
    const ids = urns
      .map((urn) => String(urn).split(":").pop())
      .filter(Boolean);
    const lookup = await http.request({
      method: "GET",
      url: `${base}/rest/organizations`,
      params: { ids: `List(${ids.join(",")})` },
      headers: linkedinHeaders(accessToken),
    });
    if (lookup.ok && lookup.data?.results) {
      names = Object.fromEntries(
        Object.entries(lookup.data.results).map(([id, value]) => [
          id,
          value?.localizedName || value?.name?.localized?.en_US || `Organization ${id}`,
        ]),
      );
    }
  }

  urns.forEach((urn) => {
    const id = String(urn).split(":").pop();
    assets.push({
      id: String(urn),
      name: names[id] || `Organization ${id}`,
      kind: "organization",
      avatarUrl: null,
      isEligible: true,
      ineligibleReason: null,
      urn: String(urn),
      token: null,
    });
  });

  return { assets, warning: null };
};

// ───────────────────────────────── YouTube ─────────────────────────────────

const youtubeIdentity = async ({ accessToken }) => {
  const base = platforms.definitionOf("youtube").apiBase;

  const data = await http.requestOrThrow({
    method: "GET",
    url: `${base}/channels`,
    params: { part: "snippet,contentDetails", mine: "true" },
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  const channel = asList(data.items)[0] || {};
  return {
    remoteId: String(channel.id || ""),
    displayName: channel.snippet?.title || "Channel",
    handle: channel.snippet?.customUrl || null,
    avatarUrl: channel.snippet?.thumbnails?.default?.url || null,
  };
};

/**
 * The channels this grant can upload to.
 *
 * `mine=true` returns the one channel the token belongs to, which is all
 * YouTube's Data API offers for an ordinary grant — a brand account is
 * reached by authorising *as* that channel, not by listing it here. So this
 * is a one-element list, and it exists so the asset mechanism is uniform
 * rather than special-cased.
 */
const youtubeAssets = async ({ accessToken }) => {
  const base = platforms.definitionOf("youtube").apiBase;

  const result = await http.request({
    method: "GET",
    url: `${base}/channels`,
    params: { part: "snippet", mine: "true" },
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!result.ok) return softFail(result.failure, "Your YouTube channels");

  const assets = asList(result.data?.items).map((channel) => ({
    id: String(channel.id),
    name: channel.snippet?.title || "Channel",
    kind: "channel",
    avatarUrl: channel.snippet?.thumbnails?.default?.url || null,
    isEligible: true,
    ineligibleReason: null,
    token: null,
  }));

  return {
    assets,
    warning: assets.length
      ? null
      : "This Google account has no YouTube channel, so there is nothing to " +
        "upload to.",
  };
};

// ──────────────────────────────── dispatch ─────────────────────────────────

const IDENTITY = {
  facebook: metaIdentity,
  instagram: metaIdentity,
  x: xIdentity,
  tiktok: tiktokIdentity,
  linkedin: linkedinIdentity,
  youtube: youtubeIdentity,
};

const ASSETS = {
  facebook: facebookAssets,
  instagram: instagramAssets,
  linkedin: linkedinAssets,
  youtube: youtubeAssets,
  // X and TikTok publish as the profile itself; there is no asset to choose.
  x: async () => ({ assets: [], warning: null }),
  tiktok: async () => ({ assets: [], warning: null }),
};

/** Who this grant is. Throws: a grant whose owner is unknown is unusable. */
const identify = async ({ platform, accessToken }) => {
  const handler = IDENTITY[platform];
  if (!handler) return { remoteId: "", displayName: "Account" };
  return handler({ platform, accessToken });
};

/**
 * What this grant can publish to.
 *
 * Never throws. A grant whose Page list could not be read is still a grant,
 * and the account is saved with a warning rather than the connection being
 * refused — the user can choose an asset later from the account card, which
 * is the same screen the warning appears on.
 */
const discoverAssets = async ({ platform, accessToken, identity }) => {
  const handler = ASSETS[platform];
  if (!handler) return { assets: [], warning: null };
  try {
    return await handler({ platform, accessToken, identity });
  } catch (error) {
    return {
      assets: [],
      warning: `The publishing targets could not be read (${http.redact(
        error.message,
      )}).`,
    };
  }
};

module.exports = {
  identify,
  discoverAssets,
  linkedinHeaders,
};
