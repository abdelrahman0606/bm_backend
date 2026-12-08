const platforms = require("./socialMediaPlatforms");

/**
 * What each network's own web pages can publish, and the selectors for
 * driving them.
 *
 * Publishing through a browser session is not publishing through an API, and
 * the difference is not only mechanical:
 *
 * **The web composer can do less.** A network's API is a product with a
 * contract; its website is a page for people. Reels and Stories are created
 * in Facebook's phone app and have no desktop composer at all, TikTok's web
 * upload takes video and nothing else, and YouTube's only web upload is
 * Studio. An account connected by signing in can therefore publish a strict
 * subset of what the same account could publish with an app permission, and
 * the honest thing is to say which — before anything is uploaded — rather
 * than drive a composer that was never going to accept the post.
 *
 * **Selectors break.** These are private pages, redesigned without notice,
 * and nothing here is a supported interface. So every step is an *ordered
 * list of candidates* rather than one selector: Facebook's post button has
 * been `aria-label="Post"`, then a button containing the text "Post", and
 * both still exist in different rollouts. A step that stops working is then
 * a line of data in this file, not a rewrite of a flow — and when no
 * candidate matches, the failure names the step, which is the thing somebody
 * repairing it needs to know.
 *
 * **The UI is English or nothing.** The text candidates below assume it:
 * `socialBrowserSessionManager` launches Chrome with `--lang=en-US,en` and
 * sends `Accept-Language: en-US`, so the composer renders in English even
 * for an account whose owner uses another language. Aria-name candidates
 * come first anyway where one exists, because they survive a little more.
 */

/** How long to keep looking for one step's element before giving up. */
const STEP_TIMEOUT_MS = Number(
  process.env.SOCIAL_BROWSER_STEP_TIMEOUT_MS || 20000,
);

/**
 * How often to re-check while waiting for a step.
 *
 * Never slower than a quarter of a step's own budget: a short, optional probe
 * ("is the caption screen here yet?") should spend the time it was given and
 * not a poll interval that happens to be longer than its whole timeout.
 */
const POLL_MS = Math.min(350, Math.max(25, Math.round(STEP_TIMEOUT_MS / 4)));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What the web composer of each network accepts.
 *
 * `formats` is the whole of it: a format absent from the map, or present with
 * a string, cannot be published this way and the string is the reason the
 * user is given. `flow: false` means the automation for that network has not
 * been written yet, which is a different sentence from "the website cannot
 * do this" and is kept separate on purpose.
 *
 * The numbers are the web composer's limits, not the API's. Where they differ
 * the smaller one is here: a carousel trimmed to what the page accepts is a
 * post that goes out with a note, and one that is not trimmed is a composer
 * sitting on an error nobody can see.
 */
const WEB_CAPABILITIES = Object.freeze({
  facebook: {
    flow: true,
    maxImages: 10,
    acceptsVideo: true,
    /** The page builds its own preview from a URL in the text. */
    linkInCaption: true,
    formats: {
      text: true,
      link: true,
      singleImage: true,
      multiImage: true,
      video: true,
      shortVideo:
        "Facebook only creates Reels in its phone app, so a short video " +
        "cannot be published from a signed-in browser. Publish it as a " +
        "normal video post instead.",
      reel:
        "Facebook only creates Reels in its phone app, so a Reel cannot be " +
        "published from a signed-in browser. Connect this account with an " +
        "app permission to publish Reels, or post it from the app.",
      story:
        "Facebook Stories are created in its phone app, so a Story cannot " +
        "be published from a signed-in browser.",
    },
  },

  instagram: {
    flow: true,
    maxImages: 10,
    /** Any video shared from the web becomes a Reel; see `SELECTORS.instagram`. */
    acceptsVideo: true,
    /** A URL in an Instagram caption is plain text, so it is not put there. */
    linkInCaption: false,
    formats: {
      text: "Instagram posts must have a picture or a video.",
      link: "Instagram posts must have a picture or a video.",
      singleImage: true,
      multiImage: true,
      video: true,
      shortVideo: true,
      reel: true,
      story:
        "Instagram only creates Stories in its phone app, so a Story cannot " +
        "be published from a signed-in browser.",
    },
  },

  x: {
    flow: true,
    maxImages: 4,
    acceptsVideo: true,
    /** A URL in the text is what X turns into a card, so that is where it goes. */
    linkInCaption: true,
    formats: {
      text: true,
      link: true,
      singleImage: true,
      multiImage: true,
      video: true,
      shortVideo: true,
      reel: "X has no Reels.",
      story: "X has no Stories.",
    },
  },

  tiktok: {
    flow: true,
    maxImages: 0,
    acceptsVideo: true,
    /** A URL in a TikTok caption is plain text, so it is not put there. */
    linkInCaption: false,
    formats: {
      video: true,
      shortVideo: true,
      singleImage:
        "TikTok's web upload takes video only; a photo post has to be made " +
        "in the TikTok app.",
      multiImage:
        "TikTok's web upload takes video only; a photo post has to be made " +
        "in the TikTok app.",
      text: "A TikTok post needs a video.",
      link: "A TikTok post needs a video.",
      reel: "A TikTok post needs a video.",
      story: "TikTok Stories cannot be published from a browser.",
    },
  },

  linkedin: {
    flow: true,
    maxImages: 20,
    acceptsVideo: true,
    /** A URL in the text is what LinkedIn builds its preview card from. */
    linkInCaption: true,
    formats: {
      text: true,
      link: true,
      singleImage: true,
      multiImage: true,
      video: true,
      shortVideo: true,
      reel: "LinkedIn has no Reels.",
      story: "LinkedIn no longer has Stories.",
    },
  },

  youtube: {
    flow: true,
    maxImages: 0,
    acceptsVideo: true,
    linkInCaption: true,
    formats: {
      video: true,
      shortVideo: true,
      text: "YouTube publishes video; this post has none.",
      link: "YouTube publishes video; this post has none.",
      singleImage: "YouTube publishes video, not pictures.",
      multiImage: "YouTube publishes video, not pictures.",
      reel: "Publish a YouTube Short as a short video.",
      story: "YouTube no longer has Stories.",
    },
  },
});

/**
 * Why a network whose flow has not been written yet cannot publish.
 *
 * The one copy of this sentence. `socialPublishService` re-exports it so the
 * gate that stops a target being queued and the worker that would have run it
 * say the same thing, and `refusalFor` below uses it too — three places, one
 * wording, because a user comparing them should not find three explanations
 * of one state.
 */
const notBuiltYet = (platform) =>
  `This ${platforms.definitionOf(platform)?.label || platform} account is ` +
  "connected by signing in to a browser, and publishing that way is not " +
  "available yet. Connect the account with an app permission to publish to " +
  "it, or publish this one by hand.";

const capabilitiesOf = (platform) => WEB_CAPABILITIES[platform] || null;

/**
 * Why this post cannot be published to this network through a browser, if it
 * cannot.
 *
 * Returns `null` when it can. Called before a single byte is staged or a
 * browser is opened, because every refusal here is one the user can act on
 * immediately — change the format, or connect the account the supported way —
 * and none of them will ever succeed on a retry.
 */
const refusalFor = (platform, content) => {
  const label = platforms.definitionOf(platform)?.label || platform;
  const capabilities = capabilitiesOf(platform);

  if (!capabilities) {
    return `${label} cannot be published to from a signed-in browser.`;
  }
  if (!capabilities.flow) return notBuiltYet(platform);

  const allowed = capabilities.formats[content.format];
  if (typeof allowed === "string") return allowed;
  if (!allowed) {
    return `${label} cannot publish ${content.format} posts from a browser.`;
  }

  if (content.videos.length > 0 && !capabilities.acceptsVideo) {
    return `${label} does not take a video upload on the web.`;
  }
  if (content.images.length > 0 && capabilities.maxImages === 0) {
    return `${label} does not take pictures on the web.`;
  }

  return null;
};

/**
 * The media this flow will actually attach, with a note where it trimmed.
 *
 * A caller that quietly dropped the eleventh picture would produce a post
 * nobody could explain, so the trimming is reported the same way a network's
 * own override is.
 */
const mediaPlanFor = (platform, content) => {
  const capabilities = capabilitiesOf(platform) || {};
  const label = platforms.definitionOf(platform)?.label || platform;
  const notes = [];

  const video = content.media.find((item) => item.type === "video") || null;
  if (video) {
    // One video per post on every one of the six: a composer that is given a
    // video takes exactly one, and pictures alongside it are not accepted.
    if (content.media.length > 1) {
      notes.push(
        `${label} publishes one video per post; the other attachments were ` +
          "left out.",
      );
    }
    return { items: [video], notes };
  }

  const images = content.media.filter((item) => item.type === "image");
  const max = capabilities.maxImages || 0;
  if (images.length > max) {
    notes.push(
      `${label} takes ${max} pictures in one post; the rest were left out.`,
    );
  }
  return { items: images.slice(0, max), notes };
};

// ───────────────────────────── the catalogue ───────────────────────────────

/**
 * Ordered candidates per step, per flow.
 *
 * Read as: try each in turn, use the first that is there. Candidates are
 * puppeteer query selectors, which means `::-p-aria(...)` (match on the
 * accessible name, what a screen reader would announce) and `::-p-text(...)`
 * (match on visible text) are available alongside ordinary CSS — so a step
 * stays data even when the only stable thing about an element is its label.
 */
const SELECTORS = Object.freeze({
  facebook: {
    /** The "What's on your mind?" box on the feed, which opens the composer. */
    openComposer: [
      'div[role="button"]::-p-text(What\'s on your mind)',
      '::-p-aria([role="button"][name="Create a post"])',
      'div[role="button"]::-p-text(Create a post)',
      'span::-p-text(What\'s on your mind)',
    ],
    /** The composer itself, and the box the caption goes in. */
    composerDialog: [
      'div[role="dialog"] div[contenteditable="true"][role="textbox"]',
      'div[role="dialog"] div[contenteditable="true"]',
      'form[method="POST"] div[contenteditable="true"][role="textbox"]',
    ],
    /** Reveals the file input. Not needed in every rollout. */
    attachMedia: [
      'div[role="dialog"] div[aria-label="Photo/video"]',
      'div[role="dialog"] div[role="button"]::-p-text(Photo/video)',
      '::-p-aria([role="button"][name="Photo/video"])',
    ],
    /** The input the bytes go to. Always hidden; never clicked. */
    fileInput: [
      'div[role="dialog"] input[type="file"][accept*="image"]',
      'div[role="dialog"] input[type="file"]',
      'input[type="file"][accept*="video"]',
      'input[type="file"]',
    ],
    /** A thumbnail or a player: proof the attachment was taken. */
    mediaAttached: [
      'div[role="dialog"] img[src^="blob:"]',
      'div[role="dialog"] video',
      'div[role="dialog"] [aria-label*="Remove"]',
      'div[role="dialog"] img[src^="data:"]',
    ],
    /** Publishes. */
    submit: [
      'div[role="dialog"] div[aria-label="Post"][role="button"]',
      '::-p-aria([role="button"][name="Post"])',
      'div[role="dialog"] div[role="button"]::-p-text(Post)',
      'div[role="dialog"] span::-p-text(Post)',
    ],
    /** Gone means it went: the composer closes only on a successful post. */
    closed: ['div[role="dialog"]'],
    /** What the composer shows instead when it refused the post. */
    error: [
      'div[role="dialog"] div[role="alert"]',
      'div[role="dialog"] span::-p-text(Something went wrong)',
      'div[role="dialog"] span::-p-text(try again)',
    ],
  },
  /**
   * Meta Business Suite's composer, which is how a Page is posted to.
   *
   * A Page cannot be posted to from the feed composer: that one posts as the
   * person. Business Suite opens on the composer itself when given
   * `asset_id`, so there is no box to click first — hence no
   * `openComposer` here, and a flow that skips that step when the group
   * does not define one.
   *
   * Less certain than the feed group above, and it fails in a way that says
   * so: Business Suite is a different application with its own rollouts, and
   * a Page whose composer cannot be found is told to use its own profile or
   * an app permission rather than retried.
   */
  facebookBusiness: {
    composerUrl: (pageId) =>
      `https://business.facebook.com/latest/composer?asset_id=${encodeURIComponent(pageId)}`,
    composerDialog: [
      'div[role="textbox"][contenteditable="true"]',
      'div[contenteditable="true"][aria-label*="post"]',
      'div[contenteditable="true"]',
    ],
    attachMedia: [
      'div[role="button"]::-p-text(Photo)',
      '::-p-aria([role="button"][name="Add photo"])',
      'div[aria-label="Photo/video"]',
    ],
    fileInput: ['input[type="file"][accept*="image"]', 'input[type="file"]'],
    mediaAttached: ['img[src^="blob:"]', 'video', '[aria-label*="Remove"]'],
    submit: [
      '::-p-aria([role="button"][name="Publish"])',
      'div[role="button"]::-p-text(Publish)',
      'div[role="button"][aria-label="Publish"]',
    ],
    /** Business Suite leaves the composer and lands on the Page's posts. */
    published: ['div::-p-text(Post published)', 'div::-p-text(Your post is live)'],
    error: ['div[role="alert"]', 'span::-p-text(Something went wrong)'],
  },

  /**
   * Instagram's create dialog, which is a wizard rather than a composer.
   *
   * Facebook's composer is one box that takes everything and a Post button.
   * Instagram's is four screens in a dialog — pick the files, crop them,
   * filter them, then write the caption and share — and the differences that
   * follow from that shape are the whole of this group:
   *
   * **The caption comes last, not first.** The opposite of Facebook, and for
   * the same underlying reason: here the caption box does not exist until the
   * files have been chosen and the wizard walked forward, so the order is not
   * a preference but the only order there is.
   *
   * **`next` is pressed until the caption appears, not a fixed number of
   * times.** Instagram has shipped this wizard with two screens between the
   * files and the caption, and with three when it offers to trim a video.
   * Counting clicks would break on the next rollout; pressing Next while
   * there is a Next to press, up to a small limit, does not.
   *
   * **A video posted from the web is a Reel.** Instagram says so itself, in a
   * dialog with an OK button that blocks the wizard until it is dismissed —
   * hence `dismissNotice`, which is optional because it only appears for
   * video and only in some rollouts.
   *
   * **Success is a sentence, not a closed dialog.** The wizard ends on a
   * confirmation screen ("Your post has been shared") that stays until it is
   * dismissed or times out, so the confirmation is the signal and the dialog
   * closing is not: an abandoned wizard closes too.
   */
  instagram: {
    url: "https://www.instagram.com/",
    /** The "Create" item in the left-hand nav. */
    openComposer: [
      '::-p-aria([role="button"][name="New post"])',
      'svg[aria-label="New post"]',
      'div[role="button"]::-p-text(Create)',
      'a[href="#"] span::-p-text(Create)',
    ],
    /**
     * Newer rollouts open a small menu — Post, Reel, Live — instead of going
     * straight to the picker. Clicked only when the picker is not up yet, and
     * matched by accessible name so "Post" cannot catch something else.
     */
    createMenuPost: [
      '::-p-aria([role="menuitem"][name="Post"])',
      '::-p-aria([role="button"][name="Post"])',
    ],
    /** The first screen of the wizard: proof it opened. */
    picker: [
      '::-p-aria([role="button"][name="Select from computer"])',
      'div[role="dialog"] button::-p-text(Select from computer)',
      'div[role="dialog"] h1::-p-text(Create new post)',
      'div[role="dialog"] div::-p-text(Drag photos and videos here)',
    ],
    fileInput: [
      'div[role="dialog"] input[type="file"]',
      'input[type="file"][accept*="image"]',
      'input[type="file"]',
    ],
    /** "Video posts are now shared as reels." Blocks the wizard until cleared. */
    dismissNotice: [
      '::-p-aria([role="button"][name="OK"])',
      'div[role="dialog"] button::-p-text(OK)',
    ],
    /** Proof the files were taken: the crop screen's own controls. */
    mediaAttached: [
      'div[role="dialog"] div[role="button"]::-p-text(Next)',
      '::-p-aria([role="button"][name="Next"])',
      'div[role="dialog"] img[src^="blob:"]',
      'div[role="dialog"] video',
    ],
    /** Crop → filter → caption. */
    next: [
      'div[role="dialog"] div[role="button"]::-p-text(Next)',
      '::-p-aria([role="button"][name="Next"])',
      'div[role="dialog"] button::-p-text(Next)',
    ],
    /** The last screen's caption box. */
    captionBox: [
      'div[role="dialog"] div[contenteditable="true"][role="textbox"]',
      'div[role="dialog"] textarea[aria-label*="caption"]',
      'div[role="dialog"] div[aria-label*="caption"][contenteditable="true"]',
      'div[role="dialog"] div[contenteditable="true"]',
    ],
    /** Publishes. */
    submit: [
      '::-p-aria([role="button"][name="Share"])',
      'div[role="dialog"] div[role="button"]::-p-text(Share)',
      'div[role="dialog"] button::-p-text(Share)',
    ],
    /** The confirmation screen, which is the only proof the post went out. */
    shared: [
      'div::-p-text(Your post has been shared)',
      'div::-p-text(Your reel has been shared)',
      'div::-p-text(Post shared)',
      'img[alt*="Animated checkmark"]',
    ],
    /** Used only to tell one kind of uncertainty from another. */
    closed: ['div[role="dialog"]'],
    error: [
      'div[role="dialog"] div[role="alert"]',
      'div[role="dialog"] span::-p-text(Something went wrong)',
      'div[role="dialog"] div::-p-text(try again)',
      'div[role="dialog"] div::-p-text(could not be shared)',
    ],
  },

  /**
   * X's composer, which is the one of the three that says where the post went.
   *
   * Shaped like Facebook's — one box that takes the text and the files, and a
   * Post button — with three differences that the flow is built around:
   *
   * **It has test ids.** X ships `data-testid` attributes on the composer, the
   * file input, the attachment tray and the Post button, and has done for
   * years across redesigns. They are not a supported interface either, but
   * they are the most stable selectors in this file, so they come first and
   * the aria and text candidates are the fallback rather than the other way
   * round.
   *
   * **The upload is not instant and the button does not wait.** X accepts the
   * files, shows a progress bar, and ignores a Post pressed before it
   * finishes. So the flow waits for the progress bar to go, not merely for a
   * thumbnail to appear — otherwise a large video would be "posted" by a
   * click that X dropped, and the result would be an unexplained silence.
   *
   * **The confirmation carries a link.** The toast that follows a sent post
   * contains an anchor to the post itself, which is the only place in this
   * feature where a browser publish can report an address. Following it is
   * best-effort and never allowed to fail the target: by then the post is
   * already out, and a missing link is a note, not an error.
   */
  x: {
    /** The modal composer, which is a URL rather than a button to find. */
    composerUrl: "https://x.com/compose/post",
    composerDialog: [
      'div[data-testid="tweetTextarea_0"]',
      'div[role="dialog"] div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"][role="textbox"]',
    ],
    fileInput: [
      'input[data-testid="fileInput"]',
      'input[type="file"][accept*="image"]',
      'input[type="file"]',
    ],
    /** The attachment tray: proof X took the files. */
    mediaAttached: [
      'div[data-testid="attachments"]',
      'div[data-testid="removeMedia"]',
      '[aria-label="Remove media"]',
      'div[role="dialog"] img[src^="blob:"]',
    ],
    /** While this is on screen the Post button is ignored. */
    uploading: ['div[data-testid="attachments"] div[role="progressbar"]', 'div[role="progressbar"]'],
    submit: [
      'div[data-testid="tweetButton"]',
      'div[data-testid="tweetButtonInline"]',
      '::-p-aria([role="button"][name="Post"])',
    ],
    /** "Your post was sent." — and, in the same toast, a link to it. */
    sent: [
      'div[data-testid="toast"]::-p-text(Your post was sent)',
      'div[data-testid="toast"]::-p-text(Your Tweet was sent)',
      'div[data-testid="toast"] a[href*="/status/"]',
    ],
    /** Followed to read the new post's address. Best-effort, never fatal. */
    postLink: [
      'div[data-testid="toast"] a[href*="/status/"]',
      'div[data-testid="toast"] a[role="link"]',
    ],
    /**
     * The composer itself. X keeps it open, with the text in it, when a post
     * fails — so it being gone is a second signal that the post went.
     */
    closed: ['div[data-testid="tweetTextarea_0"]', 'div[role="dialog"]'],
    error: [
      'div[data-testid="toast"]::-p-text(Something went wrong)',
      'div[data-testid="toast"]::-p-text(could not be sent)',
      'div[role="alert"]::-p-text(Something went wrong)',
      'div[data-testid="error-detail"]',
    ],
  },

  /**
   * LinkedIn's "Start a post" box, which is Facebook's shape with an extra
   * step in the middle.
   *
   * **Its editor is Quill.** The caption box is `div.ql-editor`, a
   * contenteditable that behaves like the others — typed into, not filled —
   * and whose class has outlasted several redesigns of everything around it.
   *
   * **Media has its own screen.** Choosing files opens LinkedIn's image
   * editor, with a Next that returns to the composer carrying the previews.
   * It is `editorNext` below, optional because a video skips it and some
   * rollouts do too; the proof the files landed is still a preview in the
   * composer, not having pressed Next.
   *
   * **The confirmation links to the post.** Like X and unlike the other two,
   * a published post leaves a toast with "View post" in it, pointing at
   * `/feed/update/urn:li:activity:…` — the same address the API publisher
   * reports, read from the page instead of a response body.
   */
  linkedin: {
    feedUrl: "https://www.linkedin.com/feed/",
    /** A company Page is posted to from its own admin view. */
    adminUrl: (organizationId) =>
      `https://www.linkedin.com/company/${encodeURIComponent(organizationId)}/admin/`,
    openComposer: [
      '::-p-aria([role="button"][name="Start a post"])',
      "button.share-box-feed-entry__trigger",
      'button::-p-text(Start a post)',
      'div[role="button"]::-p-text(Start a post)',
    ],
    composerDialog: [
      'div[role="dialog"] div.ql-editor[contenteditable="true"]',
      'div[role="dialog"] div[role="textbox"][contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'div[role="dialog"] div[contenteditable="true"]',
    ],
    attachMedia: [
      '::-p-aria([role="button"][name="Add media"])',
      'button[aria-label="Add media"]',
      '::-p-aria([role="button"][name="Add a photo"])',
      'button[aria-label*="photo"]',
    ],
    fileInput: [
      'input[type="file"][accept*="image"]',
      'input[type="file"][accept*="video"]',
      'input[type="file"]',
    ],
    /** LinkedIn's image editor, which stands between the files and the post. */
    editorNext: [
      '::-p-aria([role="button"][name="Next"])',
      'div[role="dialog"] button::-p-text(Next)',
    ],
    mediaAttached: [
      'div[role="dialog"] img[src^="blob:"]',
      'div[role="dialog"] video',
      'div[role="dialog"] [aria-label*="Remove"]',
      "div[role=\"dialog\"] div[class*='share-images']",
    ],
    submit: [
      "button.share-actions__primary-action",
      '::-p-aria([role="button"][name="Post"])',
      'div[role="dialog"] button::-p-text(Post)',
    ],
    /** "Post successful." — with a link to the post in the same toast. */
    sent: [
      'div[class*="artdeco-toast"]::-p-text(Post successful)',
      'div[class*="artdeco-toast"] a[href*="/feed/update/"]',
      'div[role="alert"]::-p-text(Post successful)',
    ],
    postLink: [
      'div[class*="artdeco-toast"] a[href*="/feed/update/"]',
      'a[href*="/feed/update/"]',
    ],
    /** LinkedIn keeps the composer, text and all, when a post fails. */
    closed: ['div[role="dialog"]'],
    error: [
      'div[role="dialog"] div[role="alert"]',
      'div[class*="artdeco-toast"]::-p-text(Something went wrong)',
      'div[role="dialog"] span::-p-text(try again)',
    ],
  },

  /**
   * TikTok's upload page, which is not a composer at all.
   *
   * The other four are a box on a page the user was already on. TikTok has a
   * studio page whose whole purpose is this, and it behaves like one:
   *
   * **The video comes first and everything else follows it.** There is no
   * caption box until a file has been chosen — the page is a drop zone until
   * then — so the order here is upload, wait, *then* write the caption. The
   * reverse of Facebook's, and for the same kind of reason as Instagram's.
   *
   * **The caption arrives pre-filled with the file's name.** Typing into it
   * would produce "clipA caption", so this is the one flow that clears the
   * box before typing (`typeInto`'s `replace`), and the only reason that
   * option exists.
   *
   * **Nothing is published; it is submitted.** TikTok answers a successful
   * post with "Your video is being uploaded", not with the video being live:
   * it processes afterwards and appears on the account when it is ready. The
   * note says so, in the same words the API publisher uses, because it is the
   * same truth about TikTok rather than a quirk of the browser path.
   *
   * **It may be an iframe.** The old `/upload` page embedded the uploader in
   * one, and `page.$` does not see into iframes. The studio URL below is the
   * current page and is not framed; if a rollout puts it back in a frame, the
   * first step fails naming TikTok's upload page, which is the answer
   * somebody repairing this needs.
   */
  tiktok: {
    uploadUrl: "https://www.tiktok.com/tiktokstudio/upload",
    /** Proof the upload page itself loaded, rather than a redirect to a feed. */
    uploadPage: [
      'input[type="file"][accept*="video"]',
      'div::-p-text(Select video)',
      'button::-p-text(Select video)',
      'div::-p-text(Drag and drop video)',
    ],
    fileInput: [
      'input[type="file"][accept*="video"]',
      'input[type="file"][accept*="mp4"]',
      'input[type="file"]',
    ],
    /** While this is on screen the video is still going up. */
    uploading: [
      'div[role="progressbar"]',
      'div[class*="info-progress"]',
      'div::-p-text(Uploading)',
    ],
    /** The player in the phone mock-up: proof TikTok has the video. */
    mediaAttached: [
      'div[class*="preview"] video',
      "video",
      'div::-p-text(Uploaded)',
      'div[class*="player"]',
    ],
    /** A Draft.js editor, pre-filled with the file's name. */
    captionBox: [
      "div.public-DraftEditor-content",
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
    ],
    submit: [
      'button[data-e2e="post_video_button"]',
      '::-p-aria([role="button"][name="Post"])',
      'button::-p-text(Post)',
      'div[role="button"]::-p-text(Post)',
    ],
    /** "Your video is being uploaded to TikTok!" and its own buttons. */
    sent: [
      'div::-p-text(Your video is being uploaded)',
      'div::-p-text(Your videos are being uploaded)',
      'button::-p-text(Manage posts)',
      'div::-p-text(Upload another video)',
    ],
    /**
     * The caption editor. TikTok resets the form after a post and keeps it,
     * video and caption and all, when one fails — so the form being gone is a
     * second signal that the post went.
     */
    closed: ["div.public-DraftEditor-content", 'div[contenteditable="true"]'],
    error: [
      'div[role="alert"]',
      'div::-p-text(Something went wrong)',
      'div::-p-text(failed to upload)',
      'div::-p-text(Upload failed)',
    ],
  },

  youtube: {
    /**
     * Studio's upload dialog, opened directly.
     *
     * `youtube.com/upload` has redirected into Studio with this dialog
     * already open for years, which saves two clicks on a dashboard that is
     * slow to render. Where a rollout lands on the dashboard anyway,
     * `openCreate` and `createUpload` are the way in — the same problem
     * Instagram's Create menu poses, answered the same way.
     */
    uploadUrl: "https://www.youtube.com/upload",
    openCreate: [
      '::-p-aria([role="button"][name="Create"])',
      "ytcp-button#create-icon",
      'button[aria-label="Create"]',
    ],
    createUpload: [
      '::-p-aria([role="menuitem"][name="Upload videos"])',
      "tp-yt-paper-item::-p-text(Upload videos)",
      "div::-p-text(Upload videos)",
    ],
    /** Proof the upload dialog is open, and not the dashboard behind it. */
    uploadDialog: [
      'ytcp-uploads-file-picker input[type="file"]',
      'input[type="file"][name="Filedata"]',
      "ytcp-button#select-files-button",
      "div::-p-text(Drag and drop video files)",
    ],
    fileInput: [
      'ytcp-uploads-file-picker input[type="file"]',
      'input[type="file"][name="Filedata"]',
      'input[type="file"]',
    ],
    /**
     * The details step's title box, which arrives with the file's name in it.
     *
     * Studio's title and its description are both `div#textbox`, in two
     * different custom elements — so the custom element is what identifies
     * them and the id alone identifies nothing.
     */
    titleBox: [
      "ytcp-video-title div#textbox",
      'div#textbox[aria-label*="title" i]',
      "#title-textarea div#textbox",
    ],
    descriptionBox: [
      "ytcp-video-description div#textbox",
      'div#textbox[aria-label*="description" i]',
      "#description-textarea div#textbox",
    ],
    /**
     * The audience question.
     *
     * It has no default, and Studio will not let a publish past it
     * unanswered — the only step in any of these six flows that exists
     * because the law requires an answer rather than because the page needs
     * one.
     */
    notMadeForKids: [
      'tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]',
      '::-p-aria([role="radio"][name*="not made for kids"])',
      "tp-yt-paper-radio-button::-p-text(No, it's not made for kids)",
    ],
    /**
     * While this is on screen the file is still going up.
     *
     * "Uploading" and not "Processing": Studio keeps processing a video long
     * after it has the bytes, and it will publish during that quite happily.
     */
    uploading: [
      "span.progress-label::-p-text(Uploading)",
      "ytcp-video-upload-progress::-p-text(Uploading)",
      'div[class*="progress"]::-p-text(Uploading)',
    ],
    /** Details → Video elements → Checks → Visibility. */
    next: [
      "ytcp-button#next-button",
      '::-p-aria([role="button"][name="Next"])',
      "button::-p-text(Next)",
    ],
    /** The last step, and the only one that offers a choice of audience. */
    visibilityStep: [
      'tp-yt-paper-radio-button[name="PUBLIC"]',
      "ytcp-video-visibility-select",
      "div::-p-text(Save or publish)",
    ],
    visibility: {
      public: [
        'tp-yt-paper-radio-button[name="PUBLIC"]',
        '::-p-aria([role="radio"][name="Public"])',
      ],
      unlisted: [
        'tp-yt-paper-radio-button[name="UNLISTED"]',
        '::-p-aria([role="radio"][name="Unlisted"])',
      ],
      private: [
        'tp-yt-paper-radio-button[name="PRIVATE"]',
        '::-p-aria([role="radio"][name="Private"])',
      ],
    },
    submit: [
      "ytcp-button#done-button",
      '::-p-aria([role="button"][name="Publish"])',
      "button::-p-text(Publish)",
    ],
    /** "Video published", and the panel that shows where it went. */
    sent: [
      "ytcp-video-info",
      "div::-p-text(Video published)",
      "div::-p-text(Video link)",
      "ytcp-uploads-still-processing-dialog",
    ],
    /** The link in that panel, which is read rather than followed. */
    postLink: [
      'ytcp-video-info a[href*="youtu.be/"]',
      'a[href*="youtu.be/"]',
      'a[href*="/watch?v="]',
    ],
    /**
     * The details form. Studio replaces the stepper with its confirmation
     * panel once a video is published, so a title box still on the screen is
     * a video that did not go.
     */
    closed: ["ytcp-video-title div#textbox", "ytcp-button#done-button"],
    error: [
      'div[role="alert"]',
      "div::-p-text(Upload failed)",
      "div::-p-text(Something went wrong)",
      "div::-p-text(Daily upload limit)",
    ],
  },
});

const selectorsFor = (flow) => SELECTORS[flow] || null;

// ─────────────────────────────── the helpers ───────────────────────────────

/**
 * A step that could not be completed.
 *
 * Carries the publisher's failure shape so `socialNetworkPublisher`'s
 * contract holds for browser publishing too: the worker reads `isRetryable`
 * and nothing else to decide whether to try again. A missing element is
 * retryable — a page that had not finished rendering is the common cause,
 * and a retry costs one more browser visit.
 */
const stepFailure = (message, options = {}) => {
  const error = new Error(message);
  error.message = message;
  error.code = options.code || "browser_step_failed";
  error.isRetryable = options.isRetryable !== false;
  error.needsConsent = Boolean(options.needsConsent);
  error.isSocialNetworkFailure = true;
  error.step = options.step || null;
  return error;
};

/** The first of `candidates` that is on the page right now, or null. */
const firstMatch = async (page, candidates) => {
  for (const selector of candidates) {
    let handle = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      handle = await page.$(selector);
    } catch {
      // An unsupported or malformed selector must not take the step with it:
      // the next candidate is usually the one that works anyway.
      handle = null;
    }
    if (handle) return { handle, selector };
  }
  return null;
};

/**
 * Waits for one of `candidates` to appear.
 *
 * Polls every candidate in turn rather than racing `waitForSelector` on all
 * of them: a race leaves the losing waiters pending on a page that is about
 * to be closed, and their rejections surface later as noise from a step that
 * actually succeeded.
 */
const waitForAny = async (
  page,
  candidates,
  { step, timeout = STEP_TIMEOUT_MS, optional = false } = {},
) => {
  const deadline = Date.now() + timeout;

  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const found = await firstMatch(page, candidates);
    if (found) return found;
    if (Date.now() >= deadline) break;
    // eslint-disable-next-line no-await-in-loop
    await sleep(POLL_MS);
  }

  if (optional) return null;
  throw stepFailure(
    `The page did not show ${step || "the element this step needs"}. The ` +
      "network has probably changed its layout; nothing was published.",
    { step, code: "browser_selector_missing" },
  );
};

/** Waits until none of `candidates` is on the page. True if that happened. */
const waitForGone = async (page, candidates, { timeout = STEP_TIMEOUT_MS } = {}) => {
  const deadline = Date.now() + timeout;

  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const found = await firstMatch(page, candidates);
    if (!found) return true;
    if (Date.now() >= deadline) return false;
    // eslint-disable-next-line no-await-in-loop
    await sleep(POLL_MS);
  }
};

/** Clicks the first candidate that is there. */
const clickAny = async (page, candidates, { step, timeout, optional } = {}) => {
  const found = await waitForAny(page, candidates, { step, timeout, optional });
  if (!found) return false;
  await found.handle.click();
  return true;
};

/**
 * Types into a contenteditable box.
 *
 * Not `element.type`, and not setting a value: every one of these composers
 * is a rich-text editor listening for key events, and text put in by any
 * other means is either ignored or lost when the editor next re-renders.
 *
 * Newlines are sent as Shift+Enter because Enter alone submits in some of
 * them — a caption with a line break would post the first line and leave the
 * rest in an empty composer.
 *
 * `replace` empties the box first, which only TikTok needs: its caption
 * arrives pre-filled with the uploaded file's name, and typing into that
 * would publish "clipA caption". Select-all then Backspace, because an
 * editor that ignores a value being set also ignores it being cleared.
 */
const typeInto = async (page, handle, text, { replace = false } = {}) => {
  if (!text && !replace) return;
  await handle.click();

  if (replace) {
    await page.keyboard.down("Control");
    await page.keyboard.press("a");
    await page.keyboard.up("Control");
    await page.keyboard.press("Backspace");
  }

  if (!text) return;

  const lines = String(text).split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) {
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.down("Shift");
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.press("Enter");
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.up("Shift");
    }
    if (lines[index]) {
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.type(lines[index], { delay: 8 });
    }
  }
};

/**
 * Hands files to a file input.
 *
 * Every one of these sites hides its `input[type=file]` behind a styled
 * button, so the input is found and fed directly — clicking the visible
 * button would open the operating system's file dialog, which no automation
 * can answer and which would hang the step until it timed out.
 */
const uploadInto = async (page, candidates, paths, { step } = {}) => {
  if (!paths.length) return;
  const found = await waitForAny(page, candidates, {
    step: step || "the file picker",
  });
  await found.handle.uploadFile(...paths);
};

/**
 * One attribute of the first candidate that is on the page, or null.
 *
 * Reading an element instead of clicking it, which only YouTube needs: its
 * "Video published" panel *shows* the new video's address in a link rather
 * than navigating to it, and following that link would open the video in a
 * new tab and teach us nothing. Null on anything unexpected, because by the
 * time this is called the video is already published and no link is worth
 * failing a target for.
 */
const attributeOf = async (page, candidates, name) => {
  const found = await firstMatch(page, candidates);
  if (!found) return null;
  try {
    return await found.handle.evaluate((node, key) => node.getAttribute(key), name);
  } catch {
    return null;
  }
};

module.exports = {
  STEP_TIMEOUT_MS,
  POLL_MS,
  WEB_CAPABILITIES,
  SELECTORS,
  capabilitiesOf,
  notBuiltYet,
  selectorsFor,
  refusalFor,
  mediaPlanFor,
  stepFailure,
  firstMatch,
  waitForAny,
  waitForGone,
  clickAny,
  typeInto,
  uploadInto,
  attributeOf,
  sleep,
};
