const crypto = require("crypto");

const ApiError = require("../../utils/apiError");
const http = require("./socialHttp");
const platforms = require("./socialMediaPlatforms");
const vault = require("./socialTokenVault");

/**
 * OAuth, as the six networks actually implement it.
 *
 * They all claim to be OAuth 2.0 and they all differ: TikTok calls the client
 * id `client_key`, X insists on PKCE and HTTP Basic, Meta returns a short
 * token that has to be exchanged for a long one, Google only returns a
 * refresh token when asked twice. Those differences live in this file and in
 * `socialMediaPlatforms`, so nothing above here has to know them.
 *
 * Everything that happens here happens because the client cannot: the
 * authorization code is useless without the client secret, which is why the
 * app only ever catches a redirect and posts the code back. No access token
 * ever goes to the client.
 */

// ──────────────────────────────── PKCE ─────────────────────────────────────

const base64Url = (buffer) =>
  buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** A verifier and its challenge. 32 random bytes is the recommended length. */
const createPkcePair = () => {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(
    crypto.createHash("sha256").update(verifier).digest(),
  );
  return { verifier, challenge };
};

/** An opaque, unguessable state. The only thing tying a redirect to a flow. */
const createState = () => base64Url(crypto.randomBytes(24));

// ───────────────────────────── authorize URL ───────────────────────────────

/**
 * The consent URL for one flow.
 *
 * `redirectUri` is repeated byte for byte on the exchange, so it is stored
 * with the flow rather than rebuilt — a trailing slash added in between is
 * enough for a network to refuse the code.
 */
const buildAuthorizeUrl = ({
  platform,
  clientId,
  redirectUri,
  scopes,
  state,
  challenge,
  loginHint,
}) => {
  const definition = platforms.definitionOf(platform);
  const { oauth } = definition;

  const params = new URLSearchParams();
  params.set(oauth.clientIdParam || "client_id", clientId);
  params.set("redirect_uri", redirectUri);
  params.set("response_type", "code");
  params.set(
    "scope",
    scopes.map((scope) => platforms.wireScope(platform, scope)).join(
      oauth.scopeSeparator,
    ),
  );
  params.set("state", state);

  if (oauth.usesPkce && challenge) {
    params.set("code_challenge", challenge);
    params.set("code_challenge_method", "S256");
  }

  if (loginHint) params.set("login_hint", loginHint);

  Object.entries(oauth.extraAuthParams || {}).forEach(([key, value]) =>
    params.set(key, value),
  );

  return `${oauth.authorizeUrl}?${params.toString()}`;
};

// ───────────────────────────── code exchange ───────────────────────────────

const formBody = (fields) => {
  const body = new URLSearchParams();
  Object.entries(fields).forEach(([key, value]) => {
    if (value !== null && value !== undefined && value !== "") {
      body.set(key, String(value));
    }
  });
  return body.toString();
};

const basicAuth = (clientId, clientSecret) =>
  `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;

/**
 * Normalises the six token responses into one shape.
 *
 * `expiresAt` is computed here rather than stored as a duration: a duration is
 * only meaningful next to the instant it was issued, and that instant is lost
 * the moment the row is written.
 */
const normaliseTokenResponse = (platform, data) => {
  const now = Date.now();

  // TikTok nests nothing but names everything differently.
  const accessToken =
    data.access_token || data.accessToken || data.data?.access_token || null;
  const refreshToken =
    data.refresh_token || data.refreshToken || data.data?.refresh_token || null;

  const expiresIn = Number(
    data.expires_in ?? data.expiresIn ?? data.data?.expires_in ?? 0,
  );
  const refreshExpiresIn = Number(
    data.refresh_expires_in ?? data.data?.refresh_expires_in ?? 0,
  );

  const scopeRaw = data.scope || data.scopes || data.data?.scope || "";
  const granted = Array.isArray(scopeRaw)
    ? scopeRaw
    : String(scopeRaw)
        .split(/[,\s]+/)
        .filter(Boolean);

  return {
    accessToken,
    refreshToken,
    expiresAt: expiresIn > 0 ? new Date(now + expiresIn * 1000) : null,
    refreshExpiresAt:
      refreshExpiresIn > 0 ? new Date(now + refreshExpiresIn * 1000) : null,
    grantedScopes: granted.map((scope) =>
      platforms.catalogueScope(platform, scope),
    ),
    /** TikTok identifies the user in the token response itself. */
    remoteId: data.open_id || data.data?.open_id || null,
    raw: data,
  };
};

/**
 * Meta's short-lived user token becomes a long-lived one (about 60 days) with
 * one extra call. Without it a Page connected today stops publishing in an
 * hour, which looks exactly like a bug.
 */
const exchangeForLongLivedMetaToken = async (platform, shortToken) => {
  const definition = platforms.definitionOf(platform);
  const { clientId, clientSecret } = platforms.credentialsOf(platform);

  const result = await http.request({
    method: "GET",
    url: definition.oauth.tokenUrl,
    params: {
      grant_type: "fb_exchange_token",
      client_id: clientId,
      client_secret: clientSecret,
      fb_exchange_token: shortToken,
    },
  });

  // A failure here is not fatal: the short token still works for now, and the
  // account will simply need reconnecting sooner. Better a connected account
  // than a refused connection.
  if (!result.ok) return null;
  return normaliseTokenResponse(platform, result.data || {});
};

/** Swaps an authorization code for tokens. */
const exchangeCode = async ({ platform, code, redirectUri, codeVerifier }) => {
  const definition = platforms.definitionOf(platform);
  if (!definition) throw new ApiError(`Unknown platform "${platform}".`, 400);

  const { clientId, clientSecret } = platforms.credentialsOf(platform);
  if (!clientId || !clientSecret) {
    throw new ApiError(
      `${definition.label} is not configured on this server: its OAuth ` +
        `client id and secret are missing (${definition.oauth.clientIdEnv[0]} ` +
        `and ${definition.oauth.clientSecretEnv[0]}).`,
      503,
    );
  }

  const { oauth } = definition;
  const idParam = oauth.clientIdParam || "client_id";

  const fields = {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    [idParam]: clientId,
  };
  if (oauth.usesPkce && codeVerifier) fields.code_verifier = codeVerifier;
  if (oauth.sendsSecretInBody) fields.client_secret = clientSecret;

  const headers = { "Content-Type": "application/x-www-form-urlencoded" };
  if (oauth.usesBasicAuth) {
    headers.Authorization = basicAuth(clientId, clientSecret);
  }

  const data = await http.requestOrThrow({
    method: "POST",
    url: oauth.tokenUrl,
    headers,
    data: formBody(fields),
  });

  const tokens = normaliseTokenResponse(platform, data);
  if (!tokens.accessToken) {
    throw new ApiError(
      `${definition.label} did not return an access token. The sign-in was ` +
        "not completed; try connecting the account again.",
      502,
    );
  }

  // Meta: trade up to the long-lived token before anything is stored.
  if (platform === "facebook" || platform === "instagram") {
    const longLived = await exchangeForLongLivedMetaToken(
      platform,
      tokens.accessToken,
    );
    if (longLived?.accessToken) {
      return {
        ...tokens,
        accessToken: longLived.accessToken,
        expiresAt: longLived.expiresAt || tokens.expiresAt,
      };
    }
  }

  return tokens;
};

/**
 * Trades a refresh token for a new access token.
 *
 * Returns null when there is nothing to refresh with, which is a normal state
 * rather than an error: a Meta long-lived token has no refresh token at all
 * and simply expires, and the account's status says so when it does.
 */
const refreshTokens = async ({ platform, refreshToken }) => {
  if (!refreshToken) return null;

  const definition = platforms.definitionOf(platform);
  if (!definition) return null;

  const { clientId, clientSecret } = platforms.credentialsOf(platform);
  if (!clientId || !clientSecret) return null;

  const { oauth } = definition;
  const idParam = oauth.clientIdParam || "client_id";

  const fields = {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    [idParam]: clientId,
  };
  if (oauth.sendsSecretInBody) fields.client_secret = clientSecret;

  const headers = { "Content-Type": "application/x-www-form-urlencoded" };
  if (oauth.usesBasicAuth) {
    headers.Authorization = basicAuth(clientId, clientSecret);
  }

  const result = await http.request({
    method: "POST",
    url: oauth.tokenUrl,
    headers,
    data: formBody(fields),
  });

  if (!result.ok) {
    const error = new Error(result.failure.message);
    Object.assign(error, result.failure);
    error.isSocialNetworkFailure = true;
    throw error;
  }

  const tokens = normaliseTokenResponse(platform, result.data || {});
  return tokens.accessToken ? tokens : null;
};

// ───────────────────────── tokens for an account ───────────────────────────

/** A minute of slack, so a token is not used in the second it dies. */
const EXPIRY_SKEW_MS = 60 * 1000;

const isExpired = (expiresAt) =>
  Boolean(expiresAt) && new Date(expiresAt).getTime() - EXPIRY_SKEW_MS <= Date.now();

/**
 * The usable access token for an account, refreshing it first if it has
 * expired and writing the new one back.
 *
 * Every publish and every analytics read goes through here, which is what
 * keeps "the token expired" from being something each call site handles —
 * there is one place that knows how to get a working token, and one place
 * that marks the account as needing the user when it cannot.
 *
 * `account` must have been loaded with its sealed fields selected; the caller
 * does that deliberately (`.select("+accessToken +refreshToken")`), so a
 * routine list query cannot accidentally pull tokens into memory.
 */
const accessTokenFor = async (account) => {
  const stored = vault.open(account.accessToken);
  if (stored && !isExpired(account.expiresAt)) return stored;

  const refresh = vault.open(account.refreshToken);
  if (!refresh) {
    // Nothing to refresh with. If the stored token is still there and merely
    // undated, use it: Meta and LinkedIn both issue tokens whose expiry we
    // may not have been told.
    if (stored && !account.expiresAt) return stored;
    const error = new ApiError(
      `The ${account.platform} grant for "${account.displayName}" has ` +
        "expired and cannot be renewed automatically. Reconnect the account.",
      401,
    );
    error.needsConsent = true;
    throw error;
  }

  const renewed = await refreshTokens({
    platform: account.platform,
    refreshToken: refresh,
  });

  if (!renewed) {
    const error = new ApiError(
      `The ${account.platform} grant for "${account.displayName}" could not ` +
        "be renewed. Reconnect the account.",
      401,
    );
    error.needsConsent = true;
    throw error;
  }

  account.accessToken = vault.seal(renewed.accessToken);
  if (renewed.refreshToken) {
    account.refreshToken = vault.seal(renewed.refreshToken);
  }
  account.expiresAt = renewed.expiresAt || null;
  if (renewed.refreshExpiresAt) {
    account.refreshExpiresAt = renewed.refreshExpiresAt;
  }
  if (renewed.grantedScopes?.length) {
    account.grantedScopes = renewed.grantedScopes;
    account.missingScopes = platforms.missingScopesFor(
      account.platform,
      renewed.grantedScopes,
    );
  }
  account.status = account.missingScopes?.length
    ? "insufficientPermissions"
    : "connected";
  if (account.status === "connected") account.statusMessage = null;

  await account.save();
  return renewed.accessToken;
};

/**
 * The token to publish an asset with.
 *
 * On Facebook and Instagram a Page has its own access token which is not the
 * user's and cannot be derived from it, so it was stored with the asset at
 * consent time. Everywhere else the account's own token is the one.
 */
const assetTokenFor = async (account) => {
  const userToken = await accessTokenFor(account);

  if (!account.assetId) return userToken;
  const asset = (account.assets || []).find(
    (candidate) => candidate.id === account.assetId,
  );
  if (!asset || !asset.token) return userToken;

  try {
    return vault.open(asset.token) || userToken;
  } catch {
    return userToken;
  }
};

module.exports = {
  createPkcePair,
  createState,
  buildAuthorizeUrl,
  exchangeCode,
  refreshTokens,
  accessTokenFor,
  assetTokenFor,
  normaliseTokenResponse,
  isExpired,
  EXPIRY_SKEW_MS,
};
