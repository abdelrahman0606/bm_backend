const express = require("express");
const multer = require("multer");

const controller = require("./socialMediaController");
const validator = require("./socialMediaValidator");
const {
  validatorMiddleware,
} = require("../../middlewares/validatorMiddleware");
const { verifyAuthToken } = require("../../middlewares/authMiddleware");

const router = express.Router();

/**
 * The social media publishing API, for signed-in users.
 *
 * Mounted at `/api/v1/social`, so the paths below are `/accounts`, `/posts`,
 * `/posts/:id/publish` and so on — matching `ApiConstants.socialAccounts`,
 * `socialPosts`, `socialPostPublish` and the rest in the Flutter client
 * (`lib/core/constants/api_constants.dart`).
 *
 * Every route acts on something the caller must already own, so the token is
 * required before anything else runs and `req.userId` is the only source of
 * identity — never a body, never a query. A post or account id that is not the
 * caller's gets a 404 rather than somebody else's content.
 *
 * **Route order matters, and is arranged rather than lucky.** Express 5 matches
 * in declaration order, so `/accounts/oauth/url` is declared before
 * `/accounts/:id` — the parameterized route first would swallow it and every
 * consent request would arrive as "fetch the account called oauth". The same
 * applies to every `/posts/:id/<verb>` against `/posts/:id`, and to
 * `/posts/:id/analytics` against the bare id. They are kept adjacent and
 * explicit for that reason.
 *
 * The public media endpoint is **not** here: it has no session and lives in
 * `socialPublicRoute`, mounted separately, so it can never end up behind this
 * middleware and nothing behind this middleware can end up there.
 */

/**
 * Prepared media arrives in memory and is written to disk by
 * `socialMediaStorage`. 512MB is generous because YouTube accepts far larger
 * files than any other network here; a deployment that wants a smaller ceiling
 * sets SOCIAL_MAX_UPLOAD_BYTES.
 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: Number(process.env.SOCIAL_MAX_UPLOAD_BYTES || 512 * 1024 * 1024),
    files: 1,
  },
});

router.use(verifyAuthToken);

// ──────────────────────────────── accounts ─────────────────────────────────
//
// The consent routes are declared before `/accounts/:id`. See the note above —
// this is not a stylistic choice.

router.post(
  "/accounts/oauth/url",
  validator.startConsent,
  validatorMiddleware,
  controller.startConsent,
);

router.post(
  "/accounts/oauth/exchange",
  validator.completeConsent,
  validatorMiddleware,
  controller.completeConsent,
);

// The browser sign-in routes, before `/accounts/:id` for the same reason the
// consent routes are: `/accounts/browser/start` must not arrive as "fetch the
// account called browser".

router.post(
  "/accounts/browser/start",
  validator.startBrowserLogin,
  validatorMiddleware,
  controller.startBrowserLogin,
);

router.post(
  "/accounts/browser/complete",
  validator.completeBrowserLogin,
  validatorMiddleware,
  controller.completeBrowserLogin,
);

router.get(
  "/accounts",
  validator.listAccounts,
  validatorMiddleware,
  controller.listAccounts,
);

router.get(
  "/accounts/:id/assets",
  validator.accountId,
  validatorMiddleware,
  controller.listAssets,
);

router.post(
  "/accounts/:id/verify",
  validator.accountId,
  validatorMiddleware,
  controller.verifyAccount,
);

router.post(
  "/accounts/:id/default",
  validator.accountId,
  validatorMiddleware,
  controller.setDefaultAccount,
);

router.post(
  "/accounts/:id/disconnect",
  validator.accountId,
  validatorMiddleware,
  controller.disconnectAccount,
);

router
  .route("/accounts/:id")
  .get(validator.accountId, validatorMiddleware, controller.getAccount)
  .patch(validator.updateAccount, validatorMiddleware, controller.updateAccount)
  .delete(validator.accountId, validatorMiddleware, controller.deleteAccount);

// ───────────────────────── calendar, overview, settings ────────────────────
//
// Declared before `/posts/:id` purely for readability; they share no prefix.

router.get(
  "/calendar",
  validator.calendar,
  validatorMiddleware,
  controller.calendar,
);

router.get("/overview", controller.overview);

router
  .route("/settings")
  .get(controller.settings)
  .patch(validator.updateSettings, validatorMiddleware, controller.updateSettings);

router.get("/platforms", controller.platforms);

router.get(
  "/history",
  validator.history,
  validatorMiddleware,
  controller.history,
);

router.get(
  "/analytics",
  validator.analytics,
  validatorMiddleware,
  controller.analytics,
);

// ───────────────────────────────── posts ───────────────────────────────────
//
// Every `/posts/:id/<verb>` is declared before the bare `/posts/:id`, or a
// path with a verb on the end would be read as an id.

router
  .route("/posts")
  .get(validator.listPosts, validatorMiddleware, controller.listPosts)
  .post(validator.createPost, validatorMiddleware, controller.createPost);

router.post(
  "/posts/:id/duplicate",
  validator.postId,
  validatorMiddleware,
  controller.duplicatePost,
);

router.post(
  "/posts/:id/approval",
  validator.approval,
  validatorMiddleware,
  controller.setApproval,
);

router.post(
  "/posts/:id/publish",
  validator.publish,
  validatorMiddleware,
  controller.publish,
);

router.post(
  "/posts/:id/schedule",
  validator.schedule,
  validatorMiddleware,
  controller.schedule,
);

router.post(
  "/posts/:id/cancel",
  validator.cancel,
  validatorMiddleware,
  controller.cancel,
);

router.post(
  "/posts/:id/retry",
  validator.retry,
  validatorMiddleware,
  controller.retry,
);

router.get(
  "/posts/:id/targets",
  validator.postId,
  validatorMiddleware,
  controller.listTargets,
);

router.get(
  "/posts/:id/analytics",
  validator.postAnalytics,
  validatorMiddleware,
  controller.postAnalytics,
);

// Multer runs before the validator here, because the fields the validator
// checks (`mediaId`, `platform`) are in the multipart body and do not exist
// until it has parsed them.
router.post(
  "/posts/:id/media",
  upload.single("file"),
  validator.uploadMedia,
  validatorMiddleware,
  controller.uploadMedia,
);

router
  .route("/posts/:id")
  .get(validator.postId, validatorMiddleware, controller.getPost)
  .patch(validator.updatePost, validatorMiddleware, controller.updatePost)
  .delete(validator.postId, validatorMiddleware, controller.deletePost);

// ──────────────────────────────── campaigns ────────────────────────────────

router
  .route("/campaigns")
  .get(validator.listCampaigns, validatorMiddleware, controller.listCampaigns)
  .post(validator.createCampaign, validatorMiddleware, controller.createCampaign);

router.get(
  "/campaigns/:id/posts",
  validator.campaignId,
  validatorMiddleware,
  controller.campaignPosts,
);

router
  .route("/campaigns/:id")
  .get(validator.campaignId, validatorMiddleware, controller.getCampaign)
  .patch(validator.updateCampaign, validatorMiddleware, controller.updateCampaign)
  .delete(validator.campaignId, validatorMiddleware, controller.deleteCampaign);

module.exports = router;
