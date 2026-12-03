const ApiError = require("../../utils/apiError");
const Box = require("./boxModel");
const { GRANTABLE_LEVELS, atLeast } = require("./boxModel");

/**
 * Everything a Box request is allowed to do, and nothing about HTTP.
 *
 * The rule this file exists to enforce: **the client is not the boundary.**
 * The Flutter app disables the actions a grant does not cover and refuses
 * them in its own cubits, but a client can be modified — so every function
 * here resolves the caller's access from the database and refuses on its own
 * authority. The two agree by design, not by trust.
 *
 * Nothing here reads an owner from a request. `userId` is always the id the
 * verified token carried, passed in by the controller.
 */

// ── access resolution ──────────────────────────────────────────────────────

/**
 * What `userId` holds on `box` — the single place that answers it.
 *
 * Returns null when the box is not visible to them at all, which callers turn
 * into a 404 rather than a 403: telling somebody "you may not touch box X"
 * confirms that box X exists, and they were never meant to know that.
 */
const resolveAccess = (box, userId) => {
  if (!box) return null;
  const id = String(userId);
  if (String(box.ownerId) === id) return "owner";

  const share = (box.shares || []).find((s) => String(s.userId) === id);
  return share ? share.permission : null;
};

/**
 * Loads a box and asserts the caller holds at least `required`.
 *
 * Invisible and insufficient are deliberately different answers: a box the
 * caller cannot see is a 404, and a box they can see but may not act on this
 * way is a 403 saying which level it needs. The second message is the useful
 * one, and the client shows it verbatim.
 */
const requireBox = async (boxId, userId, required = "view") => {
  const box = await Box.findOne({ boxId });
  const access = resolveAccess(box, userId);

  if (!access) throw new ApiError(`No box found for id ${boxId}`, 404);

  if (!atLeast(access, required)) {
    throw new ApiError(
      `This action requires ${required} access to "${box.title}"; ` +
        `you have ${access}.`,
      403,
    );
  }

  return { box, access };
};

// ── serialisation ─────────────────────────────────────────────────────────

/**
 * One box as the client reads it.
 *
 * `accessLevel` and `shareCount` are per-caller and per-request, so they are
 * added here rather than stored: the same document is `owner` to one person
 * and `view` to another, and a cached level would eventually be a stale
 * authorization decision shown as fact.
 */
const serializeBox = (box, userId) => {
  const access = resolveAccess(box, userId);

  return {
    id: box.boxId,
    title: box.title,
    slug: box.slug || "",
    createdAt: (box.clientCreatedAt || box.createdAt || null),
    updatedAt: (box.contentUpdatedAt || box.updatedAt || null),
    ownerId: String(box.ownerId),
    ownerName: box.ownerName || "",
    accessLevel: access,
    shareCount: (box.shares || []).length,
  };
};

const serializeMember = (share) => ({
  userId: String(share.userId),
  permission: share.permission,
  name: share.name || "",
  email: share.email || "",
  photo: share.photo || "",
  isOwner: false,
  sharedBy: share.sharedBy ? String(share.sharedBy) : null,
  sharedAt: share.sharedAt || null,
});

// ── listing ───────────────────────────────────────────────────────────────

/** The query that scopes every list to one caller: owned, or shared with. */
const visibleTo = (userId) => ({
  $or: [{ ownerId: userId }, { "shares.userId": userId }],
});

/**
 * The caller's boxes: their own plus the ones shared with them.
 *
 * Scoped in the query, not filtered afterwards. A handler that fetched
 * everything and filtered in memory would be one forgotten `.filter` away
 * from listing every box title on the deployment.
 */
exports.listBoxes = async (userId) => {
  const boxes = await Box.find(visibleTo(userId)).sort({
    contentUpdatedAt: -1,
  });
  return boxes.map((box) => serializeBox(box, userId));
};

// ── create / update / delete ──────────────────────────────────────────────

/**
 * Creates a box owned by the caller, keeping the client's own id.
 *
 * Idempotent for the owner: pushing the same box twice — which a retry after
 * a dropped response does — updates the row instead of failing, so the client
 * does not end up stuck retrying forever against a 409.
 *
 * An id already held by *somebody else* is refused. That is the one case
 * where the client's id cannot be honoured, and it can only happen if a
 * modified client claimed another person's box id: a uuid does not collide by
 * accident.
 */
exports.createBox = async (userId, payload, ownerName = "") => {
  const existing = await Box.findOne({ boxId: payload.id });

  if (existing) {
    if (String(existing.ownerId) !== String(userId)) {
      throw new ApiError(
        `A box with id ${payload.id} already belongs to somebody else.`,
        409,
      );
    }

    existing.title = payload.title ?? existing.title;
    existing.slug = payload.slug ?? existing.slug;
    existing.contentUpdatedAt = payload.updatedAt || new Date();
    await existing.save();
    return serializeBox(existing, userId);
  }

  const box = await Box.create({
    boxId: payload.id,
    title: payload.title,
    slug: payload.slug || "",
    // From the token, never from the body.
    ownerId: userId,
    ownerName,
    shares: [],
    clientCreatedAt: payload.createdAt || new Date(),
    contentUpdatedAt: payload.updatedAt || new Date(),
  });

  return serializeBox(box, userId);
};

/** Renames a box. Needs `manage`. */
exports.updateBox = async (userId, boxId, payload) => {
  const { box } = await requireBox(boxId, userId, "manage");

  if (payload.title !== undefined) box.title = payload.title;
  if (payload.slug !== undefined) box.slug = payload.slug;
  box.contentUpdatedAt = payload.updatedAt || new Date();

  await box.save();
  return serializeBox(box, userId);
};

/**
 * Deletes a box for everybody. The owner alone.
 *
 * A manager can rename a box and change who it is shared with, but losing it
 * is the owner's decision — so this asks for `owner` rather than `manage`.
 */
exports.deleteBox = async (userId, boxId) => {
  const { box, access } = await requireBox(boxId, userId, "view");

  if (access !== "owner") {
    throw new ApiError(
      `Only the owner can delete "${box.title}". ` +
        `You can leave it instead, which removes only your own access.`,
      403,
    );
  }

  await Box.deleteOne({ _id: box._id });
};

/**
 * Gives up the caller's own access.
 *
 * Needs no `manage`, deliberately: otherwise a viewer could never get a box
 * off their own list. A no-op for the owner, who has no grant to drop — they
 * would have to delete the box.
 */
exports.leaveBox = async (userId, boxId) => {
  const { box, access } = await requireBox(boxId, userId, "view");

  if (access === "owner") {
    throw new ApiError(
      `You own "${box.title}", so there is no access to give up. ` +
        `Delete the box instead.`,
      400,
    );
  }

  box.shares = (box.shares || []).filter(
    (s) => String(s.userId) !== String(userId),
  );
  await box.save();
};

// ── sharing ───────────────────────────────────────────────────────────────

/** Who can reach this box, and what the caller may do about it. */
exports.getShares = async (userId, boxId) => {
  const { box, access } = await requireBox(boxId, userId, "view");

  // The owner is listed first and is not a grant: there is nothing on that
  // row to change or revoke, which is what `isOwner` tells the client.
  const members = [
    {
      userId: String(box.ownerId),
      permission: "owner",
      name: box.ownerName || "",
      email: "",
      photo: "",
      isOwner: true,
      sharedBy: null,
      sharedAt: box.clientCreatedAt || box.createdAt || null,
    },
    ...(box.shares || []).map(serializeMember),
  ];

  return { members, accessLevel: access, canManage: atLeast(access, "manage") };
};

/**
 * Grants or updates one person's access. Needs `manage`.
 *
 * Re-sharing with somebody who already has access updates their level rather
 * than adding a second row, so the member list can never show one person
 * twice at two levels.
 */
exports.shareBox = async (userId, boxId, payload) => {
  const { box } = await requireBox(boxId, userId, "manage");

  if (!GRANTABLE_LEVELS.includes(payload.permission)) {
    throw new ApiError(
      `"${payload.permission}" cannot be granted. ` +
        `Choose one of: ${GRANTABLE_LEVELS.join(", ")}.`,
      400,
    );
  }

  if (String(payload.userId) === String(box.ownerId)) {
    throw new ApiError(
      "The owner already has full access and cannot be given a grant.",
      400,
    );
  }

  const existing = (box.shares || []).find(
    (s) => String(s.userId) === String(payload.userId),
  );

  if (existing) {
    existing.permission = payload.permission;
    if (payload.name) existing.name = payload.name;
    if (payload.email) existing.email = payload.email;
    if (payload.photo) existing.photo = payload.photo;
  } else {
    box.shares.push({
      userId: payload.userId,
      permission: payload.permission,
      name: payload.name || "",
      email: payload.email || "",
      photo: payload.photo || "",
      sharedBy: userId,
      sharedAt: new Date(),
    });
  }

  await box.save();
  return exports.getShares(userId, boxId);
};

/** Changes a member's level. Needs `manage`. */
exports.updateShare = async (userId, boxId, targetUserId, permission) => {
  const { box } = await requireBox(boxId, userId, "manage");

  if (!GRANTABLE_LEVELS.includes(permission)) {
    throw new ApiError(
      `"${permission}" cannot be granted. ` +
        `Choose one of: ${GRANTABLE_LEVELS.join(", ")}.`,
      400,
    );
  }

  if (String(targetUserId) === String(box.ownerId)) {
    throw new ApiError("The owner's access cannot be changed.", 400);
  }

  const share = (box.shares || []).find(
    (s) => String(s.userId) === String(targetUserId),
  );
  if (!share) {
    throw new ApiError("That user does not have access to this box.", 404);
  }

  share.permission = permission;
  await box.save();
  return exports.getShares(userId, boxId);
};

/** Revokes a member's access. Needs `manage`. */
exports.removeShare = async (userId, boxId, targetUserId) => {
  const { box } = await requireBox(boxId, userId, "manage");

  if (String(targetUserId) === String(box.ownerId)) {
    throw new ApiError("The owner's access cannot be revoked.", 400);
  }

  const before = (box.shares || []).length;
  box.shares = (box.shares || []).filter(
    (s) => String(s.userId) !== String(targetUserId),
  );

  if (box.shares.length === before) {
    throw new ApiError("That user does not have access to this box.", 404);
  }

  await box.save();
  return exports.getShares(userId, boxId);
};

// ── synchronisation ───────────────────────────────────────────────────────

/**
 * Reconciles one device's boxes with the server's, in one round trip.
 *
 * The direction of every box is decided **here**, from `contentUpdatedAt`.
 * Letting the client decide is how two devices that both edited the same box
 * silently diverge, with each convinced it is the newer one.
 *
 * Returns three lists, each of which the client applies literally:
 *
 * * `upserts` — write these locally. Newer on the server, or newly shared
 *   with this user while their app was closed.
 * * `deletedIds` — remove these locally. Deleted by the owner, un-shared, or
 *   a deletion this call has just carried out on the client's behalf.
 * * `accepted` — local-only boxes the server has taken, so they stop
 *   counting as unpushed.
 *
 * A box the client sent that appears in none of the three is left exactly as
 * it is and retried next time. That is the correct outcome for a deletion the
 * caller was not allowed to perform: refusing it silently would resurrect the
 * box on their device, and failing the whole sync would block every other box
 * behind one bad row.
 */
exports.syncBoxes = async (userId, payload, ownerName = "") => {
  const incoming = Array.isArray(payload.boxes) ? payload.boxes : [];
  const deletedIds = Array.isArray(payload.deletedIds)
    ? payload.deletedIds
    : [];

  const upserts = [];
  const accepted = [];
  const removed = [];

  // ── deletions the client carried out while offline ──────────────────────
  for (const boxId of deletedIds) {
    const box = await Box.findOne({ boxId });
    if (!box) {
      // Already gone, or never ours. Either way the client is right to have
      // dropped it, so confirm rather than leave it retrying forever.
      removed.push(boxId);
      continue;
    }

    const access = resolveAccess(box, userId);
    if (!access) {
      removed.push(boxId);
      continue;
    }

    if (access === "owner") {
      await Box.deleteOne({ _id: box._id });
      removed.push(boxId);
    } else {
      // A member deleting a shared box means leaving it.
      box.shares = (box.shares || []).filter(
        (s) => String(s.userId) !== String(userId),
      );
      await box.save();
      removed.push(boxId);
    }
  }

  // ── what the client is holding ──────────────────────────────────────────
  const seen = new Set();

  for (const row of incoming) {
    if (!row || !row.id) continue;
    seen.add(row.id);

    const box = await Box.findOne({ boxId: row.id });
    const clientUpdatedAt = row.updatedAt ? new Date(row.updatedAt) : null;

    if (!box) {
      // The server has never seen it. A box the client says is local-only is
      // theirs to create; one it believes was already synced has since been
      // deleted elsewhere, so it goes away here too rather than being
      // silently recreated by the device that still had it.
      if (row.isLocalOnly) {
        const created = await exports.createBox(
          userId,
          {
            id: row.id,
            title: row.title,
            slug: row.slug,
            updatedAt: clientUpdatedAt,
          },
          ownerName,
        );
        accepted.push(created.id);
      } else {
        removed.push(row.id);
      }
      continue;
    }

    const access = resolveAccess(box, userId);
    if (!access) {
      // Visible to them once, not any more: their grant was revoked.
      removed.push(row.id);
      continue;
    }

    const serverUpdatedAt = box.contentUpdatedAt || box.updatedAt;
    const clientIsNewer =
      clientUpdatedAt && serverUpdatedAt && clientUpdatedAt > serverUpdatedAt;

    if (clientIsNewer && atLeast(access, "manage")) {
      // Their copy is the newer one and they may change the box, so push it
      // up. Without `manage` the edit is dropped and the server's copy is
      // sent back instead — the same refusal `PATCH` would give.
      box.title = row.title ?? box.title;
      box.slug = row.slug ?? box.slug;
      box.contentUpdatedAt = clientUpdatedAt;
      await box.save();
      if (row.isLocalOnly) accepted.push(box.boxId);
    } else if (
      !serverUpdatedAt ||
      !clientUpdatedAt ||
      serverUpdatedAt > clientUpdatedAt ||
      clientIsNewer // newer but not permitted: send ours back
    ) {
      upserts.push(serializeBox(box, userId));
      if (row.isLocalOnly) accepted.push(box.boxId);
    } else if (row.isLocalOnly) {
      // Same timestamp, but the client did not know the server had it.
      accepted.push(box.boxId);
    }
  }

  // ── boxes this device has never heard of ───────────────────────────────
  //
  // Created on another device, or shared with this user while their app was
  // closed. This is the half of synchronisation a push-only client misses.
  const everything = await Box.find(visibleTo(userId));
  for (const box of everything) {
    if (seen.has(box.boxId)) continue;
    upserts.push(serializeBox(box, userId));
  }

  return { upserts, deletedIds: [...new Set(removed)], accepted };
};

// Exported for the controller and for tests, which exercise the access
// resolution directly rather than through HTTP.
exports.resolveAccess = resolveAccess;
exports.requireBox = requireBox;
exports.serializeBox = serializeBox;
