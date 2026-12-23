const { body, param, query } = require("express-validator");

const {
  ACCOUNT_TYPE_NAMES,
  ENTRY_KINDS,
  SOURCE_TYPES,
  PERIOD_LENGTHS,
  PERIOD_KINDS,
  SEQUENCE_KEYS,
  SEQUENCE_RESETS,
  MAX_CURRENCY_PRECISION,
  COMPONENT_KINDS,
  COMPONENT_CALCULATIONS,
  EMPLOYMENT_STATUSES,
  PAY_FREQUENCIES,
  PAYMENT_METHODS,
  REVISION_REASONS,
  REQUEST_STATUSES,
  LEAVE_PAY_KINDS,
  LEAVE_ACCRUALS,
  OVERTIME_KINDS,
  LOAN_STATUSES,
  RECOVERY_METHODS,
  PAYROLL_RUN_STATUSES,
  PARTY_KINDS,
  DOCUMENT_STATUSES,
  EXPENSE_STATUSES,
  PAYMENT_DIRECTIONS,
  PAYMENT_STATUSES,
  SETTLEMENT_SOURCES,
  TAX_MODES,
} = require("./accountingConstants");
const { isAmount } = require("./money");

/**
 * Request validation for the accounting API.
 *
 * This layer checks *shape* — a field is present, a code is three letters, an
 * amount is a readable decimal. It deliberately does not check accounting
 * rules: whether an entry balances, whether a period is open, whether an
 * account is postable. Those depend on stored state, they are the services'
 * job, and duplicating them here would give two answers that could drift.
 *
 * Amounts are accepted as strings or numbers and checked with the same parser
 * the services use, so anything that passes here is something `decimal()` can
 * read exactly.
 */

const amount = (field, { optional = false } = {}) => {
  const chain = body(field);
  return (optional ? chain.optional({ nullable: true }) : chain)
    .custom((value) => isAmount(value))
    .withMessage(`${field} must be a decimal amount`);
};

const currencyCode = (field, { optional = false, location = body } = {}) => {
  const chain = location(field);
  return (optional ? chain.optional({ nullable: true, checkFalsy: true }) : chain)
    .isString()
    .trim()
    .isLength({ min: 3, max: 3 })
    .withMessage(`${field} must be a three-letter currency code`);
};

const objectId = (field, { optional = false, location = body } = {}) => {
  const chain = location(field);
  return (optional ? chain.optional({ nullable: true, checkFalsy: true }) : chain)
    .isMongoId()
    .withMessage(`${field} must be a valid id`);
};

const idParam = [param("id").isMongoId().withMessage("Invalid id")];

const listing = [
  query("limit").optional().isInt({ min: 1, max: 2000 }).toInt(),
  query("skip").optional().isInt({ min: 0 }).toInt(),
  query("from").optional().isISO8601().withMessage("from must be a date"),
  query("to").optional().isISO8601().withMessage("to must be a date"),
];

// ── Settings ────────────────────────────────────────────────────────────────

const createSettings = [
  currencyCode("baseCurrency"),
  body("currencyPrecision")
    .optional()
    .isInt({ min: 0, max: MAX_CURRENCY_PRECISION })
    .toInt(),
  body("fiscalYearStartMonth").optional().isInt({ min: 1, max: 12 }).toInt(),
  body("fiscalYearStartDay").optional().isInt({ min: 1, max: 28 }).toInt(),
  body("periodLength").optional().isIn(PERIOD_LENGTHS),
  body("legalName").optional().isString().trim().isLength({ max: 300 }),
  body("taxIdentifier").optional().isString().trim().isLength({ max: 100 }),
  body("paymentMethods").optional().isArray(),
  body("paymentMethods.*.code").optional().isString().trim().notEmpty(),
  body("paymentMethods.*.name").optional().isString().trim().notEmpty(),
  body("paymentMethods.*.settlesVia").optional().isIn(["cash", "bank", "other"]),
];

const updateSettings = [
  body("currencyPrecision")
    .optional()
    .isInt({ min: 0, max: MAX_CURRENCY_PRECISION })
    .toInt(),
  body("fiscalYearStartMonth").optional().isInt({ min: 1, max: 12 }).toInt(),
  body("fiscalYearStartDay").optional().isInt({ min: 1, max: 28 }).toInt(),
  body("periodLength").optional().isIn(PERIOD_LENGTHS),
  body("lockDate").optional({ nullable: true }).isISO8601(),
  body("requireJournalApproval").optional().isBoolean().toBoolean(),
  body("defaultAccounts").optional().isObject(),
  body("payrollPolicy").optional().isObject(),
  body("payrollPolicy.prorationBasis")
    .optional()
    .isIn(["calendarDays", "scheduledWorkingDays", "fixedDivisor"]),
  body("payrollPolicy.fixedDivisor").optional().isInt({ min: 1, max: 31 }).toInt(),
  body("payrollPolicy.deductAbsence").optional().isBoolean().toBoolean(),
  body("payrollPolicy.absenceDeductionMultiplier")
    .optional()
    .isFloat({ min: 0, max: 10 })
    .toFloat(),
  body("payrollPolicy.deductUnpaidLeave").optional().isBoolean().toBoolean(),
  body("payrollPolicy.roundingMode")
    .optional()
    .isIn(["HALF_UP", "HALF_EVEN", "ROUND_DOWN"]),
  body("paymentMethods").optional().isArray(),
];

// ── Currencies and rates ────────────────────────────────────────────────────

const createCurrency = [
  currencyCode("code"),
  body("name").isString().trim().notEmpty().withMessage("A currency name is required"),
  body("symbol").optional().isString().trim().isLength({ max: 8 }),
  body("symbolPosition").optional().isIn(["before", "after"]),
  body("precision").optional().isInt({ min: 0, max: MAX_CURRENCY_PRECISION }).toInt(),
  body("isActive").optional().isBoolean().toBoolean(),
];

const updateCurrency = [
  ...idParam,
  body("name").optional().isString().trim().notEmpty(),
  body("symbol").optional().isString().trim().isLength({ max: 8 }),
  body("symbolPosition").optional().isIn(["before", "after"]),
  body("precision").optional().isInt({ min: 0, max: MAX_CURRENCY_PRECISION }).toInt(),
  body("isActive").optional().isBoolean().toBoolean(),
];

const recordRate = [
  currencyCode("fromCurrency"),
  currencyCode("toCurrency"),
  amount("rate"),
  body("asOf").optional().isISO8601().withMessage("asOf must be a date"),
  body("source").optional().isString().trim().isLength({ max: 100 }),
  body("note").optional().isString().trim().isLength({ max: 500 }),
];

const listRates = [
  ...listing,
  currencyCode("fromCurrency", { optional: true, location: query }),
  currencyCode("toCurrency", { optional: true, location: query }),
];

// ── Fiscal years and periods ────────────────────────────────────────────────

const createFiscalYear = [
  body("startYear").isInt({ min: 1970, max: 2200 }).toInt(),
  body("code").optional().isString().trim().isLength({ max: 40 }),
];

const listPeriods = [
  query("fiscalYearId").optional().isMongoId(),
  query("kind").optional().isIn(PERIOD_KINDS),
  query("status").optional().isIn(["open", "closed"]),
];

const periodDecision = [
  ...idParam,
  body("note").optional().isString().trim().isLength({ max: 500 }),
];

// ── Chart of accounts ───────────────────────────────────────────────────────

const createAccount = [
  body("code").isString().trim().notEmpty().isLength({ max: 40 })
    .withMessage("An account code is required"),
  body("name").isString().trim().notEmpty().isLength({ max: 200 })
    .withMessage("An account name is required"),
  body("type").isIn(ACCOUNT_TYPE_NAMES).withMessage("Unknown account type"),
  objectId("parentId", { optional: true }),
  currencyCode("currency", { optional: true }),
  objectId("branchId", { optional: true }),
  body("description").optional().isString().trim().isLength({ max: 1000 }),
  body("isActive").optional().isBoolean().toBoolean(),
];

const updateAccount = [
  ...idParam,
  body("code").optional().isString().trim().notEmpty().isLength({ max: 40 }),
  body("name").optional().isString().trim().notEmpty().isLength({ max: 200 }),
  body("type").optional().isIn(ACCOUNT_TYPE_NAMES),
  currencyCode("currency", { optional: true }),
  objectId("branchId", { optional: true }),
  body("description").optional().isString().trim().isLength({ max: 1000 }),
  body("isActive").optional().isBoolean().toBoolean(),
];

const moveAccount = [...idParam, objectId("parentId", { optional: true })];

const listAccounts = [
  ...listing,
  query("type").optional().isIn(ACCOUNT_TYPE_NAMES),
  query("group").optional().isIn(["asset", "liability", "equity", "revenue", "expense"]),
  query("includeInactive").optional().isBoolean().toBoolean(),
  query("postableOnly").optional().isBoolean().toBoolean(),
  query("search").optional().isString().trim().isLength({ max: 200 }),
];

// ── Journal entries ─────────────────────────────────────────────────────────

/**
 * A journal entry's lines.
 *
 * Two lines minimum is checked here because it is shape, not accounting: a
 * single-line "entry" is not an entry in a double-entry system, and catching
 * it before the service saves a round trip. Whether the two sides are *equal*
 * is the service's call, because only it knows the exchange rates.
 */
const entryLines = [
  body("lines").isArray({ min: 2 })
    .withMessage("A journal entry needs at least two lines"),
  body("lines.*.accountId").isMongoId().withMessage("Every line needs an account"),
  body("lines.*.debit")
    .optional({ nullable: true })
    .custom((value) => isAmount(value))
    .withMessage("A line's debit must be a decimal amount"),
  body("lines.*.credit")
    .optional({ nullable: true })
    .custom((value) => isAmount(value))
    .withMessage("A line's credit must be a decimal amount"),
  currencyCode("lines.*.currency", { optional: true }),
  objectId("lines.*.branchId", { optional: true }),
  objectId("lines.*.departmentId", { optional: true }),
  objectId("lines.*.costCenterId", { optional: true }),
  objectId("lines.*.employeeId", { optional: true }),
  body("lines.*.memo").optional().isString().trim().isLength({ max: 500 }),
];

const createEntry = [
  body("date").optional().isISO8601().withMessage("date must be a date"),
  body("kind").optional().isIn(ENTRY_KINDS),
  currencyCode("currency", { optional: true }),
  body("description").optional().isString().trim().isLength({ max: 1000 }),
  body("reference").optional().isString().trim().isLength({ max: 200 }),
  body("source.type").optional().isIn(SOURCE_TYPES),
  objectId("source.id", { optional: true }),
  ...entryLines,
];

const updateEntry = [
  ...idParam,
  body("date").optional().isISO8601(),
  body("kind").optional().isIn(ENTRY_KINDS),
  currencyCode("currency", { optional: true }),
  body("description").optional().isString().trim().isLength({ max: 1000 }),
  body("reference").optional().isString().trim().isLength({ max: 200 }),
  body("lines").optional().isArray({ min: 2 }),
  body("lines.*.accountId").optional().isMongoId(),
  body("lines.*.debit")
    .optional({ nullable: true })
    .custom((value) => isAmount(value)),
  body("lines.*.credit")
    .optional({ nullable: true })
    .custom((value) => isAmount(value)),
];

const postEntry = [
  ...idParam,
  body("note").optional().isString().trim().isLength({ max: 500 }),
];

const reverseEntry = [
  ...idParam,
  body("date").optional().isISO8601(),
  body("reason").optional().isString().trim().isLength({ max: 500 }),
];

const listEntries = [
  ...listing,
  query("status").optional().isIn(["draft", "posted", "reversed"]),
  query("kind").optional().isIn(ENTRY_KINDS),
  query("accountId").optional().isMongoId(),
  query("branchId").optional().isMongoId(),
  query("departmentId").optional().isMongoId(),
  query("sourceType").optional().isIn(SOURCE_TYPES),
  query("sourceId").optional().isMongoId(),
  query("search").optional().isString().trim().isLength({ max: 200 }),
];

// ── Ledger and reports ──────────────────────────────────────────────────────

const generalLedger = [
  ...listing,
  query("accountId").isMongoId().withMessage("A ledger needs an account"),
  query("branchId").optional().isMongoId(),
  query("departmentId").optional().isMongoId(),
  query("costCenterId").optional().isMongoId(),
];

const trialBalance = [
  ...listing,
  query("branchId").optional().isMongoId(),
  query("departmentId").optional().isMongoId(),
  query("costCenterId").optional().isMongoId(),
];

const configureSequence = [
  param("key").isIn(SEQUENCE_KEYS).withMessage("Unknown sequence"),
  body("prefix").optional().isString().trim().isLength({ max: 20 }),
  body("suffix").optional().isString().trim().isLength({ max: 20 }),
  body("padding").optional().isInt({ min: 1, max: 12 }).toInt(),
  body("resetPolicy").optional().isIn(SEQUENCE_RESETS),
];


// ════════════════════════════════════════════════════════════════════════════
// Phase 2: org records, employee finance, salaries, loans, leave, overtime
// ════════════════════════════════════════════════════════════════════════════

const createBranch = [
  body("code").isString().trim().notEmpty().isLength({ max: 16 }),
  body("name").isString().trim().notEmpty().isLength({ max: 200 }),
  body("alternateName").optional().isString().trim().isLength({ max: 200 }),
  body("address").optional().isString().trim().isLength({ max: 500 }),
  body("phone").optional().isString().trim().isLength({ max: 50 }),
  body("isHeadOffice").optional().isBoolean(),
  body("isActive").optional().isBoolean(),
];

const updateBranch = [
  ...idParam,
  body("code").optional().isString().trim().notEmpty().isLength({ max: 16 }),
  body("name").optional().isString().trim().notEmpty().isLength({ max: 200 }),
  body("alternateName").optional().isString().trim().isLength({ max: 200 }),
  body("address").optional().isString().trim().isLength({ max: 500 }),
  body("phone").optional().isString().trim().isLength({ max: 50 }),
  body("isHeadOffice").optional().isBoolean(),
  body("isActive").optional().isBoolean(),
];

const createDepartment = [
  body("code").isString().trim().notEmpty().isLength({ max: 32 }),
  body("name").isString().trim().notEmpty().isLength({ max: 200 }),
  body("alternateName").optional().isString().trim().isLength({ max: 200 }),
  objectId("parentId", { optional: true }),
  objectId("branchId", { optional: true }),
  objectId("headUserId", { optional: true }),
  body("isActive").optional().isBoolean(),
];

const updateDepartment = [
  ...idParam,
  body("code").optional().isString().trim().notEmpty().isLength({ max: 32 }),
  body("name").optional().isString().trim().notEmpty().isLength({ max: 200 }),
  body("alternateName").optional().isString().trim().isLength({ max: 200 }),
  objectId("branchId", { optional: true }),
  objectId("headUserId", { optional: true }),
  body("isActive").optional().isBoolean(),
];

const saveHolidayCalendar = [
  body("year").isInt({ min: 1970, max: 9999 }).toInt(),
  body("name").optional().isString().trim().isLength({ max: 200 }),
  objectId("branchId", { optional: true }),
  body("days").isArray().withMessage("days must be a list of holidays"),
  body("days.*.date").isISO8601().withMessage("every holiday needs a date"),
  body("days.*.name").isString().trim().notEmpty().isLength({ max: 200 }),
  body("days.*.isHalfDay").optional().isBoolean(),
  body("isActive").optional().isBoolean(),
];

// ── Employee profiles ───────────────────────────────────────────────────────

/** The working schedule, shared by create and update. */
const scheduleFields = (prefix = "workingSchedule") => [
  body(`${prefix}.workDays`).optional().isArray({ min: 1, max: 7 }),
  body(`${prefix}.workDays.*`).optional().isInt({ min: 0, max: 6 }).toInt(),
  body(`${prefix}.hoursPerDay`)
    .optional()
    .custom((value) => isAmount(value))
    .withMessage("hoursPerDay must be a decimal number of hours"),
  body(`${prefix}.shiftStart`).optional().isString().trim().isLength({ max: 10 }),
  body(`${prefix}.shiftEnd`).optional().isString().trim().isLength({ max: 10 }),
  objectId(`${prefix}.holidayCalendarId`, { optional: true }),
];

const payoutFields = (prefix = "payout") => [
  body(`${prefix}.method`).optional().isIn(PAYMENT_METHODS),
  body(`${prefix}.bankName`).optional().isString().trim().isLength({ max: 200 }),
  body(`${prefix}.accountName`).optional().isString().trim().isLength({ max: 200 }),
  body(`${prefix}.accountNumber`).optional().isString().trim().isLength({ max: 64 }),
  body(`${prefix}.iban`).optional().isString().trim().isLength({ max: 64 }),
  body(`${prefix}.swift`).optional().isString().trim().isLength({ max: 32 }),
];

const createEmployee = [
  objectId("userId"),
  body("employeeNumber").optional().isString().trim().isLength({ max: 64 }),
  body("jobTitle").optional().isString().trim().isLength({ max: 200 }),
  objectId("branchId", { optional: true }),
  objectId("departmentId", { optional: true }),
  objectId("managerUserId", { optional: true }),
  body("employmentStatus").optional().isIn(EMPLOYMENT_STATUSES),
  body("hireDate").isISO8601().withMessage("A hire date is required"),
  body("confirmationDate").optional({ nullable: true }).isISO8601(),
  body("payFrequency").optional().isIn(PAY_FREQUENCIES),
  currencyCode("currency", { optional: true }),
  ...scheduleFields(),
  ...payoutFields(),
  body("taxIdentifier").optional().isString().trim().isLength({ max: 100 }),
  body("isTaxExempt").optional().isBoolean(),
  amount("taxRateOverride", { optional: true }),
  body("notes").optional().isString().trim().isLength({ max: 2000 }),
];

const updateEmployee = [
  ...idParam,
  body("employeeNumber").optional().isString().trim().isLength({ max: 64 }),
  body("jobTitle").optional().isString().trim().isLength({ max: 200 }),
  objectId("branchId", { optional: true }),
  objectId("departmentId", { optional: true }),
  objectId("managerUserId", { optional: true }),
  body("employmentStatus").optional().isIn(EMPLOYMENT_STATUSES),
  body("hireDate").optional().isISO8601(),
  body("confirmationDate").optional({ nullable: true }).isISO8601(),
  body("payFrequency").optional().isIn(PAY_FREQUENCIES),
  currencyCode("currency", { optional: true }),
  ...scheduleFields(),
  ...payoutFields(),
  body("taxIdentifier").optional().isString().trim().isLength({ max: 100 }),
  body("isTaxExempt").optional().isBoolean(),
  amount("taxRateOverride", { optional: true }),
  body("notes").optional().isString().trim().isLength({ max: 2000 }),
];

const terminateEmployee = [
  ...idParam,
  body("terminationDate").isISO8601().withMessage("A termination date is required"),
  body("terminationReason").isString().trim().notEmpty().isLength({ max: 500 }),
];

const listEmployees = [
  ...listing,
  query("search").optional().isString().trim().isLength({ max: 200 }),
  objectId("branchId", { optional: true, location: query }),
  objectId("departmentId", { optional: true, location: query }),
  query("employmentStatus").optional().isIn(EMPLOYMENT_STATUSES),
];

// ── Salary ──────────────────────────────────────────────────────────────────

const createSalaryComponent = [
  body("code").isString().trim().notEmpty().isLength({ max: 32 }),
  body("name").isString().trim().notEmpty().isLength({ max: 200 }),
  body("alternateName").optional().isString().trim().isLength({ max: 200 }),
  body("kind").isIn(COMPONENT_KINDS),
  body("calculation").optional().isIn(COMPONENT_CALCULATIONS),
  amount("defaultValue", { optional: true }),
  body("isTaxable").optional().isBoolean(),
  body("isProratable").optional().isBoolean(),
  body("isPartOfOvertimeBase").optional().isBoolean(),
  body("isPartOfEndOfServiceBase").optional().isBoolean(),
  objectId("accountId", { optional: true }),
  body("sortOrder").optional().isInt({ min: 0, max: 100000 }).toInt(),
  body("isBasic").optional().isBoolean(),
  body("isActive").optional().isBoolean(),
];

/**
 * A PATCH, so every field is optional — but the ones that are present are
 * checked exactly as they are on create. Reusing the create chain here would
 * make `code`, `name` and `kind` required to change a sort order.
 */
const updateSalaryComponent = [
  ...idParam,
  body("code").optional().isString().trim().notEmpty().isLength({ max: 32 }),
  body("name").optional().isString().trim().notEmpty().isLength({ max: 200 }),
  body("alternateName").optional().isString().trim().isLength({ max: 200 }),
  body("kind").optional().isIn(COMPONENT_KINDS),
  body("calculation").optional().isIn(COMPONENT_CALCULATIONS),
  amount("defaultValue", { optional: true }),
  body("isTaxable").optional().isBoolean(),
  body("isProratable").optional().isBoolean(),
  body("isPartOfOvertimeBase").optional().isBoolean(),
  body("isPartOfEndOfServiceBase").optional().isBoolean(),
  objectId("accountId", { optional: true }),
  body("sortOrder").optional().isInt({ min: 0, max: 100000 }).toInt(),
  body("isBasic").optional().isBoolean(),
  body("isActive").optional().isBoolean(),
];

const createSalaryStructure = [
  body("code").isString().trim().notEmpty().isLength({ max: 32 }),
  body("name").isString().trim().notEmpty().isLength({ max: 200 }),
  body("alternateName").optional().isString().trim().isLength({ max: 200 }),
  currencyCode("currency"),
  body("lines").isArray({ min: 1 }).withMessage("A structure needs at least one component"),
  objectId("lines.*.componentId"),
  body("lines.*.value").optional({ nullable: true }).custom((value) => isAmount(value)),
  body("lines.*.calculation").optional({ nullable: true }).isIn(COMPONENT_CALCULATIONS),
  body("lines.*.sortOrder").optional().isInt({ min: 0, max: 100000 }).toInt(),
  body("isActive").optional().isBoolean(),
];

const updateSalaryStructure = [
  ...idParam,
  body("code").optional().isString().trim().notEmpty().isLength({ max: 32 }),
  body("name").optional().isString().trim().notEmpty().isLength({ max: 200 }),
  currencyCode("currency", { optional: true }),
  body("lines").optional().isArray({ min: 1 }),
  objectId("lines.*.componentId", { optional: true }),
  body("lines.*.value").optional({ nullable: true }).custom((value) => isAmount(value)),
  body("lines.*.calculation").optional({ nullable: true }).isIn(COMPONENT_CALCULATIONS),
  body("isActive").optional().isBoolean(),
];

const recordSalaryRevision = [
  objectId("profileId", { optional: true }),
  objectId("userId", { optional: true }),
  body("effectiveFrom").isISO8601().withMessage("An effective date is required"),
  objectId("structureId", { optional: true }),
  currencyCode("currency", { optional: true }),
  body("reason").isIn(REVISION_REASONS),
  body("note").optional().isString().trim().isLength({ max: 1000 }),
  body("lines").optional().isArray({ min: 1 }),
  objectId("lines.*.componentId", { optional: true }),
  body("lines.*.value").optional({ nullable: true }).custom((value) => isAmount(value)),
  body("lines.*.calculation").optional({ nullable: true }).isIn(COMPONENT_CALCULATIONS),
];

const userIdParam = [param("userId").isMongoId().withMessage("Invalid employee id")];

// ── Loans and advances ──────────────────────────────────────────────────────

const createObligation = [
  body("kind").isIn(["loan", "advance"]),
  objectId("profileId", { optional: true }),
  objectId("userId", { optional: true }),
  body("reference").optional().isString().trim().isLength({ max: 64 }),
  amount("principal"),
  amount("interestAmount", { optional: true }),
  amount("interestRatePercent", { optional: true }),
  currencyCode("currency", { optional: true }),
  body("requestedOn").optional().isISO8601(),
  body("purpose").optional().isString().trim().isLength({ max: 500 }),
  body("recoveryMethod").optional().isIn(RECOVERY_METHODS),
  body("installmentCount").optional().isInt({ min: 1, max: 600 }).toInt(),
  amount("installmentAmount", { optional: true }),
  amount("percentOfNetPay", { optional: true }),
  body("recoveryStartsOn").optional({ nullable: true }).isISO8601(),
];

const updateObligation = [
  ...idParam,
  amount("principal", { optional: true }),
  amount("interestAmount", { optional: true }),
  amount("interestRatePercent", { optional: true }),
  body("purpose").optional().isString().trim().isLength({ max: 500 }),
  body("recoveryMethod").optional().isIn(RECOVERY_METHODS),
  body("installmentCount").optional().isInt({ min: 1, max: 600 }).toInt(),
  amount("installmentAmount", { optional: true }),
  amount("percentOfNetPay", { optional: true }),
  body("recoveryStartsOn").optional({ nullable: true }).isISO8601(),
];

const obligationDecision = [
  ...idParam,
  body("note").optional().isString().trim().isLength({ max: 500 }),
  body("reason").optional().isString().trim().isLength({ max: 500 }),
];

const disburseObligation = [
  ...idParam,
  body("paidFrom").optional().isIn(["cash", "bank"]),
  body("disbursedOn").optional().isISO8601(),
  body("memo").optional().isString().trim().isLength({ max: 500 }),
];

const recordRepayment = [
  ...idParam,
  amount("amount"),
  body("on").optional().isISO8601(),
  body("source").optional().isIn(["payroll", "cash", "bank", "waiver", "adjustment"]),
  body("reference").optional().isString().trim().isLength({ max: 100 }),
  objectId("journalEntryId", { optional: true }),
  objectId("payrollItemId", { optional: true }),
  body("note").optional().isString().trim().isLength({ max: 500 }),
];

const listObligations = [
  ...listing,
  query("kind").optional().isIn(["loan", "advance"]),
  objectId("userId", { optional: true, location: query }),
  query("status").optional().isIn(LOAN_STATUSES),
];

// ── Leave ───────────────────────────────────────────────────────────────────

const createLeaveType = [
  body("code").isString().trim().notEmpty().isLength({ max: 32 }),
  body("name").isString().trim().notEmpty().isLength({ max: 200 }),
  body("alternateName").optional().isString().trim().isLength({ max: 200 }),
  body("payKind").isIn(LEAVE_PAY_KINDS),
  amount("paidPercent", { optional: true }),
  body("accrual").optional().isIn(LEAVE_ACCRUALS),
  amount("daysPerYear", { optional: true }),
  amount("daysPerMonth", { optional: true }),
  amount("maxCarryOverDays", { optional: true }),
  body("allowNegativeBalance").optional().isBoolean(),
  body("countsWeekends").optional().isBoolean(),
  body("countsHolidays").optional().isBoolean(),
  body("requiresApproval").optional().isBoolean(),
  body("requiresAttachment").optional().isBoolean(),
  body("maxConsecutiveDays").optional().isInt({ min: 0, max: 366 }).toInt(),
  body("isActive").optional().isBoolean(),
];

const updateLeaveType = [
  ...idParam,
  body("code").optional().isString().trim().notEmpty().isLength({ max: 32 }),
  body("name").optional().isString().trim().notEmpty().isLength({ max: 200 }),
  body("payKind").optional().isIn(LEAVE_PAY_KINDS),
  amount("paidPercent", { optional: true }),
  body("accrual").optional().isIn(LEAVE_ACCRUALS),
  amount("daysPerYear", { optional: true }),
  amount("daysPerMonth", { optional: true }),
  amount("maxCarryOverDays", { optional: true }),
  body("allowNegativeBalance").optional().isBoolean(),
  body("countsWeekends").optional().isBoolean(),
  body("countsHolidays").optional().isBoolean(),
  body("requiresApproval").optional().isBoolean(),
  body("requiresAttachment").optional().isBoolean(),
  body("maxConsecutiveDays").optional().isInt({ min: 0, max: 366 }).toInt(),
  body("isActive").optional().isBoolean(),
];

const adjustLeaveBalance = [
  objectId("userId"),
  objectId("leaveTypeId"),
  body("year").optional().isInt({ min: 1970, max: 9999 }).toInt(),
  body("days")
    .custom((value) => isAmount(value))
    .withMessage("days must be a decimal number, and may be negative"),
  body("reason").isString().trim().notEmpty().isLength({ max: 500 }),
];

const leaveRequestBody = [
  objectId("profileId", { optional: true }),
  objectId("userId", { optional: true }),
  objectId("leaveTypeId"),
  body("fromDate").isISO8601().withMessage("A start date is required"),
  body("toDate").optional().isISO8601(),
  body("isHalfDay").optional().isBoolean(),
  body("reason").optional().isString().trim().isLength({ max: 1000 }),
  body("attachments").optional().isArray(),
  body("attachments.*.fileId").optional().isString().trim().notEmpty(),
  body("attachments.*.name").optional().isString().trim().isLength({ max: 300 }),
  body("attachments.*.size").optional().isInt({ min: 0 }).toInt(),
];

const decideRequest = [
  ...idParam,
  body("approve").isBoolean().withMessage("approve must be true or false"),
  body("note").optional().isString().trim().isLength({ max: 500 }),
];

const cancelRequest = [
  ...idParam,
  body("reason").optional().isString().trim().isLength({ max: 500 }),
];

const listLeaveRequests = [
  ...listing,
  objectId("userId", { optional: true, location: query }),
  objectId("leaveTypeId", { optional: true, location: query }),
  query("status").optional().isIn(REQUEST_STATUSES),
];

// ── Overtime ────────────────────────────────────────────────────────────────

const saveOvertimeRule = [
  body("kind").isIn(OVERTIME_KINDS),
  amount("multiplier"),
  body("minimumMinutes").optional().isInt({ min: 0, max: 1440 }).toInt(),
  body("roundingMinutes").optional().isInt({ min: 0, max: 1440 }).toInt(),
  amount("maxHoursPerDay", { optional: true }),
  body("requiresApproval").optional().isBoolean(),
  body("isActive").optional().isBoolean(),
];

const createOvertimeRecord = [
  objectId("profileId", { optional: true }),
  objectId("userId", { optional: true }),
  body("date").isISO8601().withMessage("A date is required"),
  body("kind").optional().isIn(OVERTIME_KINDS),
  amount("claimedHours"),
  body("reason").optional().isString().trim().isLength({ max: 500 }),
];

const updateOvertimeRecord = [
  ...idParam,
  body("date").optional().isISO8601(),
  body("kind").optional().isIn(OVERTIME_KINDS),
  amount("claimedHours", { optional: true }),
  body("reason").optional().isString().trim().isLength({ max: 500 }),
];

const listOvertimeRecords = [
  ...listing,
  objectId("userId", { optional: true, location: query }),
  query("status").optional().isIn(REQUEST_STATUSES),
];

// ── Payroll ─────────────────────────────────────────────────────────────────

/**
 * A map of employee id → decimal, for the two figures a run cannot derive.
 *
 * `absentDays` is one: BM's attendance holds a check-in and no check-out, so
 * an absence is something a human asserts. `suppliedAmounts` is the other: a
 * component the company declared `formulaFree` has no formula by definition,
 * so its amount arrives per employee per run or the line stays at zero.
 *
 * Validated as shape only — that the keys are ids and the values are decimals.
 * Whether the employee is in the run is the service's question.
 */
const idToAmountMap = (field) =>
  body(field)
    .optional()
    .custom((value) => {
      if (value === null || value === undefined) return true;
      if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${field} must be an object keyed by employee id`);
      }
      for (const [key, amount] of Object.entries(value)) {
        if (!/^[0-9a-fA-F]{24}$/.test(key)) {
          throw new Error(`${field}: "${key}" is not a valid employee id`);
        }
        if (!isAmount(amount)) {
          throw new Error(`${field}: the value for ${key} must be a decimal`);
        }
      }
      return true;
    });

/** The nested form, for `suppliedAmounts`: employee id → component id → amount. */
const nestedAmountMap = (field) =>
  body(field)
    .optional()
    .custom((value) => {
      if (value === null || value === undefined) return true;
      if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${field} must be an object keyed by employee id`);
      }
      for (const [userId, components] of Object.entries(value)) {
        if (!/^[0-9a-fA-F]{24}$/.test(userId)) {
          throw new Error(`${field}: "${userId}" is not a valid employee id`);
        }
        if (typeof components !== "object" || Array.isArray(components)) {
          throw new Error(
            `${field}: the entry for ${userId} must be an object keyed by component id`
          );
        }
        for (const [componentId, amount] of Object.entries(components)) {
          if (!/^[0-9a-fA-F]{24}$/.test(componentId)) {
            throw new Error(
              `${field}: "${componentId}" is not a valid component id`
            );
          }
          if (!isAmount(amount)) {
            throw new Error(
              `${field}: the value for ${componentId} must be a decimal`
            );
          }
        }
      }
      return true;
    });

const createPayrollRun = [
  body("periodFrom").isISO8601().withMessage("A period start is required"),
  body("periodTo").isISO8601().withMessage("A period end is required"),
  body("payDate").optional().isISO8601(),
  body("frequency").optional().isIn(PAY_FREQUENCIES),
  currencyCode("currency", { optional: true }),
  objectId("branchId", { optional: true }),
  objectId("departmentId", { optional: true }),
  body("title").optional().isString().trim().isLength({ max: 200 }),
  body("note").optional().isString().trim().isLength({ max: 1000 }),
  body("excludedUserIds").optional().isArray({ max: 5000 }),
  body("excludedUserIds.*").optional().isMongoId(),
  idToAmountMap("absentDays"),
  nestedAmountMap("suppliedAmounts"),
];

const recomputePayrollRun = [
  ...idParam,
  idToAmountMap("absentDays"),
  nestedAmountMap("suppliedAmounts"),
];

const payrollEmployeeToggle = [
  ...idParam,
  objectId("userId"),
  body("excluded").isBoolean().withMessage("excluded must be true or false"),
];

const approvePayrollRun = [
  ...idParam,
  body("note").optional().isString().trim().isLength({ max: 1000 }),
];

const postPayrollRun = [
  ...idParam,
  body("memo").optional().isString().trim().isLength({ max: 500 }),
];

const payPayrollRun = [
  ...idParam,
  body("paidFrom").optional().isIn(["cash", "bank"]),
  body("paidOn").optional().isISO8601(),
  body("memo").optional().isString().trim().isLength({ max: 500 }),
];

const reversePayrollRun = [
  ...idParam,
  body("reason")
    .isString()
    .trim()
    .isLength({ min: 3, max: 1000 })
    .withMessage("A reversal has to say why"),
  body("date").optional().isISO8601(),
];

const cancelPayrollRun = [
  ...idParam,
  body("reason").optional().isString().trim().isLength({ max: 1000 }),
];

const listPayrollRuns = [
  ...listing,
  query("status").optional().isIn(PAYROLL_RUN_STATUSES),
];

/** The payroll tax policy, when settings are written. */
const payrollTaxPolicy = [
  body("payrollPolicy.tax.mode")
    .optional()
    .isIn(["none", "flatPercent", "brackets"]),
  amount("payrollPolicy.tax.flatPercent", { optional: true }),
  body("payrollPolicy.tax.bracketPeriod").optional().isIn(["perRun", "annual"]),
  body("payrollPolicy.tax.periodsPerYear")
    .optional()
    .isInt({ min: 1, max: 366 })
    .toInt(),
  body("payrollPolicy.tax.basis").optional().isIn(["taxableGross", "gross"]),
  body("payrollPolicy.tax.brackets").optional().isArray({ max: 20 }),
  amount("payrollPolicy.tax.brackets.*.upTo", { optional: true }),
  amount("payrollPolicy.tax.brackets.*.percent", { optional: true }),
  body("payrollPolicy.roundNetToWholeUnit").optional().isBoolean(),
];

// The tax policy can be written through either settings route, so both
// chains carry its checks. Declared after them, spread in here.
createSettings.push(...payrollTaxPolicy);
updateSettings.push(...payrollTaxPolicy);

// ── Phase 4: receivables, payables and spending ─────────────────────────────

/**
 * Shape checks for the trade documents, expenses and payments.
 *
 * Still only shape: that a quantity is a decimal, that a percentage is
 * between 0 and 100, that an id looks like an id. Whether the account is
 * postable, whether the period is open, whether an allocation exceeds what is
 * owed — all of those depend on stored state and are the services' job, which
 * is where they are refused with the figures.
 */

const percent = (field) =>
  body(field)
    .optional({ nullable: true })
    .custom((value) => isAmount(value))
    .withMessage(`${field} must be a percentage`)
    .bail()
    .custom((value) => {
      const asNumber = Number(String(value));
      return Number.isFinite(asNumber) && asNumber >= 0 && asNumber <= 100;
    })
    .withMessage(`${field} must be between 0 and 100`);

const partnerFields = [
  body("name").isString().trim().isLength({ min: 1, max: 300 })
    .withMessage("A customer or supplier needs a name"),
  body("kind").optional().isIn(PARTY_KINDS),
  body("code").optional().isString().trim().isLength({ max: 60 }),
  body("legalName").optional().isString().trim().isLength({ max: 300 }),
  body("taxIdentifier").optional().isString().trim().isLength({ max: 100 }),
  body("registrationNumber").optional().isString().trim().isLength({ max: 100 }),
  body("email").optional({ checkFalsy: true }).isEmail().withMessage("That email address is not valid"),
  body("phone").optional().isString().trim().isLength({ max: 60 }),
  body("contactPerson").optional().isString().trim().isLength({ max: 200 }),
  body("addressLine").optional().isString().trim().isLength({ max: 500 }),
  body("city").optional().isString().trim().isLength({ max: 120 }),
  body("country").optional().isString().trim().isLength({ max: 120 }),
  currencyCode("currency", { optional: true }),
  body("paymentTermsDays").optional().isInt({ min: 0, max: 3650 }).toInt(),
  amount("creditLimit", { optional: true }),
  objectId("receivableAccountId", { optional: true }),
  objectId("payableAccountId", { optional: true }),
  body("notes").optional().isString().trim().isLength({ max: 2000 }),
];

const createPartner = [...partnerFields];

const updatePartner = [
  ...idParam,
  body("name").optional().isString().trim().isLength({ min: 1, max: 300 }),
  ...partnerFields.slice(1),
  body("isActive").optional().isBoolean().toBoolean(),
];

const listPartners = [
  ...listing,
  query("role").optional().isIn(["customer", "supplier"]),
  query("search").optional().isString().trim().isLength({ max: 200 }),
  query("includeInactive").optional().isBoolean(),
];

const documentLines = [
  body("lines").isArray({ min: 1 }).withMessage("A document needs at least one line"),
  body("lines.*.accountId").isMongoId().withMessage("Every line needs an account"),
  body("lines.*.description").optional().isString().trim().isLength({ max: 500 }),
  amount("lines.*.quantity", { optional: true }),
  amount("lines.*.unitPrice"),
  percent("lines.*.discountPercent"),
  percent("lines.*.taxPercent"),
  objectId("lines.*.branchId", { optional: true }),
  objectId("lines.*.departmentId", { optional: true }),
  objectId("lines.*.costCenterId", { optional: true }),
];

const createTradeDocument = [
  objectId("partnerId"),
  body("date").optional().isISO8601().withMessage("date must be a date"),
  body("dueDate").optional().isISO8601().withMessage("dueDate must be a date"),
  currencyCode("currency", { optional: true }),
  body("taxMode").optional().isIn(TAX_MODES),
  body("reference").optional().isString().trim().isLength({ max: 200 }),
  body("notes").optional().isString().trim().isLength({ max: 2000 }),
  body("post").optional().isBoolean(),
  ...documentLines,
];

const updateTradeDocument = [
  ...idParam,
  objectId("partnerId", { optional: true }),
  body("date").optional().isISO8601(),
  body("dueDate").optional().isISO8601(),
  currencyCode("currency", { optional: true }),
  body("taxMode").optional().isIn(TAX_MODES),
  body("reference").optional().isString().trim().isLength({ max: 200 }),
  body("notes").optional().isString().trim().isLength({ max: 2000 }),
  body("lines").optional().isArray({ min: 1 }),
  body("lines.*.accountId").optional().isMongoId(),
  body("lines.*.description").optional().isString().trim().isLength({ max: 500 }),
  amount("lines.*.quantity", { optional: true }),
  amount("lines.*.unitPrice", { optional: true }),
  percent("lines.*.discountPercent"),
  percent("lines.*.taxPercent"),
];

const listTradeDocuments = [
  ...listing,
  query("status").optional().isIn(DOCUMENT_STATUSES),
  query("partnerId").optional().isMongoId(),
  query("search").optional().isString().trim().isLength({ max: 200 }),
  query("outstandingOnly").optional().isBoolean(),
  query("overdueOnly").optional().isBoolean(),
];

const cancelDocument = [
  ...idParam,
  body("reason").optional().isString().trim().isLength({ max: 500 }),
];

const reverseDocument = [
  ...idParam,
  body("date").optional().isISO8601().withMessage("date must be a date"),
  body("reason").optional().isString().trim().isLength({ max: 500 }),
];

const createExpense = [
  body("date").optional().isISO8601().withMessage("date must be a date"),
  objectId("partnerId", { optional: true }),
  body("partnerName").optional().isString().trim().isLength({ max: 300 }),
  objectId("spentBy", { optional: true }),
  currencyCode("currency", { optional: true }),
  body("taxMode").optional().isIn(TAX_MODES),
  body("paidFrom").optional().isIn(SETTLEMENT_SOURCES),
  objectId("paidFromAccountId", { optional: true }),
  body("reference").optional().isString().trim().isLength({ max: 200 }),
  body("notes").optional().isString().trim().isLength({ max: 2000 }),
  body("post").optional().isBoolean(),
  ...documentLines,
];

const updateExpense = [
  ...idParam,
  body("date").optional().isISO8601(),
  objectId("partnerId", { optional: true }),
  objectId("spentBy", { optional: true }),
  currencyCode("currency", { optional: true }),
  body("taxMode").optional().isIn(TAX_MODES),
  body("paidFrom").optional().isIn(SETTLEMENT_SOURCES),
  objectId("paidFromAccountId", { optional: true }),
  body("reference").optional().isString().trim().isLength({ max: 200 }),
  body("notes").optional().isString().trim().isLength({ max: 2000 }),
  body("lines").optional().isArray({ min: 1 }),
  body("lines.*.accountId").optional().isMongoId(),
  body("lines.*.description").optional().isString().trim().isLength({ max: 500 }),
  amount("lines.*.quantity", { optional: true }),
  amount("lines.*.unitPrice", { optional: true }),
  percent("lines.*.discountPercent"),
  percent("lines.*.taxPercent"),
];

const listExpenses = [
  ...listing,
  query("status").optional().isIn(EXPENSE_STATUSES),
  query("partnerId").optional().isMongoId(),
  query("accountId").optional().isMongoId(),
  query("spentBy").optional().isMongoId(),
  query("search").optional().isString().trim().isLength({ max: 200 }),
];

const postExpense = [
  ...idParam,
  body("paidFrom").optional().isIn(SETTLEMENT_SOURCES),
  objectId("paidFromAccountId", { optional: true }),
];

const recordPayment = [
  body("direction").isIn(PAYMENT_DIRECTIONS)
    .withMessage("A payment is either received from a customer or paid to a supplier"),
  objectId("partnerId"),
  amount("amount"),
  body("date").optional().isISO8601().withMessage("date must be a date"),
  currencyCode("currency", { optional: true }),
  body("settledVia").optional().isIn(SETTLEMENT_SOURCES),
  objectId("settlementAccountId", { optional: true }),
  body("reference").optional().isString().trim().isLength({ max: 200 }),
  body("notes").optional().isString().trim().isLength({ max: 2000 }),
  body("allocations").optional().isArray(),
  body("allocations.*.documentId").optional().isMongoId()
    .withMessage("Every allocation names a document"),
  amount("allocations.*.amount", { optional: true }),
];

const listPayments = [
  ...listing,
  query("direction").optional().isIn(PAYMENT_DIRECTIONS),
  query("status").optional().isIn(PAYMENT_STATUSES),
  query("partnerId").optional().isMongoId(),
  query("documentId").optional().isMongoId(),
  query("search").optional().isString().trim().isLength({ max: 200 }),
];

const openDocuments = [
  ...idParam,
  query("direction").optional().isIn(PAYMENT_DIRECTIONS),
];

const reportWindow = [
  ...listing,
  query("asAt").optional().isISO8601().withMessage("asAt must be a date"),
  query("branchId").optional().isMongoId(),
  query("departmentId").optional().isMongoId(),
  query("costCenterId").optional().isMongoId(),
];

const agingReport = [
  ...reportWindow,
  query("partnerId").optional().isMongoId(),
  // A comma-separated list of day counts: "30,60,90". Checked here so the
  // report never has to decide what to do with "thirty".
  query("buckets")
    .optional()
    .custom((value) =>
      String(value)
        .split(",")
        .every((edge) => /^\d{1,4}$/.test(edge.trim()) && Number(edge) > 0)
    )
    .withMessage("buckets is a comma-separated list of day counts, e.g. 30,60,90"),
];

module.exports = {
  idParam,
  createPartner,
  updatePartner,
  listPartners,
  createTradeDocument,
  updateTradeDocument,
  listTradeDocuments,
  cancelDocument,
  reverseDocument,
  createExpense,
  updateExpense,
  listExpenses,
  postExpense,
  recordPayment,
  listPayments,
  openDocuments,
  reportWindow,
  agingReport,
  userIdParam,
  listing,
  createPayrollRun,
  recomputePayrollRun,
  payrollEmployeeToggle,
  approvePayrollRun,
  postPayrollRun,
  payPayrollRun,
  reversePayrollRun,
  cancelPayrollRun,
  listPayrollRuns,
  payrollTaxPolicy,
  createBranch,
  updateBranch,
  createDepartment,
  updateDepartment,
  saveHolidayCalendar,
  createEmployee,
  updateEmployee,
  terminateEmployee,
  listEmployees,
  createSalaryComponent,
  updateSalaryComponent,
  createSalaryStructure,
  updateSalaryStructure,
  recordSalaryRevision,
  createObligation,
  updateObligation,
  obligationDecision,
  disburseObligation,
  recordRepayment,
  listObligations,
  createLeaveType,
  updateLeaveType,
  adjustLeaveBalance,
  leaveRequestBody,
  decideRequest,
  cancelRequest,
  listLeaveRequests,
  saveOvertimeRule,
  createOvertimeRecord,
  updateOvertimeRecord,
  listOvertimeRecords,
  createSettings,
  updateSettings,
  createCurrency,
  updateCurrency,
  recordRate,
  listRates,
  createFiscalYear,
  listPeriods,
  periodDecision,
  createAccount,
  updateAccount,
  moveAccount,
  listAccounts,
  createEntry,
  updateEntry,
  postEntry,
  reverseEntry,
  listEntries,
  generalLedger,
  trialBalance,
  configureSequence,
};
