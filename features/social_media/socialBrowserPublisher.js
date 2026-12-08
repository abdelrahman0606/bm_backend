const browser = require("./socialBrowserSessionManager");
const composer = require("./socialBrowserComposer");
const scrape = require("./socialBrowserIdentity");
const platforms = require("./socialMediaPlatforms");
const postContent = require("./socialPostContent");
const storage = require("./socialMediaStorage");

/**
 * Publishing by driving the network's own signed-in page.
 *
 * The counterpart of `socialNetworkPublisher` for accounts connected by
 * signing in to a browser, and deliberately the same shape: one entry point,
 * `{externalPostId, externalUrl, notes}` on success, a thrown failure
 * carrying `message`, `code` and `isRetryable` otherwise. The worker in
 * `socialPublishService` therefore treats both kinds of account identically
 * — it picks a publisher and reads one result.
 *
 * What is different, and why the code looks the way it does:
 *
 * **There is no response to read.** An API answers with the id of the thing
 * it created. A composer closes. So "did it publish?" is a question about
 * the page afterwards, and the signal is chosen per network to be one that
 * cannot be true of a failed post — for Facebook, the composer closing,
 * which it does not do while the post is unsent; for Instagram, its own
 * confirmation screen, which the wizard only reaches once the share went
 * through.
 *
 * **There is often no post id at all.** Where the page offers no address for
 * what was just published, this returns `externalPostId: null` with a note
 * saying the post went out and its link could not be read. That is honest
 * and already understood upstream: TikTok's API publisher returns the same
 * for its own reasons, and the worker records it as published.
 *
 * **Bytes become files.** A file input takes a path, so every attachment is
 * resolved and written to disk before the browser is opened, and the staged
 * files are removed afterwards whatever happened.
 *
 * **Nothing is retried inside a flow.** A composer left half-filled is not a
 * state to recover from: it is abandoned, the page is closed, and the whole
 * target is retried from the top if the failure was retryable. Which is also
 * why a flow never clicks the submit button twice.
 */

/** How long a video upload may take to show in the composer. */
const UPLOAD_TIMEOUT_MS = Number(
  process.env.SOCIAL_BROWSER_UPLOAD_TIMEOUT_MS || 5 * 60 * 1000,
);

/** How long to wait for the composer to close after submitting. */
const SUBMIT_TIMEOUT_MS = Number(
  process.env.SOCIAL_BROWSER_SUBMIT_TIMEOUT_MS || 90 * 1000,
);

/**
 * The budget for a composer that belongs to a Page rather than to a feed.
 *
 * Meta Business Suite and LinkedIn's Page admin view are both separate, and
 * slower, applications than the feed they sit beside, so each gets half again
 * the usual step budget — derived from it rather than written as a number, so
 * one environment variable still moves every wait together.
 */
const PAGE_COMPOSER_TIMEOUT_MS = Math.round(composer.STEP_TIMEOUT_MS * 1.5);

const fail = composer.stepFailure;

/** The text a composer receives: the caption, with the link in it. */
const captionWithLink = (content, capabilities) => {
  const text = content.renderedCaption || "";
  if (!content.link || !capabilities.linkInCaption) return text;
  if (text.includes(content.link)) return text;
  return text ? `${text}\n${content.link}` : content.link;
};

// ──────────────────── reading the page after submitting ────────────────────

/** How long to wait to land on the new post after following its link. */
const PERMALINK_TIMEOUT_MS = Math.round(composer.STEP_TIMEOUT_MS / 2);

/**
 * The address of the post that was just published, where the page offers one.
 *
 * X and LinkedIn both end a successful post with a confirmation that links to
 * it, and following that link leaves the browser on the post's own URL —
 * which is the only way anything in this file learns where a post ended up.
 * Facebook's and Instagram's composers simply close, and those flows report
 * no address at all.
 *
 * Returns null rather than throwing on anything unexpected: by the time this
 * runs the post is already published, and a target that failed here would be
 * retried into a duplicate for the sake of a link.
 */
const permalinkFrom = async (page, candidates, pattern) => {
  const landed = pattern.exec(page.url());
  if (landed) return landed;

  const link = await composer.firstMatch(page, candidates);
  if (!link) return null;
  await link.handle.click();

  const deadline = Date.now() + PERMALINK_TIMEOUT_MS;
  for (;;) {
    const match = pattern.exec(page.url());
    if (match) return match;
    if (Date.now() >= deadline) return null;
    // eslint-disable-next-line no-await-in-loop
    await composer.sleep(composer.POLL_MS);
  }
};

/**
 * What the page says after the post button was pressed.
 *
 * Two signals, whichever speaks first, in one wait: the network's own
 * confirmation (`selectors.sent`), and the composer being gone
 * (`selectors.closed`). Neither alone is enough — a toast lives a few seconds
 * and is easy to miss, and a composer can take its time closing — but
 * together they cover the ways a sent post announces itself, and neither is
 * true of a post still sitting unsent in an open composer.
 */
const outcomeAfterSubmit = async (page, selectors) => {
  const deadline = Date.now() + SUBMIT_TIMEOUT_MS;

  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const sent = await composer.firstMatch(page, selectors.sent);
    if (sent) return { sent: true, cleared: false };

    // eslint-disable-next-line no-await-in-loop
    const stillOpen = await composer.firstMatch(page, selectors.closed);
    if (!stillOpen) return { sent: false, cleared: true };

    if (Date.now() >= deadline) return { sent: false, cleared: false };
    // eslint-disable-next-line no-await-in-loop
    await composer.sleep(composer.POLL_MS);
  }
};

// ════════════════════════════════ Facebook ═════════════════════════════════

/**
 * Where this account's posts are written.
 *
 * A browser session posts as whoever is signed in, so the account's chosen
 * asset decides which composer to open: the feed composer posts as the
 * person, and a Page needs Business Suite, which is a different application
 * with a different composer. The distinction is the `self:` asset id that
 * `socialBrowserIdentity.selfAsset` writes for an account with no Page.
 */
const facebookComposerFor = (account) => {
  const assetId = account.assetId || "";
  if (!assetId || assetId.startsWith("self:")) {
    return {
      group: "facebook",
      url: "https://www.facebook.com/",
      as: "your own profile",
    };
  }

  // An asset id that is one of Facebook's own paths was read from the site's
  // chrome rather than chosen by anybody, and Business Suite has no composer
  // for a Page that does not exist. Said here, where it can name what to do
  // about it, instead of as a composer that never opens — and not quietly
  // redirected to the profile, which would publish to a different audience
  // than the account says it publishes to.
  if (!scrape.isFacebookPageId(assetId)) {
    throw fail(
      `This account publishes to “${account.assetName || assetId}”, which is ` +
        "not a Facebook Page: it was misread from Facebook's own menus when " +
        "the account was connected. Open this account's publishing targets to " +
        "read them again, then choose a Page or your own profile.",
      { code: "fb_asset_not_a_page", isRetryable: false },
    );
  }

  const asset = (account.assets || []).find((row) => row.id === assetId);
  return {
    group: "facebookBusiness",
    url: composer.selectorsFor("facebookBusiness").composerUrl(assetId),
    as: asset?.name ? `the Page “${asset.name}”` : "the selected Page",
  };
};

/**
 * Writes one post into Facebook's composer and sends it.
 *
 * The order is the order a person would use, and it matters: the caption
 * goes in before the attachments, because the composer moves focus to the
 * media tray once a file is attached and typing afterwards lands in a
 * caption field that belongs to the picture rather than the post.
 */
const publishFacebook = async ({ page, account, content, files }) => {
  const notes = [];
  const where = facebookComposerFor(account);
  const selectors = composer.selectorsFor(where.group);
  const capabilities = composer.capabilitiesOf("facebook");

  await browser.openPage(page, where.url);

  // The feed composer has to be opened; Business Suite opens on it already.
  if (selectors.openComposer) {
    await composer.clickAny(page, selectors.openComposer, {
      step: "the box that opens the composer",
    });
  }

  const box = await composer.waitForAny(page, selectors.composerDialog, {
    step: "Facebook's post composer",
    ...(where.group === "facebookBusiness"
      ? { timeout: PAGE_COMPOSER_TIMEOUT_MS }
      : {}),
  }).catch((error) => {
    if (where.group !== "facebookBusiness") throw error;
    // Business Suite is where a Page is posted from, and it is the one part
    // of this flow that cannot be checked without a Page to post to. A user
    // should not be left retrying it: tell them the two things that do work.
    throw fail(
      `Facebook's business composer did not open for ${where.as}, so nothing ` +
        "was published. Publish this account as your own profile instead, or " +
        "connect the Page with an app permission.",
      { code: "fb_business_composer_missing", isRetryable: false },
    );
  });

  const text = captionWithLink(content, capabilities);
  if (text) await composer.typeInto(page, box.handle, text);

  if (files.length) {
    // Optional: some rollouts put the file input in the composer from the
    // start, and clicking a button that is not there must not fail the post.
    await composer.clickAny(page, selectors.attachMedia, {
      step: "the Photo/video button",
      optional: true,
      timeout: 5000,
    });

    await composer.uploadInto(page, selectors.fileInput, files, {
      step: "Facebook's file picker",
    });

    // A thumbnail is the proof Facebook took the file. Submitting before it
    // appears publishes the caption on its own, which cannot be undone by
    // adding the picture afterwards.
    const attached = await composer.waitForAny(page, selectors.mediaAttached, {
      step: "the attachment preview",
      timeout: UPLOAD_TIMEOUT_MS,
      optional: true,
    });
    if (!attached) {
      throw fail(
        "Facebook did not show the attachment in the composer, so nothing " +
          "was published rather than publish the text without it.",
        { code: "fb_media_not_attached" },
      );
    }
  }

  await composer.clickAny(page, selectors.submit, {
    step: "the Post button",
  });

  // ── did it go? ──
  if (where.group === "facebookBusiness") {
    const confirmed = await composer.waitForAny(page, selectors.published, {
      step: "Business Suite's confirmation",
      timeout: SUBMIT_TIMEOUT_MS,
      optional: true,
    });
    if (!confirmed) {
      const error = await composer.firstMatch(page, selectors.error);
      throw fail(
        error
          ? "Facebook's business composer reported a problem and the post " +
              "was not published."
          : "Facebook did not confirm the post, so it is not certain it was " +
              "published. Check the Page before publishing again.",
        { code: "fb_business_not_confirmed", isRetryable: false },
      );
    }
  } else {
    const closed = await composer.waitForGone(page, selectors.closed, {
      timeout: SUBMIT_TIMEOUT_MS,
    });
    if (!closed) {
      /*
       * The composer is still there, and what that means decides whether this
       * may be retried — which matters more here than anywhere else in the
       * flow, because an automatic retry of a post that did go out is a
       * duplicate on somebody's feed that this server cannot take back.
       *
       * With Facebook's own error on screen, the post was refused and not
       * sent: retrying is safe and usually right. With no error, the only
       * honest statement is that it is not certain — so the target fails, is
       * not retried, and says to check the account.
       */
      const refused = await composer.firstMatch(page, selectors.error);
      if (refused) {
        throw fail(
          "Facebook refused the post and left the composer open. Nothing was " +
            "published.",
          { code: "fb_composer_open" },
        );
      }
      throw fail(
        "Facebook's composer did not close, so it is not certain whether the " +
          "post was sent. Check the account before publishing this again.",
        { code: "fb_composer_not_closed", isRetryable: false },
      );
    }
  }

  notes.push(
    `Published to Facebook as ${where.as} by the signed-in browser. ` +
      "Facebook's composer does not report the new post's address, so there " +
      "is no link to it here.",
  );

  if (content.firstComment) {
    notes.push(
      "The first comment was not posted: a browser session publishes the " +
        "post itself and nothing else.",
    );
  }

  return { externalPostId: null, externalUrl: null, notes };
};

// ════════════════════════════════ Instagram ════════════════════════════════

/**
 * How many screens the create wizard may put between the files and the
 * caption. Two today (crop, then filters), three when it offers to trim a
 * video; the limit only stops a redesign turning the walk into a loop.
 */
const INSTAGRAM_MAX_NEXT_STEPS = 4;

/**
 * The budget for one probe while walking the wizard.
 *
 * Shorter than a step's own timeout on purpose: these are questions asked
 * repeatedly ("is the caption box here yet?"), and the patient wait happens
 * once, at the end, where it can fail with the name of the step.
 */
const WIZARD_PROBE_MS = Math.round(composer.STEP_TIMEOUT_MS / 4);

/**
 * Who the post will appear as.
 *
 * For every network except Facebook, a browser session posts as the account
 * that is signed in and there is nothing to choose: Instagram's create dialog
 * and X's composer have no Business Suite equivalent. So this is for the
 * note, not for routing — but it is worth saying, because an account
 * connected by signing in is the one case where the user cannot see from the
 * server which profile the browser holds.
 */
const signedInAs = (account) => {
  if (account.handle) return `@${String(account.handle).replace(/^@/, "")}`;
  const asset = (account.assets || []).find((row) => row.id === account.assetId);
  return asset?.name || account.displayName || "the signed-in account";
};

/**
 * Walks Instagram's create wizard and shares one post.
 *
 * The caption is typed *last* here, which is the opposite of Facebook and for
 * a reason that is not a preference: Instagram's caption box does not exist
 * until the files have been chosen and the wizard walked forward, so there is
 * no earlier moment to type it in.
 */
const publishInstagram = async ({ page, account, content, files }) => {
  const notes = [];
  const selectors = composer.selectorsFor("instagram");
  const capabilities = composer.capabilitiesOf("instagram");
  const who = signedInAs(account);

  // The wizard opens with a file picker, so a post with no file has nothing
  // to open it with. The gate refuses the text and link formats long before
  // this; what reaches here is a post whose attachments could not be staged.
  if (!files.length) {
    throw fail(
      "Instagram posts must have a picture or a video, and none of this " +
        "post's attachments could be prepared.",
      { code: "ig_no_media", isRetryable: false },
    );
  }

  await browser.openPage(page, selectors.url);

  await composer.clickAny(page, selectors.openComposer, {
    step: "Instagram's Create button",
  });

  // Create either opens the picker or a small menu — Post, Reel, Live —
  // depending on the rollout. Asking which happened is cheaper than guessing:
  // the menu is only clicked when the picker did not appear by itself.
  const picker = await composer.waitForAny(page, selectors.picker, {
    step: "Instagram's upload screen",
    timeout: WIZARD_PROBE_MS,
    optional: true,
  });
  if (!picker) {
    await composer.clickAny(page, selectors.createMenuPost, {
      step: "Post in Instagram's Create menu",
      timeout: WIZARD_PROBE_MS,
      optional: true,
    });
    await composer.waitForAny(page, selectors.picker, {
      step: "Instagram's upload screen",
    });
  }

  await composer.uploadInto(page, selectors.fileInput, files, {
    step: "Instagram's file picker",
  });

  // "Video posts are now shared as reels." A dialog with one button, which
  // blocks the wizard until it is dismissed — and which only video sees.
  await composer.clickAny(page, selectors.dismissNotice, {
    step: "Instagram's reel notice",
    timeout: WIZARD_PROBE_MS,
    optional: true,
  });

  const attached = await composer.waitForAny(page, selectors.mediaAttached, {
    step: "Instagram's crop screen",
    timeout: UPLOAD_TIMEOUT_MS,
    optional: true,
  });
  if (!attached) {
    throw fail(
      "Instagram did not take the upload, so the post was abandoned at the " +
        "first screen and nothing was published.",
      { code: "ig_media_not_attached" },
    );
  }

  // Forward to the caption screen. Pressing Next while there is a Next to
  // press survives a rollout that adds or removes a screen; counting clicks
  // would not.
  const probeCaption = () =>
    composer.waitForAny(page, selectors.captionBox, {
      timeout: WIZARD_PROBE_MS,
      optional: true,
    });

  let caption = await probeCaption();
  for (let step = 0; !caption && step < INSTAGRAM_MAX_NEXT_STEPS; step += 1) {
    // eslint-disable-next-line no-await-in-loop
    const moved = await composer.clickAny(page, selectors.next, {
      step: "Instagram's Next button",
      timeout: WIZARD_PROBE_MS,
      optional: true,
    });
    if (!moved) break;
    // eslint-disable-next-line no-await-in-loop
    caption = await probeCaption();
  }
  if (!caption) {
    // One patient look, which fails naming the step it could not reach.
    caption = await composer.waitForAny(page, selectors.captionBox, {
      step: "Instagram's caption box",
    });
  }

  const text = captionWithLink(content, capabilities);
  if (text) await composer.typeInto(page, caption.handle, text);

  await composer.clickAny(page, selectors.submit, {
    step: "Instagram's Share button",
  });

  // ── did it go? ──
  const confirmed = await composer.waitForAny(page, selectors.shared, {
    step: "Instagram's confirmation",
    timeout: SUBMIT_TIMEOUT_MS,
    optional: true,
  });
  if (!confirmed) {
    /*
     * The same rule as Facebook's, for the same reason: a retry of a post
     * that did go out is a duplicate this server cannot take back. Instagram
     * showing its own error means the share was refused, so a retry is safe.
     * Anything else — the wizard sitting there, or gone without a word — is
     * uncertain, and uncertainty is not retried.
     */
    const refused = await composer.firstMatch(page, selectors.error);
    if (refused) {
      throw fail(
        "Instagram refused the post and left the create dialog open. Nothing " +
          "was published.",
        { code: "ig_share_refused" },
      );
    }
    throw fail(
      "Instagram did not confirm the post, so it is not certain whether it " +
        "was shared. Check the account before publishing this again.",
      { code: "ig_share_not_confirmed", isRetryable: false },
    );
  }

  notes.push(
    `Published to Instagram as ${who} by the signed-in browser. Instagram's ` +
      "create dialog does not report the new post's address, so there is no " +
      "link to it here.",
  );

  if (content.videos.length > 0 && content.format === "video") {
    notes.push(
      "Instagram shares a video posted from the web as a Reel; it will " +
        "appear in the account's Reels as well as its grid.",
    );
  }

  if (content.link) {
    notes.push(
      "A link in an Instagram caption is plain text rather than a link, so " +
        "the post's link was left out of the caption.",
    );
  }

  if (content.firstComment) {
    notes.push(
      "The first comment was not posted: a browser session publishes the " +
        "post itself and nothing else.",
    );
  }

  return { externalPostId: null, externalUrl: null, notes };
};

// ════════════════════════════════════ X ════════════════════════════════════

/** `https://x.com/<handle>/status/<id>` — the shape of an X post's address. */
const X_STATUS_URL = /https?:\/\/[^/\s]+\/[^/\s]+\/status\/(\d+)/;

/**
 * Writes one post into X's composer and sends it.
 *
 * The order is Facebook's — text first, then the files — because X's composer
 * is the same shape: one box, one tray, one button. What is X's own is the
 * waiting: the Post button is ignored while an upload is still running, so
 * the flow waits for the progress bar to go rather than for a thumbnail to
 * appear, and the post's address is read from the confirmation afterwards.
 */
const publishX = async ({ page, account, content, files }) => {
  const notes = [];
  const selectors = composer.selectorsFor("x");
  const capabilities = composer.capabilitiesOf("x");
  const who = signedInAs(account);

  // The modal composer is a URL, so there is no box to click open: one
  // navigation less to go wrong than Facebook's feed.
  await browser.openPage(page, selectors.composerUrl);

  const box = await composer.waitForAny(page, selectors.composerDialog, {
    step: "X's composer",
  });

  const text = captionWithLink(content, capabilities);
  if (text) await composer.typeInto(page, box.handle, text);

  if (files.length) {
    await composer.uploadInto(page, selectors.fileInput, files, {
      step: "X's file picker",
    });

    const attached = await composer.waitForAny(page, selectors.mediaAttached, {
      step: "X's attachment tray",
      timeout: UPLOAD_TIMEOUT_MS,
      optional: true,
    });
    if (!attached) {
      throw fail(
        "X did not show the attachment in the composer, so nothing was " +
          "published rather than post the text without it.",
        { code: "x_media_not_attached" },
      );
    }

    // X ignores Post while the upload is still running, and says nothing
    // about having ignored it. Waiting here is what keeps that from looking
    // like a post that vanished.
    const finished = await composer.waitForGone(page, selectors.uploading, {
      timeout: UPLOAD_TIMEOUT_MS,
    });
    if (!finished) {
      throw fail(
        "X had not finished uploading the attachment when the time ran out, " +
          "so nothing was published.",
        { code: "x_upload_unfinished" },
      );
    }
  }

  await composer.clickAny(page, selectors.submit, { step: "X's Post button" });

  // ── did it go? ──
  const outcome = await outcomeAfterSubmit(page, selectors);
  if (!outcome.sent && !outcome.cleared) {
    // The same rule as the other two: refused is retryable, uncertain is not.
    const refused = await composer.firstMatch(page, selectors.error);
    if (refused) {
      throw fail(
        "X refused the post and left it in the composer. Nothing was " +
          "published.",
        { code: "x_post_refused" },
      );
    }
    throw fail(
      "X neither confirmed the post nor cleared the composer, so it is not " +
        "certain whether it was sent. Check the account before publishing " +
        "this again.",
      { code: "x_post_not_confirmed", isRetryable: false },
    );
  }

  let externalPostId = null;
  let externalUrl = null;
  if (outcome.sent) {
    try {
      const match = await permalinkFrom(page, selectors.postLink, X_STATUS_URL);
      if (match) [externalUrl, externalPostId] = match;
    } catch {
      // The post is already out. A link that could not be read is a note.
    }
  }

  notes.push(
    externalUrl
      ? `Published to X as ${who} by the signed-in browser.`
      : `Published to X as ${who} by the signed-in browser. X's ` +
          "confirmation did not include a link to the post, so there is no " +
          "address here.",
  );

  if (!outcome.sent && outcome.cleared) {
    notes.push(
      "X's confirmation was not seen, but the composer was cleared, which it " +
        "is not when a post fails.",
    );
  }

  if (content.firstComment) {
    notes.push(
      "The first comment was not posted: a browser session publishes the " +
        "post itself, not a reply to it.",
    );
  }

  return { externalPostId, externalUrl, notes };
};

// ═══════════════════════════════ LinkedIn ══════════════════════════════════

/** `/feed/update/urn:li:activity:…` — the address of a LinkedIn post. */
const LINKEDIN_UPDATE_URL =
  /https?:\/\/[^/\s]+\/feed\/update\/(urn:li:[a-zA-Z]+:\d+)/;

/**
 * Where this account's posts are written.
 *
 * The same split as Facebook's, for the same reason: the feed composer posts
 * as the member who is signed in, and a company Page is posted to from its
 * own admin view. LinkedIn's feed composer does carry an author switcher, but
 * a dropdown is a worse thing to drive than a URL — and the asset id is
 * already the organisation's, whether it was saved as a number or a urn.
 */
const linkedinComposerFor = (account) => {
  const selectors = composer.selectorsFor("linkedin");
  const assetId = account.assetId || "";

  if (!assetId || assetId.startsWith("self:")) {
    return { url: selectors.feedUrl, asPage: false, as: "yourself" };
  }

  const asset = (account.assets || []).find((row) => row.id === assetId);
  return {
    url: selectors.adminUrl(assetId.split(":").pop()),
    asPage: true,
    as: asset?.name ? `the Page “${asset.name}”` : "the selected Page",
  };
};

/**
 * Writes one post into LinkedIn's composer and publishes it.
 *
 * Facebook's order — text, then the files — with LinkedIn's extra screen in
 * the middle: choosing files opens its image editor, and the Next that closes
 * that editor is what carries the previews back into the composer. The proof
 * the files landed is still a preview in the composer, so a rollout without
 * that screen costs nothing.
 */
const publishLinkedin = async ({ page, account, content, files }) => {
  const notes = [];
  const selectors = composer.selectorsFor("linkedin");
  const capabilities = composer.capabilitiesOf("linkedin");
  const where = linkedinComposerFor(account);
  const slower = where.asPage ? { timeout: PAGE_COMPOSER_TIMEOUT_MS } : {};

  await browser.openPage(page, where.url);

  const reachComposer = async () => {
    await composer.clickAny(page, selectors.openComposer, {
      step: "LinkedIn's Start a post box",
      ...slower,
    });
    return composer.waitForAny(page, selectors.composerDialog, {
      step: "LinkedIn's post composer",
      ...slower,
    });
  };

  const box = await reachComposer().catch((error) => {
    if (!where.asPage) throw error;
    // A Page's admin view is the one part of this flow that cannot be checked
    // without a Page to post to, so it fails with the two things that do work
    // rather than being retried into the same wall.
    throw fail(
      `LinkedIn's composer did not open for ${where.as}, so nothing was ` +
        "published. Publish this account as yourself instead, or connect the " +
        "Page with an app permission.",
      { code: "li_page_composer_missing", isRetryable: false },
    );
  });

  const text = captionWithLink(content, capabilities);
  if (text) await composer.typeInto(page, box.handle, text);

  if (files.length) {
    await composer.clickAny(page, selectors.attachMedia, {
      step: "LinkedIn's Add media button",
      optional: true,
      timeout: 5000,
    });

    await composer.uploadInto(page, selectors.fileInput, files, {
      step: "LinkedIn's file picker",
    });

    // LinkedIn's image editor, which a video and some rollouts skip.
    await composer.clickAny(page, selectors.editorNext, {
      step: "Next in LinkedIn's image editor",
      optional: true,
      timeout: WIZARD_PROBE_MS,
    });

    const attached = await composer.waitForAny(page, selectors.mediaAttached, {
      step: "the attachment preview",
      timeout: UPLOAD_TIMEOUT_MS,
      optional: true,
    });
    if (!attached) {
      throw fail(
        "LinkedIn did not show the attachment in the composer, so nothing " +
          "was published rather than post the text without it.",
        { code: "li_media_not_attached" },
      );
    }
  }

  await composer.clickAny(page, selectors.submit, {
    step: "LinkedIn's Post button",
  });

  // ── did it go? ──
  const outcome = await outcomeAfterSubmit(page, selectors);
  if (!outcome.sent && !outcome.cleared) {
    const refused = await composer.firstMatch(page, selectors.error);
    if (refused) {
      throw fail(
        "LinkedIn refused the post and left it in the composer. Nothing was " +
          "published.",
        { code: "li_post_refused" },
      );
    }
    throw fail(
      "LinkedIn neither confirmed the post nor closed the composer, so it is " +
        "not certain whether it was published. Check the account before " +
        "publishing this again.",
      { code: "li_post_not_confirmed", isRetryable: false },
    );
  }

  let externalPostId = null;
  let externalUrl = null;
  if (outcome.sent) {
    try {
      const match = await permalinkFrom(
        page,
        selectors.postLink,
        LINKEDIN_UPDATE_URL,
      );
      if (match) [externalUrl, externalPostId] = match;
    } catch {
      // The post is already out. A link that could not be read is a note.
    }
  }

  notes.push(
    externalUrl
      ? `Published to LinkedIn as ${where.as} by the signed-in browser.`
      : `Published to LinkedIn as ${where.as} by the signed-in browser. ` +
          "LinkedIn's confirmation did not include a link to the post, so " +
          "there is no address here.",
  );

  if (!outcome.sent && outcome.cleared) {
    notes.push(
      "LinkedIn's confirmation was not seen, but the composer closed, which " +
        "it does not do while a post is unsent.",
    );
  }

  if (content.firstComment) {
    notes.push(
      "The first comment was not posted: a browser session publishes the " +
        "post itself, not a comment on it.",
    );
  }

  return { externalPostId, externalUrl, notes };
};

// ════════════════════════════════ TikTok ═══════════════════════════════════

/**
 * Uploads one video to TikTok and submits it.
 *
 * The order is upside down compared with the other four, because TikTok's
 * page is: the upload comes first, and the caption box does not exist until
 * the video is on its way. Then two things that are TikTok's alone — the
 * caption has to be cleared before it is typed, because TikTok fills it with
 * the file's name, and a successful post is only *submitted*: TikTok
 * processes the video afterwards and it appears on the account when it is
 * ready.
 */
const publishTiktok = async ({ page, account, content, files }) => {
  const notes = [];
  const selectors = composer.selectorsFor("tiktok");
  const capabilities = composer.capabilitiesOf("tiktok");
  const who = signedInAs(account);

  // The gate refuses every format but video long before this; what reaches
  // here is a video post whose file could not be staged.
  if (!files.length) {
    throw fail(
      "A TikTok post needs a video, and this post's video could not be " +
        "prepared.",
      { code: "tt_no_video", isRetryable: false },
    );
  }

  await browser.openPage(page, selectors.uploadUrl);

  // The upload page is a page of its own, and a session TikTok does not like
  // lands somewhere else entirely rather than erroring.
  await composer.waitForAny(page, selectors.uploadPage, {
    step: "TikTok's upload page",
  });

  await composer.uploadInto(page, selectors.fileInput, files, {
    step: "TikTok's video picker",
  });

  // A video is the whole post here, so the wait is the work: TikTok ignores
  // Post while the file is still going up, exactly as X does.
  const finished = await composer.waitForGone(page, selectors.uploading, {
    timeout: UPLOAD_TIMEOUT_MS,
  });
  if (!finished) {
    throw fail(
      "TikTok had not finished uploading the video when the time ran out, so " +
        "nothing was published.",
      { code: "tt_upload_unfinished" },
    );
  }

  const preview = await composer.waitForAny(page, selectors.mediaAttached, {
    step: "TikTok's video preview",
    timeout: UPLOAD_TIMEOUT_MS,
    optional: true,
  });
  if (!preview) {
    throw fail(
      "TikTok did not show the uploaded video, so nothing was published " +
        "rather than submit a post with no video in it.",
      { code: "tt_video_not_attached" },
    );
  }

  // Only now does the caption box exist — and it already has the file's name
  // in it, so it is replaced rather than typed into.
  const box = await composer.waitForAny(page, selectors.captionBox, {
    step: "TikTok's caption box",
  });
  const text = captionWithLink(content, capabilities);
  await composer.typeInto(page, box.handle, text, { replace: true });

  await composer.clickAny(page, selectors.submit, {
    step: "TikTok's Post button",
  });

  // ── did it go? ──
  const outcome = await outcomeAfterSubmit(page, selectors);
  if (!outcome.sent && !outcome.cleared) {
    const refused = await composer.firstMatch(page, selectors.error);
    if (refused) {
      throw fail(
        "TikTok refused the video and kept it in the upload page. Nothing " +
          "was published.",
        { code: "tt_post_refused" },
      );
    }
    throw fail(
      "TikTok did not confirm the upload, so it is not certain whether the " +
        "video was submitted. Check the account before publishing this again.",
      { code: "tt_post_not_confirmed", isRetryable: false },
    );
  }

  notes.push(
    `Submitted to TikTok as ${who} by the signed-in browser. TikTok's upload ` +
      "page does not report the new post's address, so there is no link to " +
      "it here.",
  );

  // The same sentence the API publisher uses, because it is the same fact
  // about TikTok rather than a quirk of this path.
  notes.push(
    "TikTok finishes processing after the upload; the video appears on the " +
      "account once it is ready.",
  );

  if (!outcome.sent && outcome.cleared) {
    notes.push(
      "TikTok's confirmation was not seen, but the upload form was cleared, " +
        "which it does not do while a video is unsent.",
    );
  }

  if (content.link) {
    notes.push(
      "A link in a TikTok caption is plain text rather than a link, so the " +
        "post's link was left out of the caption.",
    );
  }

  if (content.firstComment) {
    notes.push(
      "The first comment was not posted: a browser session publishes the " +
        "post itself, not a comment on it.",
    );
  }

  return { externalPostId: null, externalUrl: null, notes };
};

// ════════════════════════════════ YouTube ══════════════════════════════════

/**
 * How many Next buttons Studio may put between the details and the end.
 *
 * Four today — details, video elements, checks, visibility — and fewer for a
 * Short, which skips the elements step. Counted only to stop a redesign
 * turning the walk into a loop; the last step is recognised, not counted.
 */
const YOUTUBE_MAX_NEXT_STEPS = 5;

/** The video id inside whatever address Studio shows for a published video. */
const YOUTUBE_VIDEO_URL = /youtu\.be\/([\w-]{6,})|[?&]v=([\w-]{6,})/;

/**
 * Who the video is published to.
 *
 * The same setting the API publisher reads, so a channel configured once is
 * published to the same way whichever path the account is connected by. An
 * unrecognised value falls back to public rather than guessing at a radio
 * button that is not there.
 */
const youtubeVisibility = () => {
  const configured = String(process.env.YOUTUBE_PRIVACY_STATUS || "public")
    .trim()
    .toLowerCase();
  return ["public", "unlisted", "private"].includes(configured)
    ? configured
    : "public";
};

/**
 * Uploads one video to YouTube through Studio's upload dialog.
 *
 * The most stepped of the six. TikTok's page is one screen and Instagram's
 * wizard is three; Studio is a dialog of four — details, video elements,
 * checks, visibility — and the video is being uploaded in the background the
 * whole time. So the metadata is filled in immediately (Studio opens the
 * details step the moment the upload starts), and the walk to the end happens
 * afterwards, once the bytes are up.
 *
 * Two things are YouTube's alone:
 *
 * **A declaration, not a field.** Studio will not publish until the
 * "made for kids" question is answered, and it has no default. This answers
 * it "not made for kids" — which is not a guess: it is the same
 * `selfDeclaredMadeForKids: false` the API publisher sends on every upload,
 * so both paths declare the same thing about the same channel. It is said in
 * a note too, because it is a declaration made on the user's behalf and they
 * should be able to see that it was.
 *
 * **The address is on the screen, not in the browser's bar.** Studio's
 * confirmation shows the new video's link instead of going to it, so this is
 * the one flow that reads an attribute rather than clicking something — and
 * the one that returns the same id its API counterpart would.
 */
const publishYoutube = async ({ page, account, post, content, files }) => {
  const notes = [];
  const selectors = composer.selectorsFor("youtube");
  const capabilities = composer.capabilitiesOf("youtube");
  const who = signedInAs(account);

  // The gate refuses every format but video long before this; what reaches
  // here is a video post whose file could not be staged.
  if (!files.length) {
    throw fail(
      "A YouTube upload needs a video, and this post's video could not be " +
        "prepared.",
      { code: "yt_no_video", isRetryable: false },
    );
  }

  await browser.openPage(page, selectors.uploadUrl);

  // Usually the dialog is already open, this URL being what it is for.
  let dialog = await composer.waitForAny(page, selectors.uploadDialog, {
    timeout: WIZARD_PROBE_MS,
    optional: true,
  });
  if (!dialog) {
    await composer.clickAny(page, selectors.openCreate, {
      step: "Studio's Create button",
    });
    await composer.clickAny(page, selectors.createUpload, {
      step: 'Studio\'s "Upload videos" menu item',
      optional: true,
    });
    dialog = await composer.waitForAny(page, selectors.uploadDialog, {
      step: "Studio's upload dialog",
    });
  }

  await composer.uploadInto(page, selectors.fileInput, files, {
    step: "Studio's video picker",
  });

  // ── the details, while the video is still going up ──
  const titleBox = await composer.waitForAny(page, selectors.titleBox, {
    step: "Studio's title box",
  });
  // A video has a title of its own, and YouTube requires one. The same
  // fallback the API publisher uses, so one post titled by hand is titled
  // identically whichever way its channel is connected.
  const title = String(content.title || post?.name || "Untitled").slice(0, 100);
  // Pre-filled with the uploaded file's name, so it is replaced, not added to.
  await composer.typeInto(page, titleBox.handle, title, { replace: true });

  const description = captionWithLink(content, capabilities).slice(0, 5000);
  const descriptionBox = await composer.waitForAny(
    page,
    selectors.descriptionBox,
    { step: "Studio's description box", optional: true },
  );
  if (descriptionBox) {
    await composer.typeInto(page, descriptionBox.handle, description);
  } else if (description) {
    notes.push(
      "Studio did not show a description box, so the video was published " +
        "with its title only.",
    );
  }

  await composer.clickAny(page, selectors.notMadeForKids, {
    step: 'Studio\'s "made for kids" question',
  });

  // ── and now the bytes ──
  const finished = await composer.waitForGone(page, selectors.uploading, {
    timeout: UPLOAD_TIMEOUT_MS,
  });
  if (!finished) {
    throw fail(
      "YouTube had not finished uploading the video when the time ran out, " +
        "so nothing was published.",
      { code: "yt_upload_unfinished" },
    );
  }

  // ── to the end of the dialog ──
  let reached = await composer.waitForAny(page, selectors.visibilityStep, {
    timeout: WIZARD_PROBE_MS,
    optional: true,
  });
  for (let step = 0; !reached && step < YOUTUBE_MAX_NEXT_STEPS; step += 1) {
    // eslint-disable-next-line no-await-in-loop
    const moved = await composer.clickAny(page, selectors.next, {
      timeout: WIZARD_PROBE_MS,
      optional: true,
    });
    if (!moved) break;
    // eslint-disable-next-line no-await-in-loop
    reached = await composer.waitForAny(page, selectors.visibilityStep, {
      timeout: WIZARD_PROBE_MS,
      optional: true,
    });
  }
  if (!reached) {
    // One patient wait, so the failure names the step rather than reporting
    // that a probe of a few seconds came back empty.
    await composer.waitForAny(page, selectors.visibilityStep, {
      step: "Studio's visibility step",
    });
  }

  const visibility = youtubeVisibility();
  await composer.clickAny(page, selectors.visibility[visibility], {
    step: `Studio's "${visibility}" choice`,
  });

  await composer.clickAny(page, selectors.submit, {
    step: "Studio's Publish button",
  });

  // ── did it go? ──
  const outcome = await outcomeAfterSubmit(page, selectors);
  if (!outcome.sent && !outcome.cleared) {
    const refused = await composer.firstMatch(page, selectors.error);
    if (refused) {
      throw fail(
        "YouTube refused the video and kept it in the upload dialog. " +
          "Nothing was published.",
        { code: "yt_publish_refused" },
      );
    }
    throw fail(
      "YouTube did not confirm the upload, so it is not certain whether the " +
        "video was published. Check the channel before publishing this again.",
      { code: "yt_publish_not_confirmed", isRetryable: false },
    );
  }

  // ── where it went ──
  let externalPostId = null;
  let externalUrl = null;
  try {
    const href = await composer.attributeOf(page, selectors.postLink, "href");
    const match = href ? YOUTUBE_VIDEO_URL.exec(href) : null;
    const id = match ? match[1] || match[2] : null;
    if (id) {
      externalPostId = id;
      // The same address the API publisher returns for the same video.
      externalUrl = `https://youtu.be/${id}`;
    }
  } catch {
    // Published already; a link that could not be read is a note below.
  }

  notes.push(
    `Published to YouTube as ${who} by the signed-in browser, ${visibility}.`,
  );

  if (!outcome.sent && outcome.cleared) {
    notes.push(
      "Studio's confirmation was not seen, but the upload dialog closed, " +
        "which it does not do while a video is unpublished.",
    );
  }

  // A declaration made on the user's behalf, so it is on the record.
  notes.push(
    "Declared not made for kids, which is what this server declares on " +
      "every YouTube upload, by app permission or by browser. A video for " +
      "children has to be published from YouTube Studio by hand.",
  );

  if (!externalUrl) {
    notes.push(
      "Studio's confirmation did not show the video's address, so there is " +
        "no link to it here.",
    );
  }

  notes.push(
    "YouTube finishes processing after the upload; the video's higher " +
      "resolutions appear on the channel once it is ready.",
  );

  if (content.format === "shortVideo" || content.format === "reel") {
    notes.push(
      "Studio has no separate upload for Shorts: a vertical video under " +
        "three minutes becomes one by itself.",
    );
  }

  if (content.cover) {
    notes.push(
      "The custom thumbnail was not set: this path uploads the video and its " +
        "details only. Set it in YouTube Studio, or connect the channel with " +
        "an app permission.",
    );
  }

  if (content.firstComment) {
    notes.push(
      "The first comment was not posted: a browser session publishes the " +
        "video itself, not a comment on it.",
    );
  }

  return { externalPostId, externalUrl, notes };
};

// ════════════════════════════════ dispatch ═════════════════════════════════

/** platform → the flow that drives its composer. */
const FLOWS = {
  facebook: publishFacebook,
  instagram: publishInstagram,
  x: publishX,
  linkedin: publishLinkedin,
  tiktok: publishTiktok,
  youtube: publishYoutube,
};

/** Whether a target on this platform can be published by browser at all. */
const canPublish = (platform) =>
  Boolean(FLOWS[platform] && composer.capabilitiesOf(platform)?.flow);

/**
 * Resolves and stages every attachment, and says what it left out.
 *
 * Done before the browser is opened, for the same reason the API publisher
 * resolves its media up front: a missing file discovered half way through a
 * composer is a post nobody can finish or undo.
 */
const stageMedia = async ({ userId, post, platform, content }) => {
  const plan = composer.mediaPlanFor(platform, content);
  const notes = [...plan.notes];
  const staged = [];

  for (const media of plan.items) {
    // eslint-disable-next-line no-await-in-loop
    const bytes = await storage.resolveMedia({ media, platform });
    notes.push(...bytes.notes);
    // eslint-disable-next-line no-await-in-loop
    const absolute = await storage.stageForUpload({
      userId,
      postId: post.postId,
      mediaId: media.id,
      platform,
      buffer: bytes.buffer,
      fileName: bytes.fileName,
      mimeType: bytes.mimeType,
    });
    staged.push(absolute);
  }

  return { staged, notes };
};

/**
 * Publishes one target through this user's signed-in browser.
 *
 * `withSignedInPage` is what makes the session the server's concern rather
 * than this file's: it replays the jar into the user's own Chrome profile,
 * refuses with "sign in again" if the session is dead, refreshes the stored
 * jar afterwards, and queues so one profile is never opened twice. A flow
 * below therefore receives a page that is already signed in, and never sees
 * a cookie.
 */
const publish = async ({ account, post, target, userId }) => {
  const { platform } = target;
  const definition = platforms.definitionOf(platform);
  if (!definition) {
    throw fail(`"${platform}" is not a supported network.`, {
      code: "unknown_platform",
      isRetryable: false,
    });
  }

  const content = postContent.resolve(post, target);

  // The content gate first: the same one the API path uses, so a caption too
  // long is refused with the same sentence whichever way the account is
  // connected.
  const problems = postContent.problemsFor(post, target);
  if (problems.length) {
    throw fail(problems.join(" "), {
      code: "content_rejected",
      isRetryable: false,
    });
  }

  // Then what the *website* can do, which is less.
  const refusal = composer.refusalFor(platform, content);
  if (refusal) {
    throw fail(refusal, {
      code: "browser_format_unsupported",
      isRetryable: false,
    });
  }

  const flow = FLOWS[platform];
  if (!flow) {
    throw fail(
      `Publishing to ${definition.label} by driving the signed-in page is ` +
        "not built yet.",
      { code: "browser_publishing_unavailable", isRetryable: false },
    );
  }

  const owner = userId || account.userId;
  const { staged, notes } = await stageMedia({
    userId: owner,
    post,
    platform,
    content,
  });

  try {
    // eslint-disable-next-line global-require
    const login = require("./socialBrowserLoginService");
    const result = await login.withSignedInPage(owner, account, (page) =>
      flow({ page, account, post, target, content, files: staged }),
    );

    return {
      externalPostId: result.externalPostId || null,
      externalUrl: result.externalUrl || null,
      notes: [...notes, ...(result.notes || [])],
    };
  } finally {
    // Whatever happened: these are copies, and the originals are untouched.
    await storage.discardUploads(staged);
  }
};

module.exports = {
  publish,
  canPublish,
  stageMedia,
  captionWithLink,
  facebookComposerFor,
  publishFacebook,
  signedInAs,
  publishInstagram,
  publishX,
  linkedinComposerFor,
  publishLinkedin,
  publishTiktok,
  publishYoutube,
  youtubeVisibility,
  permalinkFrom,
  outcomeAfterSubmit,
  FLOWS,
  UPLOAD_TIMEOUT_MS,
  SUBMIT_TIMEOUT_MS,
  PAGE_COMPOSER_TIMEOUT_MS,
  INSTAGRAM_MAX_NEXT_STEPS,
  YOUTUBE_MAX_NEXT_STEPS,
  WIZARD_PROBE_MS,
  PERMALINK_TIMEOUT_MS,
};
