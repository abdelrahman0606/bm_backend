/**
 * What signing in to each network through a real browser involves.
 *
 * This is the browser-session counterpart to the OAuth catalogue in
 * `socialMediaPlatforms.js`, and it exists for the same reason: every
 * difference between the six networks is data in one file, so adding a
 * network is an entry here rather than a branch in the login service.
 *
 * The flow this describes, end to end:
 *
 *   1. The Flutter client opens `loginUrl` in its own webview, inside a
 *      storage profile of its own, and the user signs in there — on the
 *      network's real page, with the network's own 2FA and checkpoints.
 *   2. The client watches for `requiredCookies` to appear on `cookieOrigins`.
 *      Their presence is what "signed in" means; a URL match alone is not,
 *      because every one of these sites renders a logged-out home page at
 *      the same address.
 *   3. The client posts the cookie jar here. The backend replays it into that
 *      user's own persistent Chrome profile and checks the result with
 *      `identify`, so an account is only ever saved when the server itself
 *      has seen it logged in.
 *
 * Two things stated deliberately, because they are the honest limits of this
 * design:
 *
 * **A cookie jar is bound to more than the cookie.** Facebook and Instagram
 * in particular weigh the IP, the user agent and the TLS fingerprint of the
 * client presenting a session. Moving a jar from the user's machine to the
 * server is exactly the change those checks look for, so a session will
 * sometimes be refused on arrival or die days later. That is why the server
 * verifies before saving, why `userAgent` travels with the jar and is
 * re-used verbatim, and why a dead session sets the account to `expired`
 * with an instruction to sign in again rather than failing silently.
 *
 * **This is not an API.** None of these endpoints are documented or
 * supported, and driving a logged-in session this way is against the terms of
 * service of every network listed here. Selectors and in-page endpoints break
 * without notice, and an account used this way can be locked. Every scraper
 * is therefore written to fail soft and say what it could not read.
 */

/** The networks that can be connected by signing in through a browser. */
const BROWSER_PLATFORMS = Object.freeze([
  "facebook",
  "instagram",
  "x",
  "tiktok",
  "linkedin",
  "youtube",
]);

/**
 * A desktop Chrome user agent, used by both halves of the flow.
 *
 * The client sends the user agent its webview actually used and the server
 * replays that one; this is only the fallback for a client too old to send
 * it. It must stay a plausible current Chrome: a stale or obviously
 * automated agent is itself a signal these sites act on.
 */
const DEFAULT_USER_AGENT =
  process.env.SOCIAL_BROWSER_USER_AGENT ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BROWSER_LOGINS = Object.freeze({
  facebook: {
    platform: "facebook",
    label: "Facebook",
    loginUrl: "https://www.facebook.com/login",
    homeUrl: "https://www.facebook.com/",
    /** Where the session cookies live. The client harvests each of these. */
    cookieOrigins: ["https://www.facebook.com"],
    /**
     * `c_user` is the account id and `xs` is the session secret. Facebook
     * sets `c_user` on its own at some points in the login flow, so both are
     * required: `c_user` alone is a half-finished login, not a session.
     */
    requiredCookies: ["c_user", "xs"],
    /** Cookies worth keeping beyond the required ones, where present. */
    sessionCookies: ["c_user", "xs", "fr", "datr", "sb", "presence"],
    storageOrigins: [],
    /** The account id is in a cookie here, so identity never has to guess. */
    remoteIdCookie: "c_user",
    /** Reaching one of these server-side means the session did not survive. */
    loggedOutUrlPatterns: ["/login", "/checkpoint", "/recover"],
    /** Facebook publishes through a Page, so the Pages list matters. */
    discoversAssets: true,
    assetKind: "page",
  },

  instagram: {
    platform: "instagram",
    label: "Instagram",
    loginUrl: "https://www.instagram.com/accounts/login/",
    homeUrl: "https://www.instagram.com/",
    cookieOrigins: ["https://www.instagram.com"],
    requiredCookies: ["sessionid", "ds_user_id"],
    sessionCookies: ["sessionid", "ds_user_id", "csrftoken", "mid", "ig_did"],
    storageOrigins: [],
    remoteIdCookie: "ds_user_id",
    loggedOutUrlPatterns: ["/accounts/login", "/challenge", "/accounts/suspended"],
    discoversAssets: false,
    assetKind: "profile",
  },

  x: {
    platform: "x",
    label: "X",
    loginUrl: "https://x.com/i/flow/login",
    homeUrl: "https://x.com/home",
    /**
     * Both hosts: the account still serves cookies on twitter.com and a
     * session harvested from only one of them can arrive incomplete.
     */
    cookieOrigins: ["https://x.com", "https://twitter.com"],
    /** `auth_token` is the session; `ct0` is the CSRF token every write needs. */
    requiredCookies: ["auth_token", "ct0"],
    sessionCookies: ["auth_token", "ct0", "twid", "guest_id", "kdt"],
    storageOrigins: [],
    /** `twid` holds the numeric id, url-encoded as `u%3D<id>`. */
    remoteIdCookie: "twid",
    loggedOutUrlPatterns: ["/i/flow/login", "/login", "/account/access"],
    discoversAssets: false,
    assetKind: "profile",
  },

  tiktok: {
    platform: "tiktok",
    label: "TikTok",
    loginUrl: "https://www.tiktok.com/login",
    homeUrl: "https://www.tiktok.com/",
    cookieOrigins: ["https://www.tiktok.com"],
    requiredCookies: ["sessionid"],
    sessionCookies: [
      "sessionid",
      "sessionid_ss",
      "sid_tt",
      "uid_tt",
      "sid_guard",
      "tt_csrf_token",
      "msToken",
    ],
    storageOrigins: [],
    /** TikTok's own per-account hash. Stable across logins, unlike sessionid. */
    remoteIdCookie: "uid_tt",
    loggedOutUrlPatterns: ["/login", "/captcha"],
    discoversAssets: false,
    assetKind: "profile",
  },

  linkedin: {
    platform: "linkedin",
    label: "LinkedIn",
    loginUrl: "https://www.linkedin.com/login",
    homeUrl: "https://www.linkedin.com/feed/",
    cookieOrigins: ["https://www.linkedin.com"],
    /**
     * `li_at` is the session. `JSESSIONID` is also the CSRF token LinkedIn's
     * own front end sends as `csrf-token`, which is how identity is read
     * below — so it is required, not merely kept.
     */
    requiredCookies: ["li_at", "JSESSIONID"],
    sessionCookies: ["li_at", "JSESSIONID", "liap", "bcookie", "bscookie", "li_rm"],
    storageOrigins: [],
    /** No id in any cookie: identity has to come from the page. */
    remoteIdCookie: null,
    loggedOutUrlPatterns: ["/login", "/checkpoint", "/uas/login"],
    /** Organisation pages are publishing targets here. */
    discoversAssets: true,
    assetKind: "organization",
  },

  youtube: {
    platform: "youtube",
    label: "YouTube",
    loginUrl:
      "https://accounts.google.com/ServiceLogin?service=youtube&continue=" +
      encodeURIComponent("https://www.youtube.com/"),
    homeUrl: "https://www.youtube.com/",
    /**
     * Google splits a session across hosts: the `__Secure-*PSID` family is set
     * on `.google.com` while YouTube reads its own copies. Harvesting all
     * three origins is what makes the jar work after the move.
     */
    cookieOrigins: [
      "https://www.youtube.com",
      "https://accounts.google.com",
      "https://www.google.com",
    ],
    requiredCookies: ["SID", "SAPISID"],
    sessionCookies: [
      "SID",
      "HSID",
      "SSID",
      "APISID",
      "SAPISID",
      "__Secure-1PSID",
      "__Secure-3PSID",
      "__Secure-1PAPISID",
      "__Secure-3PAPISID",
      "LOGIN_INFO",
      "PREF",
    ],
    storageOrigins: [],
    remoteIdCookie: null,
    loggedOutUrlPatterns: ["accounts.google.com", "/signin"],
    /** A Google account can own several channels, and they are the targets. */
    discoversAssets: true,
    assetKind: "channel",
  },
});

const isBrowserPlatform = (value) =>
  typeof value === "string" && BROWSER_PLATFORMS.includes(value);

/** The login description for a platform, or null when it has none. */
const browserLoginOf = (platform) => BROWSER_LOGINS[platform] || null;

/**
 * The login description as the client needs it.
 *
 * Only what the client must act on: where to go, which cookies prove a
 * session, which origins to harvest. Nothing here is a secret, and the
 * client is not trusted with any of it — the server re-checks the session
 * itself before an account is saved.
 */
const describeBrowserLogin = (platform, { userAgent } = {}) => {
  const login = browserLoginOf(platform);
  if (!login) return null;
  return {
    platform: login.platform,
    label: login.label,
    loginUrl: login.loginUrl,
    homeUrl: login.homeUrl,
    cookieOrigins: [...login.cookieOrigins],
    requiredCookies: [...login.requiredCookies],
    storageOrigins: [...login.storageOrigins],
    userAgent: userAgent || DEFAULT_USER_AGENT,
  };
};

/**
 * One cookie, as puppeteer wants it and as the database keeps it.
 *
 * The client sends what its webview gave it, which is a different shape on
 * each platform it runs on, so everything here is defensive. A cookie with
 * no name or no value is dropped rather than stored: it cannot contribute to
 * a session and it would only ever be noise in the jar.
 */
const normaliseCookie = (raw, origin) => {
  if (!raw || typeof raw !== "object") return null;

  const name = String(raw.name ?? "").trim();
  if (!name) return null;

  const value = raw.value == null ? "" : String(raw.value);
  if (!value) return null;

  let host = "";
  try {
    host = new URL(origin || "https://example.invalid").hostname;
  } catch {
    host = "";
  }

  // A webview reports the domain with or without the leading dot, and
  // sometimes not at all. Chrome needs one, so the origin's host is the
  // fallback rather than an error.
  const domain = String(raw.domain ?? "").trim() || host;
  if (!domain) return null;

  const cookie = {
    name,
    value,
    domain,
    path: String(raw.path ?? "/").trim() || "/",
    secure: raw.secure === true || raw.isSecure === true,
    httpOnly: raw.httpOnly === true || raw.isHttpOnly === true,
  };

  // `expires` is seconds since the epoch for puppeteer, while the client may
  // send milliseconds, an ISO string, or nothing at all for a session cookie.
  const expiry = raw.expires ?? raw.expiresDate ?? raw.expirationDate ?? null;
  if (expiry != null && expiry !== "") {
    const asNumber = Number(expiry);
    if (Number.isFinite(asNumber) && asNumber > 0) {
      cookie.expires = asNumber > 1e11 ? Math.floor(asNumber / 1000) : asNumber;
    } else {
      const parsed = Date.parse(String(expiry));
      if (Number.isFinite(parsed)) cookie.expires = Math.floor(parsed / 1000);
    }
  }

  const sameSite = String(raw.sameSite ?? "").trim().toLowerCase();
  if (sameSite === "lax") cookie.sameSite = "Lax";
  else if (sameSite === "strict") cookie.sameSite = "Strict";
  else if (sameSite === "none") cookie.sameSite = "None";

  // Chrome rejects a `SameSite=None` cookie that is not also secure, and
  // rejecting it would quietly cost us the session.
  if (cookie.sameSite === "None") cookie.secure = true;

  return cookie;
};

/**
 * The whole jar the client sent, cleaned up and de-duplicated.
 *
 * Later entries win on a `(name, domain, path)` collision, which is what a
 * client that harvested overlapping origins produces — and the later harvest
 * is the fresher one.
 */
const normaliseCookieJar = (entries) => {
  if (!Array.isArray(entries)) return [];

  const byKey = new Map();
  for (const entry of entries) {
    const origin =
      entry && typeof entry === "object" ? entry.origin || entry.url : null;
    const cookie = normaliseCookie(entry, origin);
    if (!cookie) continue;
    byKey.set(`${cookie.name}\u0000${cookie.domain}\u0000${cookie.path}`, cookie);
  }
  return [...byKey.values()];
};

/** The names in a jar, for checking a session without reading its values. */
const cookieNamesIn = (jar) =>
  new Set((Array.isArray(jar) ? jar : []).map((cookie) => cookie?.name).filter(Boolean));

/**
 * Which of the cookies that prove a session are absent.
 *
 * The caller turns this into the message the user reads, so it stays a list
 * of names rather than a sentence.
 */
const missingRequiredCookies = (platform, jar) => {
  const login = browserLoginOf(platform);
  if (!login) return [];
  const present = cookieNamesIn(jar);
  return login.requiredCookies.filter((name) => !present.has(name));
};

/** The value of one cookie in a jar, or null. */
const cookieValue = (jar, name) => {
  const match = (Array.isArray(jar) ? jar : []).find(
    (cookie) => cookie?.name === name,
  );
  return match ? String(match.value ?? "") || null : null;
};

/**
 * The network's own id for the account, where a cookie carries it.
 *
 * X stores it url-encoded inside a compound value (`u%3D1234567`), which is
 * why this is a function per platform rather than a plain cookie read.
 */
const remoteIdFromCookies = (platform, jar) => {
  const login = browserLoginOf(platform);
  if (!login?.remoteIdCookie) return null;

  const raw = cookieValue(jar, login.remoteIdCookie);
  if (!raw) return null;

  if (platform === "x") {
    const decoded = decodeURIComponent(raw);
    const match = /u=(\d+)/.exec(decoded);
    return match ? match[1] : null;
  }
  return raw.trim() || null;
};

/**
 * Whether a URL the server landed on means the session did not survive.
 *
 * Matched as a substring on purpose: these sites append query strings and
 * locale segments freely, and a pattern that has to match the whole URL ends
 * up missing the redirect it was written for.
 */
const looksLoggedOut = (platform, url) => {
  const login = browserLoginOf(platform);
  if (!login || !url) return false;
  const haystack = String(url);
  return login.loggedOutUrlPatterns.some((pattern) => haystack.includes(pattern));
};

module.exports = {
  BROWSER_PLATFORMS,
  BROWSER_LOGINS,
  DEFAULT_USER_AGENT,
  isBrowserPlatform,
  browserLoginOf,
  describeBrowserLogin,
  normaliseCookie,
  normaliseCookieJar,
  cookieNamesIn,
  missingRequiredCookies,
  cookieValue,
  remoteIdFromCookies,
  looksLoggedOut,
};
