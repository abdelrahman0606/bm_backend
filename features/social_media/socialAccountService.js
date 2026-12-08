const ApiError = require("../../utils/apiError");
const User = require("../users/userModel");

const events = require("./socialMediaEvents");
const identity = require("./socialNetworkIdentity");
const platforms = require("./socialMediaPlatforms");
const tokens = require("./socialTokenService");
const vault = require("./socialTokenVault");
const { SocialAccount, NEEDS_ATTENTION } = require("./socialAccountModel");
const { SocialOAuthRequest } = require("./socialOAuthRequestModel");

/**
 * Connected accounts, and the consent flow that creates one.
 *
 * The division of labour with the client is the point of this file. The app
 * does exactly two things it cannot avoid: it opens the consent URL, and it
 * catches the redirect on a loopback port. Everything else — minting the
 * state, holding the PKCE verifier, spending the code, discovering the Pages,
 * sealing the tokens — happens here, because all of it needs the client
 * secret or the key, and neither ever ships.
 *
 * What the client gets back is `toPublicJson`: a name, a status, and the
 * scopes. No token, nothing that would let it publish on its own. That is
 * also what makes the account list safe for the app to cache for offline
 * rendering, which it does.
 */

/**
 * The browser-session half of this feature, required lazily.
 *
 * It needs nothing from this file, but this file needs it for the three
 * operations that differ by how an account was connected — so a plain
 * top-level require would be a cycle through `socialAccountModel`.
 */
// eslint-disable-next-line global-require
const browserLogin = () => require("./socialBrowserLoginService");

/** Whether this account is driven by a browser session rather than a token. */
const isBrowserAccount = (account) => account?.authMethod === "browserSession";

/** A consent flow is worth about ten minutes; a user who wandered off retries. */
const CONSENT_TTL_MS = Number(process.env.SOCIAL_CONSENT_TTL_MS || 10 * 60 * 1000);

// ───────────────────────── the redirect allow list ─────────────────────────

/**
 * Operator-configured redirect URIs, comma separated.
 *
 * Needed because two of these networks refuse a plain `http://127.0.0.1`
 * callback: Facebook and Instagram require an HTTPS redirect registered on
 * the app. Such a deployment puts its hosted redirect here and the desktop
 * client is handed that instead of its loopback address.
 */
const configuredRedirects = () =>
  String(process.env.SOCIAL_OAUTH_REDIRECT_URIS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

/**
 * Whether we are willing to send a network to `redirectUri`.
 *
 * This check is the reason a compromised or mistaken client cannot turn our
 * consent endpoint into a way of delivering somebody's authorization code
 * somewhere else. Loopback is allowed on any port because a desktop app binds
 * an ephemeral one; anything else has to be on the operator's list.
 */
const isAllowedRedirect = (redirectUri) => {
  let url;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }

  const isLoopback =
    (url.hostname === "127.0.0.1" ||
      url.hostname === "localhost" ||
      url.hostname === "[::1]" ||
      url.hostname === "::1") &&
    (url.protocol === "http:" || url.protocol === "https:");

  if (isLoopback) return true;

  return configuredRedirects().some((allowed) => {
    try {
      const candidate = new URL(allowed);
      return (
        candidate.protocol === url.protocol &&
        candidate.host === url.host &&
        url.pathname.startsWith(candidate.pathname)
      );
    } catch {
      return false;
    }
  });
};

// ─────────────────────────────── plumbing ──────────────────────────────────

const connectedByNameOf = async (userId) => {
  try {
    const user = await User.findById(userId).select("fullName email").lean();
    if (!user) return "";
    return (user.fullName || user.email || "").trim();
  } catch {
    return "";
  }
};

/** Loads one account the caller owns, or 404s. A guessed id finds nothing. */
const requireAccount = async (userId, accountId, { withTokens = false } = {}) => {
  const query = SocialAccount.findOne({ _id: accountId, userId });
  if (withTokens) {
    // The browser session is sealed and `select: false` for the same reason
    // the tokens are, and the same callers need it: an account cannot be
    // verified, disconnected or published through without it.
    query.select(
      "+accessToken +refreshToken +assets.token " +
        "+browserSession.cookies +browserSession.storage",
    );
  }

  const account = await query.exec();
  if (!account) {
    throw new ApiError("That social media account was not found.", 404);
  }
  return account;
};

/** Only one default per platform, enforced on write rather than on read. */
const clearOtherDefaults = async (userId, platform, keepId) => {
  await SocialAccount.updateMany(
    { userId, platform, _id: { $ne: keepId }, isDefault: true },
    { $set: { isDefault: false } },
  );
};

/**
 * Keeps `status` and `statusMessage` in step with what we know.
 *
 * One function, so the four different ways an account can stop working
 * produce four different instructions instead of one generic failure — which
 * is the whole reason `SocialAccountStatus` has six values in the client.
 */
const applyGrantState = (account, { grantedScopes }) => {
  if (grantedScopes) {
    account.grantedScopes = grantedScopes;
    account.missingScopes = platforms.missingScopesFor(
      account.platform,
      grantedScopes,
    );
  }

  const definition = platforms.definitionOf(account.platform);

  if (account.missingScopes?.length) {
    account.status = "insufficientPermissions";
    account.statusMessage =
      `This connection is missing ${account.missingScopes.join(", ")}. ` +
      "Reconnect the account and accept the publishing permissions.";
    return account;
  }

  if (definition?.publishesThroughPage && !account.assetId) {
    account.status = "connected";
    account.statusMessage =
      `Choose which ${definition.assetKind || "page"} to publish to before ` +
      "using this account.";
    return account;
  }

  account.status = "connected";
  account.statusMessage = null;
  return account;
};

const markNeedsAttention = async (account, status, message) => {
  account.status = status;
  account.statusMessage = message;
  await account.save();
  events.accountNeedsAttention(account.userId, account.toPublicJson());
  return account;
};

// ───────────────────────────── consent flow ────────────────────────────────

/**
 * Starts a consent flow and returns the URL the app opens.
 *
 * `state` is stored with the verifier and the redirect URI, so the exchange
 * can only be completed for the flow we issued: a redirect carrying somebody
 * else's state finds no row, and one carrying ours finds a row that is single
 * use.
 */
const startConsent = async (
  userId,
  { platform, client, redirectUri, accountId, scopes: extraScopes },
) => {
  const definition = platforms.definitionOf(platform);
  if (!definition) {
    throw new ApiError(`"${platform}" is not a supported network.`, 400);
  }

  if (!platforms.isConfigured(platform)) {
    throw new ApiError(
      `${definition.label} is not set up on this server. An administrator ` +
        `needs to add ${definition.oauth.clientIdEnv[0]} and ` +
        `${definition.oauth.clientSecretEnv[0]} before accounts can be ` +
        "connected.",
      503,
    );
  }

  // Refuse before the user sees a consent screen, rather than after they have
  // granted permissions we then cannot store.
  vault.assertConfigured();

  if (!isAllowedRedirect(redirectUri)) {
    throw new ApiError(
      "That redirect address is not allowed. The desktop app uses a loopback " +
        "address; any other redirect has to be added to " +
        "SOCIAL_OAUTH_REDIRECT_URIS on the server.",
      400,
    );
  }

  let existing = null;
  if (accountId) {
    // Re-consenting an account that stopped working: looked up so a wrong id
    // fails here rather than producing a second row later.
    existing = await requireAccount(userId, accountId);
    if (existing.platform !== platform) {
      throw new ApiError(
        "That account is not on the network you are reconnecting.",
        400,
      );
    }
  }

  const scopes = platforms.scopesFor(platform, extraScopes);
  const state = tokens.createState();
  const pkce = definition.oauth.usesPkce ? tokens.createPkcePair() : null;
  const expiresAt = new Date(Date.now() + CONSENT_TTL_MS);

  await SocialOAuthRequest.create({
    state,
    userId,
    platform,
    codeVerifier: pkce?.verifier || null,
    scopes,
    client: client || "web",
    redirectUri,
    accountId: existing?._id || null,
    expiresAt,
  });

  const { clientId } = platforms.credentialsOf(platform);

  return {
    url: tokens.buildAuthorizeUrl({
      platform,
      clientId,
      redirectUri,
      scopes,
      state,
      challenge: pkce?.challenge,
      loginHint: existing?.handle || null,
    }),
    state,
    scopes,
    expiresAt: expiresAt.toISOString(),
  };
};

/**
 * Finishes a consent flow: spends the code, learns who it is, finds what it
 * can publish to, and saves the account.
 *
 * The row is matched on (user, platform, remote id) so re-consenting repairs
 * the existing account — the posts that reference it keep working, which they
 * would not if a second row appeared with a new id.
 */
const completeConsent = async (userId, { state, code }) => {
  const flow = await SocialOAuthRequest.findOne({ state }).select(
    "+codeVerifier",
  );

  if (!flow) {
    throw new ApiError(
      "That sign-in has expired or was already used. Start connecting the " +
        "account again.",
      400,
    );
  }
  if (String(flow.userId) !== String(userId)) {
    // Someone else's flow. Deliberately the same wording as an expired one:
    // whether a state exists is not something a caller should learn.
    throw new ApiError(
      "That sign-in has expired or was already used. Start connecting the " +
        "account again.",
      400,
    );
  }
  if (flow.usedAt) {
    throw new ApiError(
      "That sign-in was already completed. The account is connected.",
      409,
    );
  }
  if (flow.expiresAt.getTime() < Date.now()) {
    throw new ApiError(
      "That sign-in took too long and has expired. Try again.",
      400,
    );
  }

  // Single use, claimed before the code is spent: two redirects arriving at
  // once must not both exchange.
  const claimed = await SocialOAuthRequest.findOneAndUpdate(
    { _id: flow._id, usedAt: null },
    { $set: { usedAt: new Date() } },
    { new: true },
  );
  if (!claimed) {
    throw new ApiError(
      "That sign-in was already completed. The account is connected.",
      409,
    );
  }

  const { platform } = flow;

  const granted = await tokens.exchangeCode({
    platform,
    code,
    redirectUri: flow.redirectUri,
    codeVerifier: flow.codeVerifier,
  });

  const who = await identity.identify({
    platform,
    accessToken: granted.accessToken,
  });

  const remoteId = granted.remoteId || who.remoteId || "";
  if (!remoteId) {
    throw new ApiError(
      `${platforms.definitionOf(platform).label} did not say which account ` +
        "was authorised, so the connection was not saved. Try again.",
      502,
    );
  }

  const discovered = await identity.discoverAssets({
    platform,
    accessToken: granted.accessToken,
    identity: who,
  });

  const grantedScopes = granted.grantedScopes?.length
    ? granted.grantedScopes
    : flow.scopes;

  // The row this grant belongs to: the one being repaired, else the one for
  // this remote account, else a new one.
  const filter = flow.accountId
    ? { _id: flow.accountId, userId }
    : { userId, platform, remoteId, assetId: null };

  let account = await SocialAccount.findOne(filter).select(
    "+accessToken +refreshToken +assets.token",
  );

  if (!account) {
    account = new SocialAccount({ userId, platform, remoteId });
    account.connectedByName = await connectedByNameOf(userId);
  }

  account.remoteId = remoteId;
  account.displayName = who.displayName || account.displayName || "Account";
  account.handle = who.handle || null;
  account.avatarUrl = who.avatarUrl || null;
  account.accessToken = vault.seal(granted.accessToken);
  if (granted.refreshToken) {
    account.refreshToken = vault.seal(granted.refreshToken);
  }
  account.expiresAt = granted.expiresAt || null;
  account.refreshExpiresAt = granted.refreshExpiresAt || null;
  account.connectedAt = account.connectedAt || new Date();
  account.lastVerifiedAt = new Date();

  // Asset tokens are sealed too: a Page token publishes as that Page and is
  // every bit as sensitive as the user's own.
  account.assets = (discovered.assets || []).map((asset) => ({
    id: asset.id,
    name: asset.name,
    kind: asset.kind,
    avatarUrl: asset.avatarUrl,
    isEligible: asset.isEligible !== false,
    ineligibleReason: asset.ineligibleReason || null,
    urn: asset.urn || null,
    token: asset.token ? vault.seal(asset.token) : null,
  }));

  // One eligible asset is not a choice. Selecting it here is what makes
  // connecting a one-step flow wherever it can be.
  const eligible = account.assets.filter((asset) => asset.isEligible !== false);
  if (!account.assetId && eligible.length === 1) {
    account.assetId = eligible[0].id;
    account.assetName = eligible[0].name;
    account.assetKind = eligible[0].kind;
  } else if (account.assetId) {
    // Repairing an account: keep the chosen asset if it is still on offer.
    const kept = account.assets.find((asset) => asset.id === account.assetId);
    if (kept) {
      account.assetName = kept.name;
      account.assetKind = kept.kind;
    } else {
      account.assetId = null;
      account.assetName = null;
      account.assetKind = null;
    }
  }

  applyGrantState(account, { grantedScopes });

  // A discovery warning is worth more than our own generic wording: it says
  // what specifically could not be read.
  if (discovered.warning && !account.missingScopes?.length) {
    account.statusMessage = discovered.warning;
  }

  // First account on a platform is its default, so the composer has something
  // preselected without the user having to say so.
  const others = await SocialAccount.countDocuments({
    userId,
    platform,
    _id: { $ne: account._id },
    status: { $nin: ["disconnected"] },
  });
  if (others === 0) account.isDefault = true;

  await account.save();
  if (account.isDefault) {
    await clearOtherDefaults(userId, platform, account._id);
  }

  const payload = account.toPublicJson();
  events.accountUpdated(userId, payload);

  return {
    account: payload,
    assets: account.toPublicAssets(),
    grantedScopes: account.grantedScopes,
    missingScopes: account.missingScopes,
    ...(discovered.warning ? { warning: discovered.warning } : {}),
  };
};

// ───────────────────────────── account reads ───────────────────────────────

const listAccounts = async (
  userId,
  { page = 0, limit = 50, search = "", platform, publishable } = {},
) => {
  const pageNumber = Math.max(0, Number.parseInt(page, 10) || 0);
  const pageSize = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));

  const filter = { userId };

  const wanted = Array.isArray(platform) ? platform : platform ? [platform] : [];
  const valid = wanted.filter((value) => platforms.isPlatform(value));
  if (valid.length) filter.platform = { $in: valid };

  const needle = String(search || "").trim();
  if (needle) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { displayName: { $regex: escaped, $options: "i" } },
      { handle: { $regex: escaped, $options: "i" } },
      { assetName: { $regex: escaped, $options: "i" } },
    ];
  }

  // `publishable` is applied after loading rather than as a query: whether an
  // account can publish depends on its platform's asset rule, which is in the
  // catalogue and not in Mongo.
  const rows = await SocialAccount.find(filter)
    .sort({ isDefault: -1, platform: 1, displayName: 1 })
    .exec();

  const filtered = publishable ? rows.filter((row) => row.isPublishable()) : rows;

  const total = filtered.length;
  const start = pageNumber * pageSize;
  const slice = filtered.slice(start, start + pageSize);

  return {
    accounts: slice.map((row) => row.toPublicJson()),
    total,
    page: pageNumber,
    limit: pageSize,
    hasMore: start + slice.length < total,
  };
};

const getAccount = async (userId, accountId) => {
  const account = await requireAccount(userId, accountId);
  return account.toPublicJson();
};

/**
 * Drops cached assets that are not publishing targets, and the choice of one.
 *
 * The cached list is served without re-reading, and for one platform it has
 * held something that is not a target at all: Facebook's Pages screen links
 * to Facebook's own menus beside the user's Pages, and a scrape that took one
 * of those saved it as a Page — which was then selected automatically,
 * because it was the only one on offer. Every post to that account failed in
 * Business Suite, and nothing re-read the list, because the list was not
 * empty.
 *
 * So the cache is checked rather than trusted. What survives stays; a chosen
 * asset that did not survive is unchosen, which leaves the account publishing
 * as its own signed-in profile — where it belongs, since an account with no
 * Page is exactly what was misread. Returning what is left is what sends an
 * emptied list into the re-read below.
 */
const dropUnpublishableAssets = (account) => {
  const assets = account.assets || [];
  if (account.platform !== "facebook" || !assets.length) return assets;

  // eslint-disable-next-line global-require
  const { isFacebookPageId } = require("./socialBrowserIdentity");
  const kept = assets.filter((asset) => isFacebookPageId(asset.id));
  if (kept.length === assets.length) return assets;

  account.assets = kept;
  if (account.assetId && !kept.some((asset) => asset.id === account.assetId)) {
    account.assetId = null;
    account.assetName = null;
    account.assetKind = null;
  }
  return kept;
};

/**
 * The assets on offer, re-read from the network when the cached list is empty.
 *
 * Re-reading matters: an account connected before the user created their Page
 * has an empty list, and asking them to disconnect and reconnect to fix that
 * would be a poor answer to "my new Page is not here".
 */
const listAssets = async (userId, accountId) => {
  const account = await requireAccount(userId, accountId, { withTokens: true });

  const offered = (account.assets || []).length;
  const cached = dropUnpublishableAssets(account);
  if (cached.length) {
    if (cached.length !== offered) await account.save();
    return account.toPublicAssets();
  }

  // A session account has no token to re-read with; it has a signed-in
  // browser, which is asked the same question.
  if (isBrowserAccount(account)) {
    // eslint-disable-next-line global-require
    const scrape = require("./socialBrowserIdentity");
    const service = browserLogin();

    const discovered = await service.withSignedInPage(
      userId,
      account,
      async (page) => {
        const jar = service.openJar(account);
        const who = await scrape.identify(page, account.platform, jar);
        const found = await scrape.discoverAssets(page, account.platform, {
          jar,
          identity: who,
        });
        return (found.assets || []).length
          ? found.assets
          : [scrape.selfAsset(who, account.platform)];
      },
    );

    account.assets = discovered.map((asset) => ({
      id: asset.id,
      name: asset.name,
      kind: asset.kind,
      avatarUrl: asset.avatarUrl || null,
      isEligible: asset.isEligible !== false,
      ineligibleReason: asset.ineligibleReason || null,
      urn: asset.urn || null,
      token: null,
    }));
    await account.save();
    return account.toPublicAssets();
  }

  const accessToken = await tokens.accessTokenFor(account);
  const who = await identity.identify({
    platform: account.platform,
    accessToken,
  });
  const discovered = await identity.discoverAssets({
    platform: account.platform,
    accessToken,
    identity: { ...who, urn: who.urn },
  });

  account.assets = (discovered.assets || []).map((asset) => ({
    id: asset.id,
    name: asset.name,
    kind: asset.kind,
    avatarUrl: asset.avatarUrl,
    isEligible: asset.isEligible !== false,
    ineligibleReason: asset.ineligibleReason || null,
    urn: asset.urn || null,
    token: asset.token ? vault.seal(asset.token) : null,
  }));
  await account.save();

  return account.toPublicAssets();
};

// ──────────────────────────── account writes ───────────────────────────────

/**
 * Chooses the Page, organisation or channel this account publishes to.
 *
 * The only field of an account the client may set, and deliberately so:
 * everything else about it is the network's or the server's.
 */
const selectAsset = async (userId, accountId, assetId) => {
  const account = await requireAccount(userId, accountId);

  const asset = (account.assets || []).find(
    (candidate) => candidate.id === String(assetId),
  );
  if (!asset) {
    throw new ApiError(
      "That publishing target is not one this account offers. Refresh the " +
        "account and choose again.",
      400,
    );
  }
  if (asset.isEligible === false) {
    throw new ApiError(
      asset.ineligibleReason ||
        "That publishing target cannot be published to with this connection.",
      400,
    );
  }

  account.assetId = asset.id;
  account.assetName = asset.name;
  account.assetKind = asset.kind;
  applyGrantState(account, {});
  await account.save();

  const payload = account.toPublicJson();
  events.accountUpdated(userId, payload);
  return payload;
};

/**
 * Checks the grant against the network now.
 *
 * Writes what it learns: an account that comes back 401 is marked `expired`
 * and the user is told, which is the point — the alternative is finding out
 * when a scheduled post fails at six in the morning.
 */
const verifyAccount = async (userId, accountId) => {
  const account = await requireAccount(userId, accountId, { withTokens: true });

  // There is no grant to check: the question is whether the saved session
  // still signs in, which only the browser can answer.
  if (isBrowserAccount(account)) {
    return browserLogin().verifySession(userId, account);
  }

  try {
    const accessToken = await tokens.accessTokenFor(account);
    const who = await identity.identify({
      platform: account.platform,
      accessToken,
    });

    if (who.displayName) account.displayName = who.displayName;
    if (who.handle !== undefined) account.handle = who.handle;
    if (who.avatarUrl !== undefined) account.avatarUrl = who.avatarUrl;
    account.lastVerifiedAt = new Date();
    applyGrantState(account, {});
    await account.save();

    const payload = account.toPublicJson();
    events.accountUpdated(userId, payload);
    return payload;
  } catch (error) {
    // A missing encryption key is the server's problem, not a dead grant.
    // Marking the account would overwrite a perfectly good stored token.
    if (error.isKeyFailure) throw error;

    const needsConsent = error.needsConsent || error.statusCode === 401;
    const status = needsConsent ? "expired" : "error";

    await markNeedsAttention(
      account,
      status,
      needsConsent
        ? `${platforms.definitionOf(account.platform).label} no longer ` +
            "accepts this connection. Reconnect the account to keep " +
            "publishing to it."
        : error.message,
    );
    return account.toPublicJson();
  }
};

const setDefault = async (userId, accountId) => {
  const account = await requireAccount(userId, accountId);

  if (!account.isPublishable()) {
    throw new ApiError(
      account.statusMessage ||
        "That account cannot publish yet, so it cannot be made the default.",
      400,
    );
  }

  account.isDefault = true;
  await account.save();
  await clearOtherDefaults(userId, account.platform, account._id);

  const payload = account.toPublicJson();
  events.accountUpdated(userId, payload);
  return payload;
};

/**
 * Disconnects an account: the stored grant is destroyed, the row is kept.
 *
 * Kept on purpose. Publishing history names the account it published to, and
 * deleting the row would leave a month of history pointing at nothing. The
 * tokens are what matter and they are gone.
 */
const disconnectAccount = async (userId, accountId) => {
  const account = await requireAccount(userId, accountId, { withTokens: true });

  // Best effort, and deliberately not fatal: a grant the network has already
  // forgotten is exactly the case where this fails, and the local state must
  // still end up disconnected.
  if (isBrowserAccount(account)) {
    // Signs the server's browser out of the network and wipes its profile,
    // so disconnecting here really does end the session rather than leaving
    // a logged-in Chrome behind.
    await browserLogin().forgetSession(userId, account);
  } else {
    try {
      await revokeWithNetwork(account);
    } catch (error) {
      console.error(
        `[social-media] could not revoke ${account.platform} grant: ${error.message}`,
      );
    }
  }

  account.accessToken = null;
  account.refreshToken = null;
  account.assets = (account.assets || []).map((asset) => ({
    ...(typeof asset.toObject === "function" ? asset.toObject() : asset),
    token: null,
  }));
  account.expiresAt = null;
  account.refreshExpiresAt = null;
  account.status = "disconnected";
  account.statusMessage = "This account was disconnected here.";
  account.isDefault = false;
  await account.save();

  events.accountUpdated(userId, account.toPublicJson());
  return account.toPublicJson();
};

/**
 * Asks the network to forget the grant.
 *
 * Only three of the six offer a revocation endpoint. Where one does not, the
 * grant is still unusable to us the moment the token is deleted, and the user
 * can remove the app from the network's own settings — which is said in the
 * client rather than pretended away.
 */
const revokeWithNetwork = async (account) => {
  const accessToken = vault.open(account.accessToken);
  if (!accessToken) return;

  // eslint-disable-next-line global-require
  const http = require("./socialHttp");

  if (account.platform === "facebook" || account.platform === "instagram") {
    await http.request({
      method: "DELETE",
      url: `${platforms.definitionOf(account.platform).apiBase}/me/permissions`,
      params: { access_token: accessToken },
    });
    return;
  }

  if (account.platform === "youtube") {
    await http.request({
      method: "POST",
      url: "https://oauth2.googleapis.com/revoke",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      data: new URLSearchParams({ token: accessToken }).toString(),
    });
    return;
  }

  if (account.platform === "x") {
    const { clientId, clientSecret } = platforms.credentialsOf("x");
    await http.request({
      method: "POST",
      url: "https://api.twitter.com/2/oauth2/revoke",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      },
      data: new URLSearchParams({
        token: accessToken,
        token_type_hint: "access_token",
        client_id: clientId,
      }).toString(),
    });
    return;
  }

  if (account.platform === "tiktok") {
    const { clientId, clientSecret } = platforms.credentialsOf("tiktok");
    await http.request({
      method: "POST",
      url: "https://open.tiktokapis.com/v2/oauth/revoke/",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      data: new URLSearchParams({
        client_key: clientId,
        client_secret: clientSecret,
        token: accessToken,
      }).toString(),
    });
  }

  // LinkedIn has no programmatic revocation; the token is deleted here and
  // the member can remove the application in their LinkedIn settings.
};

/**
 * Forgets the account entirely.
 *
 * Refused while a post still has a queued or in-flight target against it:
 * deleting the row under a publish in progress would leave a job that cannot
 * say where it was going. Published history is not a reason to refuse — it
 * carries its own cached account name.
 */
const deleteAccount = async (userId, accountId) => {
  const account = await requireAccount(userId, accountId, { withTokens: true });

  // eslint-disable-next-line global-require
  const { SocialPost } = require("./socialPostModel");
  const inFlight = await SocialPost.countDocuments({
    userId,
    targets: {
      $elemMatch: {
        accountId: String(account._id),
        "publish.status": { $in: ["queued", "publishing"] },
      },
    },
  });

  if (inFlight > 0) {
    throw new ApiError(
      "This account still has posts waiting to publish. Cancel them first, " +
        "or wait until they finish.",
      409,
    );
  }

  if (isBrowserAccount(account)) {
    await browserLogin().forgetSession(userId, account);
  } else {
    try {
      await revokeWithNetwork(account);
    } catch (error) {
      console.error(
        `[social-media] could not revoke ${account.platform} grant: ${error.message}`,
      );
    }
  }

  await account.deleteOne();
  events.accountUpdated(userId, {
    id: String(account._id),
    platform: account.platform,
    deleted: true,
  });

  return { id: String(account._id) };
};

module.exports = {
  CONSENT_TTL_MS,
  isBrowserAccount,
  isAllowedRedirect,
  configuredRedirects,
  requireAccount,
  applyGrantState,
  markNeedsAttention,
  startConsent,
  completeConsent,
  listAccounts,
  getAccount,
  listAssets,
  selectAsset,
  verifyAccount,
  setDefault,
  disconnectAccount,
  deleteAccount,
  revokeWithNetwork,
  NEEDS_ATTENTION,
};
