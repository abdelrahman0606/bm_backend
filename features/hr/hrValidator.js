const { body, param, query } = require("express-validator");

const {
  CONTRACT_KINDS,
  CONTRACT_RENEWALS,
  CONTRACT_STATUSES,
  SETTABLE_CONTRACT_STATUSES,
  TERMINATION_REASONS,
  DOCUMENT_KINDS,
  DOCUMENT_STATUSES,
  WORK_MODES,
  POSTING_STATUSES,
  EDUCATION_LEVELS,
  APPLICATION_SOURCES,
  APPLICATION_STATUSES,
  REFUSE_REASONS,
} = require("./hrConstants");

/**
 * Request validation for the HR API.
 *
 * **Every optional field here is `optional(NULLABLE)`, not `.optional()`.**
 * That is not a style choice. `.optional()` on its own skips `undefined` and
 * nothing else, so an explicit `null` falls straight through to `.isString()`
 * and fails with "Invalid value" — and the Flutter client sends whole model
 * objects, every absent field of which is a `null`. That exact mistake has
 * already cost this project two bugs: once in `userValidator`, then again in
 * `companyValidator`, where it broke creating, editing *and* deleting a
 * company at the same time. The house pattern is the one `userValidator`
 * settled on, and it is used here from the first line rather than after the
 * third bug report.
 */
const NULLABLE = { values: "null" };

/** An id that, when present, has to look like one. */
const optionalId = (field) =>
  body(field).optional(NULLABLE).isString().withMessage(`${field} must be an id`);

const optionalDate = (field) =>
  body(field)
    .optional(NULLABLE)
    .isISO8601()
    .withMessage(`${field} must be a date`);

const optionalText = (field) =>
  body(field).optional(NULLABLE).isString().withMessage(`${field} must be text`);

const optionalCount = (field) =>
  body(field)
    .optional(NULLABLE)
    .isFloat({ min: 0 })
    .withMessage(`${field} cannot be negative`);

/**
 * The fields shared by creating and renewing a contract.
 *
 * `status` accepts only the two a client may set. The server refuses the rest
 * anyway — `contractService` throws on them — but refusing here produces the
 * field-level error the client's form knows how to show, instead of a bare
 * 400 with a sentence in it.
 */
/** The term: required when a contract is written, optional when it is edited. */
const contractTermRequired = [
  body("kind")
    .notEmpty()
    .withMessage("kind is required")
    .bail()
    .isIn(CONTRACT_KINDS)
    .withMessage(`kind must be one of: ${CONTRACT_KINDS.join(", ")}`),
  body("startDate")
    .notEmpty()
    .withMessage("startDate is required")
    .bail()
    .isISO8601()
    .withMessage("startDate must be a date"),
];

const contractTermOptional = [
  body("kind")
    .optional(NULLABLE)
    .isIn(CONTRACT_KINDS)
    .withMessage(`kind must be one of: ${CONTRACT_KINDS.join(", ")}`),
  optionalDate("startDate"),
];

/** Everything else a contract carries. Identical in both variants. */
const contractRest = [
  optionalDate("endDate"),
  optionalDate("probationEndDate"),
  optionalDate("signedAt"),
  optionalText("contractNumber"),
  optionalText("jobTitle"),
  optionalText("notes"),
  optionalId("departmentId"),
  optionalId("branchId"),
  optionalId("managerUserId"),
  optionalId("profileId"),
  optionalCount("noticePeriodDays"),
  optionalCount("renewalNoticeDays"),
  optionalCount("workingHoursPerWeek"),
  optionalCount("annualLeaveDays"),
  body("renewal")
    .optional(NULLABLE)
    .isIn(CONTRACT_RENEWALS)
    .withMessage(`renewal must be one of: ${CONTRACT_RENEWALS.join(", ")}`),
  body("status")
    .optional(NULLABLE)
    .isIn(SETTABLE_CONTRACT_STATUSES)
    .withMessage(
      `status can only be set to: ${SETTABLE_CONTRACT_STATUSES.join(", ")}`
    ),
  body("signedByEmployee").optional(NULLABLE).isBoolean(),
  body("signedByCompany").optional(NULLABLE).isBoolean(),
  body("attachments")
    .optional(NULLABLE)
    .isArray()
    .withMessage("attachments must be a list"),
  body("attachments.*.fileId")
    .optional(NULLABLE)
    .isString()
    .withMessage("each attachment needs a fileId"),
  body("wageReference")
    .optional(NULLABLE)
    .isObject()
    .withMessage("wageReference must be an object"),
];

const validateContractCreate = [
  body("userId").notEmpty().withMessage("userId is required"),
  ...contractTermRequired,
  ...contractRest,
];

/**
 * Updating a contract.
 *
 * `kind` and `startDate` are optional here and required above: a PUT that
 * moves only the job title must not have to resend the term, and the service
 * merges what it is given onto what is stored before checking the shape.
 */
const validateContractUpdate = [
  param("id").notEmpty().withMessage("id is required"),
  ...contractTermOptional,
  ...contractRest,
];

const validateContractRenew = [
  param("id").notEmpty().withMessage("id is required"),
  ...contractTermRequired,
  ...contractRest,
];

const validateContractTerminate = [
  param("id").notEmpty().withMessage("id is required"),
  body("terminationReason")
    .notEmpty()
    .withMessage("terminationReason is required")
    .bail()
    .isIn(TERMINATION_REASONS)
    .withMessage(
      `terminationReason must be one of: ${TERMINATION_REASONS.join(", ")}`
    ),
  optionalDate("terminationDate"),
  optionalDate("terminationNoticeGivenAt"),
  optionalText("terminationNote"),
];

const validateContractListing = [
  query("userId").optional(NULLABLE).isString(),
  query("kind").optional(NULLABLE).isIn(CONTRACT_KINDS),
  query("status").optional(NULLABLE).isIn(CONTRACT_STATUSES),
  query("limit").optional(NULLABLE).isInt({ min: 1, max: 200 }),
  query("skip").optional(NULLABLE).isInt({ min: 0 }),
];

/**
 * The roster.
 *
 * `contractStatus` takes `"none"` as well as the real statuses: "who has no
 * contract filed" is the question this screen is most often opened to answer,
 * and it is not a status a contract can be in.
 */
const validateEmployeeListing = [
  query("search").optional(NULLABLE).isString(),
  query("contractStatus")
    .optional(NULLABLE)
    .isIn([...CONTRACT_STATUSES, "none"])
    .withMessage("contractStatus is not a status"),
  query("hasContract").optional(NULLABLE).isBoolean(),
  query("skip").optional(NULLABLE).isInt({ min: 0 }),
  query("limit").optional(NULLABLE).isInt({ min: 1, max: 100 }),
  query("year").optional(NULLABLE).isInt({ min: 1970, max: 9999 }),
  query("withinDays").optional(NULLABLE).isInt({ min: 0, max: 3650 }),
];

/** One employee's record, by their user id. */
const validateEmployeeFile = [
  param("userId").notEmpty().withMessage("userId is required"),
  query("year").optional(NULLABLE).isInt({ min: 1970, max: 9999 }),
];

const validateExpiryWindow = [
  query("withinDays").optional(NULLABLE).isInt({ min: 0, max: 3650 }),
];

const documentIdentityRequired = [
  body("kind")
    .notEmpty()
    .withMessage("kind is required")
    .bail()
    .isIn(DOCUMENT_KINDS)
    .withMessage(`kind must be one of: ${DOCUMENT_KINDS.join(", ")}`),
  body("title").trim().notEmpty().withMessage("title is required"),
];

const documentIdentityOptional = [
  body("kind")
    .optional(NULLABLE)
    .isIn(DOCUMENT_KINDS)
    .withMessage(`kind must be one of: ${DOCUMENT_KINDS.join(", ")}`),
  body("title")
    .optional(NULLABLE)
    .trim()
    .notEmpty()
    .withMessage("title cannot be empty"),
];

const documentRest = [
  optionalText("number"),
  optionalText("issuingAuthority"),
  optionalText("issuingCountry"),
  optionalText("notes"),
  optionalText("fileId"),
  optionalText("fileName"),
  optionalCount("fileSize"),
  optionalDate("issuedAt"),
  optionalDate("expiresAt"),
  body("isVisibleToEmployee").optional(NULLABLE).isBoolean(),
];

const validateDocumentCreate = [
  body("userId").notEmpty().withMessage("userId is required"),
  ...documentIdentityRequired,
  ...documentRest,
];

const validateDocumentUpdate = [
  param("id").notEmpty().withMessage("id is required"),
  ...documentIdentityOptional,
  ...documentRest,
];

/**
 * The company's documents.
 *
 * `userId` is a **query** filter here — "show me this person's paperwork" is
 * the usual way the screen is used, but the screen also opens on everybody.
 */
const validateDocumentListing = [
  query("userId").optional(NULLABLE).isString(),
  query("kind").optional(NULLABLE).isIn(DOCUMENT_KINDS),
  query("status").optional(NULLABLE).isIn(DOCUMENT_STATUSES),
  query("search").optional(NULLABLE).isString(),
  query("limit").optional(NULLABLE).isInt({ min: 1, max: 200 }),
  query("skip").optional(NULLABLE).isInt({ min: 0 }),
  query("withinDays").optional(NULLABLE).isInt({ min: 0, max: 3650 }),
];

/**
 * One employee's documents, under `/employees/:userId/documents`.
 *
 * Here `userId` is the path, and required. This is what
 * `validateDocumentListing` used to be — which is why the company-wide
 * listing could not be served: its validator demanded a path parameter the
 * route does not have.
 */
const validateEmployeeDocuments = [
  param("userId").notEmpty().withMessage("userId is required"),
  query("kind").optional(NULLABLE).isIn(DOCUMENT_KINDS),
  query("withinDays").optional(NULLABLE).isInt({ min: 0, max: 3650 }),
];


// ── Recruitment ─────────────────────────────────────────────────────────────

const postingBody = [
  optionalText("summary"),
  optionalText("description"),
  optionalText("location"),
  optionalText("country"),
  optionalText("city"),
  optionalText("departmentName"),
  optionalText("salaryPeriod"),
  optionalText("slug"),
  optionalId("departmentId"),
  optionalId("branchId"),
  optionalId("recruiterUserId"),
  optionalId("hiringManagerUserId"),
  optionalCount("experienceYearsMin"),
  optionalCount("experienceYearsMax"),
  optionalCount("openings"),
  optionalCount("salaryRangeMin"),
  optionalCount("salaryRangeMax"),
  optionalText("salaryCurrency"),
  optionalDate("closesAt"),
  body("salaryIsPublic").optional(NULLABLE).isBoolean(),
  body("employmentKind")
    .optional(NULLABLE)
    .isIn(CONTRACT_KINDS)
    .withMessage(`employmentKind must be one of: ${CONTRACT_KINDS.join(", ")}`),
  body("workMode")
    .optional(NULLABLE)
    .isIn(WORK_MODES)
    .withMessage(`workMode must be one of: ${WORK_MODES.join(", ")}`),
  body("educationLevel")
    .optional(NULLABLE)
    .isIn(EDUCATION_LEVELS)
    .withMessage(`educationLevel must be one of: ${EDUCATION_LEVELS.join(", ")}`),
  body("responsibilities").optional(NULLABLE).isArray(),
  body("requirements").optional(NULLABLE).isArray(),
  body("niceToHave").optional(NULLABLE).isArray(),
  body("benefits").optional(NULLABLE).isArray(),
  body("applicationFormFields").optional(NULLABLE).isArray(),
];

const validatePostingCreate = [
  body("title").trim().notEmpty().withMessage("title is required"),
  ...postingBody,
];

const validatePostingUpdate = [
  param("id").notEmpty().withMessage("id is required"),
  body("title").optional(NULLABLE).trim().notEmpty().withMessage("title cannot be empty"),
  ...postingBody,
];

const validatePostingListing = [
  query("status").optional(NULLABLE).isIn(POSTING_STATUSES),
  query("departmentId").optional(NULLABLE).isString(),
  query("isPublic").optional(NULLABLE).isBoolean(),
  query("limit").optional(NULLABLE).isInt({ min: 1, max: 200 }),
  query("skip").optional(NULLABLE).isInt({ min: 0 }),
];

const validateStageCreate = [
  body("name").trim().notEmpty().withMessage("name is required"),
  optionalText("publicName"),
  optionalText("colour"),
  optionalId("postingId"),
  body("order").optional(NULLABLE).isInt(),
  body("isDefaultStage").optional(NULLABLE).isBoolean(),
  body("isHiredStage").optional(NULLABLE).isBoolean(),
  body("isRefusedStage").optional(NULLABLE).isBoolean(),
  body("isFolded").optional(NULLABLE).isBoolean(),
];

const validateStageUpdate = [
  param("id").notEmpty().withMessage("id is required"),
  body("name").optional(NULLABLE).trim().notEmpty().withMessage("name cannot be empty"),
  ...validateStageCreate.slice(1),
];

const validateStageReorder = [
  body("order")
    .isArray({ min: 1 })
    .withMessage("order must be a list of stage ids"),
];

/**
 * An application filed by an HR user.
 *
 * The public form does **not** go through this: its body is not the client's
 * model, and `applicationService` validates it itself with the posting's own
 * field list in hand — which is the only way a per-posting question can be
 * checked at all.
 */
const validateApplicationCreate = [
  body("postingId").notEmpty().withMessage("postingId is required"),
  body("fullName").trim().notEmpty().withMessage("fullName is required"),
  body("email").isEmail().withMessage("a valid email address is required"),
  optionalText("phone"),
  optionalText("country"),
  optionalText("city"),
  optionalText("linkedIn"),
  optionalText("portfolio"),
  optionalText("coverLetter"),
  optionalText("cvFileId"),
  optionalText("cvFileName"),
  optionalText("salaryCurrency"),
  optionalCount("expectedSalary"),
  optionalCount("noticePeriodDays"),
  optionalDate("availableFrom"),
  optionalId("referredByUserId"),
  body("source")
    .optional(NULLABLE)
    .isIn(APPLICATION_SOURCES)
    .withMessage(`source must be one of: ${APPLICATION_SOURCES.join(", ")}`),
];

const validateApplicationMove = [
  param("id").notEmpty().withMessage("id is required"),
  body("stageId").notEmpty().withMessage("stageId is required"),
  optionalText("note"),
];

const validateApplicationRefuse = [
  param("id").notEmpty().withMessage("id is required"),
  body("reason")
    .notEmpty()
    .withMessage("reason is required")
    .bail()
    .isIn(REFUSE_REASONS)
    .withMessage(`reason must be one of: ${REFUSE_REASONS.join(", ")}`),
  optionalText("note"),
];

const validateApplicationListing = [
  query("postingId").optional(NULLABLE).isString(),
  query("stageId").optional(NULLABLE).isString(),
  query("status").optional(NULLABLE).isIn(APPLICATION_STATUSES),
  query("search").optional(NULLABLE).isString(),
  query("limit").optional(NULLABLE).isInt({ min: 1, max: 200 }),
  query("skip").optional(NULLABLE).isInt({ min: 0 }),
];

/**
 * The careers site customization.
 *
 * Only the shape is checked here. The **values** are sanitized by
 * `careersService`, which is where a colour is forced to a hex literal and a
 * link to http(s) — because those two end up in a stylesheet and an `href` on
 * a page strangers load, and that is a question about the destination, not
 * about the field's type.
 */
const validateCareersSite = [
  body("isEnabled").optional(NULLABLE).isBoolean(),
  optionalText("slug"),
  body("branding").optional(NULLABLE).isObject(),
  body("content").optional(NULLABLE).isObject(),
  body("contact").optional(NULLABLE).isObject(),
  body("seo").optional(NULLABLE).isObject(),
  body("form").optional(NULLABLE).isObject(),
];

module.exports = {
  NULLABLE,
  validateContractCreate,
  validateContractUpdate,
  validateContractRenew,
  validateContractTerminate,
  validateContractListing,
  validateEmployeeListing,
  validateEmployeeFile,
  validateExpiryWindow,
  validateDocumentCreate,
  validateDocumentUpdate,
  validateDocumentListing,
  validateEmployeeDocuments,
  validatePostingCreate,
  validatePostingUpdate,
  validatePostingListing,
  validateStageCreate,
  validateStageUpdate,
  validateStageReorder,
  validateApplicationCreate,
  validateApplicationMove,
  validateApplicationRefuse,
  validateApplicationListing,
  validateCareersSite,
};
