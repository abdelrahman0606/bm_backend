const mongoose = require("mongoose");

const Contract = require("../models/employmentContractModel");
const Profile = require("../../accounting/models/employeeFinancialProfileModel");
const User = require("../../users/userModel");
const leaveService = require("../../accounting/services/leaveService");
const documentService = require("./documentService");
const contractService = require("./contractService");
const ApiError = require("../../../utils/apiError");
const { today } = require("./hrDates");

/**
 * What an employee may see about themselves.
 *
 * This is the one read in the feature that needs **no HR permission at all**,
 * and it is a separate file for exactly that reason: everything here answers
 * only for the caller, so there is one place to check that it can never be
 * made to answer for somebody else. The `userId` is taken from the verified
 * token and never from a parameter — a `?userId=` on this endpoint would turn
 * self-service into a staff directory of salaries.
 *
 * Three things are deliberately withheld even though they are about the
 * caller:
 *
 *  - documents marked `isVisibleToEmployee: false` — a reference or a
 *    disciplinary note is *about* an employee without being *theirs*;
 *  - the payout account, which the finance service already masks and which an
 *    employee can see in full nowhere in this API;
 *  - the contract's internal notes, which are HR's working notes on the
 *    engagement.
 */

const _objectId = (value) => {
  const raw = String(value === undefined || value === null ? "" : value).trim();
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

/** The subset of a contract an employee sees about their own engagement. */
const _employeeContractView = (contract) => {
  if (!contract) return null;
  const {
    notes,
    createdBy,
    updatedBy,
    terminationNote,
    ...visible
  } = contract;
  return visible;
};

/**
 * Money leaves this API as a decimal string.
 *
 * Read field by field rather than through the document's own `toJSON`, a
 * `Decimal128` serializes as `{"$numberDecimal":"8"}` — which is what the
 * working schedule below was sending, and what the client was reading as
 * zero. Every amount in this file goes through here.
 */
const _decimalString = (value) =>
  value === null || value === undefined ? null : String(value);

/**
 * When this employee is expected at work.
 *
 * The subdocument was being handed out raw, so two things were wrong with it
 * at once: `hoursPerDay` arrived wrapped, and the days arrived under
 * `workDays` while the client read `workingDays`. Stated explicitly here,
 * in the names the stored document uses.
 */
const _scheduleOf = (schedule) => {
  if (!schedule) return null;
  return {
    workDays: Array.isArray(schedule.workDays) ? [...schedule.workDays] : [],
    hoursPerDay: _decimalString(schedule.hoursPerDay),
    shiftStart: schedule.shiftStart || "",
    shiftEnd: schedule.shiftEnd || "",
  };
};

/**
 * What the employee is paid.
 *
 * Denormalized onto the profile by the salary service from the revision in
 * force, so this is a read of one document rather than a walk back through
 * the revision history — the history is its own endpoint and its own
 * permission.
 *
 * Returned only to a caller who may read it: an employee asking about
 * themselves, or an HR reader who also holds `employeeFinance: view`. The
 * contract gate is not enough. Somebody may be entitled to read who works
 * here and on what terms without being entitled to read what everybody earns.
 */
const _salaryOf = (profile) => ({
  gross: _decimalString(profile.currentGross),
  currency: profile.currency || "",
  payFrequency: profile.payFrequency || "",
  effectiveFrom: profile.currentEffectiveFrom || null,
});

/**
 * The caller's own employment: contract, documents, leave, and the dates.
 *
 * Assembled rather than joined because the pieces live in three features and
 * each already knows how to answer for one employee. A screen that needed
 * three round trips to show one profile tab would make three, and the
 * self-service tab is the most-opened screen in an HR module.
 *
 * Each part is fetched independently and a failure in one does not empty the
 * others: an employee whose company has never configured leave types should
 * still see their contract.
 */
/**
 * One person's whole employment record.
 *
 * The assembly behind both [myEmployment] and [employeeFile]. Those two differ
 * in *who* they may answer for and in how much they show — not in what they
 * gather — so the gathering is here once.
 *
 * `forEmployee` is the whole of the difference, and it is passed down rather
 * than applied afterwards: `documentService` already knows which documents an
 * employee may see about themselves, and re-deciding that here would be a
 * second rule to keep in step with the first.
 */
const _record = async (
  companyId,
  userId,
  { year = null, forEmployee = true, includeSalary = false } = {}
) => {
  const company = _objectId(companyId);
  const employee = _objectId(userId);
  if (!company) throw new ApiError("companyId is not a valid id", 400);
  if (!employee) throw new ApiError("Authentication required", 401);

  const asOf = today();

  const [user, profile, contractRow, history] = await Promise.all([
    User.findById(employee).select("fullName email phone photo role employeeType jobs status birthday address"),
    Profile.findOne({ companyId: company, userId: employee }),
    Contract.findOne({ companyId: company, userId: employee, status: "active" }).sort({
      startDate: -1,
    }),
    Contract.find({ companyId: company, userId: employee })
      .sort({ startDate: -1 })
      .select("kind jobTitle startDate endDate status contractNumber renewedFromContractId renewedToContractId terminationDate terminationReason"),
  ]);

  if (!user) throw new ApiError("User not found", 404);

  const presented = contractService.present(contractRow, asOf);
  const contract = forEmployee ? _employeeContractView(presented) : presented;

  const [documents, balances, requests] = await Promise.all([
    documentService
      .listForEmployee(company, employee, { forEmployee })
      .catch(() => []),
    leaveService.balancesFor({ companyId: company, userId: employee, year }).catch(() => []),
    leaveService
      .listRequests({ companyId: company, userId: employee, limit: 20 })
      .then((page) => page.items)
      .catch(() => []),
  ]);

  return {
    user,
    asOf,
    contract,
    contractHistory: history.map((row) => contractService.present(row, asOf)),
    documents,
    leaveBalances: balances,
    leaveRequests: requests,
    employment: profile
      ? {
          ...(forEmployee ? {} : { payoutAccount: profile.payoutAccount || null }),
          employeeNumber: profile.employeeNumber,
          jobTitle: profile.jobTitle,
          employmentStatus: profile.employmentStatus,
          hireDate: profile.hireDate,
          confirmationDate: profile.confirmationDate,
          payFrequency: profile.payFrequency,
          currency: profile.currency,
          workingSchedule: _scheduleOf(profile.workingSchedule),
          departmentId: profile.departmentId || null,
          branchId: profile.branchId || null,
          managerUserId: profile.managerUserId || null,
          terminationDate: profile.terminationDate || null,
          ...(includeSalary ? { salary: _salaryOf(profile) } : {}),
          // The payout account is not returned here at all. An employee has
          // no use for their own masked IBAN, and the unmasked one is never
          // leaving this server.
        }
      : null,
  };
};

/**
 * The caller's own employment.
 *
 * `userId` comes from the verified token and never from a parameter: a
 * `?userId=` here would turn self-service into a staff directory of salaries.
 */
const myEmployment = (companyId, userId, options = {}) =>
  // Their own pay, always. They already see the wage on the contract they
  // signed; withholding the revision in force would only mean a figure on
  // this screen that disagrees with the one on their payslip.
  _record(companyId, userId, { ...options, forEmployee: true, includeSalary: true });

/**
 * One employee's record, read by HR.
 *
 * The same assembly, with the employee's own view lifted: HR sees the
 * documents filed *about* somebody as well as the ones that are theirs, the
 * contract's working notes, and the masked payout account.
 *
 * Gated at the route on `employmentContract: view`, which is the permission
 * that means "may read somebody else's engagement".
 */
const employeeFile = (companyId, userId, options = {}) =>
  _record(companyId, userId, { ...options, forEmployee: false });

module.exports = { myEmployment, employeeFile };
