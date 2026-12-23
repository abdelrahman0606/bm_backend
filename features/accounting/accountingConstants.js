/**
 * The vocabulary of the accounting module.
 *
 * Every enum the models, validators and services share lives here, so a value
 * the client sends can be checked against one list rather than against
 * whichever copy of it a particular file happened to keep.
 *
 * Two of these lists are mirrored in the Flutter client and must be changed
 * together with it:
 *
 *  - [ACCOUNT_TYPES] / [NORMAL_BALANCES] → `lib/features/accounting/domain/accounting_enums.dart`
 *  - the resource types added to `core/access/permissionModel.js` →
 *    `lib/features/users/access/domain/entities/resource_type.dart`
 */

/**
 * The account classes, and the statement each belongs to.
 *
 * `normalBalance` is not a preference: it is what makes a debit an increase
 * for an asset and a decrease for a liability, and it is what the ledger's
 * running balance and every statement sign is computed from.
 */
const ACCOUNT_TYPES = Object.freeze({
  asset: { normalBalance: "debit", statement: "balanceSheet", group: "asset" },
  currentAsset: { normalBalance: "debit", statement: "balanceSheet", group: "asset" },
  fixedAsset: { normalBalance: "debit", statement: "balanceSheet", group: "asset" },
  liability: { normalBalance: "credit", statement: "balanceSheet", group: "liability" },
  currentLiability: { normalBalance: "credit", statement: "balanceSheet", group: "liability" },
  longTermLiability: { normalBalance: "credit", statement: "balanceSheet", group: "liability" },
  equity: { normalBalance: "credit", statement: "balanceSheet", group: "equity" },
  revenue: { normalBalance: "credit", statement: "profitAndLoss", group: "revenue" },
  otherRevenue: { normalBalance: "credit", statement: "profitAndLoss", group: "revenue" },
  operatingExpense: { normalBalance: "debit", statement: "profitAndLoss", group: "expense" },
  otherExpense: { normalBalance: "debit", statement: "profitAndLoss", group: "expense" },
  costOfSales: { normalBalance: "debit", statement: "profitAndLoss", group: "expense" },
});

const ACCOUNT_TYPE_NAMES = Object.freeze(Object.keys(ACCOUNT_TYPES));
const NORMAL_BALANCES = Object.freeze(["debit", "credit"]);
const STATEMENTS = Object.freeze(["balanceSheet", "profitAndLoss"]);
const ACCOUNT_GROUPS = Object.freeze([
  "asset",
  "liability",
  "equity",
  "revenue",
  "expense",
]);

/** The normal balance of an account type. */
const normalBalanceOf = (type) =>
  (ACCOUNT_TYPES[type] || {}).normalBalance || "debit";

/** The statement an account type belongs to. */
const statementOf = (type) => (ACCOUNT_TYPES[type] || {}).statement || null;

/** The broad group an account type belongs to. */
const groupOf = (type) => (ACCOUNT_TYPES[type] || {}).group || null;

/**
 * Journal entry status.
 *
 * `draft` is invisible to the books. `posted` is immutable. `reversed` is a
 * posted entry that a later reversing entry has cancelled — it stays in the
 * ledger, with both halves visible, because that is the difference between a
 * correction and a cover-up.
 */
const ENTRY_STATUSES = Object.freeze(["draft", "posted", "reversed"]);

/** Why an entry exists. */
const ENTRY_KINDS = Object.freeze([
  "manual",
  "automatic",
  "opening",
  "adjusting",
  "reversing",
  "closing",
]);

/**
 * The operational documents an automatic entry can come from.
 *
 * `source.type` is one of these and `source.id` is that document, which is
 * what makes every ledger line traceable back to the thing that caused it.
 */
const SOURCE_TYPES = Object.freeze([
  "manual",
  "payrollRun",
  "payrollPayment",
  "invoice",
  "invoicePayment",
  "creditNote",
  "expense",
  "purchaseBill",
  "billPayment",
  "bankTransaction",
  "cashTransfer",
  "openingBalance",
  "periodClose",
]);

/** Period kinds and statuses. */
const PERIOD_KINDS = Object.freeze(["month", "quarter", "year"]);
const PERIOD_STATUSES = Object.freeze(["open", "closed"]);
const FISCAL_YEAR_STATUSES = Object.freeze(["open", "closed"]);

/** How a company's fiscal periods are cut. */
const PERIOD_LENGTHS = Object.freeze(["monthly", "quarterly"]);

/** The numbering sequences the module allocates from. */
const SEQUENCE_KEYS = Object.freeze([
  "journalEntry",
  "account",
  "invoice",
  "creditNote",
  "expense",
  "purchaseBill",
  "payment",
  "payrollRun",
  "bankTransaction",
]);

/** How a sequence restarts. */
const SEQUENCE_RESETS = Object.freeze(["never", "yearly", "monthly"]);

/**
 * The default accounts a company configures once so that automatic entries
 * have somewhere to go. Nothing is hardcoded to a code or a name: each is a
 * reference to an account the company created.
 */
const DEFAULT_ACCOUNT_KEYS = Object.freeze([
  "cash",
  "bank",
  "accountsReceivable",
  "accountsPayable",
  "salaryExpense",
  "allowanceExpense",
  "overtimeExpense",
  "salaryPayable",
  "taxPayable",
  "employeeAdvances",
  "employeeLoans",
  "salesRevenue",
  "salesTaxPayable",
  "purchaseTaxReceivable",
  "retainedEarnings",
  "openingBalanceEquity",
  "exchangeGainLoss",
  "roundingDifference",
]);

/** Who performed an audited action. */
// ── Phase 2: employee finance, org records and time ─────────────────────────

/**
 * How a salary component is worked out.
 *
 * `fixed` is an amount. `percentOfBasic` and `percentOfGross` are rates
 * applied to a base the payroll engine computes, never to a figure a client
 * sends. `perDay` and `perHour` are rates multiplied by a count that comes
 * from attendance, leave and the working schedule. `formulaFree` exists so a
 * company can state a component the engine cannot derive — payroll then
 * requires an explicit amount per employee per run rather than inventing one.
 */
const COMPONENT_CALCULATIONS = Object.freeze([
  "fixed",
  "percentOfBasic",
  "percentOfGross",
  "perDay",
  "perHour",
  "formulaFree",
]);

/** Whether a component adds to pay, takes away from it, or is a contribution. */
const COMPONENT_KINDS = Object.freeze([
  "earning",
  "deduction",
  "employerContribution",
]);

/**
 * What a component counts towards.
 *
 * Kept explicit because "is this allowance taxable?" and "does overtime count
 * towards the end-of-service base?" are company policy, not facts this code
 * may assume. Nothing here infers taxability from a component's name.
 */
const COMPONENT_FLAGS = Object.freeze([
  "taxable",
  "proratable",
  "partOfOvertimeBase",
  "partOfEndOfServiceBase",
]);

/** Where an employee's pay is sent. */
const PAYMENT_METHODS = Object.freeze(["bank", "cash", "cheque", "wallet"]);

/** The employment statuses that change what payroll may do with a profile. */
const EMPLOYMENT_STATUSES = Object.freeze([
  "active",
  "onLeave",
  "suspended",
  "terminated",
]);

/** How an employee is paid: the cycle, not the proration rule. */
const PAY_FREQUENCIES = Object.freeze(["monthly", "biweekly", "weekly", "daily"]);

/**
 * Why a salary changed.
 *
 * Every revision carries one, because "the salary is now 5 000" is not an
 * auditable fact on its own and a corrected typo is not a raise.
 */
const REVISION_REASONS = Object.freeze([
  "hire",
  "raise",
  "promotion",
  "demotion",
  "structureChange",
  "correction",
  "other",
]);

/** The review states a request moves through. Nothing skips a state. */
const REQUEST_STATUSES = Object.freeze([
  "draft",
  "pending",
  "approved",
  "rejected",
  "cancelled",
]);

/** Whether time off is paid, and out of which balance. */
const LEAVE_PAY_KINDS = Object.freeze(["paid", "unpaid", "partiallyPaid"]);

/** How a leave balance is granted. */
const LEAVE_ACCRUALS = Object.freeze([
  "annualGrant",
  "monthlyAccrual",
  "noBalance",
]);

/** The day kinds a schedule and a holiday calendar between them produce. */
const DAY_KINDS = Object.freeze(["working", "weekend", "holiday"]);

/** Overtime kinds, each with its own multiplier in an `OvertimeRule`. */
const OVERTIME_KINDS = Object.freeze([
  "weekday",
  "weekend",
  "holiday",
  "night",
]);

/** A loan's life. `settled` is terminal and reached only by full repayment. */
const LOAN_STATUSES = Object.freeze([
  "draft",
  "approved",
  "disbursed",
  "settled",
  "cancelled",
]);

/** How a loan or advance is recovered from pay. */
const RECOVERY_METHODS = Object.freeze([
  "equalInstallments",
  "fixedAmountPerRun",
  "percentOfNetPay",
  "manual",
]);

const ACTOR_KINDS = Object.freeze(["user", "system"]);

/**
 * The audited actions.
 *
 * Shared with the socket event vocabulary on purpose, the way Device Control
 * does it: the live feed and the audit trail name a change the same way, so
 * there is one vocabulary to learn rather than two.
 */
const AUDIT_ACTIONS = Object.freeze([
  "settings.updated",
  "currency.created",
  "currency.updated",
  "currency.deactivated",
  "exchangeRate.recorded",
  "fiscalYear.created",
  "fiscalYear.closed",
  "period.generated",
  "period.closed",
  "period.reopened",
  "account.created",
  "account.updated",
  "account.deactivated",
  "account.deleted",
  "chart.seeded",
  "journalEntry.created",
  "journalEntry.updated",
  "journalEntry.deleted",
  "journalEntry.posted",
  "journalEntry.reversed",
  "branch.created",
  "branch.updated",
  "branch.deactivated",
  "department.created",
  "department.updated",
  "department.deactivated",
  "holidayCalendar.created",
  "holidayCalendar.updated",
  "employeeProfile.created",
  "employeeProfile.updated",
  "employeeProfile.terminated",
  "salaryComponent.created",
  "salaryComponent.updated",
  "salaryComponent.deactivated",
  "salaryStructure.created",
  "salaryStructure.updated",
  "salaryStructure.deactivated",
  "salaryRevision.recorded",
  "loan.created",
  "loan.updated",
  "loan.approved",
  "loan.disbursed",
  "loan.cancelled",
  "loan.repaymentRecorded",
  "advance.created",
  "advance.updated",
  "advance.approved",
  "advance.disbursed",
  "advance.cancelled",
  "advance.recovered",
  "leaveType.created",
  "leaveType.updated",
  "leaveType.deactivated",
  "leaveBalance.adjusted",
  "leaveRequest.created",
  "leaveRequest.updated",
  "leaveRequest.approved",
  "leaveRequest.rejected",
  "leaveRequest.cancelled",
  "overtimeRule.created",
  "overtimeRule.updated",
  "overtimeRule.deactivated",
  "overtimeRecord.created",
  "overtimeRecord.updated",
  "overtimeRecord.approved",
  "overtimeRecord.rejected",
  "overtimeRecord.cancelled",
  "payrollRun.created",
  "payrollRun.recomputed",
  "payrollRun.approved",
  "payrollRun.posted",
  "payrollRun.paid",
  "payrollRun.cancelled",
  "payrollRun.reversed",
  "payrollRun.employeeExcluded",
  "payrollRun.employeeRestored",
  "partner.created",
  "partner.updated",
  "partner.deactivated",
  "invoice.created",
  "invoice.updated",
  "invoice.deleted",
  "invoice.posted",
  "invoice.cancelled",
  "invoice.reversed",
  "bill.created",
  "bill.updated",
  "bill.deleted",
  "bill.posted",
  "bill.cancelled",
  "bill.reversed",
  "expense.created",
  "expense.updated",
  "expense.deleted",
  "expense.posted",
  "expense.cancelled",
  "expense.reversed",
  "payment.recorded",
  "payment.reversed",
]);

// ── Phase 3: payroll ────────────────────────────────────────────────────────

/**
 * Where a payroll run is in its life.
 *
 * `draft` is computed but not committed: it can be recomputed as often as
 * anybody likes, because nothing depends on it yet. `approved` means a second
 * person agreed with the figures. `posted` means the journal entry exists, and
 * from that moment the run is immutable — a correction is a reversal and a new
 * run, never an edit, exactly as it is for the entry itself. `paid` records
 * that the net was actually disbursed, which is a separate posting.
 *
 * `cancelled` is only reachable from `draft` and `approved`. Once a run has
 * posted there is a ledger entry to answer for, so the way back is
 * `reversed`.
 */
const PAYROLL_RUN_STATUSES = Object.freeze([
  "draft",
  "approved",
  "posted",
  "paid",
  "cancelled",
  "reversed",
]);

/**
 * Why one employee is not in a run, when they might have been expected.
 *
 * Kept as data rather than a free-text note, because "why was Fatima not
 * paid this month?" is a question a payroll officer must be able to answer
 * from the run itself, months later.
 */
const PAYROLL_EXCLUSION_REASONS = Object.freeze([
  "noSalaryRecorded",
  "notEmployedInPeriod",
  "terminatedBeforePeriod",
  "statusNotPayable",
  "currencyMismatch",
  "excludedByOperator",
  "incompleteComponent",
]);

/**
 * What a payslip line is.
 *
 * These are not component kinds. A component kind says what a thing is in the
 * salary structure; a payslip line kind says what the engine did with it, and
 * the engine produces lines no component ever defined: proration, absence,
 * unpaid leave, overtime, loan recovery, tax and rounding.
 */
const PAYSLIP_LINE_KINDS = Object.freeze([
  "earning",
  "deduction",
  "employerContribution",
  "overtime",
  "absence",
  "unpaidLeave",
  "loanRecovery",
  "advanceRecovery",
  "tax",
  "rounding",
]);

// ── Phase 4: receivables, payables and spending ─────────────────────────────

/**
 * What a business partner is to this company.
 *
 * One record rather than two collections, because the same company is
 * routinely both — you buy from the firm you sell to — and keeping two
 * records of it means two addresses, two tax numbers and two balances that
 * disagree. `both` is not a third kind of thing; it is a party that plays
 * both parts, and every list filters by the part it needs.
 */
const PARTY_KINDS = Object.freeze(["customer", "supplier", "both"]);

/**
 * Where a sales invoice or a purchase bill is in its life.
 *
 * `draft` is invisible to the books: it can be edited and deleted freely.
 * `open` means it has posted — receivable or payable now exists in the
 * ledger — and from that moment the document is immutable, exactly like the
 * entry behind it. `partiallyPaid` and `paid` are not edits either: they are
 * what the allocated payments add up to, recomputed from them and never typed.
 *
 * `cancelled` is reachable only from `draft`. Once a document has posted
 * there is a ledger entry to answer for, so the way back is `reversed`.
 */
const DOCUMENT_STATUSES = Object.freeze([
  "draft",
  "open",
  "partiallyPaid",
  "paid",
  "cancelled",
  "reversed",
]);

/** The statuses at which a trade document still owes or is owed money. */
const OUTSTANDING_STATUSES = Object.freeze(["open", "partiallyPaid"]);

/**
 * An expense's life.
 *
 * Shorter than a bill's, because an expense is money that has already left:
 * it is recorded and posted, and there is nothing left to settle. An expense
 * a supplier will be paid for later is a purchase bill, not an expense, and
 * the two are kept apart so that "what do we owe?" has one answer.
 */
const EXPENSE_STATUSES = Object.freeze([
  "draft",
  "posted",
  "cancelled",
  "reversed",
]);

/** Which way money moved. */
const PAYMENT_DIRECTIONS = Object.freeze(["received", "paid"]);

/** A payment's life. A payment is posted when recorded, or it is reversed. */
const PAYMENT_STATUSES = Object.freeze(["posted", "reversed"]);

/**
 * Where money is settled through.
 *
 * `cash` and `bank` name the two default accounts a company configures; a
 * caller may also name an explicit account, which is what a company with
 * several bank accounts does.
 */
const SETTLEMENT_SOURCES = Object.freeze(["cash", "bank"]);

/**
 * How a trade document line's tax is stated.
 *
 * `exclusive` adds the tax on top of the line, `inclusive` says the price
 * already contains it and the tax is extracted from it. The difference is a
 * real difference in what the customer pays, so it is recorded per document
 * rather than assumed.
 */
const TAX_MODES = Object.freeze(["exclusive", "inclusive"]);

/** The ageing windows a receivables or payables report buckets days into. */
const DEFAULT_AGING_BUCKETS = Object.freeze([30, 60, 90]);

/** The socket event type for the whole feature. */
const EVENT_TYPE = "accounting";

/**
 * The permission resources accounting introduces.
 *
 * Deliberately coarse-grained in a way that matches how the work is actually
 * divided: a bookkeeper who posts entries is not the person who closes a
 * period, and neither is the person who sees everybody's salary.
 */
const RESOURCES = Object.freeze({
  accounting: "accounting",
  accountingSettings: "accountingSettings",
  chartOfAccounts: "chartOfAccounts",
  journalEntry: "journalEntry",
  generalLedger: "generalLedger",
  financialPeriod: "financialPeriod",
  financialReport: "financialReport",
  orgUnit: "orgUnit",
  employeeFinance: "employeeFinance",
  employeeTime: "employeeTime",
  employeeTimeApproval: "employeeTimeApproval",
  payroll: "payroll",
  payrollApproval: "payrollApproval",
  invoice: "invoice",
  expense: "expense",
  expenseApproval: "expenseApproval",
  supplier: "supplier",
  customer: "customer",
  cashAccount: "cashAccount",
  bankAccount: "bankAccount",
  budget: "budget",
  financialDocument: "financialDocument",
});

const RESOURCE_LIST = Object.freeze(Object.values(RESOURCES));

/** The highest currency precision anything is stored at. */
const MAX_CURRENCY_PRECISION = 6;

/** Scale used for exchange rates, which need more digits than money does. */
const RATE_SCALE = 10;

module.exports = {
  ACCOUNT_TYPES,
  ACCOUNT_TYPE_NAMES,
  ACCOUNT_GROUPS,
  NORMAL_BALANCES,
  STATEMENTS,
  normalBalanceOf,
  statementOf,
  groupOf,
  ENTRY_STATUSES,
  ENTRY_KINDS,
  SOURCE_TYPES,
  PERIOD_KINDS,
  PERIOD_STATUSES,
  PERIOD_LENGTHS,
  FISCAL_YEAR_STATUSES,
  SEQUENCE_KEYS,
  SEQUENCE_RESETS,
  DEFAULT_ACCOUNT_KEYS,
  COMPONENT_CALCULATIONS,
  COMPONENT_KINDS,
  COMPONENT_FLAGS,
  PAYMENT_METHODS,
  EMPLOYMENT_STATUSES,
  PAY_FREQUENCIES,
  REVISION_REASONS,
  REQUEST_STATUSES,
  LEAVE_PAY_KINDS,
  LEAVE_ACCRUALS,
  DAY_KINDS,
  OVERTIME_KINDS,
  LOAN_STATUSES,
  RECOVERY_METHODS,
  PAYROLL_RUN_STATUSES,
  PAYROLL_EXCLUSION_REASONS,
  PAYSLIP_LINE_KINDS,
  PARTY_KINDS,
  DOCUMENT_STATUSES,
  OUTSTANDING_STATUSES,
  EXPENSE_STATUSES,
  PAYMENT_DIRECTIONS,
  PAYMENT_STATUSES,
  SETTLEMENT_SOURCES,
  TAX_MODES,
  DEFAULT_AGING_BUCKETS,
  ACTOR_KINDS,
  AUDIT_ACTIONS,
  EVENT_TYPE,
  RESOURCES,
  RESOURCE_LIST,
  MAX_CURRENCY_PRECISION,
  RATE_SCALE,
};
