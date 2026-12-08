const crypto = require("crypto");

const ApiError = require("../../utils/apiError");
const User = require("../users/userModel");

const events = require("./socialMediaEvents");
const platforms = require("./socialMediaPlatforms");
const postContent = require("./socialPostContent");
const storage = require("./socialMediaStorage");
const { SocialAccount } = require("./socialAccountModel");
const { SocialCampaign } = require("./socialCampaignModel");
const { SocialPost, POST_FORMATS } = require("./socialPostModel");
const { SocialSettings } = require("./socialSettingsModel");

/**
 * Posts: reading them, writing them, and the one thing that is not obvious —
 * deciding which parts of a client's post the client is allowed to set.
 *
 * The composer sends the whole post on every save, publishing state included,
 * because that is what `SocialPost.toJson()` produces. Taking it at face value
 * would be a bug with teeth: a post saved from a screen that was opened before
 * a publish finished would roll three published targets back to `pending`, and
 * the next publish would post them again. So `mergeTargets` keeps the server's
 * publishing state and takes only the content from the client, and `status` is
 * clamped to the values a user is allowed to choose.
 *
 * The rest is ordinary: every query is scoped by `userId` from the verified
 * token, and a post that is not the caller's is a 404 rather than a 403 —
 * whether somebody else's post exists is not something to disclose.
 */

/** Statuses a client may set. The others are conclusions, not choices. */
const CLIENT_SETTABLE_STATUSES = Object.freeze([
  "draft",
  "readyForPublishing",
  "pendingApproval",
  "archived",
  "cancelled",
]);

const newPostId = () => `post_${crypto.randomUUID()}`;
const newTargetId = () => `target_${crypto.randomUUID()}`;

const asStringArray = (value) =>
  Array.isArray(value)
    ? value.map((entry) => String(entry)).filter((entry) => entry.length > 0)
    : undefined;

const asDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const createdByNameOf = async (userId) => {
  try {
    const user = await User.findById(userId).select("fullName email").lean();
    if (!user) return "";
    return (user.fullName || user.email || "").trim();
  } catch {
    return "";
  }
};

/** Loads one post the caller owns, or 404s. */
const requirePost = async (userId, postId) => {
  const post = await SocialPost.findOne({ userId, postId });
  if (!post) throw new ApiError("That post was not found.", 404);
  return post;
};

// ──────────────────────────── incoming shapes ──────────────────────────────

/**
 * The media on an incoming post.
 *
 * `storedPath` is carried over from what is already on the row: the bytes were
 * uploaded separately and the client has no idea where they went, so a save
 * must not forget them. The same is true per variant — re-saving a post after
 * cropping an image for Instagram must not discard the Instagram upload.
 */
const mergeMedia = (incoming, existing) => {
  if (!Array.isArray(incoming)) return existing;

  const byId = new Map(
    (existing || []).map((item) => [
      item.id,
      typeof item.toObject === "function" ? item.toObject() : item,
    ]),
  );

  return incoming
    .filter((item) => item && (item.id || item.itemId))
    .map((item) => {
      const id = String(item.id || item.itemId);
      const kept = byId.get(id) || {};
      const keptVariants = new Map(
        (kept.variants || []).map((variant) => [variant.platform, variant]),
      );

      const variants = (Array.isArray(item.variants) ? item.variants : [])
        .filter((variant) => variant && platforms.isPlatform(variant.platform))
        .map((variant) => {
          const keptVariant = keptVariants.get(variant.platform) || {};
          return {
            platform: variant.platform,
            spec: variant.spec || {},
            status: variant.status || "pending",
            renderedItemId: variant.renderedItemId ?? null,
            renderedPath: variant.renderedPath ?? null,
            width: variant.width ?? null,
            height: variant.height ?? null,
            sizeBytes: variant.sizeBytes ?? null,
            error: variant.error ?? null,
            // The server's own fields, never sent by the client.
            storedPath: keptVariant.storedPath ?? null,
            storedMimeType: keptVariant.storedMimeType ?? null,
            storedAt: keptVariant.storedAt ?? null,
          };
        });

      return {
        id,
        itemId: String(item.itemId || ""),
        fileName: String(item.fileName || kept.fileName || ""),
        type: String(item.type || kept.type || "other"),
        role: item.role === "cover" ? "cover" : "attachment",
        order: Number.isFinite(item.order) ? item.order : 0,
        sizeBytes: item.sizeBytes ?? kept.sizeBytes ?? null,
        width: item.width ?? kept.width ?? null,
        height: item.height ?? kept.height ?? null,
        durationMs: item.durationMs ?? kept.durationMs ?? null,
        localPath: item.localPath ?? null,
        altText: item.altText ?? null,
        variants,
        storedPath: kept.storedPath ?? null,
        storedMimeType: kept.storedMimeType ?? null,
      };
    });
};

/**
 * The targets on an incoming post.
 *
 * This is the function that keeps a stale client from undoing a publish. The
 * content side of a target — which account, which shape, which override, and
 * whether it is ticked — is the client's. `publish` is the server's record of
 * what happened and is carried over verbatim for a target that already exists.
 *
 * A target whose account is not one the caller owns is dropped rather than
 * refused: the usual cause is an account that was deleted while a composer was
 * open, and failing the save would leave the user unable to save at all.
 */
const mergeTargets = (incoming, existing, allowedAccountIds) => {
  if (!Array.isArray(incoming)) return existing;

  const byId = new Map(
    (existing || []).map((target) => [
      target.id,
      typeof target.toObject === "function" ? target.toObject() : target,
    ]),
  );

  const dropped = [];

  const targets = incoming
    .filter((target) => target && platforms.isPlatform(target.platform))
    .map((target) => {
      const id = String(target.id || newTargetId());
      const kept = byId.get(id);
      const accountId = String(target.accountId || kept?.accountId || "");

      if (accountId && !allowedAccountIds.has(accountId)) {
        dropped.push({ id, accountId });
        return null;
      }

      const override = target.override
        ? {
            caption: target.override.caption ?? null,
            hashtags: asStringArray(target.override.hashtags),
            mentions: asStringArray(target.override.mentions),
            link: target.override.link ?? null,
            callToAction: target.override.callToAction ?? null,
            mediaIds: asStringArray(target.override.mediaIds),
            coverMediaId: target.override.coverMediaId ?? null,
            firstComment: target.override.firstComment ?? null,
            format: POST_FORMATS.includes(target.override.format)
              ? target.override.format
              : null,
            title: target.override.title ?? null,
          }
        : null;

      return {
        id,
        platform: target.platform,
        accountId,
        accountLabel: target.accountLabel ?? kept?.accountLabel ?? null,
        format: POST_FORMATS.includes(target.format) ? target.format : "text",
        override,
        // The server's record, untouched by the client.
        publish: kept?.publish || {},
        enabled: target.enabled !== false,
      };
    })
    .filter(Boolean);

  return targets;
};

/**
 * The fields of a post a client may write, normalised.
 *
 * Written as an allow-list rather than a copy-and-delete, so a field added to
 * the schema later — a token, a lock, a queue timestamp — cannot become
 * client-writable by being forgotten here.
 */
const normalisePost = async ({ userId, body, existing }) => {
  const accounts = await SocialAccount.find({ userId }).select("_id").lean();
  const allowed = new Set(accounts.map((row) => String(row._id)));

  const next = {};

  if (body.name !== undefined) next.name = String(body.name || "").slice(0, 300);
  if (body.description !== undefined) next.description = body.description ?? null;
  if (body.caption !== undefined) next.caption = String(body.caption || "");
  if (body.hashtags !== undefined) next.hashtags = asStringArray(body.hashtags) || [];
  if (body.mentions !== undefined) next.mentions = asStringArray(body.mentions) || [];
  if (body.link !== undefined) next.link = body.link ?? null;
  if (body.callToAction !== undefined) next.callToAction = body.callToAction ?? null;
  if (body.category !== undefined) next.category = body.category ?? null;
  if (body.campaignId !== undefined) next.campaignId = body.campaignId ?? null;
  if (body.internalNotes !== undefined) next.internalNotes = body.internalNotes ?? null;
  if (body.coverMediaId !== undefined) next.coverMediaId = body.coverMediaId ?? null;
  if (body.firstComment !== undefined) next.firstComment = body.firstComment ?? null;
  if (body.timezone !== undefined) next.timezone = body.timezone ?? null;

  if (body.defaultFormat !== undefined) {
    next.defaultFormat = POST_FORMATS.includes(body.defaultFormat)
      ? body.defaultFormat
      : "text";
  }

  if (body.media !== undefined) {
    next.media = mergeMedia(body.media, existing?.media);
  }
  if (body.targets !== undefined) {
    next.targets = mergeTargets(body.targets, existing?.targets, allowed);
  }

  // `scheduledAt` is accepted so a draft can remember the time the user
  // picked, but it does not schedule anything: that is `POST /schedule`,
  // which is the only thing that puts a target in the queue.
  if (body.scheduledAt !== undefined) next.scheduledAt = asDate(body.scheduledAt);

  if (body.publishMethod !== undefined) {
    next.publishMethod = ["immediate", "scheduled", "approval"].includes(
      body.publishMethod,
    )
      ? body.publishMethod
      : "immediate";
  }

  // The status a user may choose. Anything else is the pipeline's conclusion
  // and is left as it stands.
  if (body.status !== undefined) {
    if (CLIENT_SETTABLE_STATUSES.includes(body.status)) {
      next.status = body.status;
    }
  }

  // Approval is set through its own endpoint, which records who decided it.
  // A status arriving on a save is ignored rather than refused: the client
  // sends the whole post, and it has no way to leave the field out.
  return next;
};

/** A campaign id the caller does not own is refused, not silently dropped. */
const assertCampaign = async (userId, campaignId) => {
  if (!campaignId) return;
  const exists = await SocialCampaign.countDocuments({
    userId,
    campaignId,
  });
  if (!exists) {
    throw new ApiError("That campaign was not found.", 400);
  }
};

// ─────────────────────────────── reading ───────────────────────────────────

/** The sort keys the client's `PostSort.wireName` can ask for. */
const SORT_KEYS = Object.freeze({
  updatedAt: "updatedAt",
  createdAt: "createdAt",
  scheduledAt: "scheduledAt",
  name: "name",
  status: "status",
});

/**
 * Turns the client's `PostFilter.toQuery()` into a Mongo filter.
 *
 * Repeated keys (`platform=a&platform=b`) rather than joined strings, because
 * that is what the client sends — `ListFormat.multi` on its Dio options.
 */
const buildPostFilter = (userId, query = {}) => {
  const filter = { userId };

  const list = (value) =>
    Array.isArray(value) ? value : value === undefined ? [] : [value];

  const statuses = list(query.status).filter((value) =>
    typeof value === "string" && value.length > 0,
  );
  if (statuses.length) filter.status = { $in: statuses };

  const wanted = list(query.platform).filter((value) =>
    platforms.isPlatform(value),
  );
  if (wanted.length) filter["targets.platform"] = { $in: wanted };

  const accountIds = list(query.accountId).filter(Boolean).map(String);
  if (accountIds.length) filter["targets.accountId"] = { $in: accountIds };

  const campaignIds = list(query.campaignId).filter(Boolean).map(String);
  if (campaignIds.length) filter.campaignId = { $in: campaignIds };

  if (query.category) filter.category = String(query.category);

  const needle = String(query.search || "").trim();
  if (needle) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { name: { $regex: escaped, $options: "i" } },
      { caption: { $regex: escaped, $options: "i" } },
      { description: { $regex: escaped, $options: "i" } },
      { hashtags: { $regex: escaped, $options: "i" } },
    ];
  }

  // The window is on the moment the post is *for*, which is its schedule when
  // it has one and otherwise when it was last touched — the same thing
  // `SocialPost.timelineAt` computes in the client. Expressed as a range over
  // either field so the calendar and the list agree about what a month holds.
  const from = asDate(query.from);
  const to = asDate(query.to);
  if (from || to) {
    const range = {};
    if (from) range.$gte = from;
    if (to) range.$lte = to;
    filter.$and = [
      ...(filter.$and || []),
      { $or: [{ scheduledAt: range }, { scheduledAt: null, updatedAt: range }] },
    ];
  }

  return filter;
};

const listPosts = async (userId, query = {}) => {
  const page = Math.max(0, Number.parseInt(query.page, 10) || 0);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 25));

  const filter = buildPostFilter(userId, query);

  const sortKey = SORT_KEYS[query.sortBy] || "updatedAt";
  const descending = String(query.descending ?? "true") !== "false";
  const sort = { [sortKey]: descending ? -1 : 1 };

  const [rows, total] = await Promise.all([
    SocialPost.find(filter)
      .sort(sort)
      .skip(page * limit)
      .limit(limit)
      .exec(),
    SocialPost.countDocuments(filter),
  ]);

  return {
    posts: rows.map((row) => row.toPublicJson()),
    total,
    page,
    limit,
    hasMore: page * limit + rows.length < total,
  };
};

const getPost = async (userId, postId) => {
  const post = await requirePost(userId, postId);
  return post.toPublicJson();
};

/**
 * The calendar's window.
 *
 * Returns whole posts rather than a projection. The client's calendar renders
 * from `SocialPost`, and a lighter shape would have to be a second parser to
 * keep in step with the first — which is a worse trade than the extra bytes.
 */
const calendar = async (userId, query = {}) => {
  const from = asDate(query.from);
  const to = asDate(query.to);
  if (!from || !to) {
    throw new ApiError("A calendar window needs both `from` and `to`.", 400);
  }

  const filter = buildPostFilter(userId, { ...query, from, to });
  const rows = await SocialPost.find(filter).sort({ scheduledAt: 1 }).limit(500);
  return rows.map((row) => row.toPublicJson());
};

// ─────────────────────────────── writing ───────────────────────────────────

const createPost = async (userId, body) => {
  const postId = String(body.id || newPostId());

  const clash = await SocialPost.countDocuments({ userId, postId });
  if (clash) {
    throw new ApiError("A post with that id already exists.", 409);
  }

  await assertCampaign(userId, body.campaignId);

  const fields = await normalisePost({ userId, body, existing: null });

  // An approval workflow turns a new post into one waiting for a decision,
  // rather than one that can be published straight away.
  const settings = await SocialSettings.findOne({ userId }).lean();
  if (settings?.requireApproval && fields.approval === undefined) {
    fields.approval = "pending";
    if (!fields.status || fields.status === "readyForPublishing") {
      fields.status = "pendingApproval";
    }
  }

  const post = await SocialPost.create({
    ...fields,
    postId,
    userId,
    createdByName: await createdByNameOf(userId),
  });

  const payload = post.toPublicJson();
  events.postCreated(userId, payload);
  return payload;
};

const updatePost = async (userId, postId, body) => {
  const post = await requirePost(userId, postId);

  if (body.campaignId !== undefined) {
    await assertCampaign(userId, body.campaignId);
  }

  const fields = await normalisePost({ userId, body, existing: post });
  Object.entries(fields).forEach(([key, value]) => {
    post[key] = value;
  });

  await post.save();

  const payload = post.toPublicJson();
  events.postUpdated(userId, payload);
  return payload;
};

/**
 * Deletes a post.
 *
 * Refused while a target is queued or publishing: a job whose post has been
 * deleted cannot say what it was publishing, and killing it mid-upload can
 * leave a half-created container on the network. Cancel first — which is a
 * single call the client already makes.
 */
const deletePost = async (userId, postId) => {
  const post = await requirePost(userId, postId);

  const busy = (post.targets || []).some((target) =>
    ["queued", "publishing"].includes(target.publish?.status),
  );
  if (busy) {
    throw new ApiError(
      "This post is publishing or waiting to publish. Cancel it first, then " +
        "delete it.",
      409,
    );
  }

  await post.deleteOne();
  await storage.discardPost({ userId, postId });

  events.postDeleted(userId, postId);
  return { id: postId };
};

/**
 * A copy, ready to be edited and published again.
 *
 * Everything about the previous run is dropped — new post id, new target ids,
 * no publish state, no schedule, back to draft — exactly as
 * `SocialPost.duplicate` does in the client. A duplicate that kept the
 * operation ids would be a *retry* of the original rather than a new post,
 * and would be answered with the original's result.
 */
const duplicatePost = async (userId, postId) => {
  const source = await requirePost(userId, postId);
  const raw = source.toObject();

  const copy = await SocialPost.create({
    postId: newPostId(),
    userId,
    name: `${raw.name || "Post"} (copy)`,
    description: raw.description,
    caption: raw.caption,
    hashtags: raw.hashtags,
    mentions: raw.mentions,
    link: raw.link,
    callToAction: raw.callToAction,
    category: raw.category,
    campaignId: raw.campaignId,
    media: (raw.media || []).map((item) => ({
      ...item,
      // The uploaded bytes belong to the original post's directory. Carried
      // over as a reference: the file is the same file, and the copy will
      // re-upload if the user changes anything.
      variants: (item.variants || []).map((variant) => ({ ...variant })),
    })),
    targets: (raw.targets || []).map((target) => ({
      id: newTargetId(),
      platform: target.platform,
      accountId: target.accountId,
      accountLabel: target.accountLabel,
      format: target.format,
      override: target.override,
      enabled: target.enabled,
      publish: {},
    })),
    defaultFormat: raw.defaultFormat,
    status: "draft",
    publishMethod: "immediate",
    timezone: raw.timezone,
    approval: "notRequired",
    internalNotes: raw.internalNotes,
    coverMediaId: raw.coverMediaId,
    firstComment: raw.firstComment,
    createdByName: await createdByNameOf(userId),
    duplicatedFrom: source.postId,
  });

  const payload = copy.toPublicJson();
  events.postCreated(userId, payload);
  return payload;
};

/**
 * Records an approval decision.
 *
 * Who decided is taken from the session and written on the row, which is the
 * point of having this as its own endpoint rather than a field on a save: an
 * approval a client could set is not an approval.
 */
const setApproval = async (userId, postId, { status, note }) => {
  const post = await requirePost(userId, postId);

  if (!["notRequired", "pending", "approved", "rejected"].includes(status)) {
    throw new ApiError("That is not an approval decision.", 400);
  }

  post.approval = status;
  post.approvalNote = note ?? null;
  post.approvedBy = status === "pending" ? null : userId;
  post.approvedByName =
    status === "pending" ? null : await createdByNameOf(userId);

  // The post's own status follows the decision, so the lists read correctly
  // without each of them having to know the approval rules.
  if (status === "pending") post.status = "pendingApproval";
  if (status === "approved" && post.status === "pendingApproval") {
    post.status = "readyForPublishing";
  }
  if (status === "rejected") post.status = "draft";

  await post.save();

  const payload = post.toPublicJson();
  events.postUpdated(userId, payload);
  return payload;
};

/**
 * Stores the bytes for one prepared variant.
 *
 * This is what makes "the crop the user approved is the one the network
 * receives" true. Two cases arrive here, and they are recorded differently:
 *
 *   * a variant the app rendered — the bytes *are* the final image, and
 *     nothing further is applied to them at publish time;
 *   * a variant the app could not render (`renderedOnPublish`, a trimmed
 *     video) — the original arrives together with its spec, which
 *     `socialMediaStorage` applies when it can.
 *
 * A platform with no variant needs no upload: the file is resolved from the
 * post's media reference instead.
 */
const storePostMedia = async (
  userId,
  postId,
  { mediaId, platform, spec, file },
) => {
  const post = await requirePost(userId, postId);

  const media = (post.media || []).find((item) => item.id === String(mediaId));
  if (!media) {
    throw new ApiError("That media is not attached to this post.", 404);
  }

  const stored = await storage.storeUpload({
    userId,
    postId,
    mediaId,
    platform,
    file,
  });

  if (!platform) {
    // The source itself, for every platform that has no variant of its own.
    media.storedPath = stored.storedPath;
    media.storedMimeType = stored.storedMimeType;
    if (!media.sizeBytes) media.sizeBytes = stored.sizeBytes;
  } else {
    if (!platforms.isPlatform(platform)) {
      throw new ApiError(`"${platform}" is not a supported network.`, 400);
    }

    let variant = (media.variants || []).find(
      (candidate) => candidate.platform === platform,
    );
    if (!variant) {
      media.variants.push({ platform, spec: spec || {}, status: "rendered" });
      variant = media.variants[media.variants.length - 1];
    }

    variant.storedPath = stored.storedPath;
    variant.storedMimeType = stored.storedMimeType;
    variant.storedAt = new Date();
    variant.sizeBytes = stored.sizeBytes;

    // A spec arriving with the upload means the client is asking the server to
    // apply it; without one, the bytes are already final.
    if (spec && Object.keys(spec).length) {
      variant.spec = spec;
      variant.status = "renderedOnPublish";
    } else if (variant.status === "pending") {
      variant.status = "rendered";
    }

    // The source is useful too: a platform with no variant can publish it.
    if (!media.storedPath && !spec) {
      media.storedPath = stored.storedPath;
      media.storedMimeType = stored.storedMimeType;
    }
  }

  await post.save();

  return {
    mediaId: media.id,
    platform: platform || null,
    uploaded: true,
    sizeBytes: stored.sizeBytes,
    fileName: stored.fileName,
  };
};

/** The targets of one post, for a client that wants them alone. */
const listTargets = async (userId, postId) => {
  const post = await requirePost(userId, postId);
  return post.toPublicJson().targets;
};

module.exports = {
  CLIENT_SETTABLE_STATUSES,
  newPostId,
  newTargetId,
  requirePost,
  buildPostFilter,
  mergeMedia,
  mergeTargets,
  normalisePost,
  listPosts,
  getPost,
  calendar,
  createPost,
  updatePost,
  deletePost,
  duplicatePost,
  setApproval,
  storePostMedia,
  listTargets,
};
