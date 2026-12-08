const platforms = require("./socialMediaPlatforms");

/**
 * What one target actually publishes.
 *
 * The post holds the content the user wrote once; a target either inherits it
 * or carries a `PlatformOverride` of its own. Resolving which is which has to
 * happen identically in the composer's preview and in the publisher, or the
 * preview is a lie — so this file is a deliberate mirror of the resolution in
 * `SocialPost` (`captionFor`, `hashtagsFor`, `mediaFor`, `renderedCaptionFor`)
 * in the Flutter client.
 *
 * The rule, stated once: **a null override field falls back to the shared
 * value; a null override altogether means "use the shared content".** That is
 * what keeps editing the shared caption from quietly undoing a platform's own
 * wording — the shared value is only read where no override exists.
 */

const asArray = (value) => (Array.isArray(value) ? value : null);

const overrideOf = (target) => {
  const raw = target?.override;
  if (!raw) return null;
  return typeof raw.toObject === "function" ? raw.toObject() : raw;
};

const captionFor = (post, target) => {
  const override = overrideOf(target);
  return override?.caption ?? post.caption ?? "";
};

const hashtagsFor = (post, target) => {
  const override = overrideOf(target);
  return asArray(override?.hashtags) ?? post.hashtags ?? [];
};

const mentionsFor = (post, target) => {
  const override = overrideOf(target);
  return asArray(override?.mentions) ?? post.mentions ?? [];
};

const linkFor = (post, target) => {
  const override = overrideOf(target);
  return override?.link ?? post.link ?? null;
};

const firstCommentFor = (post, target) => {
  const override = overrideOf(target);
  return override?.firstComment ?? post.firstComment ?? null;
};

const titleFor = (post, target) => {
  const override = overrideOf(target);
  return override?.title ?? post.name ?? "";
};

const formatFor = (post, target) => {
  const override = overrideOf(target);
  return override?.format ?? target?.format ?? post.defaultFormat ?? "text";
};

/**
 * The caption as a network sees it, hashtags appended.
 *
 * Identical to `SocialPost.composeCaption`, including the blank line between
 * the caption and the tags: the preview shows that spacing and the published
 * post has to match it.
 */
const composeCaption = (caption, hashtags) => {
  const tags = (hashtags || [])
    .map((tag) => (String(tag).startsWith("#") ? String(tag) : `#${tag}`))
    .filter((tag) => tag.length > 1)
    .join(" ");

  if (!tags) return caption || "";
  const trimmed = String(caption || "").trim();
  return trimmed ? `${trimmed}\n\n${tags}` : tags;
};

const renderedCaptionFor = (post, target) =>
  composeCaption(captionFor(post, target), hashtagsFor(post, target));

/**
 * The media this target publishes, in its own order where it has one.
 *
 * An override's `mediaIds` names pieces of media by `PostMedia.id`; an id that
 * no longer exists is dropped rather than failing the publish, because the
 * alternative is a post that cannot go out because of a picture the user
 * already removed.
 */
const mediaFor = (post, target) => {
  const attachments = (post.media || [])
    .filter((item) => (item.role || "attachment") === "attachment")
    .slice()
    .sort((a, b) => (a.order || 0) - (b.order || 0));

  const override = overrideOf(target);
  const ids = asArray(override?.mediaIds);
  if (!ids) return attachments;

  const byId = new Map(attachments.map((item) => [item.id, item]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
};

const coverFor = (post, target) => {
  const override = overrideOf(target);
  const id = override?.coverMediaId ?? post.coverMediaId ?? null;
  if (!id) return null;
  return (post.media || []).find((item) => item.id === id) || null;
};

/**
 * Everything one target needs, resolved once.
 *
 * Collected into a single object because the publisher adapters are the place
 * where a platform's quirks live, and they should not each be re-deriving what
 * the content *is*.
 */
const resolve = (post, target) => {
  const media = mediaFor(post, target);
  const images = media.filter((item) => item.type === "image");
  const videos = media.filter((item) => item.type === "video");

  return {
    format: formatFor(post, target),
    caption: captionFor(post, target),
    hashtags: hashtagsFor(post, target),
    mentions: mentionsFor(post, target),
    renderedCaption: renderedCaptionFor(post, target),
    link: linkFor(post, target),
    firstComment: firstCommentFor(post, target),
    title: titleFor(post, target),
    media,
    images,
    videos,
    cover: coverFor(post, target),
  };
};

/**
 * The content problems a network will refuse, caught before the call.
 *
 * Not a duplicate of the client's `ContentValidator`: that one runs on every
 * keystroke and explains, this one is the last gate before bytes leave. It
 * checks only what makes a publish impossible, because a publish refused here
 * costs nothing and a publish refused by the network costs a failed target
 * and a confusing error code.
 */
const problemsFor = (post, target) => {
  const definition = platforms.definitionOf(target.platform);
  if (!definition) return [`"${target.platform}" is not a supported network.`];

  const content = resolve(post, target);
  const problems = [];

  if (content.renderedCaption.length > definition.captionMaxLength) {
    problems.push(
      `The caption is ${content.renderedCaption.length} characters; ` +
        `${definition.label} allows ${definition.captionMaxLength}.`,
    );
  }

  if (!definition.supportedFormats.includes(content.format)) {
    problems.push(
      `${definition.label} does not support ${content.format} posts.`,
    );
  }

  const needsMedia = !["text", "link"].includes(content.format);
  if (needsMedia && content.media.length === 0) {
    problems.push(
      `A ${content.format} post needs at least one picture or video.`,
    );
  }

  if (
    !needsMedia &&
    content.media.length === 0 &&
    !content.renderedCaption.trim() &&
    !content.link
  ) {
    problems.push("There is nothing to publish: no text, link or media.");
  }

  if (target.platform === "instagram" && content.media.length === 0) {
    problems.push("Instagram posts must have a picture or a video.");
  }

  if (
    (target.platform === "youtube" || target.platform === "tiktok") &&
    content.videos.length === 0
  ) {
    problems.push(`${definition.label} publishes video; this post has none.`);
  }

  return problems;
};

module.exports = {
  overrideOf,
  captionFor,
  hashtagsFor,
  mentionsFor,
  linkFor,
  firstCommentFor,
  titleFor,
  formatFor,
  composeCaption,
  renderedCaptionFor,
  mediaFor,
  coverFor,
  resolve,
  problemsFor,
};
