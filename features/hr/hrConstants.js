/**
 * The vocabulary of the HR feature.
 *
 * Kept here rather than inline in each model for the same reason
 * `accountingConstants.js` exists: a value a client may send has to be
 * validated, stored and read back against one list, and three copies of a
 * list of contract kinds will not stay equal.
 *
 * Nothing in this file assumes a country's labour law. Probation lengths,
 * notice periods and leave entitlements are all per contract, because they
 * are negotiated per contract.
 */

/**
 * The kinds of employment a contract can record.
 *
 * `permanent` is the only kind that may have no end date — every other kind
 * is a term, and a term with no end is not a term. The service enforces that;
 * the schema cannot, because it has no way to say "required unless".
 */
const CONTRACT_KINDS = Object.freeze([
  "permanent",
  "fixedTerm",
  "probation",
  "internship",
  "partTime",
  "temporary",
  "freelance",
  "consultancy",
]);

/** The kinds that must carry an end date. Derived, so it cannot drift. */
const TERM_CONTRACT_KINDS = Object.freeze(
  CONTRACT_KINDS.filter((kind) => kind !== "permanent")
);

/**
 * What happens when a contract reaches its end date.
 *
 * `automatic` does not mean the server renews anything on its own — there is
 * no scheduled sweep in this deployment and inventing one here would renew
 * contracts nobody looked at. It records the agreement, and the expiring list
 * is what makes somebody act on it.
 */
const CONTRACT_RENEWALS = Object.freeze(["none", "manual", "automatic"]);

/**
 * The life of a contract.
 *
 * Only four of these are ever **written**: `draft`, `active`, `terminated`,
 * `cancelled`, and `renewed` when a renewal supersedes one. `expiring` and
 * `expired` are **derived from the dates at read time** and are never stored,
 * because a stored "expiring" is wrong the day after it is written unless
 * something sweeps the collection nightly, and nothing here does.
 */
const CONTRACT_STATUSES = Object.freeze([
  "draft",
  "active",
  "expiring",
  "expired",
  "terminated",
  "renewed",
  "cancelled",
]);

/** The statuses a client may set directly. The rest are the service's. */
const SETTABLE_CONTRACT_STATUSES = Object.freeze(["draft", "active"]);

/** The derived statuses. Never stored; computed by `contractStatusOn`. */
const DERIVED_CONTRACT_STATUSES = Object.freeze(["expiring", "expired"]);

/** Why employment ended. Recorded because "terminated" alone is not a fact. */
const TERMINATION_REASONS = Object.freeze([
  "resignation",
  "endOfTerm",
  "dismissal",
  "redundancy",
  "mutualAgreement",
  "retirement",
  "probationFailed",
  "death",
  "other",
]);

/**
 * What a stored employee document is.
 *
 * `other` exists so a company is never blocked by a document kind nobody
 * anticipated; it is not a dumping ground, because the title is required.
 */
const DOCUMENT_KINDS = Object.freeze([
  "nationalId",
  "passport",
  "visa",
  "workPermit",
  "residencePermit",
  "contractCopy",
  "certificate",
  "degree",
  "medical",
  "drivingLicence",
  "cv",
  "bankLetter",
  "other",
]);

/**
 * Whether a document is still usable.
 *
 * Derived from `expiresAt` at read time, exactly as a contract's status is.
 * `valid` covers a document with no expiry at all — a birth certificate does
 * not expire, and calling that "unknown" would put a warning on every list.
 */
const DOCUMENT_STATUSES = Object.freeze([
  "valid",
  "expiringSoon",
  "expired",
]);

/**
 * How long before an expiry date something counts as "soon", when the caller
 * does not say. Thirty days is long enough to renew a passport appointment
 * and short enough that the list is not everything.
 */
const DEFAULT_EXPIRY_WINDOW_DAYS = 30;

/**
 * How long before a contract's end date it counts as expiring, when the
 * contract itself does not say. Longer than a document's window because a
 * renewal has to be negotiated, not just booked.
 */
const DEFAULT_RENEWAL_NOTICE_DAYS = 60;

/**
 * Where the work happens, which is not the same question as where the office
 * is: a remote role still has a country for tax and time-zone reasons.
 */
const WORK_MODES = Object.freeze(["onsite", "hybrid", "remote"]);

/**
 * The life of a job posting.
 *
 * `published` is the only one a candidate can see, and the public routes 404
 * on everything else rather than 403 — a 403 would confirm that an
 * unannounced position exists, which is exactly what guessing a URL is for.
 */
const POSTING_STATUSES = Object.freeze([
  "draft",
  "published",
  "paused",
  "closed",
  "filled",
]);

/**
 * Education, coarsely. Deliberately coarse: a finer list invites a filter that
 * screens out the self-taught engineer who would have been the best hire.
 */
const EDUCATION_LEVELS = Object.freeze([
  "none",
  "highSchool",
  "diploma",
  "bachelor",
  "master",
  "doctorate",
]);

/**
 * How an application arrived.
 *
 * Worth recording because it is the only way to learn whether the careers site
 * is doing anything: a pipeline full of `manual` entries means the site is
 * decoration.
 */
const APPLICATION_SOURCES = Object.freeze([
  "website",
  "referral",
  "manual",
  "import",
  "agency",
]);

/**
 * Where an application has got to, apart from which stage it is in.
 *
 * Stage and status answer different questions — "how far along" and "is this
 * still live" — and collapsing them into one list is how a refused candidate
 * ends up stuck in the Interview column forever.
 */
const APPLICATION_STATUSES = Object.freeze([
  "active",
  "hired",
  "refused",
  "withdrawn",
]);

/** Why a candidate was turned down. Recorded so a count means something. */
const REFUSE_REASONS = Object.freeze([
  "notQualified",
  "experienceMismatch",
  "salaryExpectations",
  "locationMismatch",
  "withdrewApplication",
  "positionClosed",
  "hiredElsewhere",
  "duplicateApplication",
  "other",
]);

/**
 * The stages a company starts with when it has never configured any.
 *
 * Seeded rather than assumed: they are rows the company can rename, reorder or
 * delete. The two flags matter more than the names — something has to say
 * which column means hired, or the hire date comes from nowhere.
 */
const DEFAULT_APPLICATION_STAGES = Object.freeze([
  { name: "New", order: 0, isDefaultStage: true },
  { name: "Screening", order: 1 },
  { name: "Interview", order: 2 },
  { name: "Technical", order: 3 },
  { name: "Offer", order: 4 },
  { name: "Hired", order: 5, isHiredStage: true },
  { name: "Refused", order: 6, isRefusedStage: true, isFolded: true },
]);

/** The colour themes the careers site template offers. */
const CAREERS_THEMES = Object.freeze(["light", "dark", "auto"]);

/**
 * The input kinds a posting's extra application question may use.
 *
 * Short on purpose. Every kind here has to be rendered by the server-side
 * template, validated on submission and shown in the Flutter client, so each
 * addition is three jobs, and a free-text question answers most needs.
 */
const FORM_FIELD_KINDS = Object.freeze([
  "text",
  "longText",
  "number",
  "date",
  "select",
  "boolean",
  "url",
]);

/**
 * The resources this feature's permissions are expressed in.
 *
 * In lockstep with `core/access/permissionModel.js` (RESOURCE_TYPES) and
 * Flutter's `ResourceType`. A value present on one side only is dropped
 * silently when permissions are saved, so the three lists are checked by
 * `features/hr/hrConstants.test.js`.
 */
const RESOURCES = Object.freeze({
  CONTRACT: "employmentContract",
  DOCUMENT: "employeeDocument",
  JOB_POSTING: "jobPosting",
  JOB_APPLICATION: "jobApplication",
  CAREERS_SITE: "careersSite",
});

module.exports = {
  WORK_MODES,
  POSTING_STATUSES,
  EDUCATION_LEVELS,
  APPLICATION_SOURCES,
  APPLICATION_STATUSES,
  REFUSE_REASONS,
  DEFAULT_APPLICATION_STAGES,
  CAREERS_THEMES,
  FORM_FIELD_KINDS,
  CONTRACT_KINDS,
  TERM_CONTRACT_KINDS,
  CONTRACT_RENEWALS,
  CONTRACT_STATUSES,
  SETTABLE_CONTRACT_STATUSES,
  DERIVED_CONTRACT_STATUSES,
  TERMINATION_REASONS,
  DOCUMENT_KINDS,
  DOCUMENT_STATUSES,
  DEFAULT_EXPIRY_WINDOW_DAYS,
  DEFAULT_RENEWAL_NOTICE_DAYS,
  RESOURCES,
};
