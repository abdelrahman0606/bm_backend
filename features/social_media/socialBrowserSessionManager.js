const os = require("os");
const path = require("path");
const fs = require("fs/promises");
const puppeteer = require("puppeteer");

const {
  browserLoginOf,
  DEFAULT_USER_AGENT,
  looksLoggedOut,
} = require("./socialBrowserProfiles");

/**
 * One persistent Chrome profile per (user, network), and the only place that
 * drives it.
 *
 * This is the same arrangement the WhatsApp feature already runs
 * (`features/whatsapp/wppSessionManager.js`): a real browser per user, kept
 * on disk between runs, so a session survives a restart of this process. The
 * differences are deliberate:
 *
 * **One profile per network, not per user.** Six networks in one profile
 * would share a cookie jar, and signing out of one would be able to take
 * another with it. They are also opened and closed on completely different
 * schedules.
 *
 * **Access is serialised per profile.** Chrome will not open the same user
 * data directory twice, and a second launch does not fail cleanly — it
 * corrupts the first. Every caller therefore goes through [withPage], which
 * queues on the profile key.
 *
 * **Nothing here decides anything.** It launches, applies a jar, navigates,
 * reads a jar back and closes. What a session means, and what to do when it
 * is dead, belongs to `socialBrowserLoginService`.
 */

/** Where profiles live. Beside the WhatsApp ones, for one thing to back up. */
const profilesRoot = () =>
  process.env.SOCIAL_BROWSER_PROFILES_DIR ||
  (os.platform() === "win32" ? "D:\\ChromeProfiles" : "/tmp/ChromeProfiles");

/** The profile directory for one user on one network. */
const profileDirFor = (userId, platform) =>
  path.join(profilesRoot(), `SocialProfile_${String(userId)}_${platform}`);

/** A browser left open with nothing to do is closed after this long. */
const IDLE_MS = Number(process.env.SOCIAL_BROWSER_IDLE_MS || 2 * 60 * 1000);

/** How long a single navigation may take before it is a failure. */
const NAV_TIMEOUT_MS = Number(process.env.SOCIAL_BROWSER_NAV_TIMEOUT_MS || 45000);

/**
 * Headless unless told otherwise.
 *
 * A visible window is the thing to reach for while debugging a selector on a
 * developer machine; on a server there is no display to put it on.
 */
const isHeadful = () =>
  String(process.env.SOCIAL_BROWSER_HEADFUL || "").toLowerCase() === "true";

const launchArgs = () => {
  const args = [
    // Chrome advertises itself as automated otherwise, which is the first
    // thing every one of these sites checks for.
    "--disable-blink-features=AutomationControlled",
    "--disable-dev-shm-usage",
    "--window-size=1366,900",
    "--disable-features=IsolateOrigins,site-per-process",
    "--lang=en-US,en",
  ];
  if (os.platform() === "linux") {
    args.push(
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-gpu",
      "--no-zygote",
    );
  }
  return args;
};

/** key → { browser, lastUsedAt, timer } */
const open = new Map();
/** key → Promise, the tail of that profile's queue. */
const queues = new Map();

const keyFor = (userId, platform) => `${String(userId)}:${platform}`;

const launch = async (userId, platform) => {
  const userDataDir = profileDirFor(userId, platform);
  await fs.mkdir(userDataDir, { recursive: true });

  const browser = await puppeteer.launch({
    headless: isHeadful() ? false : true,
    userDataDir,
    args: launchArgs(),
    defaultViewport: { width: 1366, height: 900 },
    // A browser that dies with the parent leaves a locked profile behind.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });

  return browser;
};

const closeEntry = async (key) => {
  const entry = open.get(key);
  if (!entry) return;
  open.delete(key);
  if (entry.timer) clearTimeout(entry.timer);
  try {
    await entry.browser.close();
  } catch (error) {
    console.error(`[social-browser] closing ${key} failed:`, error.message);
  }
};

const scheduleIdleClose = (key) => {
  const entry = open.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    closeEntry(key).catch(() => {});
  }, IDLE_MS);
  // An idle timer must never be the reason the process stays alive.
  if (typeof entry.timer.unref === "function") entry.timer.unref();
};

const browserFor = async (userId, platform) => {
  const key = keyFor(userId, platform);
  const existing = open.get(key);
  if (existing && existing.browser.connected) {
    existing.lastUsedAt = Date.now();
    return existing.browser;
  }
  if (existing) await closeEntry(key);

  const browser = await launch(userId, platform);
  open.set(key, { browser, lastUsedAt: Date.now(), timer: null });

  // Chrome can also be closed from the outside — a crash, or a developer
  // closing a headful window. Forget it rather than hand it out again.
  browser.on("disconnected", () => {
    const entry = open.get(key);
    if (entry && entry.browser === browser) {
      if (entry.timer) clearTimeout(entry.timer);
      open.delete(key);
    }
  });

  return browser;
};

/**
 * Runs `work` against a page in this user's profile for this network.
 *
 * Serialised per profile: calls queue rather than run together, because they
 * share one Chrome. The page is always closed; the browser is left open for
 * the next caller and closed on an idle timer.
 */
const withPage = async (userId, platform, work) => {
  const key = keyFor(userId, platform);
  const previous = queues.get(key) || Promise.resolve();

  const run = previous.catch(() => {}).then(async () => {
    const browser = await browserFor(userId, platform);
    const page = await browser.newPage();
    try {
      page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
      page.setDefaultTimeout(NAV_TIMEOUT_MS);
      return await work(page, browser);
    } finally {
      try {
        await page.close();
      } catch {
        /* the browser may already be gone; nothing to do about it */
      }
      scheduleIdleClose(key);
    }
  });

  queues.set(key, run);
  try {
    return await run;
  } finally {
    // Only clear the tail if nobody queued behind us.
    if (queues.get(key) === run) queues.delete(key);
  }
};

/**
 * Puts a captured session into the profile.
 *
 * The user agent is set from the client's own, so the session is presented
 * by something that looks like the browser that created it. It is the one
 * part of the client's fingerprint that can be carried across, and it is
 * worth carrying: a jar created in Chrome on Windows and replayed by a
 * headless Chrome advertising a different build is a combination these sites
 * treat as suspicious.
 */
const applySession = async (page, { cookies, storage, userAgent }) => {
  await page.setUserAgent(userAgent || DEFAULT_USER_AGENT);
  await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });

  const jar = Array.isArray(cookies) ? cookies.filter(Boolean) : [];
  if (jar.length) {
    // One call: setCookie is a round trip to the browser each time, and six
    // networks' jars run to dozens of cookies.
    await page.browser().setCookie(...jar);
  }

  // localStorage can only be written from a document on that origin, so each
  // origin needs a visit. None of the six strictly needs this today, which is
  // why a failure here is a note rather than an error.
  const origins = storage && typeof storage === "object" ? storage : {};
  for (const [origin, entries] of Object.entries(origins)) {
    if (!entries || typeof entries !== "object") continue;
    try {
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await page.evaluate((pairs) => {
        for (const [name, value] of Object.entries(pairs)) {
          try {
            window.localStorage.setItem(name, String(value));
          } catch {
            /* quota or a blocked origin; the session rarely depends on it */
          }
        }
      }, entries);
    } catch (error) {
      console.error(
        `[social-browser] localStorage for ${origin} failed:`,
        error.message,
      );
    }
  }
};

/**
 * Reads the session back out of the profile.
 *
 * Called after every successful use, because these sites rotate their session
 * cookies: keeping the jar the client first sent would mean replaying a stale
 * one until it was refused.
 */
const captureSession = async (page, platform) => {
  const login = browserLoginOf(platform);
  if (!login) return [];

  const all = await page.browser().cookies();
  const hosts = login.cookieOrigins
    .map((origin) => {
      try {
        return new URL(origin).hostname;
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  // Keep anything on or under one of the login's own hosts. Matching on the
  // suffix is what keeps `.facebook.com` and `www.facebook.com` both in.
  return all
    .filter((cookie) => {
      const domain = String(cookie.domain || "").replace(/^\./, "");
      return hosts.some((host) => host === domain || host.endsWith(`.${domain}`));
    })
    .map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || "/",
      secure: Boolean(cookie.secure),
      httpOnly: Boolean(cookie.httpOnly),
      ...(cookie.expires && cookie.expires > 0
        ? { expires: Math.floor(cookie.expires) }
        : {}),
      ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
    }));
};

/**
 * Goes to a network page and says where it actually landed.
 *
 * Every one of these sites answers a logged-out request with a redirect to
 * its own login page rather than an error, so the landing URL is the signal
 * — `response.ok()` is true either way.
 */
const openPage = async (page, url, { waitUntil = "domcontentloaded" } = {}) => {
  let status = null;
  try {
    const response = await page.goto(url, { waitUntil });
    status = response ? response.status() : null;
  } catch (error) {
    // A navigation can be aborted by the site's own client-side redirect,
    // which is not a failure to reach it — the URL below is what matters.
    if (!/net::ERR_ABORTED|Navigation timeout/i.test(error.message)) throw error;
  }
  return { url: page.url(), status };
};

/**
 * Whether the profile is signed in to this network right now.
 *
 * Two signals, both needed: the URL we were left on, and the cookies the
 * browser still holds. A site can serve its logged-in URL to a dead session
 * and then empty the jar, and a jar can survive a redirect to a checkpoint.
 */
const checkSignedIn = async (page, platform) => {
  const login = browserLoginOf(platform);
  if (!login) return { signedIn: false, reason: "unsupported", url: page.url() };

  const landed = await openPage(page, login.homeUrl);

  if (looksLoggedOut(platform, landed.url)) {
    return { signedIn: false, reason: "redirectedToLogin", url: landed.url };
  }

  const jar = await captureSession(page, platform);
  const names = new Set(jar.map((cookie) => cookie.name));
  const missing = login.requiredCookies.filter((name) => !names.has(name));
  if (missing.length) {
    return { signedIn: false, reason: "cookiesDropped", missing, url: landed.url };
  }

  return { signedIn: true, url: landed.url, cookies: jar };
};

/** Closes this user's browser for one network, if one is open. */
const close = (userId, platform) => closeEntry(keyFor(userId, platform));

/** Closes every open browser. Called on shutdown. */
const closeAll = async () => {
  await Promise.all([...open.keys()].map((key) => closeEntry(key)));
};

/**
 * Removes the profile from disk entirely.
 *
 * This is what "forget this account" has to mean: the cookie jar in the
 * database is only a copy, and leaving the profile behind would leave a
 * signed-in browser on the server after the user asked for it to be gone.
 */
const forgetProfile = async (userId, platform) => {
  await close(userId, platform);
  const dir = profileDirFor(userId, platform);
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch (error) {
    // Windows holds the directory briefly after Chrome exits. One retry is
    // enough in practice, and a leftover directory is reused, not duplicated.
    await new Promise((resolve) => setTimeout(resolve, 750));
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch (second) {
      console.error(
        `[social-browser] could not remove ${dir}:`,
        second.message || error.message,
      );
    }
  }
};

/** What is open, for the overview endpoint. */
const openProfiles = () =>
  [...open.entries()].map(([key, entry]) => ({
    key,
    lastUsedAt: new Date(entry.lastUsedAt).toISOString(),
    connected: entry.browser.connected,
  }));

module.exports = {
  profilesRoot,
  profileDirFor,
  withPage,
  applySession,
  captureSession,
  openPage,
  checkSignedIn,
  close,
  closeAll,
  forgetProfile,
  openProfiles,
  IDLE_MS,
  NAV_TIMEOUT_MS,
};
