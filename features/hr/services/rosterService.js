const mongoose = require("mongoose");

const ApiError = require("../../../utils/apiError");
const { companyMembersFilter } = require("../../companies/companyMembers");
const User = require("../../users/userModel");
const Contract = require("../models/employmentContractModel");
const Document = require("../models/employeeDocumentModel");
const Profile = require("../../accounting/models/employeeFinancialProfileModel");
const Balance = require("../../accounting/models/leaveBalanceModel");
const { today, daysBetween } = require("./hrDates");
const { contractStatusOn, documentStatusOn } = require("./contractStatus");
const { DEFAULT_EXPIRY_WINDOW_DAYS } = require("../hrConstants");

/**
 * The workforce.
 *
 * **An employee is a user.** There is no employee collection and there will
 * not be one: a person who can sign in to this deployment and belongs to a
 * company *is* an employee of it, and everything HR records about them —
 * contracts, documents, leave — hangs off their user id. A second list would
 * mean two places to add somebody and one of them would always be stale.
 *
 * So this file starts from `User`, scoped by the company's own membership
 * rule, and hangs each person's HR standing off that. The HR records join on
 * to the people, not the other way round: an employee with no contract filed
 * yet is still an employee, and is the one HR most needs to see.
 *
 * ## Why this is a service and not three calls from a client
 *
 * A roster of 25 people shows each one's contract, whether their documents
 * are expiring and how much leave they have left. Asked a person at a time
 * that is 75 round trips for one screen. Everything here is batched: one
 * query for the page of users, then one per concern for the whole page.
 */

const _objectId = (value) => {
  const id = String(value || "").trim();
  return mongoose.Types.ObjectId.isValid(id) ? id : null;
};

const _trimmed = (value) => String(value ?? "").trim();

/** Decimal128 and friends, as a number this code can add up. */
const _number = (value) => {
  if (value === null || value === undefined) return 0;
  const parsed = Number(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
};

const _user = (user) => ({
  id: String(user._id),
  fullName: user.fullName || "",
  email: user.email || "",
  phone: user.phone || "",
  photo: user.photo || null,
  role: user.role || "",
  employeeType: user.employeeType || null,
  jobs: Array.isArray(user.jobs) ? user.jobs : [],
  status: user.status || null,
});

const _USER_FIELDS =
  "fullName email phone photo role employeeType jobs status createdAt";

/**
 * The company's people, as ids, in the order the roster shows them.
 *
 * Paged here rather than after the HR records are joined on, because the
 * records are what is being counted *per person* — paging afterwards would
 * mean fetching every contract in the company to show twenty rows.
 */
const _page = async ({ companyId, search, skip, limit }) => {
  const members = await companyMembersFilter(companyId);
  const conditions = [members];

  const term = _trimmed(search);
  if (term !== "") {
    // Escaped: a name with a bracket in it is a name, not a pattern.
    const safe = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    conditions.push({
      $or: [
        { fullName: { $regex: safe, $options: "i" } },
        { email: { $regex: safe, $options: "i" } },
        { phone: { $regex: safe, $options: "i" } },
      ],
    });
  }

  const filter = { $and: conditions };
  const total = await User.countDocuments(filter);

  const users = await User.find(filter)
    .select(_USER_FIELDS)
    .sort({ fullName: 1, _id: 1 })
    .skip(skip)
    .limit(limit);

  return { users, total };
};

/** Each person's current contract, for a page of them. */
const _contractsFor = async (companyId, ids, asOf) => {
  const rows = await Contract.find({
    companyId,
    userId: { $in: ids },
    status: { $in: ["active", "draft"] },
  })
    .select(
      "userId kind jobTitle startDate endDate status contractNumber renewalNoticeDays wage currency"
    )
    .sort({ startDate: -1 });

  const byUser = new Map();
  for (const row of rows) {
    const key = String(row.userId);
    // The first one wins: sorted by start date, so that is the current one.
    // A draft only stands in where there is no active contract at all.
    const held = byUser.get(key);
    if (held && !(held.status === "draft" && row.status === "active")) continue;
    byUser.set(key, row);
  }

  const view = new Map();
  for (const [key, row] of byUser) {
    const status = contractStatusOn(row, asOf);
    view.set(key, {
      id: String(row._id),
      kind: row.kind,
      jobTitle: row.jobTitle || "",
      contractNumber: row.contractNumber || "",
      startDate: row.startDate,
      endDate: row.endDate,
      status,
      storedStatus: row.status,
      daysRemaining: row.endDate ? daysBetween(asOf, new Date(row.endDate)) : null,
    });
  }
  return view;
};

/** How many of each person's documents need attention. */
const _documentsFor = async (companyId, ids, asOf, withinDays) => {
  const rows = await Document.find({
    companyId,
    userId: { $in: ids },
  }).select("userId expiresAt verifiedAt");

  const byUser = new Map();
  for (const row of rows) {
    const key = String(row.userId);
    const counts = byUser.get(key) || { total: 0, expiring: 0, expired: 0, unverified: 0 };
    counts.total += 1;

    const status = documentStatusOn(row, asOf, withinDays);
    if (status === "expiringSoon") counts.expiring += 1;
    if (status === "expired") counts.expired += 1;
    if (!row.verifiedAt) counts.unverified += 1;

    byUser.set(key, counts);
  }
  return byUser;
};

/** Paid leave each person has left this year. */
const _leaveFor = async (companyId, ids, year) => {
  const rows = await Balance.find({ companyId, userId: { $in: ids }, year }).select(
    "userId entitledDays carriedOverDays takenDays pendingDays"
  );

  const byUser = new Map();
  for (const row of rows) {
    const key = String(row.userId);
    const held = byUser.get(key) || { remainingDays: 0, pendingDays: 0 };

    // Summed across leave types, which is the number somebody means when they
    // ask how much leave a person has left.
    held.remainingDays +=
      _number(row.entitledDays) +
      _number(row.carriedOverDays) -
      _number(row.takenDays) -
      _number(row.pendingDays);
    held.pendingDays += _number(row.pendingDays);

    byUser.set(key, held);
  }
  return byUser;
};

/** The employment profile, where finance has filed one. */
const _profilesFor = async (companyId, ids) => {
  const rows = await Profile.find({ companyId, userId: { $in: ids } }).select(
    "userId employeeNumber jobTitle employmentStatus hireDate departmentId"
  );

  return new Map(
    rows.map((row) => [
      String(row.userId),
      {
        employeeNumber: row.employeeNumber || "",
        jobTitle: row.jobTitle || "",
        employmentStatus: row.employmentStatus || null,
        hireDate: row.hireDate || null,
      },
    ])
  );
};

/**
 * The roster.
 *
 * `contractStatus` filters on the **derived** status, so "expiring" means
 * what it says on the day it is asked. That cannot be done in the query —
 * nothing stores it — so it is applied after the page is assembled, and the
 * answer says so with `filteredByDerivedStatus`, the way `listContracts`
 * already does.
 */
const listEmployees = async ({
  companyId,
  search = "",
  contractStatus = null,
  hasContract = null,
  // `skip` and `limit`, as every other HR listing takes them. This one
  // started out taking a page number, which made it the only endpoint in the
  // feature with its own paging convention.
  skip = 0,
  limit = 25,
  year = null,
  withinDays = DEFAULT_EXPIRY_WINDOW_DAYS,
} = {}) => {
  const company = _objectId(companyId);
  if (!company) throw new ApiError("companyId is not a valid id", 400);

  const asOf = today();
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const safeSkip = Math.max(Number(skip) || 0, 0);
  const forYear = Number(year) || asOf.getUTCFullYear();

  const { users, total } = await _page({
    companyId: company,
    search,
    skip: safeSkip,
    limit: safeLimit,
  });

  if (users.length === 0) {
    return { employees: [], total, limit: safeLimit, skip: safeSkip, asOf, year: forYear };
  }

  const ids = users.map((user) => user._id);
  const [contracts, documents, leave, profiles] = await Promise.all([
    _contractsFor(company, ids, asOf),
    _documentsFor(company, ids, asOf, withinDays),
    _leaveFor(company, ids, forYear).catch(() => new Map()),
    _profilesFor(company, ids).catch(() => new Map()),
  ]);

  let employees = users.map((user) => {
    const key = String(user._id);
    return {
      user: _user(user),
      profile: profiles.get(key) || null,
      contract: contracts.get(key) || null,
      documents: documents.get(key) || {
        total: 0,
        expiring: 0,
        expired: 0,
        unverified: 0,
      },
      leave: leave.get(key) || null,
    };
  });

  let filteredByDerivedStatus = false;

  if (hasContract === true || hasContract === false) {
    employees = employees.filter((row) => Boolean(row.contract) === hasContract);
    filteredByDerivedStatus = true;
  }

  const wanted = _trimmed(contractStatus);
  if (wanted !== "") {
    employees = employees.filter((row) =>
      wanted === "none" ? !row.contract : row.contract?.status === wanted
    );
    filteredByDerivedStatus = true;
  }

  return {
    employees,
    total,
    limit: safeLimit,
    skip: safeSkip,
    asOf,
    year: forYear,
    // The page was filtered after it was read, so `total` counts the company's
    // people and not the rows returned. Said plainly rather than left for a
    // client to discover from a short page.
    filteredByDerivedStatus,
  };
};

/**
 * What HR needs to know about the workforce at a glance.
 *
 * Counted in the database rather than by reading the roster, so the numbers
 * are the company's and not the current page's.
 */
const workforceSummary = async ({ companyId, withinDays = DEFAULT_EXPIRY_WINDOW_DAYS } = {}) => {
  const company = _objectId(companyId);
  if (!company) throw new ApiError("companyId is not a valid id", 400);

  const asOf = today();
  const members = await companyMembersFilter(company);

  const [headcount, memberRows, contracts] = await Promise.all([
    User.countDocuments(members),
    User.find(members).select("_id"),
    Contract.find({ companyId: company, status: "active" }).select(
      "userId endDate renewalNoticeDays status"
    ),
  ]);

  const ids = new Set(memberRows.map((row) => String(row._id)));
  const withContract = new Set();
  let expiring = 0;

  for (const row of contracts) {
    const key = String(row.userId);
    if (!ids.has(key)) continue;
    withContract.add(key);
    if (contractStatusOn(row, asOf) === "expiring") expiring += 1;
  }

  return {
    asOf,
    headcount,
    withContract: withContract.size,
    // The number that makes somebody open this screen: people on the payroll
    // with nothing filed for them.
    withoutContract: Math.max(headcount - withContract.size, 0),
    contractsExpiring: expiring,
    withinDays,
  };
};

module.exports = { listEmployees, workforceSummary };
