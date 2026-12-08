const crypto = require("crypto");
const os = require("os");

const ApiError = require("../../utils/apiError");

const browserComposer = require("./socialBrowserComposer");
const browserPublisher = require("./socialBrowserPublisher");
const events = require("./socialMediaEvents");
const platforms = require("./socialMediaPlatforms");
const postContent = require("./socialPostContent");
const publisher = require("./socialNetworkPublisher");
const tokens = require("./socialTokenService");
const { SocialAccount } = require("./socialAccountModel");
const { SocialCampaign } = require("./socialCampaignModel");
const { SocialPost } = require("./socialPostModel");
const { SocialPublishLog } = require("./socialPublishLogModel");

/**
 * The publishing pipeline.
 *
 * Publishing is a job, not a request. `submit` accepts targets, answers
 * immediately with one operation per target, and the work happens afterwards —
 * which is the only shape that lets three platforms succeed while a fourth
 * fails, and the only shape in which a scheduled post can go out with no
 * client running.
 *
 * ## Idempotency, which is the whole reason this file is careful
 *
 * The client mints one key per target per *publish intent* and persists it, so
 * every retry of that intent carries the same key. That makes three cases
 * distinguishable, and they must be:
 *
 *   * **a repeat of a request that succeeded** — the response was lost, the
 *     post is live. Answered with the original operation. Publishing again
 *     would put a second copy on somebody's feed, which no network lets you
 *     undo and no user forgives.
 *   * **a repeat of a request still in flight** — answered with the operation
 *     as it stands, so two taps on Publish are one publish.
 *   * **a retry after a failure** — the same key, deliberately, because the
 *     intent is the same. Re-queued under the *same operation id*, so the
 *     history reads as attempt two of one operation rather than as a second
 *     post.
 *
 * ## Leases, because a worker can die
 *
 * A target is claimed with an atomic update that sets `lockedAt`. Two workers
 * — two instances, or a scheduler tick overlapping a direct publish — cannot
 * claim the same target, and a worker that dies mid-publish leaves a lock that
 * expires rather than a target stuck forever.
 *
 * ## What is never retried automatically
 *
 * A caption the network refused does not become acceptable on a second try.
 * Only `isRetryable` failures — rate limits, 5xx, transport errors — are
 * retried, and only a bounded number of times. Everything else waits for the
 * user, who may have to change something.
 */

/** Who holds a lease. Useful in a log when two instances are running. */
const WORKER_ID = `${os.hostname()}:${process.pid}`;

/** A lease older than this is assumed to belong to a dead worker. */
const LEASE_TTL_MS = Number(process.env.SOCIAL_LEASE_TTL_MS || 15 * 60 * 1000);

/** Automatic retries for a retryable failure, beyond the first attempt. */
const MAX_AUTO_RETRIES = Number(process.env.SOCIAL_MAX_AUTO_RETRIES || 3);

/** Back-off between automatic retries: 1, 5, 15 minutes. */
const RETRY_DELAYS_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

const newOperationId = () => `op_${crypto.randomUUID()}`;

const asDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const targetOf = (post, targetId) =>
  (post.targets || []).find((target) => target.id === String(targetId));

/** A submission, in the shape `PublishSubmission.fromJson` expects. */
const submission = ({ targetId, accepted, operationId, status, error }) => ({
  targetId,
  accepted,
  ...(operationId ? { operationId } : {}),
  status: status || (accepted ? "queued" : "pending"),
  ...(error ? { error } : {}),
});

// ─────────────────────────────── submitting ────────────────────────────────

/**
 * Whether this target can be published at all right now.
 *
 * Checked before anything is queued, so an account that stopped being
 * publishable between validating in the composer and pressing Publish is
 * reported as `skipped` with a reason — which is exactly the state
 * `PublishSubmission.accepted === false` exists for.
 */
/**
 * Why a browser-session account on this network cannot publish yet.
 *
 * Re-exported from the browser composer's catalogue rather than written here:
 * three places need this sentence — the gate below, `runOne`, and the browser
 * publisher's own guard — and three copies would eventually disagree.
 */
const browserPublishingUnavailable = browserComposer.notBuiltYet;

const eligibilityOf = async (post, target) => {
  if (!target.enabled) {
    return { ok: false, reason: "This target is switched off." };
  }

  if (!platforms.isPlatform(target.platform)) {
    return { ok: false, reason: `"${target.platform}" is not supported.` };
  }

  /*
   * The account comes first, because what this server needs configured
   * depends on how the account was connected.
   *
   * An OAuth account needs the network's app credentials. An account
   * connected by signing in to a browser needs none of them — it has a
   * session, not a grant — so checking `isConfigured` before knowing which
   * kind this is answered "Facebook is not set up on this server" to a user
   * who had just signed in to Facebook successfully. That message sent them
   * to an operator with nothing to do, and hid the real reason.
   */
  const account = await SocialAccount.findOne({
    _id: target.accountId,
    userId: post.userId,
  });
  if (!account) {
    return {
      ok: false,
      reason: "The account this target publishes through no longer exists.",
    };
  }

  const isBrowserAccount = account.authMethod === "browserSession";

  if (isBrowserAccount && !browserPublisher.canPublish(target.platform)) {
    return {
      ok: false,
      reason: browserPublishingUnavailable(target.platform),
    };
  }

  if (!isBrowserAccount && !platforms.isConfigured(target.platform)) {
    const definition = platforms.definitionOf(target.platform);
    return {
      ok: false,
      reason:
        `${definition.label} is not set up on this server, so nothing can ` +
        "be published to it.",
    };
  }

  if (!account.isPublishable()) {
    return {
      ok: false,
      reason:
        account.statusMessage ||
        `The ${account.platform} account "${account.displayName}" cannot ` +
          "publish at the moment.",
    };
  }

  const problems = postContent.problemsFor(post, target);
  if (problems.length) return { ok: false, reason: problems.join(" ") };

  /*
   * A website can publish less than its own API can.
   *
   * Checked at the gate and not only in the flow, because this is the one
   * refusal a user can do something about before publishing: a Reel that
   * Facebook only makes in its phone app is better refused in the composer,
   * where the format can still be changed, than reported as a failed target
   * ten seconds after they pressed Publish.
   */
  if (isBrowserAccount) {
    const refusal = browserComposer.refusalFor(
      target.platform,
      postContent.resolve(post, target),
    );
    if (refusal) return { ok: false, reason: refusal };
  }

  return { ok: true, account };
};

/** Puts one target in the queue. */
const enqueue = (target, { operationId, idempotencyKey, scheduledFor }) => {
  target.publish.status = "queued";
  target.publish.queuedAt = new Date();
  target.publish.operationId = operationId;
  target.publish.idempotencyKey = idempotencyKey || target.publish.idempotencyKey;
  target.publish.scheduledFor = scheduledFor || null;
  target.publish.nextAttemptAt = scheduledFor || new Date();
  target.publish.error = null;
  target.publish.errorCode = null;
  target.publish.isRetryable = false;
  target.publish.lockedAt = null;
  target.publish.lockedBy = null;
  target.publish.autoRetries = 0;
  return target;
};

/**
 * Hands targets to the pipeline, now or at a time.
 *
 * `schedule` only changes *when*: a scheduled target is queued with a
 * `scheduledFor` and picked up by the worker when its time comes. There is
 * deliberately no second code path for scheduled publishing — a scheduled post
 * and an immediate one go out through the same function, which is what makes
 * "it worked when I pressed Publish but not at 6am" impossible.
 */
const submit = async (
  userId,
  postId,
  { targetIds, idempotencyKeys = {}, scheduledAt, timezone, schedule = false },
) => {
  const post = await SocialPost.findOne({ userId, postId });
  if (!post) throw new ApiError("That post was not found.", 404);

  const requested = Array.isArray(targetIds) ? targetIds.map(String) : [];
  if (requested.length === 0) {
    throw new ApiError("No targets were given to publish.", 400);
  }

  const when = asDate(scheduledAt);
  if (schedule && !when) {
    throw new ApiError("A scheduled post needs a time.", 400);
  }
  if (schedule && when.getTime() < Date.now() - 60 * 1000) {
    throw new ApiError(
      "That time is in the past. Choose a time in the future, or publish now.",
      400,
    );
  }

  if (post.approval === "pending") {
    throw new ApiError(
      "This post is waiting for approval and cannot be published yet.",
      409,
    );
  }
  if (post.approval === "rejected") {
    throw new ApiError(
      "This post was rejected. Edit it and send it for approval again.",
      409,
    );
  }

  const results = [];
  const toRun = [];

  for (const targetId of requested) {
    const target = targetOf(post, targetId);
    if (!target) {
      results.push(
        submission({
          targetId,
          accepted: false,
          error: "That target is not on this post.",
        }),
      );
      continue;
    }

    const key = idempotencyKeys?.[targetId] || null;
    const publish = target.publish || {};

    // ── the three idempotent cases ──
    if (key && publish.idempotencyKey === key) {
      if (publish.status === "published") {
        // Already live. The original result, not a second post.
        results.push(
          submission({
            targetId,
            accepted: true,
            operationId: publish.operationId,
            status: "published",
          }),
        );
        continue;
      }
      if (publish.status === "queued" || publish.status === "publishing") {
        results.push(
          submission({
            targetId,
            accepted: true,
            operationId: publish.operationId,
            status: publish.status,
          }),
        );
        continue;
      }
      // Failed, cancelled or never started: the same intent, tried again
      // under the same operation.
    } else if (key) {
      // eslint-disable-next-line no-await-in-loop
      const clash = await SocialPost.countDocuments({
        "targets.publish.idempotencyKey": key,
        postId: { $ne: postId },
      });
      if (clash) {
        results.push(
          submission({
            targetId,
            accepted: false,
            error:
              "That publish key has already been used for another post. " +
              "Reload the post and try again.",
          }),
        );
        continue;
      }
    }

    // eslint-disable-next-line no-await-in-loop
    const eligibility = await eligibilityOf(post, target);
    if (!eligibility.ok) {
      target.publish.status = "skipped";
      target.publish.error = eligibility.reason;
      target.publish.isRetryable = false;
      results.push(
        submission({
          targetId,
          accepted: false,
          status: "skipped",
          error: eligibility.reason,
        }),
      );
      continue;
    }

    const operationId = publish.operationId || newOperationId();
    enqueue(target, {
      operationId,
      idempotencyKey: key,
      scheduledFor: schedule ? when : null,
    });

    // The account's name as it is now, so the history still reads after a
    // rename or a disconnection.
    target.accountLabel =
      eligibility.account.handle
        ? `${eligibility.account.displayName} (@${eligibility.account.handle})`
        : eligibility.account.displayName;

    results.push(
      submission({
        targetId,
        accepted: true,
        operationId,
        status: "queued",
      }),
    );
    if (!schedule) toRun.push(target.id);
  }

  const queued = (post.targets || []).filter((target) =>
    ["queued", "publishing"].includes(target.publish?.status),
  );

  if (schedule) {
    post.scheduledAt = when;
    post.timezone = timezone || post.timezone;
    post.publishMethod = "scheduled";
    if (queued.length) post.status = "scheduled";
  } else {
    post.publishMethod = "immediate";
    if (timezone) post.timezone = timezone;
    if (queued.length) post.status = "publishing";
  }

  await post.save();

  // The frames the client renders from, one per target, before any work runs.
  const published = post.toPublicJson();
  results
    .filter((result) => result.accepted && result.status === "queued")
    .forEach((result) => {
      const target = published.targets.find(
        (candidate) => candidate.id === result.targetId,
      );
      events.targetChanged(userId, events.ACTIONS.targetQueued, {
        postId,
        target,
      });
    });
  events.postUpdated(userId, published);

  // Immediate targets start now, in the background: the HTTP response is the
  // acknowledgement, not the outcome. A failure here cannot fail the request —
  // it is recorded on the target and arrives over the socket.
  if (toRun.length) {
    setImmediate(() => {
      runTargets({ userId, postId, targetIds: toRun }).catch((error) => {
        console.error(
          `[social-media] publishing ${postId} failed unexpectedly: ${error.message}`,
        );
      });
    });
  }

  return { targets: results };
};

/**
 * Cancels a post, or some of its targets.
 *
 * A published target is left alone: nothing here can unpublish, and pretending
 * otherwise would be worse than saying so. A target in flight is marked
 * cancelled and the worker, which re-reads the target before it writes a
 * result, stops.
 */
const cancel = async (userId, postId, targetIds = []) => {
  const post = await SocialPost.findOne({ userId, postId });
  if (!post) throw new ApiError("That post was not found.", 404);

  const wanted = Array.isArray(targetIds) ? targetIds.map(String) : [];
  const scope = wanted.length
    ? (post.targets || []).filter((target) => wanted.includes(target.id))
    : post.targets || [];

  let changed = 0;
  scope.forEach((target) => {
    const status = target.publish?.status;
    if (["published", "cancelled"].includes(status)) return;

    target.publish.status = "cancelled";
    target.publish.scheduledFor = null;
    target.publish.nextAttemptAt = null;
    target.publish.lockedAt = null;
    target.publish.lockedBy = null;
    target.publish.isRetryable = false;
    changed += 1;
  });

  const anyLive = (post.targets || []).some(
    (target) => target.publish?.status === "published",
  );
  const anyActive = (post.targets || []).some((target) =>
    ["queued", "publishing"].includes(target.publish?.status),
  );

  if (!anyActive) {
    post.status = anyLive ? "partiallyPublished" : "cancelled";
    if (!wanted.length && !anyLive) post.scheduledAt = null;
  }

  await post.save();

  const payload = post.toPublicJson();
  if (changed) {
    payload.targets
      .filter((target) => target.publish.status === "cancelled")
      .forEach((target) =>
        events.targetChanged(userId, events.ACTIONS.targetCancelled, {
          postId,
          target,
        }),
      );
  }
  events.postUpdated(userId, payload);
  return payload;
};

/** A user-initiated retry. The same intent, so the same keys. */
const retry = async (userId, postId, { targetIds, idempotencyKeys }) => {
  const post = await SocialPost.findOne({ userId, postId });
  if (!post) throw new ApiError("That post was not found.", 404);

  const wanted = Array.isArray(targetIds) ? targetIds.map(String) : [];
  if (!wanted.length) {
    throw new ApiError("No targets were given to retry.", 400);
  }

  // Reset the automatic back-off: the user has asked for this one now.
  wanted.forEach((targetId) => {
    const target = targetOf(post, targetId);
    if (target && target.publish) target.publish.autoRetries = 0;
  });
  await post.save();

  return submit(userId, postId, {
    targetIds: wanted,
    idempotencyKeys,
    schedule: false,
  });
};

// ──────────────────────────────── the worker ───────────────────────────────

/**
 * Claims one target, atomically.
 *
 * `arrayFilters` with the lock conditions in the filter is what makes this
 * safe: the update matches only a target that is still queued and either
 * unlocked or whose lease has expired, so two workers racing produce one
 * winner and one no-op rather than two publishes.
 */
const claimTarget = async ({ postId, targetId, userId }) => {
  const staleBefore = new Date(Date.now() - LEASE_TTL_MS);

  const updated = await SocialPost.findOneAndUpdate(
    {
      postId,
      ...(userId ? { userId } : {}),
      targets: {
        $elemMatch: {
          id: targetId,
          "publish.status": "queued",
          $or: [
            { "publish.lockedAt": null },
            { "publish.lockedAt": { $lt: staleBefore } },
          ],
        },
      },
    },
    {
      $set: {
        "targets.$[target].publish.status": "publishing",
        "targets.$[target].publish.lockedAt": new Date(),
        "targets.$[target].publish.lockedBy": WORKER_ID,
      },
    },
    {
      new: true,
      arrayFilters: [{ "target.id": targetId }],
    },
  );

  return updated;
};

/** The names history keeps, looked up once per attempt. */
const campaignNameOf = async (userId, campaignId) => {
  if (!campaignId) return null;
  const campaign = await SocialCampaign.findOne({ userId, campaignId })
    .select("name")
    .lean();
  return campaign?.name || null;
};

const recordAttempt = async ({
  post,
  target,
  status,
  error,
  errorCode,
  isRetryable,
  externalPostId,
  externalUrl,
  durationMs,
  notes,
}) => {
  const attemptNumber = (target.publish.attempts?.length || 0) + 1;

  target.publish.attempts.push({
    attempt: attemptNumber,
    at: new Date(),
    status,
    error: error || null,
    errorCode: errorCode || null,
    isRetryable: Boolean(isRetryable),
    durationMs: durationMs || null,
  });

  const content = postContent.resolve(post, target);

  await SocialPublishLog.create({
    userId: post.userId,
    postId: post.postId,
    postName: post.name,
    targetId: target.id,
    platform: target.platform,
    accountId: target.accountId,
    accountLabel: target.accountLabel,
    campaignId: post.campaignId || null,
    campaignName: await campaignNameOf(post.userId, post.campaignId),
    status,
    at: new Date(),
    externalPostId: externalPostId || null,
    externalUrl: externalUrl || null,
    // Notes are not failures, but they belong in the history: a user whose
    // video trim could not be applied finds out here.
    error:
      error ||
      (notes && notes.length ? notes.join(" ") : null) ||
      null,
    errorCode: errorCode || null,
    attempt: attemptNumber,
    isRetryable: Boolean(isRetryable),
    operationId: target.publish.operationId,
    mediaCount: content.media.length,
    mediaItemIds: content.media.map((item) => item.itemId).filter(Boolean),
    durationMs: durationMs || null,
    triggeredByName: post.createdByName || null,
  });

  return attemptNumber;
};

/** The post's own status, from what its targets now say. */
const recomputePostStatus = (post) => {
  const active = (post.targets || []).filter((target) => target.enabled !== false);
  if (active.length === 0) return;

  const statuses = active.map((target) => target.publish?.status || "pending");
  const published = statuses.filter((status) => status === "published").length;
  const failed = statuses.filter((status) => status === "failed").length;
  const busy = statuses.filter((status) =>
    ["queued", "publishing"].includes(status),
  ).length;

  if (busy > 0) {
    post.status = post.scheduledAt && post.scheduledAt > new Date()
      ? "scheduled"
      : "publishing";
    return;
  }
  if (published === statuses.length) {
    post.status = "published";
    return;
  }
  if (failed === statuses.length) {
    post.status = "failed";
    return;
  }
  if (published > 0) {
    post.status = "partiallyPublished";
  }
};

/**
 * Publishes one claimed target and writes the result.
 *
 * The target is re-read from the row before anything is written, because a
 * cancellation may have arrived while the upload was in flight: writing
 * `published` over a `cancelled` target would be a post the user asked not to
 * send appearing anyway.
 */
const runOne = async ({ userId, postId, targetId }) => {
  const claimed = await claimTarget({ postId, targetId, userId });
  if (!claimed) return { skipped: true };

  const target = targetOf(claimed, targetId);
  events.targetChanged(userId, events.ACTIONS.targetPublishing, {
    postId,
    target: claimed.toPublicJson().targets.find((row) => row.id === targetId),
  });

  const account = await SocialAccount.findOne({
    _id: target.accountId,
    userId: claimed.userId,
  }).select(
    "+accessToken +refreshToken +assets.token " +
      "+browserSession.cookies +browserSession.storage",
  );

  const started = Date.now();

  let outcome = null;
  let failure = null;

  if (!account) {
    failure = {
      message: "The account this target publishes through no longer exists.",
      code: "account_missing",
      isRetryable: false,
    };
  } else if (account.authMethod === "browserSession") {
    /*
     * No token, so no API call: this account publishes by driving the page
     * it is signed in to.
     *
     * Kept as its own branch rather than hidden behind the publisher's
     * dispatch, because the two have nothing in common below the surface —
     * one opens a token from the vault, the other opens a browser — and the
     * failure a user sees should come from the mechanism that was actually
     * used. Networks whose flow is not written yet fail here with the same
     * sentence the gate gives, and are not retried: no amount of retrying
     * will build the feature.
     */
    try {
      outcome = await browserPublisher.publish({
        account,
        post: claimed,
        target,
        userId: claimed.userId,
      });
    } catch (error) {
      failure = {
        message: error.message || "Publishing failed.",
        code: error.code || error.errorCode || "browser_publish_failed",
        isRetryable: Boolean(error.isRetryable),
        needsConsent: Boolean(error.needsConsent),
      };
    }
  } else {
    try {
      const token = await tokens.assetTokenFor(account);
      outcome = await publisher.publish({
        account,
        token,
        post: claimed,
        target,
        userId: claimed.userId,
      });
    } catch (error) {
      failure = {
        message: error.message || "Publishing failed.",
        code: error.code || error.errorCode || "publish_failed",
        isRetryable: Boolean(error.isRetryable),
        needsConsent: Boolean(error.needsConsent),
        needsWiderAccess: Boolean(error.needsWiderAccess),
        isKeyFailure: Boolean(error.isKeyFailure),
      };
    }
  }

  const durationMs = Date.now() - started;

  // Re-read: the row may have moved under us.
  const post = await SocialPost.findOne({ userId: claimed.userId, postId });
  if (!post) return { skipped: true };

  const fresh = targetOf(post, targetId);
  if (!fresh) return { skipped: true };

  if (fresh.publish.status === "cancelled") {
    // Cancelled mid-flight. The attempt is recorded so the history says what
    // happened, and nothing claims the target succeeded.
    await recordAttempt({
      post,
      target: fresh,
      status: "cancelled",
      error:
        outcome
          ? "The post was published on the network but cancelled here first; " +
            "check the account."
          : failure?.message || null,
      errorCode: failure?.code,
      isRetryable: false,
      externalPostId: outcome?.externalPostId,
      externalUrl: outcome?.externalUrl,
      durationMs,
    });
    fresh.publish.lockedAt = null;
    fresh.publish.lockedBy = null;
    await post.save();
    return { cancelled: true };
  }

  if (outcome) {
    fresh.publish.status = "published";
    fresh.publish.externalPostId = outcome.externalPostId;
    fresh.publish.externalUrl = outcome.externalUrl;
    fresh.publish.publishedAt = new Date();
    fresh.publish.error = null;
    fresh.publish.errorCode = null;
    fresh.publish.isRetryable = false;
    fresh.publish.nextAttemptAt = null;
    fresh.publish.scheduledFor = null;
    fresh.publish.lockedAt = null;
    fresh.publish.lockedBy = null;

    await recordAttempt({
      post,
      target: fresh,
      status: "published",
      externalPostId: outcome.externalPostId,
      externalUrl: outcome.externalUrl,
      durationMs,
      notes: outcome.notes,
    });

    recomputePostStatus(post);
    await post.save();

    const payload = post.toPublicJson();
    events.targetChanged(userId, events.ACTIONS.targetPublished, {
      postId,
      target: payload.targets.find((row) => row.id === targetId),
    });
    events.postUpdated(userId, payload);

    return { published: true, notes: outcome.notes };
  }

  // ── a failure ──
  const autoRetries = fresh.publish.autoRetries || 0;
  const willRetry = failure.isRetryable && autoRetries < MAX_AUTO_RETRIES;

  fresh.publish.error = failure.message;
  fresh.publish.errorCode = failure.code;
  fresh.publish.isRetryable = Boolean(failure.isRetryable);
  fresh.publish.lockedAt = null;
  fresh.publish.lockedBy = null;

  if (willRetry) {
    // Back in the queue, with a delay. Still "queued" from the client's point
    // of view, because that is what it is: work waiting to happen.
    fresh.publish.status = "queued";
    fresh.publish.autoRetries = autoRetries + 1;
    fresh.publish.nextAttemptAt = new Date(
      Date.now() + (RETRY_DELAYS_MS[autoRetries] || 15 * 60 * 1000),
    );
    fresh.publish.scheduledFor = fresh.publish.nextAttemptAt;
  } else {
    fresh.publish.status = "failed";
    fresh.publish.nextAttemptAt = null;
    fresh.publish.scheduledFor = null;
  }

  await recordAttempt({
    post,
    target: fresh,
    status: willRetry ? "queued" : "failed",
    error: failure.message,
    errorCode: failure.code,
    isRetryable: Boolean(failure.isRetryable),
    durationMs,
  });

  recomputePostStatus(post);
  await post.save();

  // A dead grant is the account's problem, not this post's: marked once, so
  // every other post against it fails fast with the same instruction instead
  // of each discovering it alone. Never on a key failure — that is the
  // server's configuration and would overwrite a good stored token.
  if (account && failure.needsConsent && !failure.isKeyFailure) {
    account.status = "expired";
    account.statusMessage =
      `${platforms.definitionOf(account.platform).label} no longer accepts ` +
      "this connection. Reconnect the account to keep publishing to it.";
    await account.save();
    events.accountNeedsAttention(userId, account.toPublicJson());
  } else if (account && failure.needsWiderAccess && !failure.isKeyFailure) {
    account.status = "insufficientPermissions";
    account.statusMessage = failure.message;
    await account.save();
    events.accountNeedsAttention(userId, account.toPublicJson());
  }

  const payload = post.toPublicJson();
  events.targetChanged(userId, events.ACTIONS.targetFailed, {
    postId,
    target: payload.targets.find((row) => row.id === targetId),
  });
  events.postUpdated(userId, payload);

  return { failed: true, willRetry, error: failure.message };
};

/**
 * Runs several targets of one post, one at a time.
 *
 * Sequential on purpose. Each target may be uploading tens of megabytes, and
 * four platforms at once on a small server is how a publish turns into a
 * memory failure — which would fail all four rather than none.
 */
const runTargets = async ({ userId, postId, targetIds }) => {
  const results = [];
  for (const targetId of targetIds) {
    try {
      // eslint-disable-next-line no-await-in-loop
      results.push({ targetId, ...(await runOne({ userId, postId, targetId })) });
    } catch (error) {
      // A target's own failure must never stop the ones behind it.
      console.error(
        `[social-media] target ${targetId} of ${postId} threw: ${error.message}`,
      );
      results.push({ targetId, failed: true, error: error.message });
    }
  }
  return results;
};

/**
 * Every target whose time has come.
 *
 * The scheduler's query, and the only place scheduling is decided: a target is
 * due when it is queued and either has no time at all (an immediate publish
 * whose worker died before it ran) or its time has passed.
 */
const dueTargets = async ({ now = new Date(), limit = 25 } = {}) => {
  const staleBefore = new Date(now.getTime() - LEASE_TTL_MS);

  const rows = await SocialPost.find({
    targets: {
      $elemMatch: {
        "publish.status": "queued",
        $and: [
          {
            $or: [
              { "publish.nextAttemptAt": null },
              { "publish.nextAttemptAt": { $lte: now } },
            ],
          },
          {
            $or: [
              { "publish.lockedAt": null },
              { "publish.lockedAt": { $lt: staleBefore } },
            ],
          },
        ],
      },
    },
  })
    .sort({ "targets.publish.nextAttemptAt": 1 })
    .limit(limit)
    .select("postId userId targets.id targets.publish.status targets.publish.nextAttemptAt targets.publish.lockedAt")
    .lean();

  const due = [];
  rows.forEach((row) => {
    (row.targets || []).forEach((target) => {
      if (target.publish?.status !== "queued") return;
      const at = target.publish?.nextAttemptAt;
      if (at && new Date(at) > now) return;
      const locked = target.publish?.lockedAt;
      if (locked && new Date(locked) >= staleBefore) return;
      due.push({
        userId: String(row.userId),
        postId: row.postId,
        targetId: target.id,
      });
    });
  });

  return due;
};

/**
 * One sweep: publish everything that is due.
 *
 * Grouped by post so a post's targets go out in order and `scheduleFired` is
 * sent once per post rather than once per target.
 */
const drain = async ({ now = new Date(), limit = 25 } = {}) => {
  const due = await dueTargets({ now, limit });
  if (due.length === 0) return [];

  const byPost = new Map();
  due.forEach((item) => {
    const key = `${item.userId}|${item.postId}`;
    if (!byPost.has(key)) {
      byPost.set(key, { userId: item.userId, postId: item.postId, targetIds: [] });
    }
    byPost.get(key).targetIds.push(item.targetId);
  });

  const results = [];
  for (const job of byPost.values()) {
    events.scheduleFired(job.userId, {
      postId: job.postId,
      targetIds: job.targetIds,
    });
    // eslint-disable-next-line no-await-in-loop
    results.push(...(await runTargets(job)));
  }
  return results;
};

module.exports = {
  browserPublishingUnavailable,
  WORKER_ID,
  LEASE_TTL_MS,
  MAX_AUTO_RETRIES,
  RETRY_DELAYS_MS,
  newOperationId,
  eligibilityOf,
  enqueue,
  submit,
  cancel,
  retry,
  claimTarget,
  recomputePostStatus,
  runOne,
  runTargets,
  dueTargets,
  drain,
};
