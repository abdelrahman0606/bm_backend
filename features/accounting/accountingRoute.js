const express = require("express");

const router = express.Router();
const controller = require("./accountingController");
const validator = require("./accountingValidator");
const { validatorMiddleware } = require("../../middlewares/validatorMiddleware");
const { verifyAuthToken } = require("../../middlewares/authMiddleware");
const {
  attachActor,
  actorOf,
  requirePermission,
} = require("../../core/access/accessMiddleware");
const { scopeEnforced } = require("../../core/access/accessConfig");
const engine = require("../../core/access/permissionEngine");
const ApiError = require("../../utils/apiError");
const { RESOURCES } = require("./accountingConstants");

/**
 * The accounting API.
 *
 * Mounted at `/api/v1/accounting` — the project's existing version prefix,
 * one router per feature, exactly as `/device-control` is mounted. There is no
 * separate server and no second port.
 *
 * Authorization has two layers and both matter:
 *
 *  1. `verifyAuthToken` — nothing here is reachable without a session.
 *  2. `gate(resource, action)` — the resource-level check, below.
 *
 * The Flutter client has a mirror of these gates so it does not offer buttons
 * the server will refuse, but the mirror is a courtesy. The refusal comes from
 * here, because a client can be modified and a client cannot be the boundary.
 */
router.use(verifyAuthToken);
router.use(attachActor);

/**
 * The resource gate, with a role floor for the period before grants exist.
 *
 * The rest of the API stages entity-scope enforcement behind `ACCESS_ENFORCE`
 * and falls through to `next()` while it is off. Accounting cannot do that:
 * falling through would mean every authenticated employee could post to the
 * company's books and read everybody's salary, which is a far worse failure
 * than a locked-out administrator.
 *
 * So the fallback is the role chain, the way Device Control does it — and the
 * floor is set per action rather than per feature:
 *
 *  - reading the books: `manager` and above, because a department head who
 *    cannot see the ledger cannot explain their own numbers;
 *  - changing them (posting, closing, configuring): `admin` and above.
 *
 * Once `ACCESS_ENFORCE` is on, the explicit grants decide and these floors
 * stop applying, exactly like every other resource.
 */
const gate = (resource, action, options) => (req, res, next) => {
  if (scopeEnforced()) {
    return requirePermission(resource, action, options)(req, res, next);
  }

  const actor = actorOf(req);
  if (!actor.isAuthenticated) {
    return next(new ApiError("Authentication required", 401));
  }

  const floor = action === "view" ? "manager" : "admin";
  if (!engine.isAtLeast(actor.role, floor)) {
    return next(
      new ApiError(
        action === "view"
          ? "Only managers and above can view the company's accounting records"
          : "Only administrators can change the company's accounting records",
        403
      )
    );
  }
  return next();
};

// ──────────────────────────────── Dashboard ─────────────────────────────────

router.get(
  "/dashboard",
  gate(RESOURCES.accounting, "view"),
  validator.listing,
  validatorMiddleware,
  controller.dashboard
);

// ──────────────────────────────── Settings ──────────────────────────────────

router.get(
  "/settings",
  gate(RESOURCES.accounting, "view"),
  controller.getSettings
);

router.post(
  "/settings",
  gate(RESOURCES.accountingSettings, "create"),
  validator.createSettings,
  validatorMiddleware,
  controller.createSettings
);

router.put(
  "/settings",
  gate(RESOURCES.accountingSettings, "update"),
  validator.updateSettings,
  validatorMiddleware,
  controller.updateSettings
);

// ──────────────────────────────── Currencies ────────────────────────────────

router.get(
  "/currencies",
  gate(RESOURCES.accounting, "view"),
  controller.listCurrencies
);

router.post(
  "/currencies",
  gate(RESOURCES.accountingSettings, "create"),
  validator.createCurrency,
  validatorMiddleware,
  controller.createCurrency
);

router.patch(
  "/currencies/:id",
  gate(RESOURCES.accountingSettings, "update"),
  validator.updateCurrency,
  validatorMiddleware,
  controller.updateCurrency
);

router.delete(
  "/currencies/:id",
  gate(RESOURCES.accountingSettings, "update"),
  validator.idParam,
  validatorMiddleware,
  controller.deactivateCurrency
);

// `/exchange-rates` is declared before `/currencies/:id` would ever see it,
// and on its own path, so a rate can never arrive as a currency id.
router.get(
  "/exchange-rates",
  gate(RESOURCES.accounting, "view"),
  validator.listRates,
  validatorMiddleware,
  controller.listExchangeRates
);

router.post(
  "/exchange-rates",
  gate(RESOURCES.accountingSettings, "create"),
  validator.recordRate,
  validatorMiddleware,
  controller.recordExchangeRate
);

// ──────────────────────── Fiscal years and periods ──────────────────────────

router.get(
  "/fiscal-years",
  gate(RESOURCES.financialPeriod, "view"),
  controller.listFiscalYears
);

router.post(
  "/fiscal-years",
  gate(RESOURCES.financialPeriod, "create"),
  validator.createFiscalYear,
  validatorMiddleware,
  controller.createFiscalYear
);

router.post(
  "/fiscal-years/:id/generate-periods",
  gate(RESOURCES.financialPeriod, "create"),
  validator.idParam,
  validatorMiddleware,
  controller.generatePeriods
);

router.post(
  "/fiscal-years/:id/close",
  gate(RESOURCES.financialPeriod, "update"),
  validator.periodDecision,
  validatorMiddleware,
  controller.closeFiscalYear
);

router.get(
  "/periods",
  gate(RESOURCES.financialPeriod, "view"),
  validator.listPeriods,
  validatorMiddleware,
  controller.listPeriods
);

router.post(
  "/periods/:id/close",
  gate(RESOURCES.financialPeriod, "update"),
  validator.periodDecision,
  validatorMiddleware,
  controller.closePeriod
);

router.post(
  "/periods/:id/reopen",
  gate(RESOURCES.financialPeriod, "update"),
  validator.periodDecision,
  validatorMiddleware,
  controller.reopenPeriod
);

// ───────────────────────────── Chart of accounts ────────────────────────────

// Declared before `/accounts/:id`, so "tree" and "seed-default-chart" are
// never read as account ids.
router.get(
  "/accounts/tree",
  gate(RESOURCES.chartOfAccounts, "view"),
  controller.accountsTree
);

router.post(
  "/accounts/seed-default-chart",
  gate(RESOURCES.chartOfAccounts, "create"),
  controller.seedDefaultChart
);

router.get(
  "/accounts",
  gate(RESOURCES.chartOfAccounts, "view"),
  validator.listAccounts,
  validatorMiddleware,
  controller.listAccounts
);

router.post(
  "/accounts",
  gate(RESOURCES.chartOfAccounts, "create"),
  validator.createAccount,
  validatorMiddleware,
  controller.createAccount
);

router.get(
  "/accounts/:id",
  gate(RESOURCES.chartOfAccounts, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getAccount
);

router.patch(
  "/accounts/:id",
  gate(RESOURCES.chartOfAccounts, "update"),
  validator.updateAccount,
  validatorMiddleware,
  controller.updateAccount
);

router.post(
  "/accounts/:id/move",
  gate(RESOURCES.chartOfAccounts, "update"),
  validator.moveAccount,
  validatorMiddleware,
  controller.moveAccount
);

router.delete(
  "/accounts/:id",
  gate(RESOURCES.chartOfAccounts, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteAccount
);

// ───────────────────────────── Journal entries ──────────────────────────────

router.get(
  "/journal-entries",
  gate(RESOURCES.journalEntry, "view"),
  validator.listEntries,
  validatorMiddleware,
  controller.listEntries
);

router.post(
  "/journal-entries",
  gate(RESOURCES.journalEntry, "create"),
  validator.createEntry,
  validatorMiddleware,
  controller.createEntry
);

router.get(
  "/journal-entries/:id",
  gate(RESOURCES.journalEntry, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getEntry
);

router.patch(
  "/journal-entries/:id",
  gate(RESOURCES.journalEntry, "update"),
  validator.updateEntry,
  validatorMiddleware,
  controller.updateEntry
);

router.delete(
  "/journal-entries/:id",
  gate(RESOURCES.journalEntry, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteEntry
);

/**
 * Posting and reversing are separate permissions from editing a draft, and
 * deliberately so: writing up an entry and committing it to the books are
 * different authorities, and a company that wants four eyes on a posting
 * grants `journalEntry:update` widely and this narrowly.
 */
router.post(
  "/journal-entries/:id/post",
  gate(RESOURCES.journalEntry, "fullAccess"),
  validator.postEntry,
  validatorMiddleware,
  controller.postEntry
);

router.post(
  "/journal-entries/:id/reverse",
  gate(RESOURCES.journalEntry, "fullAccess"),
  validator.reverseEntry,
  validatorMiddleware,
  controller.reverseEntry
);

// ───────────────────────── Ledger and trial balance ─────────────────────────

router.get(
  "/general-ledger",
  gate(RESOURCES.generalLedger, "view"),
  validator.generalLedger,
  validatorMiddleware,
  controller.generalLedger
);

router.get(
  "/trial-balance",
  gate(RESOURCES.financialReport, "view"),
  validator.trialBalance,
  validatorMiddleware,
  controller.trialBalance
);

// ───────────────────────────── Sequences, audit ─────────────────────────────

router.get(
  "/sequences",
  gate(RESOURCES.accountingSettings, "view"),
  controller.listSequences
);

router.patch(
  "/sequences/:key",
  gate(RESOURCES.accountingSettings, "update"),
  validator.configureSequence,
  validatorMiddleware,
  controller.configureSequence
);

router.get(
  "/audit",
  gate(RESOURCES.accounting, "view"),
  validator.listing,
  validatorMiddleware,
  controller.listAudit
);

// ════════════════════════════════════════════════════════════════════════════
// Phase 2: org records, employee finance, salaries, loans, leave, overtime
// ════════════════════════════════════════════════════════════════════════════
//
// Four resources divide this work the way the work actually divides:
//
//  - `orgUnit`      — branches, departments and the holiday calendar: company
//                     structure, changed rarely, by an administrator.
//  - `employeeFinance` — profiles, salary components, structures and the
//                     salary history. Whoever may read this may read what
//                     everybody earns, which is why it is not folded into
//                     `accounting`.
//  - `employeeTime` — leave and overtime *records*. An employee asking for
//                     leave must not need the resource that exposes salaries.
//  - `employeeTimeApproval` — deciding those requests, which is a different
//                     job from filing them, exactly as `payrollApproval` is a
//                     different job from running payroll.

// ── Branches ────────────────────────────────────────────────────────────────

router.get(
  "/branches",
  gate(RESOURCES.orgUnit, "view"),
  validator.listing,
  validatorMiddleware,
  controller.listBranches
);

router.post(
  "/branches",
  gate(RESOURCES.orgUnit, "create"),
  validator.createBranch,
  validatorMiddleware,
  controller.createBranch
);

router.patch(
  "/branches/:id",
  gate(RESOURCES.orgUnit, "update"),
  validator.updateBranch,
  validatorMiddleware,
  controller.updateBranch
);

router.delete(
  "/branches/:id",
  gate(RESOURCES.orgUnit, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteBranch
);

// ── Departments ─────────────────────────────────────────────────────────────

router.get(
  "/departments",
  gate(RESOURCES.orgUnit, "view"),
  validator.listing,
  validatorMiddleware,
  controller.listDepartments
);

router.post(
  "/departments/seed-standard",
  gate(RESOURCES.orgUnit, "create"),
  controller.seedDepartments
);

router.post(
  "/departments",
  gate(RESOURCES.orgUnit, "create"),
  validator.createDepartment,
  validatorMiddleware,
  controller.createDepartment
);

router.patch(
  "/departments/:id",
  gate(RESOURCES.orgUnit, "update"),
  validator.updateDepartment,
  validatorMiddleware,
  controller.updateDepartment
);

router.delete(
  "/departments/:id",
  gate(RESOURCES.orgUnit, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteDepartment
);

// ── Holiday calendars ───────────────────────────────────────────────────────

router.get(
  "/holiday-calendars",
  gate(RESOURCES.orgUnit, "view"),
  validator.listing,
  validatorMiddleware,
  controller.listHolidayCalendars
);

router.post(
  "/holiday-calendars",
  gate(RESOURCES.orgUnit, "update"),
  validator.saveHolidayCalendar,
  validatorMiddleware,
  controller.saveHolidayCalendar
);

// ── Employee financial profiles ─────────────────────────────────────────────

router.get(
  "/employees",
  gate(RESOURCES.employeeFinance, "view"),
  validator.listEmployees,
  validatorMiddleware,
  controller.listEmployees
);

router.get(
  "/employees/unprofiled",
  gate(RESOURCES.employeeFinance, "create"),
  controller.listUnprofiledMembers
);

router.get(
  "/employees/:id",
  gate(RESOURCES.employeeFinance, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getEmployee
);

router.post(
  "/employees",
  gate(RESOURCES.employeeFinance, "create"),
  validator.createEmployee,
  validatorMiddleware,
  controller.createEmployee
);

router.patch(
  "/employees/:id",
  gate(RESOURCES.employeeFinance, "update"),
  validator.updateEmployee,
  validatorMiddleware,
  controller.updateEmployee
);

router.post(
  "/employees/:id/terminate",
  gate(RESOURCES.employeeFinance, "fullAccess"),
  validator.terminateEmployee,
  validatorMiddleware,
  controller.terminateEmployee
);

// ── Salary components and structures ────────────────────────────────────────

router.get(
  "/salary-components",
  gate(RESOURCES.employeeFinance, "view"),
  validator.listing,
  validatorMiddleware,
  controller.listSalaryComponents
);

router.post(
  "/salary-components",
  gate(RESOURCES.employeeFinance, "create"),
  validator.createSalaryComponent,
  validatorMiddleware,
  controller.createSalaryComponent
);

router.patch(
  "/salary-components/:id",
  gate(RESOURCES.employeeFinance, "update"),
  validator.updateSalaryComponent,
  validatorMiddleware,
  controller.updateSalaryComponent
);

router.delete(
  "/salary-components/:id",
  gate(RESOURCES.employeeFinance, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteSalaryComponent
);

router.get(
  "/salary-structures",
  gate(RESOURCES.employeeFinance, "view"),
  validator.listing,
  validatorMiddleware,
  controller.listSalaryStructures
);

router.get(
  "/salary-structures/:id",
  gate(RESOURCES.employeeFinance, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getSalaryStructure
);

router.post(
  "/salary-structures",
  gate(RESOURCES.employeeFinance, "create"),
  validator.createSalaryStructure,
  validatorMiddleware,
  controller.createSalaryStructure
);

router.patch(
  "/salary-structures/:id",
  gate(RESOURCES.employeeFinance, "update"),
  validator.updateSalaryStructure,
  validatorMiddleware,
  controller.updateSalaryStructure
);

router.delete(
  "/salary-structures/:id",
  gate(RESOURCES.employeeFinance, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteSalaryStructure
);

// ── Salary history ──────────────────────────────────────────────────────────

router.get(
  "/employees/:userId/salary-revisions",
  gate(RESOURCES.employeeFinance, "view"),
  validator.userIdParam,
  validatorMiddleware,
  controller.listSalaryRevisions
);

// `fullAccess`, not `update`: this is what somebody is paid.
router.post(
  "/salary-revisions",
  gate(RESOURCES.employeeFinance, "fullAccess"),
  validator.recordSalaryRevision,
  validatorMiddleware,
  controller.recordSalaryRevision
);

// ── Loans and advances ──────────────────────────────────────────────────────

router.get(
  "/obligations",
  gate(RESOURCES.employeeFinance, "view"),
  validator.listObligations,
  validatorMiddleware,
  controller.listObligations
);

router.get(
  "/obligations/:id",
  gate(RESOURCES.employeeFinance, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getObligation
);

router.post(
  "/obligations",
  gate(RESOURCES.employeeFinance, "create"),
  validator.createObligation,
  validatorMiddleware,
  controller.createObligation
);

router.patch(
  "/obligations/:id",
  gate(RESOURCES.employeeFinance, "update"),
  validator.updateObligation,
  validatorMiddleware,
  controller.updateObligation
);

router.post(
  "/obligations/:id/approve",
  gate(RESOURCES.employeeFinance, "fullAccess"),
  validator.obligationDecision,
  validatorMiddleware,
  controller.approveObligation
);

router.post(
  "/obligations/:id/cancel",
  gate(RESOURCES.employeeFinance, "update"),
  validator.obligationDecision,
  validatorMiddleware,
  controller.cancelObligation
);

// Paying money out posts a journal entry, so it needs the same standing as
// approving one.
router.post(
  "/obligations/:id/disburse",
  gate(RESOURCES.employeeFinance, "fullAccess"),
  validator.disburseObligation,
  validatorMiddleware,
  controller.disburseObligation
);

router.post(
  "/obligations/:id/repayments",
  gate(RESOURCES.employeeFinance, "update"),
  validator.recordRepayment,
  validatorMiddleware,
  controller.recordRepayment
);

router.get(
  "/employees/:userId/outstanding",
  gate(RESOURCES.employeeFinance, "view"),
  validator.userIdParam,
  validatorMiddleware,
  controller.employeeOutstanding
);

// ── Leave ───────────────────────────────────────────────────────────────────

router.get(
  "/leave-types",
  gate(RESOURCES.employeeTime, "view"),
  validator.listing,
  validatorMiddleware,
  controller.listLeaveTypes
);

router.post(
  "/leave-types",
  gate(RESOURCES.orgUnit, "create"),
  validator.createLeaveType,
  validatorMiddleware,
  controller.createLeaveType
);

router.patch(
  "/leave-types/:id",
  gate(RESOURCES.orgUnit, "update"),
  validator.updateLeaveType,
  validatorMiddleware,
  controller.updateLeaveType
);

router.delete(
  "/leave-types/:id",
  gate(RESOURCES.orgUnit, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteLeaveType
);

router.get(
  "/employees/:userId/leave-balances",
  gate(RESOURCES.employeeTime, "view"),
  validator.userIdParam,
  validatorMiddleware,
  controller.employeeLeaveBalances
);

router.post(
  "/leave-balances/adjust",
  gate(RESOURCES.employeeTimeApproval, "fullAccess"),
  validator.adjustLeaveBalance,
  validatorMiddleware,
  controller.adjustLeaveBalance
);

router.get(
  "/leave-requests",
  gate(RESOURCES.employeeTime, "view"),
  validator.listLeaveRequests,
  validatorMiddleware,
  controller.listLeaveRequests
);

router.post(
  "/leave-requests/preview",
  gate(RESOURCES.employeeTime, "view"),
  validator.leaveRequestBody,
  validatorMiddleware,
  controller.previewLeaveDays
);

router.post(
  "/leave-requests",
  gate(RESOURCES.employeeTime, "create"),
  validator.leaveRequestBody,
  validatorMiddleware,
  controller.createLeaveRequest
);

/**
 * Registered after `/leave-requests` and `/leave-requests/preview`, so
 * neither is read as an id.
 */
router.get(
  "/leave-requests/:id",
  gate(RESOURCES.employeeTime, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getLeaveRequest
);

router.post(
  "/leave-requests/:id/decide",
  gate(RESOURCES.employeeTimeApproval, "update"),
  validator.decideRequest,
  validatorMiddleware,
  controller.decideLeaveRequest
);

router.post(
  "/leave-requests/:id/cancel",
  gate(RESOURCES.employeeTime, "update"),
  validator.cancelRequest,
  validatorMiddleware,
  controller.cancelLeaveRequest
);

// ── Overtime ────────────────────────────────────────────────────────────────

router.get(
  "/overtime-rules",
  gate(RESOURCES.employeeTime, "view"),
  validator.listing,
  validatorMiddleware,
  controller.listOvertimeRules
);

router.post(
  "/overtime-rules",
  gate(RESOURCES.orgUnit, "update"),
  validator.saveOvertimeRule,
  validatorMiddleware,
  controller.saveOvertimeRule
);

router.get(
  "/overtime-records",
  gate(RESOURCES.employeeTime, "view"),
  validator.listOvertimeRecords,
  validatorMiddleware,
  controller.listOvertimeRecords
);

router.post(
  "/overtime-records",
  gate(RESOURCES.employeeTime, "create"),
  validator.createOvertimeRecord,
  validatorMiddleware,
  controller.createOvertimeRecord
);

router.patch(
  "/overtime-records/:id",
  gate(RESOURCES.employeeTime, "update"),
  validator.updateOvertimeRecord,
  validatorMiddleware,
  controller.updateOvertimeRecord
);

router.post(
  "/overtime-records/:id/decide",
  gate(RESOURCES.employeeTimeApproval, "update"),
  validator.decideRequest,
  validatorMiddleware,
  controller.decideOvertimeRecord
);

router.post(
  "/overtime-records/:id/cancel",
  gate(RESOURCES.employeeTime, "update"),
  validator.cancelRequest,
  validatorMiddleware,
  controller.cancelOvertimeRecord
);

// ── Payroll ─────────────────────────────────────────────────────────────────
//
// Two resources, held apart on purpose:
//
//  - `payroll` — running the figures, and reading them. The payroll clerk's
//    work.
//  - `payrollApproval` — agreeing to them, putting them in the ledger,
//    paying them out, reversing them. The authority that answers for the
//    money.
//
// A company can grant both to one person; most should not. The split exists
// so that the person who computes a payroll is not, by the design of the
// system, the only person who has to be convinced by it. Posting, paying and
// reversing all sit behind the approval gate because each one is a statement
// to the outside world: the ledger is right, the money left, the month was
// wrong.
//
// Reading a payslip is gated by `payroll` view, which is coarse: anybody who
// can see one employee's pay can see the run. Per-employee visibility is a
// Phase 9 question, and the route layer is where it will be answered.

router.post(
  "/payroll-runs",
  gate(RESOURCES.payroll, "create"),
  validator.createPayrollRun,
  validatorMiddleware,
  controller.createPayrollRun
);

router.get(
  "/payroll-runs",
  gate(RESOURCES.payroll, "view"),
  validator.listPayrollRuns,
  validatorMiddleware,
  controller.listPayrollRuns
);

router.get(
  "/payroll-runs/:id",
  gate(RESOURCES.payroll, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getPayrollRun
);

router.post(
  "/payroll-runs/:id/recompute",
  gate(RESOURCES.payroll, "update"),
  validator.recomputePayrollRun,
  validatorMiddleware,
  controller.recomputePayrollRun
);

router.post(
  "/payroll-runs/:id/employees",
  gate(RESOURCES.payroll, "update"),
  validator.payrollEmployeeToggle,
  validatorMiddleware,
  controller.setPayrollEmployeeExcluded
);

router.post(
  "/payroll-runs/:id/approve",
  gate(RESOURCES.payrollApproval, "update"),
  validator.approvePayrollRun,
  validatorMiddleware,
  controller.approvePayrollRun
);

router.post(
  "/payroll-runs/:id/post",
  gate(RESOURCES.payrollApproval, "update"),
  validator.postPayrollRun,
  validatorMiddleware,
  controller.postPayrollRun
);

router.post(
  "/payroll-runs/:id/pay",
  gate(RESOURCES.payrollApproval, "update"),
  validator.payPayrollRun,
  validatorMiddleware,
  controller.payPayrollRun
);

router.post(
  "/payroll-runs/:id/reverse",
  gate(RESOURCES.payrollApproval, "delete"),
  validator.reversePayrollRun,
  validatorMiddleware,
  controller.reversePayrollRun
);

router.post(
  "/payroll-runs/:id/cancel",
  gate(RESOURCES.payroll, "delete"),
  validator.cancelPayrollRun,
  validatorMiddleware,
  controller.cancelPayrollRun
);

router.get(
  "/payroll-runs/:id/payslips",
  gate(RESOURCES.payroll, "view"),
  validator.listing,
  validatorMiddleware,
  controller.listPayslips
);

router.get(
  "/payslips/:id",
  gate(RESOURCES.payroll, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getPayslip
);

router.get(
  "/employees/:userId/payslips",
  gate(RESOURCES.payroll, "view"),
  validator.userIdParam,
  validatorMiddleware,
  controller.listEmployeePayslips
);

// ── Customers, suppliers and the documents between them ─────────────────────
//
// Four resources, divided the way the work is:
//
//  - `customer` / `supplier` — the address book. Whoever keeps it.
//  - `invoice` — what the company bills. The sales side.
//  - `expense` / `expenseApproval` — what the company spends, and who agrees
//    to it. A purchase bill and an expense are both spending, so both are
//    created under `expense` and both are *posted* under `expenseApproval`:
//    the person who records a cost is not, by the design of the system, the
//    only person who has to be convinced by it.
//  - `financialDocument` — payments and receipts, which are one endpoint for
//    both directions and so cannot be split between the sales and purchase
//    resources without making the gate lie about what it guards.
//
// The address book is under two prefixes rather than one, so that a company
// can let somebody keep its customer list without also handing them its
// supplier list. Both reach the same records; `role` is bound by the route,
// never read from the request.

/** Binds the part a party plays, so the route decides it and not the caller. */
const partyRole = (role) => (req, res, next) => {
  req.query.role = role;
  if (req.body && req.body.kind === undefined && req.method !== "GET") {
    req.body.kind = role;
  }
  return next();
};

// ── Customers ───────────────────────────────────────────────────────────────

router.get(
  "/customers",
  gate(RESOURCES.customer, "view"),
  partyRole("customer"),
  validator.listPartners,
  validatorMiddleware,
  controller.listPartners
);

router.post(
  "/customers",
  gate(RESOURCES.customer, "create"),
  partyRole("customer"),
  validator.createPartner,
  validatorMiddleware,
  controller.createPartner
);

router.get(
  "/customers/:id",
  gate(RESOURCES.customer, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getPartner
);

router.patch(
  "/customers/:id",
  gate(RESOURCES.customer, "update"),
  validator.updatePartner,
  validatorMiddleware,
  controller.updatePartner
);

router.delete(
  "/customers/:id",
  gate(RESOURCES.customer, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deletePartner
);

router.get(
  "/customers/:id/statement",
  gate(RESOURCES.customer, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.partnerStatement
);

// What is still open for them, so a payment form can offer it rather than
// asking somebody to remember document numbers.
router.get(
  "/customers/:id/open-documents",
  gate(RESOURCES.customer, "view"),
  validator.openDocuments,
  validatorMiddleware,
  controller.openDocumentsForPartner
);

// ── Suppliers ───────────────────────────────────────────────────────────────

router.get(
  "/suppliers",
  gate(RESOURCES.supplier, "view"),
  partyRole("supplier"),
  validator.listPartners,
  validatorMiddleware,
  controller.listPartners
);

router.post(
  "/suppliers",
  gate(RESOURCES.supplier, "create"),
  partyRole("supplier"),
  validator.createPartner,
  validatorMiddleware,
  controller.createPartner
);

router.get(
  "/suppliers/:id",
  gate(RESOURCES.supplier, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getPartner
);

router.patch(
  "/suppliers/:id",
  gate(RESOURCES.supplier, "update"),
  validator.updatePartner,
  validatorMiddleware,
  controller.updatePartner
);

router.delete(
  "/suppliers/:id",
  gate(RESOURCES.supplier, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deletePartner
);

router.get(
  "/suppliers/:id/statement",
  gate(RESOURCES.supplier, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.partnerStatement
);

// What is still open for them, so a payment form can offer it rather than
// asking somebody to remember document numbers.
router.get(
  "/suppliers/:id/open-documents",
  gate(RESOURCES.supplier, "view"),
  validator.openDocuments,
  validatorMiddleware,
  controller.openDocumentsForPartner
);

// ── Sales invoices ──────────────────────────────────────────────────────────

router.get(
  "/invoices",
  gate(RESOURCES.invoice, "view"),
  validator.listTradeDocuments,
  validatorMiddleware,
  controller.listInvoices
);

router.post(
  "/invoices",
  gate(RESOURCES.invoice, "create"),
  validator.createTradeDocument,
  validatorMiddleware,
  controller.createInvoice
);

router.get(
  "/invoices/:id",
  gate(RESOURCES.invoice, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getInvoice
);

router.patch(
  "/invoices/:id",
  gate(RESOURCES.invoice, "update"),
  validator.updateTradeDocument,
  validatorMiddleware,
  controller.updateInvoice
);

router.delete(
  "/invoices/:id",
  gate(RESOURCES.invoice, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteInvoice
);

router.post(
  "/invoices/:id/post",
  gate(RESOURCES.invoice, "update"),
  validator.idParam,
  validatorMiddleware,
  controller.postInvoice
);

router.post(
  "/invoices/:id/cancel",
  gate(RESOURCES.invoice, "update"),
  validator.cancelDocument,
  validatorMiddleware,
  controller.cancelInvoice
);

// Reversal is a delete-level act: it undoes something the outside world has
// already been told about.
router.post(
  "/invoices/:id/reverse",
  gate(RESOURCES.invoice, "delete"),
  validator.reverseDocument,
  validatorMiddleware,
  controller.reverseInvoice
);

// ── Purchase bills ──────────────────────────────────────────────────────────

router.get(
  "/bills",
  gate(RESOURCES.expense, "view"),
  validator.listTradeDocuments,
  validatorMiddleware,
  controller.listBills
);

router.post(
  "/bills",
  gate(RESOURCES.expense, "create"),
  validator.createTradeDocument,
  validatorMiddleware,
  controller.createBill
);

router.get(
  "/bills/:id",
  gate(RESOURCES.expense, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getBill
);

router.patch(
  "/bills/:id",
  gate(RESOURCES.expense, "update"),
  validator.updateTradeDocument,
  validatorMiddleware,
  controller.updateBill
);

router.delete(
  "/bills/:id",
  gate(RESOURCES.expense, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteBill
);

router.post(
  "/bills/:id/post",
  gate(RESOURCES.expenseApproval, "update"),
  validator.idParam,
  validatorMiddleware,
  controller.postBill
);

router.post(
  "/bills/:id/cancel",
  gate(RESOURCES.expense, "update"),
  validator.cancelDocument,
  validatorMiddleware,
  controller.cancelBill
);

router.post(
  "/bills/:id/reverse",
  gate(RESOURCES.expenseApproval, "delete"),
  validator.reverseDocument,
  validatorMiddleware,
  controller.reverseBill
);

// ── Expenses ────────────────────────────────────────────────────────────────

router.get(
  "/expenses",
  gate(RESOURCES.expense, "view"),
  validator.listExpenses,
  validatorMiddleware,
  controller.listExpenses
);

router.post(
  "/expenses",
  gate(RESOURCES.expense, "create"),
  validator.createExpense,
  validatorMiddleware,
  controller.createExpense
);

router.get(
  "/expenses/:id",
  gate(RESOURCES.expense, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getExpense
);

router.patch(
  "/expenses/:id",
  gate(RESOURCES.expense, "update"),
  validator.updateExpense,
  validatorMiddleware,
  controller.updateExpense
);

router.delete(
  "/expenses/:id",
  gate(RESOURCES.expense, "delete"),
  validator.idParam,
  validatorMiddleware,
  controller.deleteExpense
);

router.post(
  "/expenses/:id/post",
  gate(RESOURCES.expenseApproval, "update"),
  validator.postExpense,
  validatorMiddleware,
  controller.postExpense
);

router.post(
  "/expenses/:id/cancel",
  gate(RESOURCES.expense, "update"),
  validator.cancelDocument,
  validatorMiddleware,
  controller.cancelExpense
);

router.post(
  "/expenses/:id/reverse",
  gate(RESOURCES.expenseApproval, "delete"),
  validator.reverseDocument,
  validatorMiddleware,
  controller.reverseExpense
);

// ── Payments and receipts ───────────────────────────────────────────────────

router.get(
  "/payments",
  gate(RESOURCES.financialDocument, "view"),
  validator.listPayments,
  validatorMiddleware,
  controller.listPayments
);

router.post(
  "/payments",
  gate(RESOURCES.financialDocument, "create"),
  validator.recordPayment,
  validatorMiddleware,
  controller.recordPayment
);

router.get(
  "/payments/:id",
  gate(RESOURCES.financialDocument, "view"),
  validator.idParam,
  validatorMiddleware,
  controller.getPayment
);

router.post(
  "/payments/:id/reverse",
  gate(RESOURCES.financialDocument, "delete"),
  validator.reverseDocument,
  validatorMiddleware,
  controller.reversePayment
);

// ── Reports ─────────────────────────────────────────────────────────────────
//
// All read-only, all behind one resource, because a company that lets
// somebody see the profit and loss has already told them everything the
// ageing reports would.

router.get(
  "/reports/profit-and-loss",
  gate(RESOURCES.financialReport, "view"),
  validator.reportWindow,
  validatorMiddleware,
  controller.profitAndLoss
);

router.get(
  "/reports/balance-sheet",
  gate(RESOURCES.financialReport, "view"),
  validator.reportWindow,
  validatorMiddleware,
  controller.balanceSheet
);

router.get(
  "/reports/receivables-aging",
  gate(RESOURCES.financialReport, "view"),
  validator.agingReport,
  validatorMiddleware,
  controller.receivablesAging
);

router.get(
  "/reports/payables-aging",
  gate(RESOURCES.financialReport, "view"),
  validator.agingReport,
  validatorMiddleware,
  controller.payablesAging
);

// One call behind the analytics screen: the figures on it are read together
// and have to agree with each other.
router.get(
  "/reports/overview",
  gate(RESOURCES.financialReport, "view"),
  validator.reportWindow,
  validatorMiddleware,
  controller.businessOverview
);

module.exports = router;

