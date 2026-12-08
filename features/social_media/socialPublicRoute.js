const express = require("express");

const controller = require("./socialMediaController");
const validator = require("./socialMediaValidator");
const {
  validatorMiddleware,
} = require("../../middlewares/validatorMiddleware");

const router = express.Router();

/**
 * Media a network fetches for itself, behind a signed link.
 *
 * Mounted at `/api/v1/social-public` and deliberately **not** behind
 * `verifyAuthToken`: the caller is Instagram's or TikTok's fetcher, which has
 * no session and never will. This is the same pattern
 * `timeManagementPublicRoute` uses for shared reports — the link is the
 * credential, resolved server-side.
 *
 * Why it exists at all: Instagram's content-publishing API does not accept an
 * upload. It is handed an `image_url` and collects the file itself, and
 * TikTok's photo posts work the same way. The other four networks take the
 * bytes directly and never reach this route.
 *
 * What keeps it safe is in `socialMediaPublicUrl`: an HMAC-signed token
 * naming one file, expiring in minutes, confined to the social media upload
 * directory and re-checked after verification. A tampered token fails to
 * verify, and an expired one is refused rather than served.
 */

router.get(
  "/media/:token",
  validator.publicMedia,
  validatorMiddleware,
  controller.publicMedia,
);

module.exports = router;
