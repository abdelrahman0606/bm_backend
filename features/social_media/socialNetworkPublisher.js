const FormData = require("form-data");

const http = require("./socialHttp");
const platforms = require("./socialMediaPlatforms");
const postContent = require("./socialPostContent");
const publicUrl = require("./socialMediaPublicUrl");
const storage = require("./socialMediaStorage");

/**
 * The six adapters that actually publish.
 *
 * Everything above this file treats publishing as one operation with one
 * outcome. Everything in it exists because the networks disagree about what
 * publishing *is*:
 *
 *   * **Facebook** takes an upload and posts in one call for text and a single
 *     photo, two calls for a carousel, and a three-phase chunked flow for
 *     Reels and Stories.
 *   * **Instagram** does not accept uploads at all for images: it is handed a
 *     URL and fetches the file itself, then publishes a container that may
 *     still be transcoding. That is why `socialMediaPublicUrl` exists.
 *   * **X** wants a chunked INIT/APPEND/FINALIZE upload against a different
 *     host from the one that creates the post.
 *   * **TikTok** asks its own API which privacy levels the creator allows
 *     before it will accept a post, and refuses anything else.
 *   * **LinkedIn** registers an upload, takes the bytes, then finalises, and
 *     returns the post id in a response header rather than the body.
 *   * **YouTube** is a resumable upload with the metadata sent first.
 *
 * Three rules every adapter follows, because the layers above depend on them:
 *
 * **One return shape.** `{externalPostId, externalUrl, notes}`. `notes` is for
 * things the user should know that are not failures — an edit that could not
 * be applied, a privacy level the network overrode.
 *
 * **One failure shape.** Throw an object carrying `message`, `code`,
 * `isRetryable`, `needsConsent` — produced by `socialHttp.classify`, never
 * hand-written. The worker decides whether to try again from `isRetryable`
 * alone, and the client decides whether to offer a retry button from the same
 * field.
 *
 * **Never a credential in an error.** `socialHttp` redacts, and nothing here
 * puts a token into a message. The publish log is shown to users and exported.
 */

/** Longest we wait for a network to finish transcoding before giving up. */
const PROCESSING_TIMEOUT_MS = Number(
  process.env.SOCIAL_PROCESSING_TIMEOUT_MS || 10 * 60 * 1000,
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A refusal this feature itself decided on, in the publisher's shape. */
const fail = (message, options = {}) => {
  const error = new Error(message);
  error.message = message;
  error.code = options.code || "publisher";
  error.isRetryable = Boolean(options.isRetryable);
  error.needsConsent = Boolean(options.needsConsent);
  error.needsWiderAccess = Boolean(options.needsWiderAccess);
  error.isSocialNetworkFailure = true;
  throw error;
};

/** Turns a classified HTTP failure into a thrown publisher failure. */
const failFrom = (failure, prefix) => {
  const error = new Error(
    prefix ? `${prefix}: ${failure.message}` : failure.message,
  );
  Object.assign(error, failure);
  error.message = prefix ? `${prefix}: ${failure.message}` : failure.message;
  error.isSocialNetworkFailure = true;
  throw error;
};

const call = async (config, prefix) => {
  const result = await http.request(config);
  if (!result.ok) failFrom(result.failure, prefix);
  return result.data;
};

/** `call`, when the answer is in a header rather than the body. */
const callWithHeaders = async (config, prefix) => {
  const result = await http.request(config);
  if (!result.ok) failFrom(result.failure, prefix);
  return { data: result.data, headers: result.headers || {} };
};

/** The asset a target publishes through, with its own token where it has one. */
const assetOf = (account) => {
  if (!account.assetId) return null;
  return (
    (account.assets || []).find((asset) => asset.id === account.assetId) || null
  );
};

/**
 * Resolves the bytes for every piece of media a target publishes.
 *
 * Done once, up front, rather than lazily per call: a carousel that fails on
 * its fourth image has already published nothing, and discovering a missing
 * file before the first network call is the difference between a clean
 * refusal and a half-posted carousel nobody can clean up.
 */
const resolveAllMedia = async ({ post, content, platform }) => {
  const resolved = [];
  const notes = [];

  for (const media of content.media) {
    // Sequential on purpose: these are large buffers, and resolving a
    // ten-image carousel in parallel is how a server runs out of memory.
    // eslint-disable-next-line no-await-in-loop
    const bytes = await storage.resolveMedia({ media, platform });
    notes.push(...bytes.notes);
    resolved.push({ media, ...bytes });
  }

  return { resolved, notes };
};

/** Stages one resolved file behind a signed link, for a network that fetches. */
const publicLinkFor = async ({ userId, post, platform, entry, label }) => {
  const base = publicUrl.publicBaseUrl();
  if (!base) {
    fail(
      `${label} collects media from a URL rather than accepting an upload, ` +
        "so this server needs a public address. Set SOCIAL_PUBLIC_BASE_URL " +
        "(or BASE_URL) in config.env to an address the internet can reach.",
      { code: "no_public_base_url" },
    );
  }

  const storedPath = await storage.stagePublic({
    userId,
    postId: post.postId,
    mediaId: entry.media.id,
    platform,
    buffer: entry.buffer,
    fileName: entry.fileName,
  });

  return publicUrl.urlFor(storedPath);
};

// ════════════════════════════════ Facebook ═════════════════════════════════

const FACEBOOK_BASE = () => platforms.definitionOf("facebook").apiBase;

/** A Page post id is `{pageId}_{postId}`; that whole string is the permalink. */
const facebookUrl = (id) => (id ? `https://www.facebook.com/${id}` : null);

/**
 * Uploads one photo, unpublished, and returns its id.
 *
 * `published=false` is what makes a carousel possible: each photo becomes an
 * attachment id, and one feed post then references all of them. Published
 * photos would appear as separate posts.
 */
const facebookUploadPhoto = async ({ pageId, token, entry, published }) => {
  const form = new FormData();
  form.append("source", entry.buffer, {
    filename: entry.fileName,
    contentType: entry.mimeType,
  });
  form.append("published", published ? "true" : "false");
  form.append("access_token", token);
  if (published && entry.caption) form.append("caption", entry.caption);
  if (entry.media.altText) form.append("alt_text_custom", entry.media.altText);

  const data = await call(
    {
      method: "POST",
      url: `${FACEBOOK_BASE()}/${pageId}/photos`,
      headers: form.getHeaders(),
      data: form.getBuffer(),
    },
    "Facebook refused the picture",
  );

  return data;
};

/**
 * The three-phase upload Facebook uses for Reels and Stories.
 *
 * `start` reserves a video id and an upload URL, the bytes go to that URL in
 * one request (chunking is only needed above the size these formats allow),
 * and `finish` is what actually publishes it. The middle call is the only
 * place in this file that uses the `OAuth` authorization scheme — Facebook's
 * upload host requires exactly that spelling.
 */
const facebookPhasedVideo = async ({
  pageId,
  token,
  entry,
  edge,
  description,
  state = "PUBLISHED",
}) => {
  const start = await call(
    {
      method: "POST",
      url: `${FACEBOOK_BASE()}/${pageId}/${edge}`,
      params: { upload_phase: "start", access_token: token },
    },
    "Facebook would not start the upload",
  );

  const videoId = start.video_id;
  const uploadUrl = start.upload_url;
  if (!videoId || !uploadUrl) {
    fail("Facebook did not return an upload address for the video.", {
      code: "fb_no_upload_url",
      isRetryable: true,
    });
  }

  await call(
    {
      method: "POST",
      url: uploadUrl,
      headers: {
        Authorization: `OAuth ${token}`,
        offset: "0",
        file_size: String(entry.buffer.length),
        "Content-Type": "application/octet-stream",
      },
      data: entry.buffer,
    },
    "Facebook rejected the video upload",
  );

  const finishParams = {
    upload_phase: "finish",
    video_id: videoId,
    video_state: state,
    access_token: token,
  };
  if (description) finishParams.description = description;

  await call(
    {
      method: "POST",
      url: `${FACEBOOK_BASE()}/${pageId}/${edge}`,
      params: finishParams,
    },
    "Facebook would not publish the video",
  );

  return videoId;
};

const publishFacebook = async ({ account, token, post, content, media, userId }) => {
  const pageId = account.assetId;
  if (!pageId) {
    fail(
      "Choose which Facebook Page to publish to before publishing. Facebook " +
        "does not allow an application to post to a personal profile.",
      { code: "fb_no_page" },
    );
  }

  const base = FACEBOOK_BASE();
  const message = content.renderedCaption;
  const notes = [];

  // ── Reel ──
  if (content.format === "reel") {
    const video = media.find((entry) => entry.media.type === "video");
    if (!video) fail("A Reel needs a video.", { code: "fb_reel_no_video" });

    const videoId = await facebookPhasedVideo({
      pageId,
      token,
      entry: video,
      edge: "video_reels",
      description: message,
    });
    return {
      externalPostId: videoId,
      externalUrl: `https://www.facebook.com/reel/${videoId}`,
      notes,
    };
  }

  // ── Story ──
  if (content.format === "story") {
    const video = media.find((entry) => entry.media.type === "video");
    if (video) {
      const videoId = await facebookPhasedVideo({
        pageId,
        token,
        entry: video,
        edge: "video_stories",
      });
      notes.push("Facebook Stories do not carry a caption; the text was not published.");
      return { externalPostId: videoId, externalUrl: null, notes };
    }

    const image = media.find((entry) => entry.media.type === "image");
    if (!image) fail("A Story needs a picture or a video.", { code: "fb_story_empty" });

    const uploaded = await facebookUploadPhoto({
      pageId,
      token,
      entry: image,
      published: false,
    });

    const story = await call(
      {
        method: "POST",
        url: `${base}/${pageId}/photo_stories`,
        params: { photo_id: uploaded.id, access_token: token },
      },
      "Facebook would not publish the Story",
    );
    notes.push("Facebook Stories do not carry a caption; the text was not published.");
    return {
      externalPostId: story.post_id || story.id || uploaded.id,
      externalUrl: null,
      notes,
    };
  }

  // ── Video ──
  if (content.format === "video" || content.format === "shortVideo") {
    const video = media.find((entry) => entry.media.type === "video");
    if (!video) fail("A video post needs a video.", { code: "fb_no_video" });

    const form = new FormData();
    form.append("source", video.buffer, {
      filename: video.fileName,
      contentType: video.mimeType,
    });
    if (message) form.append("description", message);
    form.append("access_token", token);

    const data = await call(
      {
        method: "POST",
        url: `${base}/${pageId}/videos`,
        headers: form.getHeaders(),
        data: form.getBuffer(),
      },
      "Facebook refused the video",
    );

    return {
      externalPostId: data.id,
      externalUrl: data.id ? `https://www.facebook.com/${data.id}` : null,
      notes,
    };
  }

  // ── A single picture: one call, with the caption on the photo itself ──
  const images = media.filter((entry) => entry.media.type === "image");

  if (content.format === "singleImage" || (images.length === 1 && content.format !== "multiImage")) {
    const data = await facebookUploadPhoto({
      pageId,
      token,
      entry: { ...images[0], caption: message },
      published: true,
    });
    const id = data.post_id || data.id;
    return { externalPostId: id, externalUrl: facebookUrl(id), notes };
  }

  // ── A carousel: unpublished photos, then one post that references them ──
  if (images.length > 1) {
    const attachments = [];
    for (const entry of images) {
      // Sequential: Facebook rate-limits bursts on this edge, and a 4-image
      // carousel failing halfway is worse than one that takes a second longer.
      // eslint-disable-next-line no-await-in-loop
      const uploaded = await facebookUploadPhoto({
        pageId,
        token,
        entry,
        published: false,
      });
      attachments.push(uploaded.id);
    }

    const params = { access_token: token };
    if (message) params.message = message;
    if (content.link) params.link = content.link;
    attachments.forEach((id, index) => {
      params[`attached_media[${index}]`] = JSON.stringify({ media_fbid: id });
    });

    const data = await call(
      { method: "POST", url: `${base}/${pageId}/feed`, params },
      "Facebook refused the post",
    );
    const id = data.post_id || data.id;
    return { externalPostId: id, externalUrl: facebookUrl(id), notes };
  }

  // ── Text, or a link ──
  if (!message && !content.link) {
    fail("There is nothing to publish: no text, link or media.", {
      code: "fb_empty",
    });
  }

  const params = { access_token: token };
  if (message) params.message = message;
  if (content.link) params.link = content.link;

  const data = await call(
    { method: "POST", url: `${base}/${pageId}/feed`, params },
    "Facebook refused the post",
  );
  const id = data.post_id || data.id;
  return { externalPostId: id, externalUrl: facebookUrl(id), notes };
};

// ════════════════════════════════ Instagram ════════════════════════════════

const INSTAGRAM_BASE = () => platforms.definitionOf("instagram").apiBase;

/**
 * Waits for a container to finish.
 *
 * A video container is `IN_PROGRESS` for anything from seconds to minutes, and
 * publishing one that is not `FINISHED` fails with a code that reads like a
 * permissions problem. So this polls, and the wait is bounded: an upload that
 * never finishes becomes a retryable failure rather than a worker that is
 * stuck forever.
 */
const instagramAwaitContainer = async ({ igId, token, containerId }) => {
  const deadline = Date.now() + PROCESSING_TIMEOUT_MS;
  let delay = 3000;

  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    const data = await call(
      {
        method: "GET",
        url: `${INSTAGRAM_BASE()}/${containerId}`,
        params: { fields: "status_code,status", access_token: token },
      },
      "Instagram would not report the upload status",
    );

    if (data.status_code === "FINISHED") return;
    if (data.status_code === "ERROR" || data.status_code === "EXPIRED") {
      fail(
        `Instagram could not process the media (${data.status || data.status_code}).`,
        { code: `ig_${String(data.status_code).toLowerCase()}` },
      );
    }

    // eslint-disable-next-line no-await-in-loop
    await sleep(delay);
    delay = Math.min(delay * 1.5, 15000);
  }

  fail(
    "Instagram did not finish processing the media in time. Nothing was " +
      "published; try again.",
    { code: "ig_processing_timeout", isRetryable: true },
  );
};

const instagramCreateContainer = async ({ igId, token, params }) =>
  call(
    {
      method: "POST",
      url: `${INSTAGRAM_BASE()}/${igId}/media`,
      params: { ...params, access_token: token },
    },
    "Instagram refused the media",
  );

const publishInstagram = async ({ account, token, post, content, media, userId }) => {
  const igId = account.assetId;
  if (!igId) {
    fail(
      "Choose which Instagram professional account to publish to first. " +
        "Instagram only allows publishing from a Business or Creator account " +
        "linked to a Facebook Page.",
      { code: "ig_no_account" },
    );
  }

  if (media.length === 0) {
    fail("Instagram posts must have a picture or a video.", {
      code: "ig_no_media",
    });
  }

  const notes = [];
  const caption = content.renderedCaption;

  // Every file is staged behind a signed link first: Instagram fetches, it
  // does not accept uploads.
  const links = [];
  for (const entry of media) {
    // eslint-disable-next-line no-await-in-loop
    links.push({
      entry,
      url: await publicLinkFor({
        userId,
        post,
        platform: "instagram",
        entry,
        label: "Instagram",
      }),
    });
  }

  let containerId = null;

  if (content.format === "story") {
    const first = links[0];
    const isVideo = first.entry.media.type === "video";
    const container = await instagramCreateContainer({
      igId,
      token,
      params: {
        media_type: "STORIES",
        ...(isVideo ? { video_url: first.url } : { image_url: first.url }),
      },
    });
    containerId = container.id;
    notes.push("Instagram Stories do not carry a caption; the text was not published.");
  } else if (content.format === "reel" || content.videos.length > 0) {
    const video = links.find((link) => link.entry.media.type === "video");
    if (!video) fail("A Reel needs a video.", { code: "ig_reel_no_video" });

    const params = {
      media_type: "REELS",
      video_url: video.url,
      caption,
    };
    if (content.cover) {
      const cover = media.find((entry) => entry.media.id === content.cover.id);
      if (cover) {
        // eslint-disable-next-line no-await-in-loop
        params.thumb_offset = 0;
      }
    }
    const container = await instagramCreateContainer({ igId, token, params });
    containerId = container.id;
  } else if (links.length === 1) {
    const container = await instagramCreateContainer({
      igId,
      token,
      params: {
        image_url: links[0].url,
        caption,
        ...(links[0].entry.media.altText
          ? { alt_text: links[0].entry.media.altText }
          : {}),
      },
    });
    containerId = container.id;
  } else {
    // A carousel: a child container per item, then a parent that holds them.
    const children = [];
    for (const link of links.slice(0, 10)) {
      const isVideo = link.entry.media.type === "video";
      // eslint-disable-next-line no-await-in-loop
      const child = await instagramCreateContainer({
        igId,
        token,
        params: {
          is_carousel_item: "true",
          ...(isVideo
            ? { media_type: "VIDEO", video_url: link.url }
            : { image_url: link.url }),
        },
      });
      children.push(child.id);
    }

    if (links.length > 10) {
      notes.push("Instagram carousels hold ten items; the rest were left out.");
    }

    // Children must be processed before the parent will accept them.
    for (const child of children) {
      // eslint-disable-next-line no-await-in-loop
      await instagramAwaitContainer({ igId, token, containerId: child });
    }

    const parent = await instagramCreateContainer({
      igId,
      token,
      params: {
        media_type: "CAROUSEL",
        children: children.join(","),
        caption,
      },
    });
    containerId = parent.id;
  }

  if (!containerId) {
    fail("Instagram did not return a media container.", {
      code: "ig_no_container",
      isRetryable: true,
    });
  }

  await instagramAwaitContainer({ igId, token, containerId });

  const published = await call(
    {
      method: "POST",
      url: `${INSTAGRAM_BASE()}/${igId}/media_publish`,
      params: { creation_id: containerId, access_token: token },
    },
    "Instagram refused to publish the post",
  );

  const mediaId = published.id;
  let permalink = null;
  if (mediaId) {
    const info = await http.request({
      method: "GET",
      url: `${INSTAGRAM_BASE()}/${mediaId}`,
      params: { fields: "permalink", access_token: token },
    });
    if (info.ok) permalink = info.data?.permalink || null;
  }

  // The first comment, where the user wrote one. Failure here is a note, not
  // a failure: the post is live and re-publishing it would duplicate it.
  if (content.firstComment && mediaId) {
    const comment = await http.request({
      method: "POST",
      url: `${INSTAGRAM_BASE()}/${mediaId}/comments`,
      params: { message: content.firstComment, access_token: token },
    });
    if (!comment.ok) {
      notes.push(
        `The post was published but the first comment was not (${comment.failure.message}).`,
      );
    }
  }

  return { externalPostId: mediaId, externalUrl: permalink, notes };
};

// ════════════════════════════════════ X ════════════════════════════════════

const X_BASE = () => platforms.definitionOf("x").apiBase;
const X_UPLOAD = () => platforms.definitionOf("x").uploadBase;

/** X's chunk ceiling for a single APPEND. 4MB is the documented maximum. */
const X_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * The chunked upload: INIT reserves a media id, APPEND sends the bytes in
 * order, FINALIZE closes it. A video then has to be *processed* before a post
 * may reference it, which is what the `processing_info` loop is for.
 */
const xUploadMedia = async ({ token, entry }) => {
  const isVideo = entry.media.type === "video";
  const category = isVideo ? "tweet_video" : "tweet_image";

  const init = await call(
    {
      method: "POST",
      url: `${X_UPLOAD()}/media/upload.json`,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      data: new URLSearchParams({
        command: "INIT",
        total_bytes: String(entry.buffer.length),
        media_type: entry.mimeType,
        media_category: category,
      }).toString(),
    },
    "X would not start the upload",
  );

  const mediaId = init.media_id_string || init.media_id;
  if (!mediaId) {
    fail("X did not return a media id for the upload.", {
      code: "x_no_media_id",
      isRetryable: true,
    });
  }

  let segment = 0;
  for (let offset = 0; offset < entry.buffer.length; offset += X_CHUNK_BYTES) {
    const chunk = entry.buffer.subarray(offset, offset + X_CHUNK_BYTES);
    const form = new FormData();
    form.append("command", "APPEND");
    form.append("media_id", String(mediaId));
    form.append("segment_index", String(segment));
    form.append("media", chunk, {
      filename: entry.fileName,
      contentType: "application/octet-stream",
    });

    // Strictly in order: X reassembles by segment index and a parallel upload
    // that arrives out of order is rejected at FINALIZE, by which point the
    // whole file has been sent for nothing.
    // eslint-disable-next-line no-await-in-loop
    await call(
      {
        method: "POST",
        url: `${X_UPLOAD()}/media/upload.json`,
        headers: { ...form.getHeaders(), Authorization: `Bearer ${token}` },
        data: form.getBuffer(),
      },
      "X rejected part of the upload",
    );
    segment += 1;
  }

  const finalized = await call(
    {
      method: "POST",
      url: `${X_UPLOAD()}/media/upload.json`,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      data: new URLSearchParams({
        command: "FINALIZE",
        media_id: String(mediaId),
      }).toString(),
    },
    "X would not finish the upload",
  );

  // Images are ready immediately; video is not.
  let info = finalized.processing_info;
  const deadline = Date.now() + PROCESSING_TIMEOUT_MS;

  while (info && info.state !== "succeeded" && Date.now() < deadline) {
    if (info.state === "failed") {
      fail(
        `X could not process the media (${info.error?.message || "unknown"}).`,
        { code: "x_processing_failed" },
      );
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(Math.max(1000, (info.check_after_secs || 2) * 1000));
    // eslint-disable-next-line no-await-in-loop
    const status = await call(
      {
        method: "GET",
        url: `${X_UPLOAD()}/media/upload.json`,
        params: { command: "STATUS", media_id: String(mediaId) },
        headers: { Authorization: `Bearer ${token}` },
      },
      "X would not report the upload status",
    );
    info = status.processing_info;
  }

  if (info && info.state !== "succeeded") {
    fail("X did not finish processing the media in time. Nothing was posted.", {
      code: "x_processing_timeout",
      isRetryable: true,
    });
  }

  // Alt text, where the user wrote some. A failure is not worth failing the
  // post over, but it is worth saying.
  if (entry.media.altText) {
    await http.request({
      method: "POST",
      url: `${X_UPLOAD()}/media/metadata/create.json`,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      data: {
        media_id: String(mediaId),
        alt_text: { text: String(entry.media.altText).slice(0, 1000) },
      },
    });
  }

  return String(mediaId);
};

const publishX = async ({ token, content, media }) => {
  const notes = [];

  const mediaIds = [];
  for (const entry of media.slice(0, 4)) {
    // eslint-disable-next-line no-await-in-loop
    mediaIds.push(await xUploadMedia({ token, entry }));
  }
  if (media.length > 4) {
    notes.push("X allows four attachments per post; the rest were left out.");
  }

  // X has no link field: a URL belongs in the text, where it is shortened and
  // counted as 23 characters whatever its length.
  let text = content.renderedCaption;
  if (content.link && !text.includes(content.link)) {
    text = text ? `${text}\n${content.link}` : content.link;
  }

  if (!text && mediaIds.length === 0) {
    fail("There is nothing to post: no text, link or media.", {
      code: "x_empty",
    });
  }

  const body = {};
  if (text) body.text = text;
  if (mediaIds.length) body.media = { media_ids: mediaIds };

  const data = await call(
    {
      method: "POST",
      url: `${X_BASE()}/tweets`,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      data: body,
    },
    "X refused the post",
  );

  const id = data.data?.id;

  // The first comment is a reply to the post we just made. Posted after, so a
  // failure leaves the post standing rather than failing the whole target.
  if (content.firstComment && id) {
    const reply = await http.request({
      method: "POST",
      url: `${X_BASE()}/tweets`,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      data: {
        text: content.firstComment,
        reply: { in_reply_to_tweet_id: id },
      },
    });
    if (!reply.ok) {
      notes.push(
        `The post was published but the first reply was not (${reply.failure.message}).`,
      );
    }
  }

  return {
    externalPostId: id,
    externalUrl: id ? `https://x.com/i/status/${id}` : null,
    notes,
  };
};

// ════════════════════════════════════ TikTok ═══════════════════════════════

const TIKTOK_BASE = () => platforms.definitionOf("tiktok").apiBase;

/**
 * What this creator is allowed to publish as.
 *
 * TikTok refuses a post whose `privacy_level` is not one the creator permits,
 * and an application that has not been through their audit may only publish
 * privately. Asking first turns a confusing refusal into either a correct
 * post or a note saying it went out private — which is a thing the user needs
 * to be told, not a detail.
 */
const tiktokCreatorInfo = async ({ token }) =>
  call(
    {
      method: "POST",
      url: `${TIKTOK_BASE()}/post/publish/creator_info/query/`,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      data: {},
    },
    "TikTok would not say what this account may publish",
  );

const publishTiktok = async ({ token, post, content, media, userId }) => {
  const notes = [];

  const info = await tiktokCreatorInfo({ token });
  const allowed = info.data?.privacy_level_options || [];

  const wanted = String(
    process.env.TIKTOK_PRIVACY_LEVEL || "PUBLIC_TO_EVERYONE",
  ).trim();
  let privacy = allowed.includes(wanted) ? wanted : allowed[0];

  if (!privacy) {
    fail(
      "TikTok did not offer any privacy level for this account, so nothing " +
        "could be published. Check the account in the TikTok app.",
      { code: "tiktok_no_privacy_level" },
    );
  }
  if (privacy !== wanted) {
    notes.push(
      `TikTok does not allow "${wanted}" for this account, so the post was ` +
        `published as "${privacy}".`,
    );
  }

  const title = content.renderedCaption.slice(0, 2200);

  const video = media.find((entry) => entry.media.type === "video");

  // ── A photo post ──
  if (!video) {
    const images = media.filter((entry) => entry.media.type === "image");
    if (images.length === 0) {
      fail("A TikTok post needs a video or at least one picture.", {
        code: "tiktok_no_media",
      });
    }

    const urls = [];
    for (const entry of images.slice(0, 35)) {
      // eslint-disable-next-line no-await-in-loop
      urls.push(
        await publicLinkFor({
          userId,
          post,
          platform: "tiktok",
          entry,
          label: "TikTok photo posts",
        }),
      );
    }

    const data = await call(
      {
        method: "POST",
        url: `${TIKTOK_BASE()}/post/publish/content/init/`,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=UTF-8",
        },
        data: {
          media_type: "PHOTO",
          post_mode: "DIRECT_POST",
          post_info: {
            title: content.title?.slice(0, 90) || title.slice(0, 90),
            description: title,
            privacy_level: privacy,
            disable_comment: false,
            auto_add_music: true,
          },
          source_info: {
            source: "PULL_FROM_URL",
            photo_cover_index: 0,
            photo_images: urls,
          },
        },
      },
      "TikTok refused the photo post",
    );

    return {
      externalPostId: data.data?.publish_id || null,
      externalUrl: null,
      notes,
    };
  }

  // ── A video post: init, then the bytes in one part ──
  const size = video.buffer.length;

  const init = await call(
    {
      method: "POST",
      url: `${TIKTOK_BASE()}/post/publish/video/init/`,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      data: {
        post_info: {
          title,
          privacy_level: privacy,
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false,
          video_cover_timestamp_ms: 1000,
        },
        source_info: {
          source: "FILE_UPLOAD",
          video_size: size,
          chunk_size: size,
          total_chunk_count: 1,
        },
      },
    },
    "TikTok refused the video",
  );

  const uploadUrl = init.data?.upload_url;
  const publishId = init.data?.publish_id;
  if (!uploadUrl || !publishId) {
    fail("TikTok did not return an upload address.", {
      code: "tiktok_no_upload_url",
      isRetryable: true,
    });
  }

  await call(
    {
      method: "PUT",
      url: uploadUrl,
      headers: {
        "Content-Type": video.mimeType || "video/mp4",
        "Content-Length": String(size),
        "Content-Range": `bytes 0-${size - 1}/${size}`,
      },
      data: video.buffer,
    },
    "TikTok rejected the video upload",
  );

  // TikTok finishes publishing asynchronously. Polled briefly so a failure
  // the user can act on is reported now rather than never — but not to the
  // end: the upload has been accepted, and a slow transcode is not a failure.
  const status = await http.request({
    method: "POST",
    url: `${TIKTOK_BASE()}/post/publish/status/fetch/`,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
    },
    data: { publish_id: publishId },
  });

  if (status.ok && status.data?.data?.status === "FAILED") {
    fail(
      `TikTok could not process the video (${status.data.data.fail_reason || "unknown"}).`,
      { code: "tiktok_processing_failed" },
    );
  }

  notes.push(
    "TikTok finishes processing after the upload; the video appears on the " +
      "account once it is ready.",
  );

  return { externalPostId: publishId, externalUrl: null, notes };
};

// ════════════════════════════════════ LinkedIn ═════════════════════════════

const LINKEDIN_BASE = () => platforms.definitionOf("linkedin").apiBase;

const linkedinHeaders = (token) => ({
  Authorization: `Bearer ${token}`,
  "LinkedIn-Version": platforms.definitionOf("linkedin").restVersion,
  "X-Restli-Protocol-Version": "2.0.0",
});

/** Registers an image upload, sends the bytes, returns the image URN. */
const linkedinUploadImage = async ({ token, owner, entry }) => {
  const init = await call(
    {
      method: "POST",
      url: `${LINKEDIN_BASE()}/rest/images?action=initializeUpload`,
      headers: { ...linkedinHeaders(token), "Content-Type": "application/json" },
      data: { initializeUploadRequest: { owner } },
    },
    "LinkedIn would not accept the picture",
  );

  const uploadUrl = init.value?.uploadUrl;
  const urn = init.value?.image;
  if (!uploadUrl || !urn) {
    fail("LinkedIn did not return an upload address for the picture.", {
      code: "li_no_upload_url",
      isRetryable: true,
    });
  }

  await call(
    {
      method: "PUT",
      url: uploadUrl,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": entry.mimeType || "application/octet-stream",
      },
      data: entry.buffer,
    },
    "LinkedIn rejected the picture upload",
  );

  return urn;
};

/**
 * The video equivalent, in three calls.
 *
 * Single-part on purpose: LinkedIn's multi-part upload exists for files above
 * its part ceiling, and a post's video is below it in every case this feature
 * allows. The ETag from the upload is what `finalizeUpload` wants.
 */
const linkedinUploadVideo = async ({ token, owner, entry }) => {
  const init = await call(
    {
      method: "POST",
      url: `${LINKEDIN_BASE()}/rest/videos?action=initializeUpload`,
      headers: { ...linkedinHeaders(token), "Content-Type": "application/json" },
      data: {
        initializeUploadRequest: {
          owner,
          fileSizeBytes: entry.buffer.length,
          uploadCaptions: false,
          uploadThumbnail: false,
        },
      },
    },
    "LinkedIn would not accept the video",
  );

  const instructions = init.value?.uploadInstructions || [];
  const urn = init.value?.video;
  const uploadUrl = instructions[0]?.uploadUrl;
  const uploadToken = init.value?.uploadToken || "";

  if (!uploadUrl || !urn) {
    fail("LinkedIn did not return an upload address for the video.", {
      code: "li_no_video_upload_url",
      isRetryable: true,
    });
  }

  const uploaded = await http.request({
    method: "PUT",
    url: uploadUrl,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": entry.mimeType || "application/octet-stream",
    },
    data: entry.buffer,
  });
  if (!uploaded.ok) failFrom(uploaded.failure, "LinkedIn rejected the video upload");

  // The part id LinkedIn's finalize call wants is the upload's ETag.
  const etag = String(uploaded.headers?.etag || "").replace(/"/g, "");

  await call(
    {
      method: "POST",
      url: `${LINKEDIN_BASE()}/rest/videos?action=finalizeUpload`,
      headers: { ...linkedinHeaders(token), "Content-Type": "application/json" },
      data: {
        finalizeUploadRequest: {
          video: urn,
          uploadToken,
          uploadedPartIds: etag ? [etag] : [],
        },
      },
    },
    "LinkedIn would not finish the video upload",
  );

  return urn;
};

const publishLinkedin = async ({ account, token, post, content, media }) => {
  const notes = [];

  const asset = assetOf(account);
  const owner = asset?.urn || asset?.id || account.assetId;
  if (!owner || !String(owner).startsWith("urn:li:")) {
    fail(
      "Choose whether to publish as yourself or as a company page before " +
        "publishing to LinkedIn.",
      { code: "li_no_author" },
    );
  }

  const body = {
    author: owner,
    commentary: content.renderedCaption || "",
    visibility: "PUBLIC",
    distribution: {
      feedDistribution: "MAIN_FEED",
      targetEntities: [],
      thirdPartyDistributionChannels: [],
    },
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  };

  const images = media.filter((entry) => entry.media.type === "image");
  const video = media.find((entry) => entry.media.type === "video");

  if (video) {
    const urn = await linkedinUploadVideo({ token, owner, entry: video });
    body.content = {
      media: {
        id: urn,
        ...(content.title ? { title: content.title.slice(0, 200) } : {}),
      },
    };
  } else if (images.length === 1) {
    const urn = await linkedinUploadImage({ token, owner, entry: images[0] });
    body.content = {
      media: {
        id: urn,
        ...(images[0].media.altText ? { altText: images[0].media.altText } : {}),
      },
    };
  } else if (images.length > 1) {
    const urns = [];
    for (const entry of images.slice(0, 20)) {
      // eslint-disable-next-line no-await-in-loop
      urns.push(await linkedinUploadImage({ token, owner, entry }));
    }
    body.content = {
      multiImage: {
        images: urns.map((urn, index) => ({
          id: urn,
          ...(images[index].media.altText
            ? { altText: images[index].media.altText }
            : {}),
        })),
      },
    };
  } else if (content.link) {
    body.content = {
      article: {
        source: content.link,
        ...(content.title ? { title: content.title.slice(0, 400) } : {}),
      },
    };
  } else if (!body.commentary) {
    fail("There is nothing to publish: no text, link or media.", {
      code: "li_empty",
    });
  }

  const result = await http.request({
    method: "POST",
    url: `${LINKEDIN_BASE()}/rest/posts`,
    headers: { ...linkedinHeaders(token), "Content-Type": "application/json" },
    data: body,
  });
  if (!result.ok) failFrom(result.failure, "LinkedIn refused the post");

  // LinkedIn answers 201 with an empty body and the new post's URN in a
  // header. The body is checked first anyway: `/rest/posts` has returned the
  // id in `id` on some versions, and reading both costs nothing.
  const postUrn =
    result.data?.id ||
    result.headers?.["x-restli-id"] ||
    result.headers?.["x-linkedin-id"] ||
    null;

  if (content.firstComment && postUrn) {
    const comment = await http.request({
      method: "POST",
      url: `${LINKEDIN_BASE()}/rest/socialActions/${encodeURIComponent(postUrn)}/comments`,
      headers: { ...linkedinHeaders(token), "Content-Type": "application/json" },
      data: { actor: owner, message: { text: content.firstComment } },
    });
    if (!comment.ok) {
      notes.push(
        `The post was published but the first comment was not (${comment.failure.message}).`,
      );
    }
  }

  return {
    externalPostId: postUrn,
    externalUrl: postUrn
      ? `https://www.linkedin.com/feed/update/${postUrn}`
      : null,
    notes,
  };
};

// ════════════════════════════════════ YouTube ══════════════════════════════

const YOUTUBE_BASE = () => platforms.definitionOf("youtube").apiBase;
const YOUTUBE_UPLOAD = () => platforms.definitionOf("youtube").uploadBase;

/**
 * A resumable upload: the metadata first, which returns a URL, then the bytes.
 *
 * Sent in one PUT rather than in ranges. Resuming matters for an unreliable
 * client connection; here the bytes are already on this server and a failed
 * upload is simply retried as a whole, which is also what makes the operation
 * idempotent at the level above.
 */
const publishYoutube = async ({ token, post, content, media }) => {
  const notes = [];

  const video = media.find((entry) => entry.media.type === "video");
  if (!video) {
    fail("YouTube publishes video; this post has none.", {
      code: "yt_no_video",
    });
  }

  const privacy = String(
    process.env.YOUTUBE_PRIVACY_STATUS || "public",
  ).trim();

  const metadata = {
    snippet: {
      title: (content.title || post.name || "Untitled").slice(0, 100),
      description: content.renderedCaption.slice(0, 5000),
      tags: (content.hashtags || [])
        .map((tag) => String(tag).replace(/^#/, ""))
        .filter(Boolean)
        .slice(0, 30),
      categoryId: String(process.env.YOUTUBE_CATEGORY_ID || "22"),
    },
    status: {
      privacyStatus: privacy,
      selfDeclaredMadeForKids: false,
      embeddable: true,
    },
  };

  const start = await http.request({
    method: "POST",
    url: `${YOUTUBE_UPLOAD()}/videos`,
    params: { uploadType: "resumable", part: "snippet,status" },
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(video.buffer.length),
      "X-Upload-Content-Type": video.mimeType || "video/*",
    },
    data: metadata,
  });
  if (!start.ok) failFrom(start.failure, "YouTube refused the upload");

  // The resumable session's address, which is where the bytes actually go.
  const location = start.headers?.location || null;
  if (!location) {
    fail("YouTube did not return an upload address.", {
      code: "yt_no_upload_url",
      isRetryable: true,
    });
  }

  const uploaded = await call(
    {
      method: "PUT",
      url: location,
      headers: {
        "Content-Type": video.mimeType || "video/*",
        "Content-Length": String(video.buffer.length),
      },
      data: video.buffer,
    },
    "YouTube rejected the video",
  );

  const id = uploaded.id;

  // A cover image, where the user chose one and the channel may set them.
  if (content.cover && id) {
    const cover = media.find((entry) => entry.media.id === content.cover.id);
    if (cover) {
      const form = new FormData();
      form.append("image", cover.buffer, {
        filename: cover.fileName,
        contentType: cover.mimeType,
      });
      const thumb = await http.request({
        method: "POST",
        url: `${YOUTUBE_UPLOAD()}/thumbnails/set`,
        params: { videoId: id },
        headers: { ...form.getHeaders(), Authorization: `Bearer ${token}` },
        data: form.getBuffer(),
      });
      if (!thumb.ok) {
        notes.push(
          "The video was uploaded but the custom thumbnail was not accepted " +
            "(a verified channel is required).",
        );
      }
    }
  }

  return {
    externalPostId: id,
    externalUrl: id ? `https://youtu.be/${id}` : null,
    notes,
  };
};

// ════════════════════════════════════ dispatch ═════════════════════════════

const ADAPTERS = {
  facebook: publishFacebook,
  instagram: publishInstagram,
  x: publishX,
  tiktok: publishTiktok,
  linkedin: publishLinkedin,
  youtube: publishYoutube,
};

/**
 * Publishes one target.
 *
 * The one entry point, and the only place that knows an account has tokens:
 * `token` is opened here and handed to the adapter, so no adapter touches the
 * vault and none of them can write a token anywhere.
 *
 * Throws on failure, always in the publisher's shape. Returns
 * `{externalPostId, externalUrl, notes}` on success — `externalPostId` may be
 * null on TikTok, which answers with a publish id and finishes later, and the
 * caller treats that as published rather than as a half-success, because the
 * post has been accepted and nothing further can be done from here.
 */
const publish = async ({ account, token, post, target, userId }) => {
  const definition = platforms.definitionOf(target.platform);
  if (!definition) {
    fail(`"${target.platform}" is not a supported network.`, {
      code: "unknown_platform",
    });
  }

  const adapter = ADAPTERS[target.platform];
  if (!adapter) {
    fail(`Publishing to ${definition.label} is not implemented.`, {
      code: "not_implemented",
    });
  }

  // Every adapter below publishes with a token. An account connected by
  // signing in to a browser has none: it publishes through
  // `socialBrowserPublisher`, which drives the page it is signed in to.
  // `socialPublishService.runOne` routes those accounts there, and this is
  // the guard that keeps that true for any future caller — without it the
  // account would reach an adapter and fail with something about an
  // unreadable grant, sending the user to reconnect a session that is fine.
  if (account?.authMethod === "browserSession") {
    fail(
      `This ${definition.label} account is connected by signing in to a ` +
        `browser, so it cannot be published through ${definition.label}'s ` +
        "API. Nothing was published.",
      { code: "browser_publishing_unavailable" },
    );
  }

  const content = postContent.resolve(post, target);

  const problems = postContent.problemsFor(post, target);
  if (problems.length) {
    fail(problems.join(" "), { code: "content_rejected" });
  }

  const { resolved, notes } = await resolveAllMedia({
    post,
    content,
    platform: target.platform,
  });

  const result = await adapter({
    account,
    token,
    post,
    target,
    content,
    media: resolved,
    userId: userId || account.userId,
  });

  return {
    externalPostId: result.externalPostId || null,
    externalUrl: result.externalUrl || null,
    notes: [...notes, ...(result.notes || [])],
  };
};

module.exports = {
  publish,
  PROCESSING_TIMEOUT_MS,
  assetOf,
  callWithHeaders,
  resolveAllMedia,
  publicLinkFor,
  // Exported for tests, which exercise them against a stubbed `socialHttp`.
  publishFacebook,
  publishInstagram,
  publishX,
  publishTiktok,
  publishLinkedin,
  publishYoutube,
};
