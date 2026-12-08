const crypto = require("crypto");

const ApiError = require("../../utils/apiError");
const User = require("../users/userModel");

const browser = require("./socialBrowserSessionManager");
const events = require("./socialMediaEvents");
const platforms = require("./socialMediaPlatforms");
const profiles = require("./socialBrowserProfiles");
const scrape = require("./socialBrowserIdentity");
const vault = require("./socialTokenVault");
const { SocialAccount } = require("./socialAccountModel");
const { SocialBrowserLogin } = require("./socialBrowserLoginModel");

/**
 * Connecting an account by signing in to the network in a real browser.
 *
 * The division of labour, which is the whole design:
 *
 * **The app signs in.** It opens the network's own login page in its own
 * webview, in a storage profile of its own, and the user authenticates there
 * — password, 2FA, checkpoints and all. The server never sees a credential
 * and never asks for one. It cannot: nobody can reach a browser running on
 * the server, which is exactly why the sign-in has to happen in the app.
 *
 * **The server owns the session.** The app hands over the cookie jar once.
 * From then on the session lives in that user's own persistent Chrome profile
 * on this server, and everything done with the account is done by that
 * browser. The jar on the account row is the copy that survives a restart.
 *
 * **An account is saved only after the server has seen it work.** The jar is
 * replayed, the network is loaded, and the signed-in identity is read back
 * before anything is written. A jar that arrives dead — and some will, see
 * below — fails the connect with a message telling the user to sign in
 * again, instead of saving an account that cannot publish.
 *
 * The honest limits, stated once here because they shape every decision in
 * this file:
 *
 * - **Sessions move badly.** These networks weigh the IP, the user agent and
 *   the device of whoever presents a session. Carrying a jar from the user's
 *   machine to this server is the exact change they look for. The user agent
 *   travels with the jar and is replayed verbatim, which helps; the IP cannot
 *   be, which is why `expired` is a normal outcome here and not a bug.
 * - **This is against these networks' terms of service.** Automating a
 *   logged-in session is not a supported way to use any of the six, there is
 *   no contract behind it, and an account driven this way can be locked. The
 *   OAuth path in `socialAccountService` remains in place for anyone who
 *   wants the supported route.
 */

/** A sign-in is worth about fifteen minutes; 2FA and checkpoints take time. */
const LOGIN_TTL_MS = Number(
  process.env.SOCIAL_BROWSER_LOGIN_TTL_MS || 15 * 60 * 1000,
);

// ─────────────────────────────── plumbing ──────────────────────────────────

const newSessionId = () => crypto.randomBytes(32).toString("base64url");

const connectedByNameOf = async (userId) => {
  try {
    const user = await User.findById(userId).select("fullName email").lean();
    if (!user) return "";
    return (user.fullName || user.email || "").trim();
  } catch {
    return "";
  }
};

const clearOtherDefaults = async (userId, platform, keepId) => {
  await SocialAccount.updateMany(
    { userId, platform, _id: { $ne: keepId }, isDefault: true },
    { $set: { isDefault: false } },
  );
};

const requireBrowserPlatform = (platform) => {
  if (!profiles.isBrowserPlatform(platform)) {
    throw new ApiError(
      `${platform} cannot be connected by signing in to a browser.`,
      400,
    );
  }
};

/** The sealed jar on an account, opened. Empty when there is none. */
const openJar = (account) => {
  const sealed = account?.browserSession?.cookies;
  if (!sealed) return [];
  const raw = vault.open(sealed);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const openStorage = (account) => {
  const sealed = account?.browserSession?.storage;
  if (!sealed) return {};
  const raw = vault.open(sealed);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

/**
 * Writes a jar onto an account row, sealed.
 *
 * Called on every successful use, not only on connect: these networks rotate
 * their session cookies, and a stored jar that is never refreshed is a jar
 * that will one day be refused even though the live profile is fine.
 */
const storeJar = (account, { cookies, storage, userAgent }) => {
  const jar = Array.isArray(cookies) ? cookies : [];
  const existing = account.browserSession || {};

  account.browserSession = {
    cookies: jar.length ? vault.seal(JSON.stringify(jar)) : existing.cookies,
    storage:
      storage && Object.keys(storage).length
        ? vault.seal(JSON.stringify(storage))
        : existing.storage || null,
    userAgent: userAgent || existing.userAgent || profiles.DEFAULT_USER_AGENT,
    // Names only. Enough to see which cookie a network dropped, and never
    // enough to use the session.
    cookieNames: jar.map((cookie) => cookie.name).filter(Boolean),
    capturedAt: existing.capturedAt || new Date(),
    refreshedAt: new Date(),
    profileKey: browser.profileDirFor(account.userId, account.platform),
  };
  return account;
};

/** The wording for a session that did not survive the move, by reason. */
const deadSessionMessage = (platform, check) => {
  const label = platforms.definitionOf(platform)?.label || platform;

  if (check?.reason === "cookiesDropped") {
    // Named, and named grammatically: this message is the difference between
    // "sign in again" and "this will never work from here", and a user
    // forwarding it to whoever runs the server should not have to decode it.
    const missing = check.missing || [];
    const names =
      missing.length === 0
        ? ""
        : missing.length === 1
          ? ` (${missing[0]} is gone)`
          : ` (${missing.slice(0, -1).join(", ")} and ${
              missing[missing.length - 1]
            } are gone)`;
    return (
      `${label} dropped this session as soon as the server used it${names}. ` +
      "This usually means it will only accept a sign-in from the same " +
      "device and network. Try signing in again."
    );
  }
  if (check?.reason === "redirectedToLogin") {
    return (
      `${label} asked the server to sign in again, so the session did not ` +
      "survive being moved. Try signing in again, and leave the page open " +
      "until it finishes loading."
    );
  }
  return `${label} did not accept this session. Try signing in again.`;
};

// ─────────────────────────────── the flow ──────────────────────────────────

/**
 * Starts a sign-in and tells the client what to open and what to watch for.
 *
 * Nothing returned here is a secret, and the client is not trusted with any
 * of it: `completeLogin` re-checks the session itself. The handle exists so
 * that what comes back can be tied to a user, a network and a moment.
 */
const startLogin = async (
  userId,
  { platform, accountId = null, client = "", userAgent = "" } = {},
) => {
  requireBrowserPlatform(platform);

  // Repairing a specific account: it has to be one of this user's, and on
  // the network they are signing in to.
  if (accountId) {
    const existing = await SocialAccount.findOne({ _id: accountId, userId });
    if (!existing) {
      throw new ApiError("That social media account was not found.", 404);
    }
    if (existing.platform !== platform) {
      throw new ApiError(
        "That account is on a different network than the sign-in asked for.",
        400,
      );
    }
  }

  const requestedUserAgent = String(userAgent || "").trim() ||
    profiles.DEFAULT_USER_AGENT;
  const sessionId = newSessionId();
  const expiresAt = new Date(Date.now() + LOGIN_TTL_MS);

  await SocialBrowserLogin.create({
    sessionId,
    userId,
    platform,
    accountId: accountId || null,
    requestedUserAgent,
    client: String(client || "").trim(),
    expiresAt,
  });

  return {
    sessionId,
    expiresAt: expiresAt.toISOString(),
    ...profiles.describeBrowserLogin(platform, { userAgent: requestedUserAgent }),
  };
};

/**
 * Takes the captured session, proves it works, and saves the account.
 *
 * The order matters and is the point: claim the handle, check the jar is
 * even a session, replay it on the server, confirm the server is signed in,
 * read who it is signed in as, and only then write a row. Each step refuses
 * with something the user can act on.
 */
const completeLogin = async (
  userId,
  { sessionId, cookies, storage = {}, userAgent = "" } = {},
) => {
  const flow = await SocialBrowserLogin.findOne({ sessionId });
  if (!flow || String(flow.userId) !== String(userId)) {
    throw new ApiError("That sign-in was not found. Start it again.", 404);
  }
  if (flow.expiresAt.getTime() < Date.now()) {
    throw new ApiError("That sign-in took too long and has expired. Try again.", 400);
  }

  const { platform } = flow;
  const jar = profiles.normaliseCookieJar(cookies);

  /*
   * Shape first, and deliberately before the handle is claimed.
   *
   * Nothing is consumed by this check — no browser, no write, nothing at the
   * network — so failing it must not cost the user their sign-in. Claiming
   * first would mean a jar that arrived one cookie short sent them back to
   * the start of a flow they had actually completed.
   */
  const missing = profiles.missingRequiredCookies(platform, jar);
  if (missing.length) {
    const label = platforms.definitionOf(platform)?.label || platform;
    throw new ApiError(
      `That ${label} sign-in did not complete: the session is missing ` +
        `${missing.join(", ")}. Sign in fully in the window, wait for the ` +
        "page to load, and try again.",
      400,
    );
  }

  // Single use, claimed before the jar is replayed: two clients finishing at
  // once must not both write. Past this point a failure does cost the handle,
  // which is right — every way past here ends in the user signing in again.
  const claimed = await SocialBrowserLogin.findOneAndUpdate(
    { _id: flow._id, usedAt: null },
    { $set: { usedAt: new Date(), reportedUserAgent: String(userAgent || "") } },
    { new: true },
  );
  if (!claimed) {
    throw new ApiError("That sign-in was already completed.", 409);
  }

  const presentedAgent =
    String(userAgent || "").trim() ||
    flow.requestedUserAgent ||
    profiles.DEFAULT_USER_AGENT;

  const outcome = await browser.withPage(userId, platform, async (page) => {
    await browser.applySession(page, {
      cookies: jar,
      storage,
      userAgent: presentedAgent,
    });

    const check = await browser.checkSignedIn(page, platform);
    if (!check.signedIn) {
      return { ok: false, check };
    }

    const identity = await scrape.identify(page, platform, check.cookies);
    const discovered = await scrape.discoverAssets(page, platform, {
      jar: check.cookies,
      identity,
    });

    // Read the jar back once more: identity and discovery both navigate, and
    // these sites hand out fresh session cookies as they go.
    const finalJar = await browser.captureSession(page, platform);

    return {
      ok: true,
      identity,
      discovered,
      cookies: finalJar.length ? finalJar : check.cookies,
    };
  });

  if (!outcome.ok) {
    throw new ApiError(deadSessionMessage(platform, outcome.check), 400);
  }

  const { identity, discovered } = outcome;
  if (!identity.remoteId) {
    const label = platforms.definitionOf(platform)?.label || platform;
    throw new ApiError(
      `Signed in to ${label}, but the server could not read which account ` +
        "it is. The connection was not saved — try again, and let the page " +
        "finish loading before saving.",
      502,
    );
  }

  const remoteId = String(identity.remoteId);

  /*
   * The row this session belongs to.
   *
   * By remote account rather than by asset, unlike the OAuth path: a browser
   * session is the account, and which Page or channel it publishes to is a
   * choice recorded on that one row. An OAuth row for the same account is
   * reused and switched over — it is the same account, connected a different
   * way, and two rows claiming it would both be offered in the composer.
   */
  const filter = flow.accountId
    ? { _id: flow.accountId, userId }
    : { userId, platform, remoteId };

  let account = await SocialAccount.findOne(filter).select(
    "+accessToken +refreshToken +assets.token +browserSession.cookies " +
      "+browserSession.storage",
  );

  const isNew = !account;
  if (isNew) {
    account = new SocialAccount({ userId, platform, remoteId });
    account.connectedByName = await connectedByNameOf(userId);
  }

  const wasOAuth = account.authMethod === "oauth" && Boolean(account.accessToken);

  account.remoteId = remoteId;
  account.authMethod = "browserSession";
  account.displayName =
    identity.displayName ||
    identity.handle ||
    account.displayName ||
    platforms.definitionOf(platform)?.label ||
    "Account";
  if (identity.handle) account.handle = identity.handle;
  if (identity.avatarUrl) account.avatarUrl = identity.avatarUrl;

  // There is no token any more, and leaving one behind would let the API
  // publisher pick this account up and publish through a grant the user
  // thinks they replaced.
  account.accessToken = null;
  account.refreshToken = null;
  account.expiresAt = null;
  account.refreshExpiresAt = null;

  // Scopes are an OAuth idea. A session either works or it does not, and
  // claiming a missing scope here would render an instruction the user
  // cannot act on.
  account.grantedScopes = [];
  account.missingScopes = [];

  account.connectedAt = account.connectedAt || new Date();
  account.lastVerifiedAt = new Date();

  storeJar(account, {
    cookies: outcome.cookies,
    storage,
    userAgent: presentedAgent,
  });

  const found = discovered.assets || [];
  const assets = found.length ? found : [scrape.selfAsset(identity, platform)];

  account.assets = assets.map((asset) => ({
    id: asset.id,
    name: asset.name,
    kind: asset.kind,
    avatarUrl: asset.avatarUrl || null,
    isEligible: asset.isEligible !== false,
    ineligibleReason: asset.ineligibleReason || null,
    urn: asset.urn || null,
    // A browser session carries no per-asset token: the Page is published to
    // by being the signed-in user who administers it.
    token: null,
  }));

  const eligible = account.assets.filter((asset) => asset.isEligible !== false);
  const kept = account.assetId
    ? account.assets.find((asset) => asset.id === account.assetId)
    : null;

  if (kept) {
    account.assetName = kept.name;
    account.assetKind = kept.kind;
  } else if (eligible.length === 1) {
    account.assetId = eligible[0].id;
    account.assetName = eligible[0].name;
    account.assetKind = eligible[0].kind;
  } else if (eligible.length > 1) {
    // Several Pages: the user chooses, and the card says so rather than
    // silently picking the first.
    account.assetId = null;
    account.assetName = null;
    account.assetKind = null;
  }

  account.status = "connected";
  account.statusMessage = account.assetId
    ? null
    : `Choose which ${
        platforms.definitionOf(platform)?.assetKind || "page"
      } to publish to before using this account.`;

  if (discovered.warning && account.assetId) {
    account.statusMessage = discovered.warning;
  }

  const others = await SocialAccount.countDocuments({
    userId,
    platform,
    _id: { $ne: account._id },
    status: { $nin: ["disconnected"] },
  });
  if (others === 0) account.isDefault = true;

  await account.save();
  if (account.isDefault) await clearOtherDefaults(userId, platform, account._id);

  const payload = account.toPublicJson();
  events.accountUpdated(userId, payload);

  const notes = [...(identity.notes || [])];
  if (discovered.warning) notes.push(discovered.warning);
  if (wasOAuth) {
    notes.push(
      "This account was connected with an app permission before; it now uses " +
        "the browser session instead, and the old permission was discarded.",
    );
  }

  return {
    account: payload,
    assets: account.toPublicAssets(),
    grantedScopes: [],
    missingScopes: [],
    ...(notes.length ? { warning: notes.join(" ") } : {}),
  };
};

// ───────────────────────────── using a session ─────────────────────────────

/**
 * Runs `work` on a page signed in as this account.
 *
 * This is the entry point anything that drives the account goes through —
 * checking it, and publishing through it once that is built. It re-applies
 * the stored jar every time rather than trusting the profile on disk: a
 * profile can be wiped, and a jar refreshed by another instance is the newer
 * truth.
 *
 * The refreshed jar is written back, so a session that the network rotates
 * stays usable.
 */
const withSignedInPage = async (userId, account, work) => {
  const platform = account.platform;
  requireBrowserPlatform(platform);

  const jar = openJar(account);
  if (!jar.length) {
    throw new ApiError(
      `There is no saved ${
        platforms.definitionOf(platform)?.label || platform
      } session for this account. Sign in again.`,
      409,
    );
  }

  return browser.withPage(userId, platform, async (page, chrome) => {
    await browser.applySession(page, {
      cookies: jar,
      storage: openStorage(account),
      userAgent: account.browserSession?.userAgent,
    });

    const check = await browser.checkSignedIn(page, platform);
    if (!check.signedIn) {
      const error = new ApiError(deadSessionMessage(platform, check), 401);
      error.needsConsent = true;
      throw error;
    }

    const result = await work(page, chrome);

    // Best effort: the work succeeded, and failing to save a fresher jar
    // must not undo that.
    try {
      const refreshed = await browser.captureSession(page, platform);
      if (refreshed.length) {
        storeJar(account, {
          cookies: refreshed,
          userAgent: account.browserSession?.userAgent,
        });
        await account.save();
      }
    } catch (error) {
      console.error(
        `[social-browser] could not refresh the ${platform} jar:`,
        error.message,
      );
    }

    return result;
  });
};

/**
 * Checks a browser-session account and updates what we know about it.
 *
 * The counterpart of `socialAccountService.verifyAccount` for accounts with
 * no token. A dead session is `expired` with an instruction, which is the
 * same conclusion the OAuth path reaches for a refused grant — the client
 * renders one state for both.
 */
const verifySession = async (userId, account) => {
  try {
    const identity = await withSignedInPage(userId, account, (page) =>
      scrape.identify(page, account.platform, openJar(account)),
    );

    if (identity?.displayName) account.displayName = identity.displayName;
    if (identity?.handle) account.handle = identity.handle;
    if (identity?.avatarUrl) account.avatarUrl = identity.avatarUrl;
    account.status = "connected";
    account.statusMessage = account.assetId
      ? null
      : account.statusMessage || null;
    account.lastVerifiedAt = new Date();
    await account.save();

    const payload = account.toPublicJson();
    events.accountUpdated(userId, payload);
    return payload;
  } catch (error) {
    if (error.isKeyFailure) throw error;

    account.status = error.needsConsent ? "expired" : "error";
    account.statusMessage = error.message;
    await account.save();
    events.accountNeedsAttention(userId, account.toPublicJson());
    return account.toPublicJson();
  }
};

/**
 * Signs the server's browser out and forgets the session.
 *
 * Both halves matter. Clearing the row without wiping the profile leaves a
 * signed-in Chrome on the server after the user asked for the account to be
 * gone; wiping the profile without clearing the row leaves a jar that would
 * sign straight back in.
 */
const forgetSession = async (userId, account, { signOut = true } = {}) => {
  if (signOut) {
    try {
      await withSignedInPage(userId, account, async (page) => {
        // Where the network has a plain sign-out URL, use it: it invalidates
        // the session on their side too, which a local wipe cannot.
        const urls = {
          facebook: "https://www.facebook.com/logout.php",
          instagram: "https://www.instagram.com/accounts/logout/",
          x: "https://x.com/logout",
          tiktok: "https://www.tiktok.com/logout",
          linkedin: "https://www.linkedin.com/m/logout/",
          youtube: "https://accounts.google.com/Logout",
        };
        const url = urls[account.platform];
        if (url) await browser.openPage(page, url);
      });
    } catch (error) {
      // A session already dead is exactly when this fails, and the local
      // state must still end up disconnected.
      console.error(
        `[social-browser] sign-out of ${account.platform} failed:`,
        error.message,
      );
    }
  }

  await browser.forgetProfile(userId, account.platform);
  account.browserSession = null;
  return account;
};

module.exports = {
  LOGIN_TTL_MS,
  startLogin,
  completeLogin,
  withSignedInPage,
  verifySession,
  forgetSession,
  openJar,
  openStorage,
  storeJar,
  deadSessionMessage,
};
