const mongoose = require("mongoose");

const { PLATFORMS } = require("./socialMediaPlatforms");

/**
 * A post: the content written once, plus what each platform does with it.
 *
 * The schema mirrors `SocialPost` in the Flutter client
 * (`lib/features/social_media/domain/models/social_post.dart`) field for
 * field, because the client sends `post.toJson()` and parses what comes back
 * with `SocialPost.fromJson`. Anything stored under a different name would
 * round-trip as a silently lost edit.
 *
 * Four decisions the shape depends on.
 *
 * **The id comes from the client.** `postId` is the `post_<uuid>` the composer
 * minted, possibly before the first save, and the client keeps its own id
 * after a create (`SocialMediaRepositoryImpl.savePost` writes the returned
 * post over the local one). A server-chosen id would make the two disagree
 * about which post is open. Mongo keeps its own `_id`; `postId` is the key
 * everything else means, and it is what goes out as `id`.
 *
 * **A target is the unit that succeeds or fails.** Publishing state lives on
 * each target, never on the post, which is what lets three platforms publish
 * while a fourth fails. The post's own `status` is a summary the client
 * derives from the targets (`SocialPost.status`), so the two can never
 * disagree.
 *
 * **The idempotency key lives on the target.** It is minted by the client once
 * per publish intent and reused by every retry of that intent. Stored here and
 * unique per account, it is the whole protection against a request repeated
 * after a dropped connection publishing a second copy — see
 * `socialPublishService.submit`.
 *
 * **Media is a reference, never a copy.** `itemId` is a Files Box item; the
 * bytes are resolved at publish time by `socialMediaStorage`. A prepared
 * variant the client rendered is uploaded separately and recorded on the
 * variant, so the file a network receives is the one the user approved.
 */

/** Post statuses, identical to `PostStatus` in the Flutter client. */
const POST_STATUSES = Object.freeze([
  "draft",
  "readyForPublishing",
  "pendingApproval",
  "scheduled",
  "publishing",
  "published",
  "partiallyPublished",
  "failed",
  "cancelled",
  "archived",
]);

/** Target statuses, identical to `TargetPublishStatus`. */
const TARGET_STATUSES = Object.freeze([
  "pending",
  "queued",
  "publishing",
  "published",
  "failed",
  "cancelled",
  "skipped",
]);

/** Approval states, identical to `ApprovalStatus`. */
const APPROVAL_STATUSES = Object.freeze([
  "notRequired",
  "pending",
  "approved",
  "rejected",
]);

/** Shapes, identical to `PostFormat`. */
const POST_FORMATS = Object.freeze([
  "text",
  "singleImage",
  "multiImage",
  "video",
  "reel",
  "story",
  "shortVideo",
  "link",
]);

/** How a post was handed over, identical to `PublishMethod`. */
const PUBLISH_METHODS = Object.freeze(["immediate", "scheduled", "approval"]);

/** Variant states, identical to `MediaVariantStatus`. */
const VARIANT_STATUSES = Object.freeze([
  "pending",
  "rendered",
  "renderedOnPublish",
  "failed",
]);

const iso = (value) => (value ? new Date(value).toISOString() : null);

// ──────────────────────────────── media ────────────────────────────────────

/**
 * One platform's prepared version of a piece of media.
 *
 * `spec` is the client's `MediaEditSpec` verbatim. Two cases reach the
 * server: a variant the app rendered itself, whose bytes are uploaded and
 * land in `storedPath`; and one marked `renderedOnPublish` — a trimmed or
 * re-encoded video the app has no encoder for — where the original is
 * uploaded with its spec and `socialMediaStorage` applies it here.
 */
const mediaVariantSchema = new mongoose.Schema(
  {
    platform: { type: String, enum: PLATFORMS, required: true },
    spec: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: { type: String, enum: VARIANT_STATUSES, default: "pending" },

    renderedItemId: { type: String, default: null },
    /** The client's own path for its rendered file. Display only here. */
    renderedPath: { type: String, default: null },

    width: { type: Number, default: null },
    height: { type: Number, default: null },
    sizeBytes: { type: Number, default: null },
    error: { type: String, default: null },

    /** Server-side: where the uploaded bytes for this variant are kept. */
    storedPath: { type: String, default: null },
    storedMimeType: { type: String, default: null },
    storedAt: { type: Date, default: null },
  },
  { _id: false },
);

const postMediaSchema = new mongoose.Schema(
  {
    /** Stable within the post, so overrides and ordering can name it. */
    id: { type: String, required: true, trim: true },
    /** The Files Box `ItemModel.id` this media is. */
    itemId: { type: String, default: "", trim: true },

    fileName: { type: String, default: "", trim: true },
    /** `FileBoxType` name. Left free text so a new type is not refused. */
    type: { type: String, default: "other", trim: true },
    role: { type: String, enum: ["attachment", "cover"], default: "attachment" },
    order: { type: Number, default: 0 },

    sizeBytes: { type: Number, default: null },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    durationMs: { type: Number, default: null },

    /** The client's path. Never read here: the server has its own copy. */
    localPath: { type: String, default: null },
    altText: { type: String, default: null },

    variants: { type: [mediaVariantSchema], default: [] },

    /** Server-side: the uploaded source, when the client sent one. */
    storedPath: { type: String, default: null },
    storedMimeType: { type: String, default: null },
  },
  { _id: false },
);

// ─────────────────────────────── targets ───────────────────────────────────

const publishAttemptSchema = new mongoose.Schema(
  {
    attempt: { type: Number, default: 1 },
    at: { type: Date, default: Date.now },
    status: { type: String, enum: TARGET_STATUSES, default: "failed" },
    error: { type: String, default: null },
    errorCode: { type: String, default: null },
    isRetryable: { type: Boolean, default: false },
    durationMs: { type: Number, default: null },
  },
  { _id: false },
);

const platformOverrideSchema = new mongoose.Schema(
  {
    caption: { type: String, default: null },
    hashtags: { type: [String], default: undefined },
    mentions: { type: [String], default: undefined },
    link: { type: String, default: null },
    callToAction: { type: String, default: null },
    mediaIds: { type: [String], default: undefined },
    coverMediaId: { type: String, default: null },
    firstComment: { type: String, default: null },
    format: { type: String, enum: POST_FORMATS, default: null },
    title: { type: String, default: null },
  },
  { _id: false },
);

/**
 * What happened when one target was published, and what the queue needs to
 * carry on.
 *
 * The client's half (`status` … `operationId`) is returned as-is. The rest is
 * the server's bookkeeping and is deliberately not sent: a lock holder or a
 * next-attempt time is not something a screen should act on, and a client
 * that could see the idempotency key could reuse somebody else's.
 */
const targetPublishSchema = new mongoose.Schema(
  {
    status: { type: String, enum: TARGET_STATUSES, default: "pending" },
    externalPostId: { type: String, default: null },
    externalUrl: { type: String, default: null },
    publishedAt: { type: Date, default: null },
    queuedAt: { type: Date, default: null },
    attempts: { type: [publishAttemptSchema], default: [] },
    error: { type: String, default: null },
    errorCode: { type: String, default: null },
    isRetryable: { type: Boolean, default: false },
    operationId: { type: String, default: null },

    // ── the queue's own fields ──
    /** Minted by the client per publish intent; reused by its retries. */
    idempotencyKey: { type: String, default: null },
    /** When this target may be published. Null means as soon as possible. */
    scheduledFor: { type: Date, default: null },
    /** Back-off for a retryable failure the worker will try again. */
    nextAttemptAt: { type: Date, default: null },
    /** Lease, so two workers never publish the same target. */
    lockedAt: { type: Date, default: null },
    lockedBy: { type: String, default: null },
    /** Automatic retries spent. Distinct from the user's own retries. */
    autoRetries: { type: Number, default: 0 },
  },
  { _id: false },
);

const postTargetSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    platform: { type: String, enum: PLATFORMS, required: true },
    /** The `SocialAccount._id` this target publishes through. */
    accountId: { type: String, default: "", trim: true },
    /** The account's name when the post was written, so history still reads. */
    accountLabel: { type: String, default: null },
    format: { type: String, enum: POST_FORMATS, default: "text" },
    override: { type: platformOverrideSchema, default: null },
    publish: { type: targetPublishSchema, default: () => ({}) },
    enabled: { type: Boolean, default: true },
  },
  { _id: false },
);

// ───────────────────────────────── post ────────────────────────────────────

const socialPostSchema = new mongoose.Schema(
  {
    /** The client's own id, and what goes out as `id`. */
    postId: { type: String, required: true, trim: true, index: true },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    name: { type: String, default: "", trim: true },
    description: { type: String, default: null },

    caption: { type: String, default: "" },
    hashtags: { type: [String], default: [] },
    mentions: { type: [String], default: [] },
    link: { type: String, default: null },
    callToAction: { type: String, default: null },

    category: { type: String, default: null, trim: true },
    campaignId: { type: String, default: null, trim: true, index: true },

    media: { type: [postMediaSchema], default: [] },
    targets: { type: [postTargetSchema], default: [] },

    defaultFormat: { type: String, enum: POST_FORMATS, default: "text" },

    /**
     * The status the server holds. The client derives the post's effective
     * status from its targets and prefers that, so this is the fallback for a
     * post with no active target — a draft, a cancelled post, an archived one.
     */
    status: {
      type: String,
      enum: POST_STATUSES,
      default: "draft",
      index: true,
    },

    publishMethod: {
      type: String,
      enum: PUBLISH_METHODS,
      default: "immediate",
    },

    /** Always UTC. `timezone` is the user's own zone, kept beside it. */
    scheduledAt: { type: Date, default: null, index: true },
    timezone: { type: String, default: null },

    approval: {
      type: String,
      enum: APPROVAL_STATUSES,
      default: "notRequired",
    },
    approvalNote: { type: String, default: null },
    approvedByName: { type: String, default: null },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    internalNotes: { type: String, default: null },

    coverMediaId: { type: String, default: null },
    firstComment: { type: String, default: null },

    createdByName: { type: String, default: "", trim: true },

    /** Set when a duplicate was made, so provenance stays answerable. */
    duplicatedFrom: { type: String, default: null },
  },
  { timestamps: true },
);

/** One post per (user, client id). Two rows claiming one id is unanswerable. */
socialPostSchema.index({ userId: 1, postId: 1 }, { unique: true });

/** The posts list sorts by these; the calendar queries the window. */
socialPostSchema.index({ userId: 1, updatedAt: -1 });
socialPostSchema.index({ userId: 1, scheduledAt: 1 });

/**
 * A target's idempotency key, unique across the deployment.
 *
 * Sparse, because most targets have none: a key only exists once a publish
 * has been submitted for that target. The unique constraint is a second line
 * of defence behind the lookup in `socialPublishService.submit` — if two
 * requests race, one of them loses here rather than both publishing.
 */
socialPostSchema.index(
  { "targets.publish.idempotencyKey": 1 },
  {
    unique: true,
    partialFilterExpression: {
      "targets.publish.idempotencyKey": { $type: "string" },
    },
  },
);

/** The scheduler's sweep: targets whose time has come. */
socialPostSchema.index({ "targets.publish.status": 1, "targets.publish.scheduledFor": 1 });
socialPostSchema.index({ "targets.publish.status": 1, "targets.publish.nextAttemptAt": 1 });

const variantToPublicJson = (variant) => ({
  platform: variant.platform,
  spec: variant.spec || {},
  status: variant.status,
  ...(variant.renderedItemId ? { renderedItemId: variant.renderedItemId } : {}),
  ...(variant.renderedPath ? { renderedPath: variant.renderedPath } : {}),
  ...(variant.width != null ? { width: variant.width } : {}),
  ...(variant.height != null ? { height: variant.height } : {}),
  ...(variant.sizeBytes != null ? { sizeBytes: variant.sizeBytes } : {}),
  ...(variant.error ? { error: variant.error } : {}),
  /** Tells the composer the bytes for this variant are already here. */
  uploaded: Boolean(variant.storedPath),
});

const mediaToPublicJson = (media) => ({
  id: media.id,
  itemId: media.itemId || "",
  fileName: media.fileName || "",
  type: media.type || "other",
  role: media.role || "attachment",
  order: media.order || 0,
  ...(media.sizeBytes != null ? { sizeBytes: media.sizeBytes } : {}),
  ...(media.width != null ? { width: media.width } : {}),
  ...(media.height != null ? { height: media.height } : {}),
  ...(media.durationMs != null ? { durationMs: media.durationMs } : {}),
  ...(media.localPath ? { localPath: media.localPath } : {}),
  ...(media.altText ? { altText: media.altText } : {}),
  variants: (media.variants || []).map(variantToPublicJson),
  /**
   * Tells the composer the source bytes are already here.
   *
   * The counterpart of the per-variant flag above, and needed for the same
   * reason: a platform with no variant of its own publishes the source, so
   * the client has to know whether this server can produce it. It cannot be
   * inferred from `itemId` — an item may be registered with no copy on this
   * machine — and a post published without it fails at the point of no
   * return, with the caption composed and nothing to attach to it.
   */
  uploaded: Boolean(media.storedPath),
});

const targetToPublicJson = (target) => {
  const publish = target.publish || {};
  return {
    id: target.id,
    platform: target.platform,
    accountId: target.accountId || "",
    ...(target.accountLabel ? { accountLabel: target.accountLabel } : {}),
    format: target.format || "text",
    ...(target.override
      ? {
          override: Object.fromEntries(
            Object.entries(
              typeof target.override.toObject === "function"
                ? target.override.toObject()
                : target.override,
            ).filter(([, value]) => value !== null && value !== undefined),
          ),
        }
      : {}),
    publish: {
      status: publish.status || "pending",
      ...(publish.externalPostId
        ? { externalPostId: publish.externalPostId }
        : {}),
      ...(publish.externalUrl ? { externalUrl: publish.externalUrl } : {}),
      ...(publish.publishedAt
        ? { publishedAt: iso(publish.publishedAt) }
        : {}),
      ...(publish.queuedAt ? { queuedAt: iso(publish.queuedAt) } : {}),
      attempts: (publish.attempts || []).map((attempt) => ({
        attempt: attempt.attempt,
        at: iso(attempt.at),
        status: attempt.status,
        ...(attempt.error ? { error: attempt.error } : {}),
        ...(attempt.errorCode ? { errorCode: attempt.errorCode } : {}),
        isRetryable: Boolean(attempt.isRetryable),
      })),
      ...(publish.error ? { error: publish.error } : {}),
      ...(publish.errorCode ? { errorCode: publish.errorCode } : {}),
      isRetryable: Boolean(publish.isRetryable),
      ...(publish.operationId ? { operationId: publish.operationId } : {}),
      ...(publish.scheduledFor
        ? { scheduledAt: iso(publish.scheduledFor) }
        : {}),
    },
    enabled: target.enabled !== false,
  };
};

/**
 * The post as the client reads it.
 *
 * `id` is `postId`, not `_id`: the client's own id is what every open screen
 * and every cached idempotency key already references.
 */
socialPostSchema.methods.toPublicJson = function toPublicJson() {
  return {
    id: this.postId,
    name: this.name || "",
    ...(this.description ? { description: this.description } : {}),
    caption: this.caption || "",
    hashtags: this.hashtags || [],
    mentions: this.mentions || [],
    ...(this.link ? { link: this.link } : {}),
    ...(this.callToAction ? { callToAction: this.callToAction } : {}),
    ...(this.category ? { category: this.category } : {}),
    ...(this.campaignId ? { campaignId: this.campaignId } : {}),
    media: (this.media || []).map(mediaToPublicJson),
    targets: (this.targets || []).map(targetToPublicJson),
    defaultFormat: this.defaultFormat || "text",
    status: this.status,
    publishMethod: this.publishMethod,
    ...(this.scheduledAt ? { scheduledAt: iso(this.scheduledAt) } : {}),
    ...(this.timezone ? { timezone: this.timezone } : {}),
    approval: this.approval,
    ...(this.approvalNote ? { approvalNote: this.approvalNote } : {}),
    ...(this.approvedByName ? { approvedByName: this.approvedByName } : {}),
    ...(this.internalNotes ? { internalNotes: this.internalNotes } : {}),
    createdAt: iso(this.createdAt),
    updatedAt: iso(this.updatedAt),
    ...(this.createdByName ? { createdByName: this.createdByName } : {}),
    ...(this.coverMediaId ? { coverMediaId: this.coverMediaId } : {}),
    ...(this.firstComment ? { firstComment: this.firstComment } : {}),
  };
};

const SocialPost =
  mongoose.models.SocialPost ||
  mongoose.model("SocialPost", socialPostSchema);

module.exports = {
  SocialPost,
  POST_STATUSES,
  TARGET_STATUSES,
  APPROVAL_STATUSES,
  POST_FORMATS,
  PUBLISH_METHODS,
  VARIANT_STATUSES,
  targetToPublicJson,
  mediaToPublicJson,
};
