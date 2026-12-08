const { body, param, query } = require("express-validator");

const { PLATFORMS } = require("./socialMediaPlatforms");
const { BROWSER_PLATFORMS } = require("./socialBrowserProfiles");
const {
  APPROVAL_STATUSES,
  POST_STATUSES,
  TARGET_STATUSES,
} = require("./socialPostModel");
const { CAMPAIGN_STATUSES } = require("./socialCampaignModel");

/**
 * Request validation for the social media API.
 *
 * What is checked here and what is not, on purpose — the same split
 * `boxValidator` and `gmailValidator` document:
 *
 * **Here:** shapes. Is there a platform and is it one we support, is
 * `redirectUri` a URL at all, is `targetIds` a non-empty array, is
 * `scheduledAt` a date. These produce a 400 naming the field, which is
 * something a client can act on.
 *
 * **Not here:** ownership, publishability, and whether a redirect is
 * *allowed*. Whether this post belongs to this caller, whether that account
 * can publish, and whether we are willing to send a network to that redirect
 * are decisions with consequences, answered in the services where every path
 * reaches them. A check in a validator protects only the routes somebody
 * remembered to attach it to.
 *
 * Two rejections are deliberate rather than permissive, because silently
 * dropping them would leave a client believing a value took effect:
 *
 *   * **server-owned fields on a post** — `userId`, `createdByName`,
 *     `approvedByName` and the publishing state of a target are the server's.
 *     A body carrying one is refused with a message saying so.
 *   * **tokens** — a client has no business sending an access token, and a
 *     body containing one is far more likely to be a mistake worth surfacing
 *     than a request worth honouring.
 */

/** Fields a client must never try to set. */
const serverOwnedFields = [
  "userId",
  "createdByName",
  "approvedBy",
  "approvedByName",
  "accessToken",
  "refreshToken",
];

const rejectServerOwnedFields = serverOwnedFields.map((field) =>
  body(field)
    .not()
    .exists()
    .withMessage(
      `${field} is decided by the server from your session and cannot be sent.`,
    ),
);

const platformBody = (field = "platform") =>
  body(field)
    .isString()
    .trim()
    .isIn(PLATFORMS)
    .withMessage(`platform must be one of: ${PLATFORMS.join(", ")}`);

const idParam = (name, label) =>
  param(name)
    .isString()
    .trim()
    .notEmpty()
    .withMessage(`A ${label} is required`)
    .isLength({ max: 200 })
    .withMessage(`That ${label} is too long`);

const mongoIdParam = (name, label) =>
  param(name).isMongoId().withMessage(`That ${label} is not valid`);

// ────────────────────────────── paging, lists ──────────────────────────────

const paging = [
  query("page").optional().isInt({ min: 0 }).toInt(),
  query("limit").optional().isInt({ min: 1, max: 200 }).toInt(),
];

/**
 * Repeated keys, not joined strings.
 *
 * The client sends `platform=facebook&platform=x` (its Dio options use
 * `ListFormat.multi`), so a value may arrive as a string or as an array and
 * both have to pass. Express 5 gives us the array; this only rejects values
 * that are neither.
 */
const repeatable = (name, allowed) =>
  query(name)
    .optional()
    .custom((value) => {
      const values = Array.isArray(value) ? value : [value];
      if (!allowed) return values.every((entry) => typeof entry === "string");
      return values.every((entry) => allowed.includes(entry));
    })
    .withMessage(
      allowed
        ? `${name} must be one of: ${allowed.join(", ")}`
        : `${name} must be text`,
    );

const dateRange = [
  query("from").optional().isISO8601().withMessage("from must be a date"),
  query("to").optional().isISO8601().withMessage("to must be a date"),
];

// ──────────────────────────────── accounts ─────────────────────────────────

exports.startConsent = [
  platformBody(),
  body("redirectUri")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("A redirect address is required")
    .isURL({
      // The desktop client's redirect is a loopback address, which is not a
      // public host and would be refused by the default rules.
      require_tld: false,
      require_protocol: true,
      protocols: ["http", "https"],
      allow_underscores: true,
    })
    .withMessage("redirectUri must be a URL"),
  body("client").optional().isString().trim().isLength({ max: 40 }),
  body("accountId").optional().isMongoId().withMessage("accountId is not valid"),
  body("scopes").optional().isArray().withMessage("scopes must be a list"),
];

exports.completeConsent = [
  body("state")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("The sign-in state is required"),
  body("code")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("The authorization code is required"),
];

/**
 * Starting a sign-in.
 *
 * `userAgent` is the agent the client's webview will present. It is checked
 * for length only: the server cannot know what a given webview reports, and
 * refusing an unfamiliar one would break the flow on a platform nobody
 * anticipated. What it is *used* for — replayed verbatim by the server's
 * browser — is why it is worth carrying at all.
 */
exports.startBrowserLogin = [
  body("platform")
    .isString()
    .trim()
    .isIn(BROWSER_PLATFORMS)
    .withMessage(
      `platform must be one of: ${BROWSER_PLATFORMS.join(", ")}`,
    ),
  body("accountId").optional().isMongoId().withMessage("accountId is not valid"),
  body("client").optional().isString().trim().isLength({ max: 40 }),
  body("userAgent").optional().isString().trim().isLength({ max: 400 }),
];

/**
 * Finishing a sign-in by handing over the captured session.
 *
 * The jar is checked for shape and size only. Whether it is a *session* —
 * whether the cookies that matter are in it, and whether the network still
 * accepts them — is decided in `socialBrowserLoginService`, which replays it
 * in a real browser and looks. A validator cannot answer that, and a
 * validator that pretended to would be the only check some future route
 * remembered to attach.
 *
 * The caps are there because this is the one endpoint in the feature whose
 * body is attacker-shaped: a list of name/value pairs of the client's
 * choosing, stored sealed and replayed into a browser.
 */
exports.completeBrowserLogin = [
  body("sessionId")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("A sign-in reference is required")
    .isLength({ min: 20, max: 200 })
    .withMessage("That sign-in reference is not valid"),
  body("cookies")
    .isArray({ min: 1, max: 400 })
    .withMessage("cookies must be the captured session"),
  body("cookies.*.name")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("Every cookie needs a name")
    .isLength({ max: 256 })
    .withMessage("That cookie name is too long"),
  body("cookies.*.value")
    .exists()
    .withMessage("Every cookie needs a value")
    .isLength({ max: 8192 })
    .withMessage("That cookie value is too long"),
  body("cookies.*.domain").optional().isString().isLength({ max: 256 }),
  body("cookies.*.path").optional().isString().isLength({ max: 256 }),
  body("storage")
    .optional()
    .custom((value) => value && typeof value === "object" && !Array.isArray(value))
    .withMessage("storage must be a map of origin to values"),
  body("userAgent").optional().isString().trim().isLength({ max: 400 }),
];

exports.listAccounts = [
  ...paging,
  query("search").optional().isString().trim().isLength({ max: 200 }),
  repeatable("platform", PLATFORMS),
  query("publishable").optional().isBoolean().toBoolean(),
];

exports.accountId = [mongoIdParam("id", "account id")];

exports.updateAccount = [
  mongoIdParam("id", "account id"),
  body("assetId")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("An assetId is required")
    .isLength({ max: 300 }),
  ...rejectServerOwnedFields,
];

// ───────────────────────────────── posts ───────────────────────────────────

/**
 * A post body, create or update.
 *
 * Deliberately shallow on `media` and `targets`: they are lists of objects
 * whose per-field rules live in the schema and whose cross-field rules live in
 * `socialPostService.normalisePost`, which also decides what a client is
 * allowed to set. Repeating those here as two hundred lines of
 * `body("targets.*.publish.status")` would be a second specification to keep
 * in step with the first.
 */
const postBody = [
  body("id").optional().isString().trim().isLength({ max: 200 }),
  body("name").optional().isString().isLength({ max: 300 }),
  body("description").optional({ nullable: true }).isString(),
  body("caption").optional().isString().isLength({ max: 70000 }),
  body("hashtags").optional().isArray().withMessage("hashtags must be a list"),
  body("mentions").optional().isArray().withMessage("mentions must be a list"),
  body("link").optional({ nullable: true }).isString(),
  body("category").optional({ nullable: true }).isString().isLength({ max: 120 }),
  body("campaignId").optional({ nullable: true }).isString().isLength({ max: 200 }),
  body("media").optional().isArray().withMessage("media must be a list"),
  body("targets").optional().isArray().withMessage("targets must be a list"),
  body("targets.*.platform")
    .optional()
    .isIn(PLATFORMS)
    .withMessage(`Each target's platform must be one of: ${PLATFORMS.join(", ")}`),
  body("status")
    .optional()
    .isIn(POST_STATUSES)
    .withMessage(`status must be one of: ${POST_STATUSES.join(", ")}`),
  body("scheduledAt")
    .optional({ nullable: true })
    .isISO8601()
    .withMessage("scheduledAt must be a date"),
  body("timezone").optional({ nullable: true }).isString().isLength({ max: 80 }),
  ...rejectServerOwnedFields,
];

exports.createPost = postBody;
exports.updatePost = [idParam("id", "post id"), ...postBody];
exports.postId = [idParam("id", "post id")];

exports.listPosts = [
  ...paging,
  ...dateRange,
  query("search").optional().isString().trim().isLength({ max: 200 }),
  repeatable("status", POST_STATUSES),
  repeatable("platform", PLATFORMS),
  repeatable("accountId"),
  repeatable("campaignId"),
  query("category").optional().isString().isLength({ max: 120 }),
  query("sortBy")
    .optional()
    .isIn(["updatedAt", "createdAt", "scheduledAt", "name", "status"])
    .withMessage("sortBy is not a field posts can be sorted by"),
  query("descending").optional().isBoolean(),
];

exports.calendar = [
  query("from").isISO8601().withMessage("from is required and must be a date"),
  query("to").isISO8601().withMessage("to is required and must be a date"),
  repeatable("status", POST_STATUSES),
  repeatable("platform", PLATFORMS),
  repeatable("accountId"),
  repeatable("campaignId"),
  query("search").optional().isString().trim().isLength({ max: 200 }),
];

exports.approval = [
  idParam("id", "post id"),
  body("status")
    .isIn(APPROVAL_STATUSES)
    .withMessage(`status must be one of: ${APPROVAL_STATUSES.join(", ")}`),
  body("note").optional({ nullable: true }).isString().isLength({ max: 2000 }),
];

// ─────────────────────────────── publishing ────────────────────────────────

/**
 * The publish, schedule and retry bodies.
 *
 * `idempotencyKeys` is an object keyed by target id, and it is *optional* here
 * even though it is what prevents duplicate publishing. Required would be
 * wrong: the server mints an operation id either way, and refusing a publish
 * because a key was missing would turn a client bug into a user who cannot
 * post. It is validated as an object so a malformed one is caught.
 */
const publishBody = [
  body("targetIds")
    .isArray({ min: 1 })
    .withMessage("At least one target is required"),
  body("targetIds.*").isString().trim().notEmpty(),
  body("idempotencyKeys")
    .optional()
    .isObject()
    .withMessage("idempotencyKeys must be an object keyed by target id"),
  body("timezone").optional({ nullable: true }).isString().isLength({ max: 80 }),
];

exports.publish = [
  idParam("id", "post id"),
  ...publishBody,
  body("scheduledAt")
    .optional({ nullable: true })
    .isISO8601()
    .withMessage("scheduledAt must be a date"),
];

exports.schedule = [
  idParam("id", "post id"),
  ...publishBody,
  body("scheduledAt")
    .isISO8601()
    .withMessage("scheduledAt is required and must be a date"),
];

exports.retry = [idParam("id", "post id"), ...publishBody];

exports.cancel = [
  idParam("id", "post id"),
  body("targetIds").optional().isArray().withMessage("targetIds must be a list"),
  body("targetIds.*").optional().isString().trim().notEmpty(),
];

/**
 * A media upload.
 *
 * The file itself is checked by multer's limits and by the controller, not
 * here: `express-validator` reads the body, and a missing file is not a body
 * field. `spec` arrives as a JSON string inside multipart form data, which the
 * controller parses — validating it here would mean parsing it twice.
 */
exports.uploadMedia = [
  idParam("id", "post id"),
  body("mediaId")
    .isString()
    .trim()
    .notEmpty()
    .withMessage("A mediaId is required"),
  body("platform").optional().isIn(PLATFORMS).withMessage("platform is not supported"),
];

// ──────────────────────────────── campaigns ────────────────────────────────

const campaignBody = [
  body("id").optional().isString().trim().isLength({ max: 200 }),
  body("name").optional().isString().isLength({ max: 300 }),
  body("description").optional({ nullable: true }).isString(),
  body("status")
    .optional()
    .isIn(CAMPAIGN_STATUSES)
    .withMessage(`status must be one of: ${CAMPAIGN_STATUSES.join(", ")}`),
  body("startDate").optional({ nullable: true }).isISO8601(),
  body("endDate").optional({ nullable: true }).isISO8601(),
  body("platforms").optional().isArray(),
  body("accountIds").optional().isArray(),
  body("plannedBudget").optional({ nullable: true }).isNumeric(),
  ...rejectServerOwnedFields,
];

exports.createCampaign = campaignBody;
exports.updateCampaign = [idParam("id", "campaign id"), ...campaignBody];
exports.campaignId = [idParam("id", "campaign id")];

exports.listCampaigns = [
  ...paging,
  query("search").optional().isString().trim().isLength({ max: 200 }),
  query("status").optional().isIn(CAMPAIGN_STATUSES),
];

// ───────────────────────── history, analytics, settings ────────────────────

exports.history = [
  ...paging,
  ...dateRange,
  query("search").optional().isString().trim().isLength({ max: 200 }),
  repeatable("platform", PLATFORMS),
  repeatable("accountId"),
  repeatable("status", TARGET_STATUSES),
  query("postId").optional().isString().trim().isLength({ max: 200 }),
  query("campaignId").optional().isString().trim().isLength({ max: 200 }),
  query("failuresOnly").optional().isBoolean(),
];

exports.analytics = [
  ...dateRange,
  repeatable("platform", PLATFORMS),
  repeatable("accountId"),
  query("campaignId").optional().isString().trim().isLength({ max: 200 }),
];

exports.postAnalytics = [
  idParam("id", "post id"),
  query("refresh").optional().isBoolean().toBoolean(),
];

exports.updateSettings = [
  body("requireApproval").optional().isBoolean(),
  body("timezone").optional({ nullable: true }).isString().isLength({ max: 80 }),
  body("defaultCategories").optional().isArray(),
  body("analyticsRefreshHours").optional().isInt({ min: 1, max: 168 }).toInt(),
  ...rejectServerOwnedFields,
];

exports.publicMedia = [
  param("token")
    .isString()
    .trim()
    .notEmpty()
    .isLength({ max: 2000 })
    .withMessage("Not found"),
];
