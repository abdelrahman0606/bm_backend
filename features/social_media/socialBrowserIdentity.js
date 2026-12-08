const {
  browserLoginOf,
  cookieValue,
  remoteIdFromCookies,
} = require("./socialBrowserProfiles");
const { openPage } = require("./socialBrowserSessionManager");

/**
 * Who is signed in, and what they can publish to, read from inside the
 * logged-in page.
 *
 * Everything here runs in the page rather than from node, which is the whole
 * trick: a `fetch` issued by the document carries the session cookies, the
 * origin, the referer and the headers the site expects, so the site's own
 * front-end endpoints answer exactly as they do for the real user. Driving
 * them from node with a copied cookie header does not work on any of these
 * six.
 *
 * None of these endpoints is public or supported. They are what each site's
 * own web client calls, which makes them the most stable thing available —
 * they change when the site's front end changes, and not on a schedule
 * anyone publishes. So:
 *
 * - every reader is wrapped, and a failure is a note, not an exception;
 * - a missing display name is tolerated (the UI falls back to the handle,
 *   then to the platform label);
 * - a missing **id** is not, and fails the login, because the id is what
 *   makes re-signing-in update the existing account instead of adding a
 *   second row claiming the same profile. Four of the six carry it in a
 *   cookie, which is why only LinkedIn and YouTube depend on a reader here.
 */

/** Runs `fetch` inside the page and parses JSON, returning null on anything odd. */
const fetchJsonInPage = async (page, url, init = {}) => {
  try {
    return await page.evaluate(
      async (target, options) => {
        try {
          const response = await fetch(target, {
            credentials: "include",
            ...options,
          });
          if (!response.ok) return null;
          const text = await response.text();
          // LinkedIn and Google both prefix JSON with an anti-hijacking
          // guard that has to come off before it will parse.
          const cleaned = text.replace(/^\)\]\}'[^\n]*\n?/, "");
          return JSON.parse(cleaned);
        } catch {
          return null;
        }
      },
      url,
      init,
    );
  } catch {
    return null;
  }
};

/** The first non-empty string among its arguments, trimmed. */
const firstText = (...values) => {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
};

/** `urn:li:fs_miniProfile:ABC123` → `ABC123`. */
const lastUrnSegment = (urn) => {
  if (typeof urn !== "string" || !urn) return null;
  const parts = urn.split(":");
  return parts.length ? parts[parts.length - 1] || null : null;
};

// ─────────────────────────────── facebook ──────────────────────────────────

const identifyFacebook = async (page, jar) => {
  const notes = [];
  const remoteId = remoteIdFromCookies("facebook", jar);

  let displayName = null;
  let handle = null;
  let avatarUrl = null;

  try {
    await openPage(page, "https://www.facebook.com/me/");
    const read = await page.evaluate(() => {
      const canonical = document.querySelector('link[rel="canonical"]');
      const ogTitle = document.querySelector('meta[property="og:title"]');
      const ogImage = document.querySelector('meta[property="og:image"]');
      return {
        title: document.title || "",
        canonical: canonical ? canonical.getAttribute("href") : null,
        ogTitle: ogTitle ? ogTitle.getAttribute("content") : null,
        ogImage: ogImage ? ogImage.getAttribute("content") : null,
      };
    });

    // "Jane Doe | Facebook" — the separator is localised, so the suffix is
    // stripped by position rather than by matching the word.
    const fromTitle = String(read.title || "")
      .replace(/\s*[|\u2013\u2014-]\s*Facebook\s*$/i, "")
      .trim();

    displayName = firstText(read.ogTitle, fromTitle);
    avatarUrl = firstText(read.ogImage);

    if (read.canonical) {
      const match = /facebook\.com\/([^/?#]+)/i.exec(read.canonical);
      const candidate = match ? decodeURIComponent(match[1]) : null;
      // `profile.php` is the id-based URL, not a vanity name.
      if (candidate && candidate !== "profile.php") handle = candidate;
    }
  } catch (error) {
    notes.push(`Could not read the Facebook profile name: ${error.message}`);
  }

  return { remoteId, displayName, handle, avatarUrl, notes };
};

/**
 * Paths on facebook.com that are the site itself rather than somebody's Page.
 *
 * The Pages screen carries Facebook's own links as well as the user's Pages —
 * the left-hand rail, the footer, the standing promotion for Meta Business
 * Suite — and a scrape that cannot tell them apart saves one of them as the
 * account's publishing target. That is not hypothetical: a link to
 * `business.facebook.com/latest/...` reads as a Page whose id is `latest`,
 * named after whatever the anchor said, and the Business Suite composer for a
 * Page that does not exist never opens, so every post to that account fails.
 */
const FACEBOOK_RESERVED_PATHS = Object.freeze([
  "about", "ads", "adsmanager", "allactivity", "bookmarks", "business",
  "business_help", "campaign", "careers", "checkpoint", "codeofconduct",
  "creator", "creators", "dating", "developers", "directory", "events",
  "friends", "fundraisers", "games", "gaming", "groups", "hashtag", "help",
  "home", "jobs", "latest", "legal", "lite", "login", "marketplace", "me",
  "memories", "messages", "notifications", "page", "pages", "people", "photo",
  "photos", "places", "policies", "policy", "privacy", "profile.php", "reel",
  "reels", "reg", "saved", "search", "security", "settings", "share",
  "stories", "story", "support", "terms", "video", "videos", "watch",
  "weather", "whitehat",
]);

/**
 * Whether `id` could be a Page's own id or vanity name.
 *
 * Applied while scraping, and again to what was saved earlier: an account
 * whose chosen Page is one of Facebook's own paths was mis-read rather than
 * chosen, and that list is worth discarding and reading again instead of
 * publishing through.
 */
const isFacebookPageId = (id) => {
  const value = String(id || "").trim();
  if (!value) return false;
  // The stand-in for "publish as the signed-in profile", which is a target.
  if (value.startsWith("self:")) return true;
  if (!/^[A-Za-z0-9.\-_]{3,}$/.test(value)) return false;
  return !FACEBOOK_RESERVED_PATHS.includes(value.toLowerCase());
};

/**
 * The Pages this account administers.
 *
 * Facebook has no front-end endpoint for this that survives for long, so
 * this reads the Pages screen the user themselves would open. When it finds
 * nothing it says so and the caller falls back to the profile, rather than
 * leaving an account that cannot be published through.
 *
 * Finding nothing is the right answer for an account with no Pages, and the
 * reason this is strict about what counts as one: every rejected candidate
 * costs a Page that has to be chosen by hand, while every accepted
 * non-candidate is a target that silently cannot publish at all.
 */
const discoverFacebookPages = async (page) => {
  try {
    await openPage(page, "https://www.facebook.com/pages/?category=your_pages");
    const found = await page.evaluate((reserved) => {
      const blocked = new Set(reserved);
      const seen = new Map();

      for (const anchor of document.querySelectorAll("a[href]")) {
        let url;
        try {
          // Resolved against the document, so a relative "/mypage" counts.
          url = new URL(anchor.getAttribute("href"), document.baseURI);
        } catch {
          continue;
        }

        // Pages live on facebook.com itself. business.facebook.com is Meta
        // Business Suite, l.facebook.com is the outbound link shim, and
        // neither has a Page behind its first path segment.
        if (!/^(www\.|m\.|web\.|mbasic\.)?facebook\.com$/i.test(url.hostname)) {
          continue;
        }

        const name = (anchor.textContent || "").replace(/\s+/g, " ").trim();
        if (!name || name.length > 80) continue;

        const segments = url.pathname.split("/").filter(Boolean);
        let id = null;

        if (segments.length === 1 && segments[0] === "profile.php") {
          // The id-based address, which is what a Page without a vanity
          // name is linked by.
          const numeric = url.searchParams.get("id") || "";
          if (/^\d+$/.test(numeric)) id = numeric;
        } else if (segments.length === 1) {
          id = segments[0];
        } else if (segments.length === 3 && segments[0] === "pages") {
          // The older /pages/<name>/<id> form, still served for some Pages.
          if (/^\d+$/.test(segments[2])) id = segments[2];
        }

        if (!id) continue;
        if (!/^[A-Za-z0-9.\-_]{3,}$/.test(id)) continue;
        if (blocked.has(id.toLowerCase())) continue;
        if (!seen.has(id)) seen.set(id, name);
      }

      return [...seen.entries()].map(([id, name]) => ({ id, name }));
    }, [...FACEBOOK_RESERVED_PATHS]);

    if (!found.length) {
      return {
        assets: [],
        warning:
          "No Facebook Pages could be read from this account. Publishing " +
          "will use the signed-in profile.",
      };
    }
    return {
      assets: found.map((row) => ({
        id: row.id,
        name: row.name,
        kind: "page",
        isEligible: true,
      })),
      warning: null,
    };
  } catch (error) {
    return {
      assets: [],
      warning: `Could not read the Facebook Pages list: ${error.message}`,
    };
  }
};

// ────────────────────────────── instagram ──────────────────────────────────

const identifyInstagram = async (page, jar) => {
  const notes = [];
  const remoteId = remoteIdFromCookies("instagram", jar);

  // Instagram's own web client reads the signed-in user from here, and has
  // done for years. It is the one endpoint on this list that needs no
  // headers beyond the cookies.
  const shared = await fetchJsonInPage(
    page,
    "https://www.instagram.com/data/shared_data/",
  );
  const viewer = shared?.config?.viewer || null;

  if (!viewer) {
    notes.push("Could not read the Instagram profile name.");
  }

  return {
    remoteId: remoteId || firstText(viewer?.id),
    displayName: firstText(viewer?.full_name, viewer?.username),
    handle: firstText(viewer?.username),
    avatarUrl: firstText(viewer?.profile_pic_url_hd, viewer?.profile_pic_url),
    notes,
  };
};

// ─────────────────────────────────── x ─────────────────────────────────────

const identifyX = async (page, jar) => {
  const notes = [];
  const remoteId = remoteIdFromCookies("x", jar);

  let handle = null;
  let displayName = null;
  let avatarUrl = null;

  try {
    const read = await page.evaluate(() => {
      // The profile link in the left-hand nav is the one element on this
      // page with a stable test id that carries the handle.
      const link = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
      const href = link ? link.getAttribute("href") : null;
      const image = link ? link.querySelector("img") : null;
      const switcher = document.querySelector(
        '[data-testid="SideNav_AccountSwitcher_Button"]',
      );
      return {
        href,
        avatar: image ? image.getAttribute("src") : null,
        switcherText: switcher ? (switcher.textContent || "").trim() : null,
      };
    });

    if (read.href) handle = read.href.replace(/^\//, "").split(/[/?#]/)[0] || null;
    avatarUrl = firstText(read.avatar);

    // The switcher reads "Display Name @handle"; the name is what precedes
    // the handle, when both are there.
    if (read.switcherText && handle) {
      const cut = read.switcherText.indexOf(`@${handle}`);
      if (cut > 0) displayName = read.switcherText.slice(0, cut).trim() || null;
    }
  } catch (error) {
    notes.push(`Could not read the X profile name: ${error.message}`);
  }

  return {
    remoteId,
    displayName: displayName || handle,
    handle,
    avatarUrl,
    notes,
  };
};

// ──────────────────────────────── tiktok ───────────────────────────────────

const identifyTiktok = async (page, jar) => {
  const notes = [];
  const fromCookie = remoteIdFromCookies("tiktok", jar);

  let user = null;
  try {
    user = await page.evaluate(() => {
      const script = document.getElementById(
        "__UNIVERSAL_DATA_FOR_REHYDRATION__",
      );
      if (!script) return null;
      try {
        const data = JSON.parse(script.textContent || "{}");
        const scope = data["__DEFAULT_SCOPE__"] || {};
        return scope["webapp.app-context"]?.user || null;
      } catch {
        return null;
      }
    });
  } catch (error) {
    notes.push(`Could not read the TikTok profile name: ${error.message}`);
  }

  if (!user) notes.push("Could not read the TikTok profile name.");

  return {
    remoteId: firstText(user?.uid) || fromCookie,
    displayName: firstText(user?.nickName, user?.uniqueId),
    handle: firstText(user?.uniqueId),
    avatarUrl: firstText(user?.avatarUrl, user?.avatarThumb),
    notes,
  };
};

// ─────────────────────────────── linkedin ──────────────────────────────────

/** LinkedIn's CSRF token is its `JSESSIONID` cookie, quotes and all. */
const linkedinCsrf = (jar) => {
  const raw = cookieValue(jar, "JSESSIONID");
  return raw ? raw.replace(/"/g, "") : null;
};

const identifyLinkedin = async (page, jar) => {
  const notes = [];
  const csrf = linkedinCsrf(jar);

  const me = csrf
    ? await fetchJsonInPage(page, "https://www.linkedin.com/voyager/api/me", {
        headers: {
          "csrf-token": csrf,
          accept: "application/vnd.linkedin.normalized+json+2.1",
          "x-restli-protocol-version": "2.0.0",
        },
      })
    : null;

  // The normalized form puts the profile in `data`, the plain one at the
  // root. Both shapes are in the wild depending on the decoration.
  const profile = me?.data?.miniProfile || me?.miniProfile || null;
  if (!profile) {
    notes.push(
      "LinkedIn did not return the signed-in member. Sign in again and " +
        "make sure the LinkedIn tab finished loading before saving.",
    );
  }

  const first = firstText(profile?.firstName);
  const last = firstText(profile?.lastName);

  return {
    remoteId: lastUrnSegment(profile?.entityUrn || profile?.objectUrn),
    displayName: [first, last].filter(Boolean).join(" ") || null,
    handle: firstText(profile?.publicIdentifier),
    avatarUrl: null,
    notes,
  };
};

const discoverLinkedinOrganizations = async (page, jar) => {
  const csrf = linkedinCsrf(jar);
  if (!csrf) {
    return { assets: [], warning: "LinkedIn organisations could not be read." };
  }

  const response = await fetchJsonInPage(
    page,
    "https://www.linkedin.com/voyager/api/organization/companies" +
      "?q=viewerOrganizationAdmin&start=0&count=25",
    {
      headers: {
        "csrf-token": csrf,
        accept: "application/vnd.linkedin.normalized+json+2.1",
        "x-restli-protocol-version": "2.0.0",
      },
    },
  );

  const elements = response?.elements || response?.data?.elements || [];
  const assets = (Array.isArray(elements) ? elements : [])
    .map((row) => {
      const id = lastUrnSegment(row?.entityUrn || row?.objectUrn);
      const name = firstText(row?.name, row?.localizedName);
      if (!id || !name) return null;
      return {
        id,
        name,
        kind: "organization",
        isEligible: true,
        urn: `urn:li:organization:${id}`,
      };
    })
    .filter(Boolean);

  return {
    assets,
    warning: assets.length
      ? null
      : "No LinkedIn organisation pages were found. Publishing will use the " +
        "signed-in member profile.",
  };
};

// ─────────────────────────────── youtube ───────────────────────────────────

/**
 * Identity from YouTube's own innertube client.
 *
 * `ytcfg` is on every YouTube document and holds the API key and the client
 * context the page itself sends, so this is the same call the account menu
 * makes when a user clicks their avatar.
 */
const identifyYoutube = async (page) => {
  const notes = [];

  let read = null;
  try {
    read = await page.evaluate(async () => {
      /* global ytcfg */
      if (typeof ytcfg === "undefined" || !ytcfg?.get) return null;
      const key = ytcfg.get("INNERTUBE_API_KEY");
      const context = ytcfg.get("INNERTUBE_CONTEXT");
      if (!key || !context) return null;

      const loggedIn = ytcfg.get("LOGGED_IN");
      let menu = null;
      try {
        const response = await fetch(
          `/youtubei/v1/account/account_menu?key=${encodeURIComponent(key)}`,
          {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ context }),
          },
        );
        if (response.ok) menu = await response.json();
      } catch {
        menu = null;
      }

      return {
        loggedIn: loggedIn === true || loggedIn === "True",
        channelId: ytcfg.get("CHANNEL_ID") || null,
        delegated: ytcfg.get("DELEGATED_SESSION_ID") || null,
        menu,
      };
    });
  } catch (error) {
    notes.push(`Could not read the YouTube account: ${error.message}`);
  }

  if (!read) {
    return {
      remoteId: null,
      displayName: null,
      handle: null,
      avatarUrl: null,
      notes: notes.length ? notes : ["YouTube did not expose its page context."],
    };
  }

  // The account menu nests the active account in a header renderer whose
  // exact path has moved before, so it is searched for rather than indexed.
  const header = findAccountHeader(read.menu);

  return {
    // The channel id is the identity that matters: an upload belongs to a
    // channel, not to the Google account above it.
    remoteId: firstText(header?.channelId, read.channelId, read.delegated),
    displayName: firstText(
      header?.accountName?.simpleText,
      header?.accountName?.runs?.[0]?.text,
    ),
    handle: firstText(
      header?.channelHandle?.simpleText,
      header?.channelHandle?.runs?.[0]?.text,
      header?.email?.simpleText,
    ),
    avatarUrl: firstText(header?.accountPhoto?.thumbnails?.[0]?.url),
    notes,
  };
};

/** Finds the first `accountItemSectionHeaderRenderer`-ish node in a tree. */
const findAccountHeader = (node, depth = 0) => {
  if (!node || typeof node !== "object" || depth > 8) return null;
  if (node.accountName || node.channelHandle) return node;
  for (const value of Object.values(node)) {
    if (!value || typeof value !== "object") continue;
    const found = findAccountHeader(value, depth + 1);
    if (found) return found;
  }
  return null;
};

const discoverYoutubeChannels = async (page, identity) => {
  // The channel the account is acting as is the one that can upload. A
  // Google account with several channels switches between them in the
  // browser, and that choice is part of the saved profile — so the signed-in
  // channel is the asset, and switching is done by signing in again.
  if (!identity?.remoteId) {
    return { assets: [], warning: "No YouTube channel could be read." };
  }
  return {
    assets: [
      {
        id: identity.remoteId,
        name: identity.displayName || identity.handle || "YouTube channel",
        kind: "channel",
        isEligible: true,
        avatarUrl: identity.avatarUrl || null,
      },
    ],
    warning: null,
  };
};

// ─────────────────────────────── dispatch ──────────────────────────────────

/**
 * Who is signed in on this page.
 *
 * Always resolves. `remoteId` being null is the one answer the caller must
 * act on, and it means the session could not be attributed to an account.
 */
const identify = async (page, platform, jar) => {
  switch (platform) {
    case "facebook":
      return identifyFacebook(page, jar);
    case "instagram":
      return identifyInstagram(page, jar);
    case "x":
      return identifyX(page, jar);
    case "tiktok":
      return identifyTiktok(page, jar);
    case "linkedin":
      return identifyLinkedin(page, jar);
    case "youtube":
      return identifyYoutube(page, jar);
    default:
      return {
        remoteId: null,
        displayName: null,
        handle: null,
        avatarUrl: null,
        notes: [`${platform} cannot be connected through a browser session.`],
      };
  }
};

/**
 * What this session can publish to.
 *
 * Never throws and never returns an empty list without saying why: an
 * account with no asset on a network that publishes through one is connected
 * and unusable, and the user has to be told which of the two happened.
 */
const discoverAssets = async (page, platform, { jar, identity } = {}) => {
  const login = browserLoginOf(platform);
  if (!login) return { assets: [], warning: null };

  try {
    switch (platform) {
      case "facebook":
        return await discoverFacebookPages(page);
      case "linkedin":
        return await discoverLinkedinOrganizations(page, jar);
      case "youtube":
        return await discoverYoutubeChannels(page, identity);
      default:
        // Instagram, X and TikTok publish as the signed-in profile itself.
        return { assets: [], warning: null };
    }
  } catch (error) {
    return {
      assets: [],
      warning: `Could not read what this account can publish to: ${error.message}`,
    };
  }
};

/**
 * The stand-in asset for an account that publishes as itself.
 *
 * Every network in this feature is marked as publishing through an asset or
 * not, and the four that are would otherwise be saved as "connected but not
 * publishable" — which is wrong here: a browser session posts as whoever is
 * signed in, and that is a real target with a real name.
 */
const selfAsset = (identity, platform) => ({
  id: `self:${identity?.remoteId || platform}`,
  name: identity?.displayName || identity?.handle || browserLoginOf(platform)?.label,
  kind: "profile",
  isEligible: true,
  avatarUrl: identity?.avatarUrl || null,
});

module.exports = {
  identify,
  discoverAssets,
  selfAsset,
  isFacebookPageId,
  fetchJsonInPage,
  linkedinCsrf,
};
