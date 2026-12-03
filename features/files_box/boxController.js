const asyncHandler = require("express-async-handler");

const User = require("../users/userModel");
const service = require("./boxService");

/**
 * HTTP for the Files Box boxes API.
 *
 * Thin by design, the same way `gmailController` is: every handler reads
 * `req.userId` — the id the verified token carried, never anything from a
 * body or a query — calls one service function, and shapes the response. No
 * authorization rule lives here, so there is no route that reaches a box
 * without passing the checks in `boxService`.
 *
 * Responses follow this backend's shape: `{success, data, message}`. The
 * share endpoints additionally return `accessLevel` and `canManage` at the
 * top level, because that is what the caller holds rather than part of the
 * member list, and the Flutter client reads them from there.
 */

const ok = (res, data, message, extra) =>
  res.status(200).json({ success: true, data, ...(extra || {}), message });

/**
 * The caller's display name, for the `ownerName` cache on a new box.
 *
 * Looked up rather than taken from the request: it is written onto a row that
 * other people will read, so letting the client supply it would let somebody
 * appear in another user's box list under any name they liked. Failing to
 * find it is not an error — the name is a convenience and the box is
 * identified by `ownerId`.
 */
const ownerNameOf = async (userId) => {
  try {
    const user = await User.findById(userId).select("fullName email").lean();
    if (!user) return "";
    return (user.fullName || user.email || "").trim();
  } catch {
    return "";
  }
};

// ──────────────────────────────── boxes ────────────────────────────────────

/** GET /boxes */
exports.listBoxes = asyncHandler(async (req, res) => {
  const boxes = await service.listBoxes(req.userId);
  ok(res, boxes, "Boxes fetched");
});

/** POST /boxes */
exports.createBox = asyncHandler(async (req, res) => {
  const box = await service.createBox(
    req.userId,
    {
      id: req.body.id,
      title: req.body.title,
      slug: req.body.slug,
      createdAt: req.body.createdAt,
      updatedAt: req.body.updatedAt,
    },
    await ownerNameOf(req.userId),
  );
  res.status(201).json({ success: true, data: box, message: "Box created" });
});

/** PATCH /boxes/:id */
exports.updateBox = asyncHandler(async (req, res) => {
  const box = await service.updateBox(req.userId, req.params.id, {
    title: req.body.title,
    slug: req.body.slug,
    updatedAt: req.body.updatedAt,
  });
  ok(res, box, "Box updated");
});

/** DELETE /boxes/:id — the owner only. */
exports.deleteBox = asyncHandler(async (req, res) => {
  await service.deleteBox(req.userId, req.params.id);
  res.status(204).send();
});

/** POST /boxes/:id/leave — gives up the caller's own access. */
exports.leaveBox = asyncHandler(async (req, res) => {
  await service.leaveBox(req.userId, req.params.id);
  ok(res, {}, "Left the box");
});

/**
 * POST /boxes/sync
 *
 * Declared before `/boxes/:id` in the router, or Express would match this
 * path with `id = "sync"`.
 */
exports.syncBoxes = asyncHandler(async (req, res) => {
  const result = await service.syncBoxes(
    req.userId,
    { boxes: req.body.boxes, deletedIds: req.body.deletedIds },
    await ownerNameOf(req.userId),
  );
  ok(res, result, "Boxes synchronised");
});

// ─────────────────────────────── sharing ───────────────────────────────────

/**
 * GET /boxes/:id/shares
 *
 * `data` is the member list; `accessLevel` and `canManage` describe the
 * caller and sit beside it, which is where the client reads them from.
 */
exports.getShares = asyncHandler(async (req, res) => {
  const result = await service.getShares(req.userId, req.params.id);
  ok(res, result.members, "Members fetched", {
    accessLevel: result.accessLevel,
    canManage: result.canManage,
  });
});

/** POST /boxes/:id/shares */
exports.shareBox = asyncHandler(async (req, res) => {
  const result = await service.shareBox(req.userId, req.params.id, {
    userId: req.body.userId,
    permission: req.body.permission,
    name: req.body.name,
    email: req.body.email,
    photo: req.body.photo,
  });
  res.status(201).json({
    success: true,
    data: result.members,
    accessLevel: result.accessLevel,
    canManage: result.canManage,
    message: "Box shared",
  });
});

/** PATCH /boxes/:id/shares/:userId */
exports.updateShare = asyncHandler(async (req, res) => {
  const result = await service.updateShare(
    req.userId,
    req.params.id,
    req.params.userId,
    req.body.permission,
  );
  ok(res, result.members, "Access updated", {
    accessLevel: result.accessLevel,
    canManage: result.canManage,
  });
});

/** DELETE /boxes/:id/shares/:userId */
exports.removeShare = asyncHandler(async (req, res) => {
  const result = await service.removeShare(
    req.userId,
    req.params.id,
    req.params.userId,
  );
  ok(res, result.members, "Access removed", {
    accessLevel: result.accessLevel,
    canManage: result.canManage,
  });
});
