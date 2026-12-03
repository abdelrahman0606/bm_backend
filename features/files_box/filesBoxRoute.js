const express = require("express");

const controller = require("./boxController");
const validator = require("./boxValidator");
const {
  validatorMiddleware,
} = require("../../middlewares/validatorMiddleware");
const { verifyAuthToken } = require("../../middlewares/authMiddleware");

const router = express.Router();

/**
 * The Files Box boxes API, for signed-in users.
 *
 * Mounted at `/api/v1/files-box`, so the paths below are `/boxes`,
 * `/boxes/sync`, `/boxes/:id/shares` and so on — matching
 * `ApiConstants.boxes`, `boxesSync`, `boxShares` and `boxLeave` in the
 * Flutter client.
 *
 * Every route acts on a box the caller must already be able to see, so the
 * token is required before anything else runs and `req.userId` is the only
 * source of identity — it is never read from a body or a query.
 * `boxService.requireBox` resolves the caller's grant on the row itself, so a
 * guessed box id gets a 404 rather than somebody else's files.
 *
 * **Route order matters, and is arranged rather than lucky.** `/boxes/sync`
 * is declared before `/boxes/:id`: Express 5 matches in order, so the
 * parameterized route declared first would swallow it and every sync would
 * arrive as "update the box called sync". The same applies to
 * `/boxes/:id/leave` against `/boxes/:id`, which differ in method but are
 * kept adjacent and explicit for the same reason.
 */

router.use(verifyAuthToken);

// ──────────────────────────────── boxes ────────────────────────────────────

router
  .route("/boxes")
  .get(controller.listBoxes)
  .post(validator.createBox, validatorMiddleware, controller.createBox);

// Before `/boxes/:id`. See the note above — this is not a stylistic choice.
router.post(
  "/boxes/sync",
  validator.syncBoxes,
  validatorMiddleware,
  controller.syncBoxes,
);

router.post(
  "/boxes/:id/leave",
  validator.boxId,
  validatorMiddleware,
  controller.leaveBox,
);

// ─────────────────────────────── sharing ───────────────────────────────────
//
// Declared before the bare `/boxes/:id` routes so a path with `/shares` on
// the end is never read as an id.

router
  .route("/boxes/:id/shares")
  .get(validator.boxId, validatorMiddleware, controller.getShares)
  .post(validator.shareBox, validatorMiddleware, controller.shareBox);

router
  .route("/boxes/:id/shares/:userId")
  .patch(validator.updateShare, validatorMiddleware, controller.updateShare)
  .delete(validator.removeShare, validatorMiddleware, controller.removeShare);

// ────────────────────────── one box, by its id ─────────────────────────────

router
  .route("/boxes/:id")
  .patch(validator.updateBox, validatorMiddleware, controller.updateBox)
  .delete(validator.boxId, validatorMiddleware, controller.deleteBox);

module.exports = router;
