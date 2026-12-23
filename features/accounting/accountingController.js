const { resolveCompanyForUser } = require("../../core/access/companyResolver");

const settingsService = require("./services/settingsService");
const currencyService = require("./services/currencyService");
const periodService = require("./services/periodService");
const accountsService = require("./services/chartOfAccountsService");
const journalService = require("./services/journalService");
const ledgerService = require("./services/ledgerService");
const sequenceService = require("./services/sequenceService");
const audit = require("./services/accountingAuditService");

/**
 * The accounting endpoints.
 *
 * Every handler resolves the company from the authenticated user, through the
 * same resolver the rest of the API uses. A `companyId` in a body or a query
 * string is never read: in accounting that is not a convenience, it is the
 * difference between seeing your own books and seeing somebody else's.
 *
 * The response envelope is the project's: `{success, data, pagination?,
 * message}`.
 */

const _company = (req) => resolveCompanyForUser(req.userId, null);

const _paging = (query) => ({
  limit: Number(query.limit) > 0 ? Number(query.limit) : 50,
  skip: Number(query.skip) > 0 ? Number(query.skip) : 0,
});

const ok = (res, data, message, extra = {}) =>
  res.status(200).json({ success: true, data, message, ...extra });

const created = (res, data, message) =>
  res.status(201).json({ success: true, data, message });

/** Wraps a handler so each one does not repeat the same try/catch. */
const handler = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (error) {
    next(error);
  }
};

// ── Settings ────────────────────────────────────────────────────────────────

/**
 * The company's configuration.
 *
 * Answers 200 with `null` rather than 404 when accounting has not been set up:
 * "not configured yet" is the normal state of a company that has never opened
 * this screen, and the screen needs to know it in order to offer the setup
 * form.
 */
exports.getSettings = handler(async (req, res) => {
  const companyId = await _company(req);
  const settings = await settingsService.find(companyId);
  return ok(
    res,
    settings,
    settings ? "Accounting settings fetched" : "Accounting is not configured yet"
  );
});

exports.createSettings = handler(async (req, res) => {
  const companyId = await _company(req);
  const settings = await settingsService.create(companyId, req.body, req.userId);
  return created(res, settings, "Accounting configured");
});

exports.updateSettings = handler(async (req, res) => {
  const companyId = await _company(req);
  const settings = await settingsService.update(companyId, req.body, req.userId);
  return ok(res, settings, "Accounting settings updated");
});

// ── Currencies ──────────────────────────────────────────────────────────────

exports.listCurrencies = handler(async (req, res) => {
  const companyId = await _company(req);
  const currencies = await currencyService.list({
    companyId,
    includeInactive: req.query.includeInactive === "true",
  });
  return ok(res, currencies, "Currencies fetched");
});

exports.createCurrency = handler(async (req, res) => {
  const companyId = await _company(req);
  const currency = await currencyService.create(companyId, req.body, req.userId);
  return created(res, currency, "Currency configured");
});

exports.updateCurrency = handler(async (req, res) => {
  const companyId = await _company(req);
  const currency = await currencyService.update(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, currency, "Currency updated");
});

exports.deactivateCurrency = handler(async (req, res) => {
  const companyId = await _company(req);
  const currency = await currencyService.deactivate(
    companyId,
    req.params.id,
    req.userId
  );
  return ok(res, currency, "Currency deactivated");
});

exports.listExchangeRates = handler(async (req, res) => {
  const companyId = await _company(req);
  const { rates, total } = await currencyService.listRates({
    companyId,
    fromCurrency: req.query.fromCurrency,
    toCurrency: req.query.toCurrency,
    from: req.query.from,
    to: req.query.to,
    ..._paging(req.query),
  });
  return ok(res, rates, "Exchange rates fetched", { pagination: { total } });
});

exports.recordExchangeRate = handler(async (req, res) => {
  const companyId = await _company(req);
  const rate = await currencyService.recordRate(companyId, req.body, req.userId);
  return created(res, rate, "Exchange rate recorded");
});

// ── Fiscal years and periods ────────────────────────────────────────────────

exports.listFiscalYears = handler(async (req, res) => {
  const companyId = await _company(req);
  const years = await periodService.listFiscalYears(companyId);
  return ok(res, years, "Fiscal years fetched");
});

exports.createFiscalYear = handler(async (req, res) => {
  const companyId = await _company(req);
  const year = await periodService.createFiscalYear(
    companyId,
    req.body,
    req.userId
  );
  return created(res, year, "Fiscal year created");
});

exports.generatePeriods = handler(async (req, res) => {
  const companyId = await _company(req);
  const periods = await periodService.generatePeriods(
    companyId,
    req.params.id,
    req.userId
  );
  return created(res, periods, "Accounting periods generated");
});

exports.closeFiscalYear = handler(async (req, res) => {
  const companyId = await _company(req);
  const year = await periodService.closeFiscalYear(
    companyId,
    req.params.id,
    { note: req.body.note },
    req.userId
  );
  return ok(res, year, "Fiscal year closed");
});

exports.listPeriods = handler(async (req, res) => {
  const companyId = await _company(req);
  const periods = await periodService.listPeriods({
    companyId,
    fiscalYearId: req.query.fiscalYearId,
    kind: req.query.kind,
    status: req.query.status,
  });
  return ok(res, periods, "Accounting periods fetched");
});

exports.closePeriod = handler(async (req, res) => {
  const companyId = await _company(req);
  const period = await periodService.closePeriod(
    companyId,
    req.params.id,
    { note: req.body.note },
    req.userId
  );
  return ok(res, period, `Period ${period.code} closed`);
});

exports.reopenPeriod = handler(async (req, res) => {
  const companyId = await _company(req);
  const period = await periodService.reopenPeriod(
    companyId,
    req.params.id,
    { note: req.body.note },
    req.userId
  );
  return ok(res, period, `Period ${period.code} reopened`);
});

// ── Chart of accounts ───────────────────────────────────────────────────────

exports.listAccounts = handler(async (req, res) => {
  const companyId = await _company(req);
  const { accounts, total } = await accountsService.list({
    companyId,
    type: req.query.type,
    group: req.query.group,
    search: req.query.search,
    includeInactive: req.query.includeInactive === "true",
    postableOnly: req.query.postableOnly === "true",
    limit: Number(req.query.limit) > 0 ? Number(req.query.limit) : 500,
    skip: Number(req.query.skip) > 0 ? Number(req.query.skip) : 0,
  });
  return ok(res, accounts, "Accounts fetched", { pagination: { total } });
});

exports.accountsTree = handler(async (req, res) => {
  const companyId = await _company(req);
  const tree = await accountsService.tree({
    companyId,
    includeInactive: req.query.includeInactive === "true",
  });
  return ok(res, tree, "Chart of accounts fetched");
});

exports.getAccount = handler(async (req, res) => {
  const companyId = await _company(req);
  const account = await accountsService.getById(companyId, req.params.id);
  return ok(res, account, "Account fetched");
});

exports.createAccount = handler(async (req, res) => {
  const companyId = await _company(req);
  const account = await accountsService.create(companyId, req.body, req.userId);
  return created(res, account, "Account created");
});

exports.updateAccount = handler(async (req, res) => {
  const companyId = await _company(req);
  const account = await accountsService.update(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, account, "Account updated");
});

exports.moveAccount = handler(async (req, res) => {
  const companyId = await _company(req);
  const account = await accountsService.move(
    companyId,
    req.params.id,
    req.body.parentId || null,
    req.userId
  );
  return ok(res, account, "Account moved");
});

exports.deleteAccount = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await accountsService.remove(companyId, req.params.id, req.userId);
  return ok(res, result, "Account deleted");
});

exports.seedDefaultChart = handler(async (req, res) => {
  const companyId = await _company(req);
  const accounts = await accountsService.seedDefaultChart(companyId, req.userId);
  return created(
    res,
    accounts,
    `Installed a default chart of ${accounts.length} accounts`
  );
});

// ── Journal entries ─────────────────────────────────────────────────────────

exports.listEntries = handler(async (req, res) => {
  const companyId = await _company(req);
  const { entries, total } = await journalService.list({
    companyId,
    status: req.query.status,
    kind: req.query.kind,
    from: req.query.from,
    to: req.query.to,
    accountId: req.query.accountId,
    branchId: req.query.branchId,
    departmentId: req.query.departmentId,
    sourceType: req.query.sourceType,
    sourceId: req.query.sourceId,
    search: req.query.search,
    ..._paging(req.query),
  });
  return ok(res, entries, "Journal entries fetched", { pagination: { total } });
});

exports.getEntry = handler(async (req, res) => {
  const companyId = await _company(req);
  const entry = await journalService.getById(companyId, req.params.id);
  return ok(res, entry, "Journal entry fetched");
});

exports.createEntry = handler(async (req, res) => {
  const companyId = await _company(req);
  const entry = await journalService.createDraft(companyId, req.body, req.userId);
  return created(res, entry, `Draft entry ${entry.number} created`);
});

exports.updateEntry = handler(async (req, res) => {
  const companyId = await _company(req);
  const entry = await journalService.updateDraft(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, entry, `Draft entry ${entry.number} updated`);
});

exports.deleteEntry = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await journalService.deleteDraft(
    companyId,
    req.params.id,
    req.userId
  );
  return ok(res, result, `Draft entry ${result.number} deleted`);
});

exports.postEntry = handler(async (req, res) => {
  const companyId = await _company(req);
  const entry = await journalService.post(companyId, req.params.id, req.userId, {
    note: req.body.note,
  });
  return ok(res, entry, `Entry ${entry.number} posted`);
});

exports.reverseEntry = handler(async (req, res) => {
  const companyId = await _company(req);
  const reversal = await journalService.reverse(
    companyId,
    req.params.id,
    { date: req.body.date, reason: req.body.reason },
    req.userId
  );
  return created(res, reversal, `Reversing entry ${reversal.number} posted`);
});

// ── Ledger, trial balance, dashboard ────────────────────────────────────────

exports.generalLedger = handler(async (req, res) => {
  const companyId = await _company(req);
  const ledger = await ledgerService.generalLedger({
    companyId,
    accountId: req.query.accountId,
    from: req.query.from,
    to: req.query.to,
    branchId: req.query.branchId,
    departmentId: req.query.departmentId,
    costCenterId: req.query.costCenterId,
    limit: Number(req.query.limit) > 0 ? Number(req.query.limit) : 500,
    skip: Number(req.query.skip) > 0 ? Number(req.query.skip) : 0,
  });
  return ok(res, ledger, "General ledger fetched", {
    pagination: { total: ledger.total },
  });
});

exports.trialBalance = handler(async (req, res) => {
  const companyId = await _company(req);
  const report = await ledgerService.trialBalance({
    companyId,
    from: req.query.from,
    to: req.query.to,
    branchId: req.query.branchId,
    departmentId: req.query.departmentId,
    costCenterId: req.query.costCenterId,
  });
  return ok(res, report, "Trial balance fetched");
});

exports.dashboard = handler(async (req, res) => {
  const companyId = await _company(req);

  // The dashboard is also the screen somebody lands on before accounting has
  // ever been configured, so it answers rather than refusing — with
  // `configured: false`, which is what the screen needs to offer setup.
  const settings = await settingsService.find(companyId);
  if (!settings) {
    return ok(
      res,
      { configured: false, chartSeeded: false },
      "Accounting is not configured yet"
    );
  }

  const data = await ledgerService.dashboard({
    companyId,
    from: req.query.from,
    to: req.query.to,
    branchId: req.query.branchId,
    departmentId: req.query.departmentId,
  });
  return ok(res, data, "Accounting dashboard fetched");
});

// ── Sequences and audit ─────────────────────────────────────────────────────

exports.listSequences = handler(async (req, res) => {
  const companyId = await _company(req);
  const sequences = await sequenceService.list(companyId);
  return ok(res, sequences, "Numbering sequences fetched");
});

exports.configureSequence = handler(async (req, res) => {
  const companyId = await _company(req);
  const sequence = await sequenceService.configure(
    companyId,
    req.params.key,
    req.body
  );
  return ok(res, sequence, "Numbering sequence updated");
});

exports.listAudit = handler(async (req, res) => {
  const companyId = await _company(req);
  const { events, total } = await audit.list({
    companyId,
    targetType: req.query.targetType,
    targetId: req.query.targetId,
    action: req.query.action,
    from: req.query.from,
    to: req.query.to,
    ..._paging(req.query),
  });
  return ok(res, events, "Audit trail fetched", { pagination: { total } });
});

// ════════════════════════════════════════════════════════════════════════════
// Phase 2: org records, employee finance, salaries, loans, leave, overtime
// ════════════════════════════════════════════════════════════════════════════

const orgService = require("./services/orgService");
const employeeService = require("./services/employeeFinanceService");
const salaryService = require("./services/salaryService");
const obligationService = require("./services/obligationService");
const leaveService = require("./services/leaveService");
const overtimeService = require("./services/overtimeService");
const payrollService = require("./services/payrollService");

const _bool = (value) => value === true || value === "true" || value === "1";

// ── Branches ────────────────────────────────────────────────────────────────

exports.listBranches = handler(async (req, res) => {
  const companyId = await _company(req);
  const branches = await orgService.listBranches({
    companyId,
    includeInactive: _bool(req.query.includeInactive),
  });
  return ok(res, branches, "Branches fetched");
});

exports.createBranch = handler(async (req, res) => {
  const companyId = await _company(req);
  const branch = await orgService.createBranch(companyId, req.body, req.userId);
  return created(res, branch, "Branch created");
});

exports.updateBranch = handler(async (req, res) => {
  const companyId = await _company(req);
  const branch = await orgService.updateBranch(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, branch, "Branch updated");
});

exports.deleteBranch = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await orgService.deleteBranch(companyId, req.params.id, req.userId);
  return ok(res, result, "Branch deleted");
});

// ── Departments ─────────────────────────────────────────────────────────────

exports.listDepartments = handler(async (req, res) => {
  const companyId = await _company(req);
  const departments = await orgService.listDepartments({
    companyId,
    includeInactive: _bool(req.query.includeInactive),
    branchId: req.query.branchId,
  });
  return ok(res, departments, "Departments fetched");
});

exports.seedDepartments = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await orgService.seedSystemDepartments(companyId, req.userId);
  return ok(
    res,
    result,
    result.created > 0
      ? `${result.created} department(s) created`
      : "The standard departments were already in place"
  );
});

exports.createDepartment = handler(async (req, res) => {
  const companyId = await _company(req);
  const department = await orgService.createDepartment(companyId, req.body, req.userId);
  return created(res, department, "Department created");
});

exports.updateDepartment = handler(async (req, res) => {
  const companyId = await _company(req);
  const department = await orgService.updateDepartment(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, department, "Department updated");
});

exports.deleteDepartment = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await orgService.deleteDepartment(companyId, req.params.id, req.userId);
  return ok(res, result, "Department deleted");
});

// ── Holiday calendars ───────────────────────────────────────────────────────

exports.listHolidayCalendars = handler(async (req, res) => {
  const companyId = await _company(req);
  const calendars = await orgService.listCalendars({
    companyId,
    year: req.query.year,
    includeInactive: _bool(req.query.includeInactive),
  });
  return ok(res, calendars, "Holiday calendars fetched");
});

exports.saveHolidayCalendar = handler(async (req, res) => {
  const companyId = await _company(req);
  const calendar = await orgService.saveCalendar(companyId, req.body, req.userId);
  return ok(res, calendar, "Holiday calendar saved");
});

// ── Employee financial profiles ─────────────────────────────────────────────

exports.listEmployees = handler(async (req, res) => {
  const companyId = await _company(req);
  const { items, total } = await employeeService.list({
    companyId,
    search: req.query.search,
    branchId: req.query.branchId,
    departmentId: req.query.departmentId,
    employmentStatus: req.query.employmentStatus,
    ..._paging(req.query),
  });
  return ok(res, items, "Employee financial profiles fetched", {
    pagination: { total },
  });
});

/**
 * The company's members who have no financial profile yet.
 *
 * This is the picker behind "add an employee": the list comes from the
 * project's own member definition, so nobody can be given a salary who is not
 * already a member of the company.
 */
exports.listUnprofiledMembers = handler(async (req, res) => {
  const companyId = await _company(req);
  const members = await employeeService.unprofiledMembers({
    companyId,
    search: req.query.search,
    limit: Number(req.query.limit) > 0 ? Number(req.query.limit) : 50,
  });
  return ok(res, members, "Members without a financial profile fetched");
});

exports.getEmployee = handler(async (req, res) => {
  const companyId = await _company(req);
  const profile = await employeeService.get(companyId, req.params.id);
  return ok(res, profile, "Employee financial profile fetched");
});

exports.createEmployee = handler(async (req, res) => {
  const companyId = await _company(req);
  const profile = await employeeService.create(companyId, req.body, req.userId);
  return created(res, profile, "Employee financial profile created");
});

exports.updateEmployee = handler(async (req, res) => {
  const companyId = await _company(req);
  const profile = await employeeService.update(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, profile, "Employee financial profile updated");
});

exports.terminateEmployee = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await employeeService.terminate(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, result, "Employment ended");
});

// ── Salary components and structures ────────────────────────────────────────

exports.listSalaryComponents = handler(async (req, res) => {
  const companyId = await _company(req);
  const components = await salaryService.listComponents({
    companyId,
    includeInactive: _bool(req.query.includeInactive),
    kind: req.query.kind,
  });
  return ok(res, components, "Salary components fetched");
});

exports.createSalaryComponent = handler(async (req, res) => {
  const companyId = await _company(req);
  const component = await salaryService.createComponent(companyId, req.body, req.userId);
  return created(res, component, "Salary component created");
});

exports.updateSalaryComponent = handler(async (req, res) => {
  const companyId = await _company(req);
  const component = await salaryService.updateComponent(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, component, "Salary component updated");
});

exports.deleteSalaryComponent = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await salaryService.deleteComponent(companyId, req.params.id, req.userId);
  return ok(res, result, "Salary component deleted");
});

exports.listSalaryStructures = handler(async (req, res) => {
  const companyId = await _company(req);
  const structures = await salaryService.listStructures({
    companyId,
    includeInactive: _bool(req.query.includeInactive),
  });
  return ok(res, structures, "Salary structures fetched");
});

exports.getSalaryStructure = handler(async (req, res) => {
  const companyId = await _company(req);
  const structure = await salaryService.describeStructure(companyId, req.params.id);
  return ok(res, structure, "Salary structure fetched");
});

exports.createSalaryStructure = handler(async (req, res) => {
  const companyId = await _company(req);
  const structure = await salaryService.createStructure(companyId, req.body, req.userId);
  return created(res, structure, "Salary structure created");
});

exports.updateSalaryStructure = handler(async (req, res) => {
  const companyId = await _company(req);
  const structure = await salaryService.updateStructure(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, structure, "Salary structure updated");
});

exports.deleteSalaryStructure = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await salaryService.deleteStructure(companyId, req.params.id, req.userId);
  return ok(res, result, "Salary structure deleted");
});

// ── Salary history ──────────────────────────────────────────────────────────

exports.listSalaryRevisions = handler(async (req, res) => {
  const companyId = await _company(req);
  const { items, total } = await salaryService.revisionsFor({
    companyId,
    userId: req.params.userId,
    ..._paging(req.query),
  });
  return ok(res, items, "Salary history fetched", { pagination: { total } });
});

/**
 * Records a new salary.
 *
 * A POST, never a PATCH, because this appends to a history rather than
 * changing a figure: the previous revision stays exactly as it was.
 */
exports.recordSalaryRevision = handler(async (req, res) => {
  const companyId = await _company(req);
  const revision = await salaryService.recordRevision(companyId, req.body, req.userId);
  return created(res, revision, "Salary recorded");
});

// ── Loans and advances ──────────────────────────────────────────────────────

exports.listObligations = handler(async (req, res) => {
  const companyId = await _company(req);
  const { items, total } = await obligationService.list({
    companyId,
    kind: req.query.kind,
    userId: req.query.userId,
    status: req.query.status,
    ..._paging(req.query),
  });
  return ok(res, items, "Loans and advances fetched", { pagination: { total } });
});

exports.getObligation = handler(async (req, res) => {
  const companyId = await _company(req);
  const obligation = await obligationService.get(companyId, req.params.id);
  return ok(res, obligation, "Loan or advance fetched");
});

exports.createObligation = handler(async (req, res) => {
  const companyId = await _company(req);
  const obligation = await obligationService.create(companyId, req.body, req.userId);
  return created(res, obligation, `${req.body.kind === "advance" ? "Advance" : "Loan"} recorded`);
});

exports.updateObligation = handler(async (req, res) => {
  const companyId = await _company(req);
  const obligation = await obligationService.update(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, obligation, "Terms updated");
});

exports.approveObligation = handler(async (req, res) => {
  const companyId = await _company(req);
  const obligation = await obligationService.approve(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, obligation, "Approved");
});

exports.cancelObligation = handler(async (req, res) => {
  const companyId = await _company(req);
  const obligation = await obligationService.cancel(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, obligation, "Cancelled");
});

exports.disburseObligation = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await obligationService.disburse(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(
    res,
    result,
    result.replayed ? "Already paid out; the original entry is returned" : "Paid out and posted"
  );
});

exports.recordRepayment = handler(async (req, res) => {
  const companyId = await _company(req);
  const obligation = await obligationService.recordRepayment(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, obligation, "Repayment recorded");
});

exports.employeeOutstanding = handler(async (req, res) => {
  const companyId = await _company(req);
  const outstanding = await obligationService.outstandingFor(companyId, req.params.userId);
  return ok(res, outstanding, "Outstanding balances fetched");
});

// ── Leave ───────────────────────────────────────────────────────────────────

exports.listLeaveTypes = handler(async (req, res) => {
  const companyId = await _company(req);
  const types = await leaveService.listTypes({
    companyId,
    includeInactive: _bool(req.query.includeInactive),
  });
  return ok(res, types, "Leave types fetched");
});

exports.createLeaveType = handler(async (req, res) => {
  const companyId = await _company(req);
  const type = await leaveService.createType(companyId, req.body, req.userId);
  return created(res, type, "Leave type created");
});

exports.updateLeaveType = handler(async (req, res) => {
  const companyId = await _company(req);
  const type = await leaveService.updateType(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, type, "Leave type updated");
});

exports.deleteLeaveType = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await leaveService.deleteType(companyId, req.params.id, req.userId);
  return ok(res, result, "Leave type deleted");
});

exports.employeeLeaveBalances = handler(async (req, res) => {
  const companyId = await _company(req);
  const balances = await leaveService.balancesFor({
    companyId,
    userId: req.params.userId,
    year: req.query.year,
  });
  return ok(res, balances, "Leave balances fetched");
});

exports.adjustLeaveBalance = handler(async (req, res) => {
  const companyId = await _company(req);
  const balance = await leaveService.adjustBalance(companyId, req.body, req.userId);
  return ok(res, balance, "Leave balance adjusted");
});

exports.listLeaveRequests = handler(async (req, res) => {
  const companyId = await _company(req);
  const { items, total } = await leaveService.listRequests({
    companyId,
    userId: req.query.userId,
    leaveTypeId: req.query.leaveTypeId,
    status: req.query.status,
    from: req.query.from,
    to: req.query.to,
    ..._paging(req.query),
  });
  return ok(res, items, "Leave requests fetched", { pagination: { total } });
});

/**
 * One leave request.
 *
 * `leaveService.getRequest` has been here since leave was written and had no
 * route to reach it, so the only way to read a single request was to list and
 * filter. A decision screen opened from a notification has an id and nothing
 * else.
 */
exports.getLeaveRequest = handler(async (req, res) => {
  const companyId = await _company(req);
  const request = await leaveService.getRequest(companyId, req.params.id);
  return ok(res, request, "Leave request fetched");
});

exports.previewLeaveDays = handler(async (req, res) => {
  const companyId = await _company(req);
  const preview = await leaveService.previewDays(companyId, req.body);
  return ok(res, preview, "Leave days calculated");
});

exports.createLeaveRequest = handler(async (req, res) => {
  const companyId = await _company(req);
  const request = await leaveService.createRequest(companyId, req.body, req.userId);
  return created(res, request, "Leave requested");
});

exports.decideLeaveRequest = handler(async (req, res) => {
  const companyId = await _company(req);
  const request = await leaveService.decideRequest(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, request, request.status === "approved" ? "Leave approved" : "Leave rejected");
});

exports.cancelLeaveRequest = handler(async (req, res) => {
  const companyId = await _company(req);
  const request = await leaveService.cancelRequest(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, request, "Leave request cancelled");
});

// ── Overtime ────────────────────────────────────────────────────────────────

exports.listOvertimeRules = handler(async (req, res) => {
  const companyId = await _company(req);
  const rules = await overtimeService.listRules({
    companyId,
    includeInactive: _bool(req.query.includeInactive),
  });
  return ok(res, rules, "Overtime rules fetched");
});

exports.saveOvertimeRule = handler(async (req, res) => {
  const companyId = await _company(req);
  const rule = await overtimeService.saveRule(companyId, req.body, req.userId);
  return ok(res, rule, "Overtime rule saved");
});

exports.listOvertimeRecords = handler(async (req, res) => {
  const companyId = await _company(req);
  const { items, total } = await overtimeService.listRecords({
    companyId,
    userId: req.query.userId,
    status: req.query.status,
    from: req.query.from,
    to: req.query.to,
    ..._paging(req.query),
  });
  return ok(res, items, "Overtime records fetched", { pagination: { total } });
});

exports.createOvertimeRecord = handler(async (req, res) => {
  const companyId = await _company(req);
  const record = await overtimeService.createRecord(companyId, req.body, req.userId);
  return created(res, record, "Overtime claimed");
});

exports.updateOvertimeRecord = handler(async (req, res) => {
  const companyId = await _company(req);
  const record = await overtimeService.updateRecord(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, record, "Overtime claim updated");
});

exports.decideOvertimeRecord = handler(async (req, res) => {
  const companyId = await _company(req);
  const record = await overtimeService.decideRecord(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(
    res,
    record,
    record.status === "approved" ? "Overtime approved" : "Overtime rejected"
  );
});

exports.cancelOvertimeRecord = handler(async (req, res) => {
  const companyId = await _company(req);
  const record = await overtimeService.cancelRecord(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, record, "Overtime claim cancelled");
});

// ── Payroll ─────────────────────────────────────────────────────────────────

/**
 * Payroll runs.
 *
 * The figures never come from the client. A request says which period, which
 * population and — for the two things the system genuinely cannot know, an
 * asserted absence and a free-formula component's amount — what the operator
 * declares. Everything else is computed here, which is the brief's rule that
 * Flutter is never the source of truth for a salary.
 */

exports.createPayrollRun = handler(async (req, res) => {
  const companyId = await _company(req);
  const run = await payrollService.create(companyId, req.body, req.userId);
  return created(
    res,
    run,
    run.employeeCount > 0
      ? `Payroll drafted for ${run.employeeCount} employee(s)`
      : "Payroll drafted, but no employee in this period could be paid. Open the run to see why each was left out."
  );
});

exports.listPayrollRuns = handler(async (req, res) => {
  const companyId = await _company(req);
  const { limit, skip } = _paging(req.query);
  const { items, total } = await payrollService.list(companyId, {
    status: req.query.status,
    from: req.query.from,
    to: req.query.to,
    limit,
    skip,
  });
  return ok(res, items, "Payroll runs", { pagination: { total, limit, skip } });
});

exports.getPayrollRun = handler(async (req, res) => {
  const companyId = await _company(req);
  const run = await payrollService.get(companyId, req.params.id);
  return ok(res, run, "Payroll run");
});

exports.recomputePayrollRun = handler(async (req, res) => {
  const companyId = await _company(req);
  const run = await payrollService.recompute(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, run, `Recomputed for ${run.employeeCount} employee(s)`);
});

exports.setPayrollEmployeeExcluded = handler(async (req, res) => {
  const companyId = await _company(req);
  const run = await payrollService.setEmployeeExcluded(
    companyId,
    req.params.id,
    { userId: req.body.userId, excluded: Boolean(req.body.excluded) },
    req.userId
  );
  return ok(
    res,
    run,
    req.body.excluded
      ? "Employee left out of this run"
      : "Employee back in this run"
  );
});

exports.approvePayrollRun = handler(async (req, res) => {
  const companyId = await _company(req);
  const run = await payrollService.approve(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, run, "Payroll approved");
});

exports.postPayrollRun = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await payrollService.post(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(
    res,
    result,
    result.replayed
      ? "Already posted; the original entry is returned"
      : "Payroll posted to the ledger"
  );
});

exports.payPayrollRun = handler(async (req, res) => {
  const companyId = await _company(req);
  const result = await payrollService.pay(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(
    res,
    result,
    result.replayed
      ? "Already paid; the original entry is returned"
      : "Payroll recorded as paid"
  );
});

exports.reversePayrollRun = handler(async (req, res) => {
  const companyId = await _company(req);
  const run = await payrollService.reverse(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, run, "Payroll reversed; both entries stay in the ledger");
});

exports.cancelPayrollRun = handler(async (req, res) => {
  const companyId = await _company(req);
  const run = await payrollService.cancel(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, run, "Payroll run cancelled");
});

exports.listPayslips = handler(async (req, res) => {
  const companyId = await _company(req);
  const { limit, skip } = _paging(req.query);
  const { run, items, total } = await payrollService.payslipsFor(
    companyId,
    req.params.id,
    { limit, skip }
  );
  return ok(res, { run, items }, "Payslips", {
    pagination: { total, limit, skip },
  });
});

exports.getPayslip = handler(async (req, res) => {
  const companyId = await _company(req);
  const slip = await payrollService.payslip(companyId, req.params.id);
  return ok(res, slip, "Payslip");
});

exports.listEmployeePayslips = handler(async (req, res) => {
  const companyId = await _company(req);
  const { limit, skip } = _paging(req.query);
  const { items, total } = await payrollService.payslipsForEmployee(
    companyId,
    req.params.userId,
    { limit, skip }
  );
  return ok(res, items, "Pay history", { pagination: { total, limit, skip } });
});

const partyService = require("./services/partyService");
const tradeDocumentService = require("./services/tradeDocumentService");
const expenseService = require("./services/expenseService");
const paymentService = require("./services/paymentService");
const reportService = require("./services/reportService");

// ── Customers and suppliers ─────────────────────────────────────────────────
//
// One set of endpoints for both, filtered by `role`. The alternative — two
// parallel sets — would double every handler below to express a difference
// that is one query parameter wide, and would make a party who is both into
// two records that disagree about their own address.

exports.listPartners = handler(async (req, res) => {
  const companyId = await _company(req);
  const { limit, skip } = _paging(req.query);
  const { partners, total } = await partyService.list({
    companyId,
    role: req.query.role,
    search: req.query.search,
    includeInactive: req.query.includeInactive === "true",
    limit,
    skip,
  });
  return ok(res, partners, "Customers and suppliers fetched", {
    pagination: { total, limit, skip },
  });
});

exports.getPartner = handler(async (req, res) => {
  const companyId = await _company(req);
  const partner = await partyService.get(companyId, req.params.id);
  return ok(res, partner, "Partner fetched");
});

exports.createPartner = handler(async (req, res) => {
  const companyId = await _company(req);
  const partner = await partyService.create(companyId, req.body, req.userId);
  return created(res, partner, "Saved");
});

exports.updatePartner = handler(async (req, res) => {
  const companyId = await _company(req);
  const partner = await partyService.update(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, partner, "Saved");
});

exports.deletePartner = handler(async (req, res) => {
  const companyId = await _company(req);
  const outcome = await partyService.deactivate(
    companyId,
    req.params.id,
    req.userId
  );
  return ok(
    res,
    outcome,
    outcome.deleted
      ? `${outcome.name} was removed`
      : `${outcome.name} has documents against them and was deactivated instead`
  );
});

exports.partnerStatement = handler(async (req, res) => {
  const companyId = await _company(req);
  const statement = await partyService.statement({
    companyId,
    partnerId: req.params.id,
    from: req.query.from,
    to: req.query.to,
  });
  return ok(res, statement, "Statement of account");
});

// ── Sales invoices and purchase bills ───────────────────────────────────────
//
// The two are the same document seen from either end, so they are the same
// handlers with the kind bound. `_trade` is what keeps the route table honest:
// `/invoices` can never reach a bill and `/bills` can never reach an invoice,
// whatever id is passed, because the kind comes from the route and not from
// the request.

const _trade = (kind) => ({
  list: handler(async (req, res) => {
    const companyId = await _company(req);
    const { limit, skip } = _paging(req.query);
    const { documents, total } = await tradeDocumentService.list({
      companyId,
      kind,
      status: req.query.status,
      partnerId: req.query.partnerId,
      from: req.query.from,
      to: req.query.to,
      search: req.query.search,
      outstandingOnly: req.query.outstandingOnly === "true",
      overdueOnly: req.query.overdueOnly === "true",
      limit,
      skip,
    });
    return ok(res, documents, "Fetched", {
      pagination: { total, limit, skip },
    });
  }),

  get: handler(async (req, res) => {
    const companyId = await _company(req);
    const { document, entries } = await tradeDocumentService.getWithEntries(
      companyId,
      kind,
      req.params.id
    );
    return ok(res, { document, entries }, "Fetched");
  }),

  create: handler(async (req, res) => {
    const companyId = await _company(req);
    const document = await tradeDocumentService.create(
      companyId,
      kind,
      req.body,
      req.userId
    );
    return created(
      res,
      document,
      document.status === "draft" ? "Saved as a draft" : "Issued"
    );
  }),

  update: handler(async (req, res) => {
    const companyId = await _company(req);
    const document = await tradeDocumentService.update(
      companyId,
      kind,
      req.params.id,
      req.body,
      req.userId
    );
    return ok(res, document, "Saved");
  }),

  remove: handler(async (req, res) => {
    const companyId = await _company(req);
    const outcome = await tradeDocumentService.remove(
      companyId,
      kind,
      req.params.id,
      req.userId
    );
    return ok(res, outcome, `${outcome.number} deleted`);
  }),

  post: handler(async (req, res) => {
    const companyId = await _company(req);
    const document = await tradeDocumentService.post(
      companyId,
      kind,
      req.params.id,
      req.userId
    );
    return ok(res, document, `${document.number} is in the books`);
  }),

  cancel: handler(async (req, res) => {
    const companyId = await _company(req);
    const document = await tradeDocumentService.cancel(
      companyId,
      kind,
      req.params.id,
      { reason: req.body.reason },
      req.userId
    );
    return ok(res, document, `${document.number} cancelled`);
  }),

  reverse: handler(async (req, res) => {
    const companyId = await _company(req);
    const document = await tradeDocumentService.reverse(
      companyId,
      kind,
      req.params.id,
      { date: req.body.date, reason: req.body.reason },
      req.userId
    );
    return ok(res, document, `${document.number} reversed`);
  }),
});

const _invoices = _trade("invoice");
const _bills = _trade("bill");

exports.listInvoices = _invoices.list;
exports.getInvoice = _invoices.get;
exports.createInvoice = _invoices.create;
exports.updateInvoice = _invoices.update;
exports.deleteInvoice = _invoices.remove;
exports.postInvoice = _invoices.post;
exports.cancelInvoice = _invoices.cancel;
exports.reverseInvoice = _invoices.reverse;

exports.listBills = _bills.list;
exports.getBill = _bills.get;
exports.createBill = _bills.create;
exports.updateBill = _bills.update;
exports.deleteBill = _bills.remove;
exports.postBill = _bills.post;
exports.cancelBill = _bills.cancel;
exports.reverseBill = _bills.reverse;

// ── Expenses ────────────────────────────────────────────────────────────────

exports.listExpenses = handler(async (req, res) => {
  const companyId = await _company(req);
  const { limit, skip } = _paging(req.query);
  const { expenses, total } = await expenseService.list({
    companyId,
    status: req.query.status,
    partnerId: req.query.partnerId,
    accountId: req.query.accountId,
    spentBy: req.query.spentBy,
    from: req.query.from,
    to: req.query.to,
    search: req.query.search,
    limit,
    skip,
  });
  return ok(res, expenses, "Expenses fetched", {
    pagination: { total, limit, skip },
  });
});

exports.getExpense = handler(async (req, res) => {
  const companyId = await _company(req);
  const { expense, entries } = await expenseService.getWithEntries(
    companyId,
    req.params.id
  );
  return ok(res, { expense, entries }, "Expense fetched");
});

exports.createExpense = handler(async (req, res) => {
  const companyId = await _company(req);
  const expense = await expenseService.create(companyId, req.body, req.userId);
  return created(
    res,
    expense,
    expense.status === "draft" ? "Saved as a draft" : "Recorded"
  );
});

exports.updateExpense = handler(async (req, res) => {
  const companyId = await _company(req);
  const expense = await expenseService.update(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, expense, "Saved");
});

exports.deleteExpense = handler(async (req, res) => {
  const companyId = await _company(req);
  const outcome = await expenseService.remove(
    companyId,
    req.params.id,
    req.userId
  );
  return ok(res, outcome, `${outcome.number} deleted`);
});

exports.postExpense = handler(async (req, res) => {
  const companyId = await _company(req);
  const expense = await expenseService.post(
    companyId,
    req.params.id,
    req.body,
    req.userId
  );
  return ok(res, expense, `${expense.number} is in the books`);
});

exports.cancelExpense = handler(async (req, res) => {
  const companyId = await _company(req);
  const expense = await expenseService.cancel(
    companyId,
    req.params.id,
    { reason: req.body.reason },
    req.userId
  );
  return ok(res, expense, `${expense.number} cancelled`);
});

exports.reverseExpense = handler(async (req, res) => {
  const companyId = await _company(req);
  const expense = await expenseService.reverse(
    companyId,
    req.params.id,
    { date: req.body.date, reason: req.body.reason },
    req.userId
  );
  return ok(res, expense, `${expense.number} reversed`);
});

// ── Payments and receipts ───────────────────────────────────────────────────

exports.listPayments = handler(async (req, res) => {
  const companyId = await _company(req);
  const { limit, skip } = _paging(req.query);
  const { payments, total } = await paymentService.list({
    companyId,
    direction: req.query.direction,
    status: req.query.status,
    partnerId: req.query.partnerId,
    documentId: req.query.documentId,
    from: req.query.from,
    to: req.query.to,
    search: req.query.search,
    limit,
    skip,
  });
  return ok(res, payments, "Payments fetched", {
    pagination: { total, limit, skip },
  });
});

exports.getPayment = handler(async (req, res) => {
  const companyId = await _company(req);
  const { payment, entries } = await paymentService.getWithEntries(
    companyId,
    req.params.id
  );
  return ok(res, { payment, entries }, "Payment fetched");
});

/**
 * What is still open for a party, so the allocation form can offer it rather
 * than asking somebody to remember their invoice numbers.
 */
exports.openDocumentsForPartner = handler(async (req, res) => {
  const companyId = await _company(req);
  const documents = await paymentService.openDocumentsFor({
    companyId,
    partnerId: req.params.id,
    direction: req.query.direction || "received",
  });
  return ok(res, documents, "Open documents");
});

exports.recordPayment = handler(async (req, res) => {
  const companyId = await _company(req);
  const payment = await paymentService.record(companyId, req.body, req.userId);
  return created(res, payment, `${payment.number} recorded`);
});

exports.reversePayment = handler(async (req, res) => {
  const companyId = await _company(req);
  const payment = await paymentService.reverse(
    companyId,
    req.params.id,
    { date: req.body.date, reason: req.body.reason },
    req.userId
  );
  return ok(res, payment, `${payment.number} reversed`);
});

// ── Reports ─────────────────────────────────────────────────────────────────

exports.profitAndLoss = handler(async (req, res) => {
  const companyId = await _company(req);
  const statement = await reportService.profitAndLoss({
    companyId,
    from: req.query.from,
    to: req.query.to,
    branchId: req.query.branchId,
    departmentId: req.query.departmentId,
    costCenterId: req.query.costCenterId,
  });
  return ok(res, statement, "Profit and loss");
});

exports.balanceSheet = handler(async (req, res) => {
  const companyId = await _company(req);
  const sheet = await reportService.balanceSheet({
    companyId,
    asAt: req.query.asAt || req.query.to,
    branchId: req.query.branchId,
  });
  return ok(res, sheet, "Balance sheet");
});

const _aging = (kind) =>
  handler(async (req, res) => {
    const companyId = await _company(req);
    const report = await reportService.aging({
      companyId,
      kind,
      asAt: req.query.asAt || req.query.to,
      buckets: req.query.buckets
        ? String(req.query.buckets).split(",")
        : undefined,
      partnerId: req.query.partnerId,
    });
    return ok(
      res,
      report,
      kind === "invoice" ? "Receivables ageing" : "Payables ageing"
    );
  });

exports.receivablesAging = _aging("invoice");
exports.payablesAging = _aging("bill");

exports.businessOverview = handler(async (req, res) => {
  const companyId = await _company(req);
  const report = await reportService.overview({
    companyId,
    from: req.query.from,
    to: req.query.to,
    branchId: req.query.branchId,
  });
  return ok(res, report, "Business overview");
});
