const fs = require("node:fs");
const express = require("express");
const multer = require("multer");

const router = express.Router();
const careersService = require("./services/careersService");
const assetService = require("./services/careersAssetService");
const applicationService = require("./services/applicationService");
const page = require("./careersTemplate/careersPage");
const rateLimit = require("./services/publicRateLimit");
const FileService = require("../files/fileService");
const { v4: uuid } = require("uuid");

/**
 * The public careers site. **No authentication, by design.**
 *
 * This is the only part of the application a stranger reaches, so the rules it
 * works under are stricter than anywhere else:
 *
 *  1. **404, never 403.** An unknown company, a disabled site, an unpublished
 *     posting and a bad token all answer with the same page. A 403 would
 *     confirm that an unannounced position exists, which is the one thing
 *     guessing a URL is good for.
 *  2. **Nothing here reads a company id.** The slug in the path is resolved to
 *     a site that is enabled; the company is whatever that resolves to.
 *  3. **Writes are rate limited** per address and per email per posting. See
 *     `publicRateLimit.js` for what that does and does not cover.
 *  4. **No credentials in anything served.** The pages carry no token, no API
 *     key and no client bundle that could hold one.
 *  5. **Uploads are bounded** before they are stored: one file, 10 MB, and a
 *     mime type from a short list.
 *
 * Mounted twice in `server.js`: at `/careers` for the pages a person opens and
 * at `/api/v1/public/careers` for the JSON, following the existing
 * `/api/v1/public/time-reports` precedent.
 */

/** How many applications one address may send, and how often. */
const APPLY_PER_IP = { limit: 10, windowMs: 60 * 60 * 1000 };
/** How many times one person may apply to one posting. */
const APPLY_PER_EMAIL = { limit: 3, windowMs: 24 * 60 * 60 * 1000 };

/**
 * CV uploads.
 *
 * Memory storage because `FileService.uploadFile` wants a buffer, and the 10 MB
 * cap is what keeps that safe: a disk-backed temp file would be a place for a
 * stranger to leave things, and an unbounded buffer is a way to exhaust the
 * process.
 */
const CV_MIME_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/rtf",
  "text/plain",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => {
    if (CV_MIME_TYPES.has(file.mimetype)) return callback(null, true);
    // Refused as a validation failure, not an exception: the candidate gets a
    // sentence they can act on.
    req.cvRejected = "a CV has to be a PDF, a Word document or plain text";
    return callback(null, false);
  },
});

/** Whether the caller wants JSON back. The form sets Accept when scripted. */
const wantsJson = (req) =>
  String(req.get("accept") || "").includes("application/json") ||
  String(req.query.format || "") === "json";

const notFound = (req, res) =>
  wantsJson(req)
    ? res.status(404).json({ success: false, message: "Not found" })
    : res
        .status(404)
        .set("Cache-Control", "no-store")
        .type("html")
        .send(page.renderNotFound());

/**
 * The base path this site is served under, taken from how the request arrived.
 *
 * `req.baseUrl` is where the router was mounted, so the same renderer produces
 * correct links whether it was mounted at `/careers` or somewhere else, and
 * nothing has to be configured with a public host.
 */
const baseFor = (req, slug) => `${req.baseUrl}/${encodeURIComponent(slug)}`;

/**
 * Cross-origin reads, for this router only.
 *
 * The rest of the API has no CORS middleware at all, and should not: it is
 * read with a bearer token, and a token in a page on somebody else's domain is
 * the thing `SameSite` exists to prevent.
 *
 * Here it is the opposite. This router exists to be read by strangers, carries
 * no credentials in either direction, and is what an exported careers site
 * running on the company's own domain calls back into. `*` is correct rather
 * than permissive: with no cookies and no `Authorization`, an origin is not a
 * fact about who is asking, and a browser refuses `*` together with
 * credentials anyway.
 *
 * `Vary: Origin` because a cache in front of this must not serve one origin's
 * preflight answer to another.
 */
router.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Vary", "Origin");
  if (req.method !== "OPTIONS") return next();

  // The apply form sends `Accept: application/json`, which makes it a
  // preflighted request even though its body is a plain multipart form.
  res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Accept, Content-Type");
  res.set("Access-Control-Max-Age", "86400");
  return res.status(204).end();
});

// ── Assets ──────────────────────────────────────────────────────────────────

/**
 * The site's own images, and only those.
 *
 * Registered first so `:postingSlug` cannot swallow `asset`. See
 * `careersAssetService` for the allow-list that stops this becoming a way to
 * read any file on the deployment.
 */
router.get("/:slug/asset/:fileId", async (req, res) => {
  try {
    const site = await careersService.siteBySlug(req.params.slug);
    const asset = await assetService.resolveAsset(site, req.params.fileId);

    res
      .status(200)
      .set("Content-Type", asset.mimeType)
      .set("Content-Length", String(asset.size || fs.statSync(asset.path).size))
      // A logo changes rarely and is fetched on every page view.
      .set("Cache-Control", "public, max-age=86400")
      // The file is an image by stored mime type, but a browser that sniffs
      // otherwise must not be allowed to act on its guess.
      .set("X-Content-Type-Options", "nosniff");

    fs.createReadStream(asset.path).pipe(res);
  } catch {
    res.status(404).end();
  }
});

// ── Pages ───────────────────────────────────────────────────────────────────

/** The company's job board. */
router.get("/:slug", async (req, res) => {
  try {
    const { site, postings } = await careersService.publicBoard(req.params.slug);

    if (wantsJson(req)) {
      return res.status(200).json({
        success: true,
        data: { site, postings },
        message: "Careers board fetched",
      });
    }

    // Counted after the render succeeds, and never awaited into the response:
    // a failed counter must not cost a candidate the page.
    careersService
      .siteBySlug(req.params.slug)
      .then((record) => careersService.countView(record))
      .catch(() => null);

    return res
      .status(200)
      .set("Cache-Control", "no-store")
      .type("html")
      .send(page.renderBoard({ site, postings, base: baseFor(req, site.slug) }));
  } catch {
    return notFound(req, res);
  }
});

/** The candidate's own status page. Registered before `:postingSlug`. */
router.get("/:slug/application/:token", async (req, res) => {
  try {
    const site = await careersService.siteBySlug(req.params.slug);
    const resolved = await careersService.resolve(site);
    // Scoped to this site's company: a token is unguessable, but it is issued
    // by one company, and this page is reached through a company's own slug.
    const status = await applicationService.statusByToken(req.params.token, {
      companyId: site.companyId,
    });

    if (wantsJson(req)) {
      return res.status(200).json({ success: true, data: status, message: "Status fetched" });
    }

    return res
      .status(200)
      .set("Cache-Control", "no-store")
      .type("html")
      .send(page.renderStatus({ site: resolved, status, base: baseFor(req, site.slug) }));
  } catch {
    return notFound(req, res);
  }
});

/** One position. */
router.get("/:slug/:postingSlug", async (req, res) => {
  try {
    const { site, posting, postingDocument } = await careersService.publicPosting(
      req.params.slug,
      req.params.postingSlug
    );

    if (wantsJson(req)) {
      return res.status(200).json({
        success: true,
        data: { site, posting },
        message: "Position fetched",
      });
    }

    careersService
      .siteBySlug(req.params.slug)
      .then((record) => careersService.countView(record, postingDocument))
      .catch(() => null);

    return res
      .status(200)
      .set("Cache-Control", "no-store")
      .type("html")
      .send(page.renderPosting({ site, posting, base: baseFor(req, site.slug) }));
  } catch {
    return notFound(req, res);
  }
});

// ── The one write ───────────────────────────────────────────────────────────

/**
 * An application, from the public form.
 *
 * Everything after the rate limit is `applicationService`'s job: it reads only
 * the fields it knows, forces the source to `website`, takes the stage from the
 * company's configuration and re-checks that the posting is still open — the
 * form may have been scraped from a page that has since closed.
 */
router.post("/:slug/:postingSlug/apply", upload.single("cv"), async (req, res) => {
  const fail = (status, message) =>
    wantsJson(req)
      ? res.status(status).json({ success: false, message })
      : res.status(status).set("Cache-Control", "no-store").type("html").send(page.renderNotFound());

  try {
    const perIp = rateLimit.hit(`apply:ip:${rateLimit.addressOf(req)}`, APPLY_PER_IP);
    if (!perIp.allowed) {
      return res
        .status(429)
        .set("Retry-After", String(perIp.retryAfterSeconds))
        .json({
          success: false,
          message: "Too many applications from this connection. Please try again later.",
        });
    }

    if (req.cvRejected) return fail(400, req.cvRejected);

    const { site, posting, postingDocument } = await careersService.publicPosting(
      req.params.slug,
      req.params.postingSlug
    );

    const email = String(req.body?.email || "").trim().toLowerCase();
    if (email !== "") {
      const perEmail = rateLimit.hit(
        `apply:email:${postingDocument._id}:${email}`,
        APPLY_PER_EMAIL
      );
      if (!perEmail.allowed) {
        return res.status(429).set("Retry-After", String(perEmail.retryAfterSeconds)).json({
          success: false,
          message: "You have already applied for this position.",
        });
      }
    }

    if (site.form.requireCv && !req.file) {
      return fail(400, "a CV is required for this position");
    }

    // Stored through the project's own file store, so a CV lives wherever every
    // other upload lives and nothing here writes to disk itself.
    let cvFileId = null;
    let cvFileName = "";
    if (req.file) {
      const stored = await FileService.uploadFile(req.file, uuid(), true, {
        kind: "jobApplicationCv",
        companyId: String(site.company.id),
      });
      cvFileId = String(stored._id || stored.id);
      cvFileName = req.file.originalname;
    }

    // `answers[key]=value` from a normal form post arrives flat when the body
    // parser does not expand brackets, so both shapes are accepted.
    const answers = req.body?.answers && typeof req.body.answers === "object" ? req.body.answers : {};
    for (const [key, value] of Object.entries(req.body || {})) {
      const match = /^answers\[(.+)\]$/.exec(key);
      if (match) answers[match[1]] = value;
    }

    const { application } = await applicationService.createApplication(
      site.company.id,
      { ...req.body, answers, cvFileId, cvFileName },
      null,
      { trusted: false, posting: postingDocument }
    );

    const message = site.form.thankYouMessage;

    if (wantsJson(req)) {
      return res.status(201).json({
        success: true,
        // The token, so the candidate can check their own status later. It is
        // the only thing about the application they are given.
        data: {
          reference: application.publicToken,
          statusUrl: `${baseFor(req, site.slug)}/application/${application.publicToken}`,
        },
        message,
      });
    }

    return res
      .status(201)
      .set("Cache-Control", "no-store")
      .type("html")
      .send(
        page.renderSubmitted({
          site,
          posting,
          base: baseFor(req, site.slug),
          message,
        })
      );
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    if (status === 404) return notFound(req, res);
    return fail(status === 500 ? 500 : status, error?.message || "Could not submit the application");
  }
});

module.exports = router;
