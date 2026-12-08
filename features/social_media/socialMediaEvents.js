const {
  EVENT_TYPES,
  getEventDispatcher,
} = require("../../core/events/eventDispatcher");

/**
 * The `social_media` socket channel.
 *
 * Publishing is a job, not a request/response: `POST /posts/:id/publish`
 * answers with per-target operations and the *outcomes* arrive here. That is
 * what lets the composer show three platforms succeeding while a fourth is
 * still in flight, without polling.
 *
 * The action vocabulary is fixed by the client. `SocialEventAction.fromName`
 * in `lib/features/social_media/websocket/social_media_event.dart` accepts
 * both `target.published` and `target_published`; the dotted spelling is what
 * this sends, because it matches how Gmail and Device Control name theirs.
 *
 * Two properties every caller relies on:
 *
 * **Never throws.** A feature must not fail a publish because a socket frame
 * could not be delivered — the database is the record, the event is a
 * courtesy. Every call is wrapped.
 *
 * **Never carries a token.** The payloads are built field by field from
 * values that are already safe to show. A publish error has been through
 * `socialNetworkPublisher`'s redaction before it reaches here.
 */

const ACTIONS = Object.freeze({
  postCreated: "post.created",
  postUpdated: "post.updated",
  postDeleted: "post.deleted",
  targetQueued: "target.queued",
  targetPublishing: "target.publishing",
  targetPublished: "target.published",
  targetFailed: "target.failed",
  targetCancelled: "target.cancelled",
  scheduleFired: "schedule.fired",
  accountUpdated: "account.updated",
  accountNeedsAttention: "account.needs_attention",
  campaignUpdated: "campaign.updated",
  analyticsUpdated: "analytics.updated",
});

/** Sends one frame to one user. Failure is logged, never propagated. */
const emit = (userId, action, payload = {}) => {
  if (!userId || !action) return null;
  try {
    return getEventDispatcher().sendToUser(
      String(userId),
      EVENT_TYPES.SOCIAL_MEDIA,
      payload,
      { action },
    );
  } catch (error) {
    console.error(
      `[social-media] could not publish ${action}: ${error.message}`,
    );
    return null;
  }
};

const postCreated = (userId, post) =>
  emit(userId, ACTIONS.postCreated, { postId: post.id, post });

const postUpdated = (userId, post) =>
  emit(userId, ACTIONS.postUpdated, { postId: post.id, post });

const postDeleted = (userId, postId) =>
  emit(userId, ACTIONS.postDeleted, { postId });

/**
 * A target moved.
 *
 * `target` carries the whole target so a screen can apply the change without
 * re-fetching the post, and `postId`/`targetId` sit at the top level because
 * that is where the client's parser reads them from.
 */
const targetChanged = (userId, action, { postId, target, platform }) =>
  emit(userId, action, {
    postId,
    targetId: target?.id || null,
    platform: platform || target?.platform || null,
    accountId: target?.accountId || null,
    externalPostId: target?.publish?.externalPostId || null,
    externalUrl: target?.publish?.externalUrl || null,
    error: target?.publish?.error || null,
    errorCode: target?.publish?.errorCode || null,
    isRetryable: Boolean(target?.publish?.isRetryable),
    status: target?.publish?.status || null,
    target,
  });

const scheduleFired = (userId, { postId, targetIds }) =>
  emit(userId, ACTIONS.scheduleFired, { postId, targetIds });

const accountUpdated = (userId, account) =>
  emit(userId, ACTIONS.accountUpdated, {
    accountId: account.id,
    platform: account.platform,
    account,
  });

/**
 * An account's grant stopped working.
 *
 * The one event worth surfacing unprompted: nothing the user does inside the
 * app will fix it, and a scheduled post against a dead grant fails silently
 * at 6am otherwise.
 */
const accountNeedsAttention = (userId, account) =>
  emit(userId, ACTIONS.accountNeedsAttention, {
    accountId: account.id,
    platform: account.platform,
    status: account.status,
    error: account.statusMessage || null,
    account,
  });

const campaignUpdated = (userId, campaign) =>
  emit(userId, ACTIONS.campaignUpdated, {
    campaignId: campaign.id,
    campaign,
  });

const analyticsUpdated = (userId, { postId, platform }) =>
  emit(userId, ACTIONS.analyticsUpdated, { postId, platform });

module.exports = {
  ACTIONS,
  emit,
  postCreated,
  postUpdated,
  postDeleted,
  targetChanged,
  scheduleFired,
  accountUpdated,
  accountNeedsAttention,
  campaignUpdated,
  analyticsUpdated,
};
