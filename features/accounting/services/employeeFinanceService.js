const mongoose = require("mongoose");

const Profile = require("../models/employeeFinancialProfileModel");
const Obligation = require("../models/employeeObligationModel");
const User = require("../../users/userModel");
const { companyMembersFilter } = require("../../companies/companyMembers");
const orgService = require("./orgService");
const settingsService = require("./settingsService");
const currencyService = require("./currencyService");
const audit = require("./accountingAuditService");
const ApiError = require("../../../utils/apiError");
const { decimal } = require("../money");
const { EMPLOYMENT_STATUSES } = require("../accountingConstants");

/**
 * Employee financial profiles.
 *
 * The single most important decision in this file is what it does **not** do:
 * it does not keep a list of employees. `User` is the employee record in this
 * project, and "who works for this company" is already answered by
 * `features/companies/companyMembers.js` — ownership, an invitation, or a
 * company grant. This service asks that question and refuses a `userId` it
 * answers no for. A second directory would drift from the first within a
 * week, and payroll would then pay somebody the rest of the application does
 * not believe works here.
 *
 * The salary is not writable through this file either. It lives in append-only
 * revisions (`salaryService`), and the three `current*` fields here are a
 * denormalized copy the salary service maintains, so a list of employees does
 * not need a join per row.
 */

const _trimmed = (value) =>
  String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

const _date = (value, field) => {
  if (value === undefined || value === null || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApiError(`${field} is not a valid date`, 400);
  }
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
};

/**
 * Whether `userId` is a member of `companyId`, by the project's own
 * definition.
 *
 * Deliberately the same filter the user directory uses, rather than a second
 * notion of membership written here.
 */
const isCompanyMember = async (companyId, userId) => {
  const id = _objectId(userId);
  if (!id) return false;
  const filter = await companyMembersFilter(companyId);
  const found = await User.exists({ $and: [{ _id: id }, filter] });
  return Boolean(found);
};

/** The user fields a finance screen shows beside a profile. */
const _USER_FIELDS = "fullName email phone photo role employeeType jobs status";

/**
 * Account numbers are never returned whole.
 *
 * A client has no use for one — the payment file a later phase produces is
 * built on the server from the stored value — and every reason not to hold
 * one. The last four digits are enough to recognise an account.
 */
const _maskTail = (value, keep = 4) => {
  const raw = _trimmed(value);
  if (raw === "") return "";
  if (raw.length <= keep) return "*".repeat(raw.length);
  return `${"*".repeat(raw.length - keep)}${raw.slice(-keep)}`;
};

const _publicPayout = (payout) => {
  const source = payout || {};
  return {
    method: source.method || "bank",
    bankName: source.bankName || "",
    accountName: source.accountName || "",
    accountNumber: _maskTail(source.accountNumber),
    iban: _maskTail(source.iban),
    swift: source.swift || "",
    hasAccountNumber: _trimmed(source.accountNumber) !== "",
    hasIban: _trimmed(source.iban) !== "",
  };
};

/** A profile as the API returns it: masked payout, user summary attached. */
const present = (profile, user = null) => {
  const plain = profile.toJSON ? profile.toJSON() : { ...profile };
  plain.payout = _publicPayout(profile.payout);
  plain.user = user
    ? {
        id: String(user._id || user.id),
        fullName: user.fullName || "",
        email: user.email || "",
        phone: user.phone || "",
        photo: user.photo || null,
        role: user.role || "",
        employeeType: user.employeeType || null,
        jobs: user.jobs || [],
        status: user.status || "",
      }
    : null;
  return plain;
};

const list = async ({
  companyId,
  search = "",
  branchId = null,
  departmentId = null,
  employmentStatus = null,
  limit = 50,
  skip = 0,
}) => {
  const filter = { companyId };

  const branch = _objectId(branchId);
  if (branch) filter.branchId = branch;

  const department = _objectId(departmentId);
  if (department) filter.departmentId = department;

  const status = _trimmed(employmentStatus);
  if (status) {
    if (!EMPLOYMENT_STATUSES.includes(status)) {
      throw new ApiError(`${status} is not an employment status`, 400);
    }
    filter.employmentStatus = status;
  }

  // Searching by name means searching the user document, which is where the
  // name lives — so the search resolves to user ids first rather than
  // duplicating names onto the profile to make them searchable.
  const term = _trimmed(search);
  if (term !== "") {
    const members = await companyMembersFilter(companyId);
    const matched = await User.find({
      $and: [
        members,
        {
          $or: [
            { fullName: { $regex: term, $options: "i" } },
            { email: { $regex: term, $options: "i" } },
          ],
        },
      ],
    }).select("_id");
    const ids = matched.map((user) => user._id);

    // An employee number is the other thing somebody searches by.
    filter.$or = [
      { userId: { $in: ids } },
      { employeeNumber: { $regex: term, $options: "i" } },
    ];
  }

  const total = await Profile.countDocuments(filter);
  const profiles = await Profile.find(filter)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);

  const users = await User.find({
    _id: { $in: profiles.map((profile) => profile.userId) },
  }).select(_USER_FIELDS);
  const byId = new Map(users.map((user) => [String(user._id), user]));

  return {
    items: profiles.map((profile) =>
      present(profile, byId.get(String(profile.userId)) || null)
    ),
    total,
  };
};

/** The company's members who have no financial profile yet. */
const unprofiledMembers = async ({ companyId, search = "", limit = 50 }) => {
  const members = await companyMembersFilter(companyId);
  const profiles = await Profile.find({ companyId }).select("userId");
  const taken = profiles.map((profile) => profile.userId);

  const conditions = [members, { _id: { $nin: taken } }];
  const term = _trimmed(search);
  if (term !== "") {
    conditions.push({
      $or: [
        { fullName: { $regex: term, $options: "i" } },
        { email: { $regex: term, $options: "i" } },
      ],
    });
  }

  const users = await User.find({ $and: conditions })
    .select(_USER_FIELDS)
    .limit(limit > 0 ? limit : 50)
    .sort({ fullName: 1 });

  return users.map((user) => ({
    id: String(user._id),
    fullName: user.fullName || "",
    email: user.email || "",
    photo: user.photo || null,
    role: user.role || "",
    employeeType: user.employeeType || null,
    jobs: user.jobs || [],
  }));
};

const findByUser = (companyId, userId) =>
  Profile.findOne({ companyId, userId });

const getById = async (companyId, profileId) => {
  const profile = await Profile.findOne({ companyId, _id: profileId });
  if (!profile) throw new ApiError("Employee financial profile not found", 404);
  return profile;
};

/** A profile with its user attached, as the detail screen needs it. */
const get = async (companyId, profileId) => {
  const profile = await getById(companyId, profileId);
  const user = await User.findById(profile.userId).select(_USER_FIELDS);
  return present(profile, user);
};

/**
 * The currency, checked against the company's configured list.
 *
 * Delegates to `currencyService.assertUsable`, which is where that question
 * is already answered for the journal — one definition of "a currency this
 * company may use", not two.
 */
const _assertCurrency = async (companyId, currency) => {
  const code = _trimmed(currency).toUpperCase();
  if (code.length !== 3) {
    throw new ApiError("A three-letter currency code is required", 400);
  }
  await currencyService.assertUsable(companyId, code);
  return code;
};

const _readSchedule = (payload, existing = null) => {
  const source = payload === undefined ? null : payload;
  const current = existing || {};
  if (source === null) {
    return undefined;
  }

  const schedule = {};

  if (source.workDays !== undefined) {
    const days = Array.isArray(source.workDays)
      ? source.workDays.map((day) => Number(day))
      : [];
    if (
      days.length === 0 ||
      days.some((day) => !Number.isInteger(day) || day < 0 || day > 6) ||
      new Set(days).size !== days.length
    ) {
      throw new ApiError(
        "Working days must be distinct day numbers between 0 (Sunday) and 6 (Saturday), and there must be at least one",
        400
      );
    }
    schedule.workDays = days.sort((left, right) => left - right);
  } else if (current.workDays) {
    schedule.workDays = current.workDays;
  }

  if (source.hoursPerDay !== undefined) {
    const hours = decimal(String(source.hoursPerDay));
    if (hours.isNegative() || hours.isZero()) {
      throw new ApiError("Hours per day has to be greater than zero", 400);
    }
    if (hours.compare(decimal("24")) > 0) {
      throw new ApiError("Hours per day cannot exceed 24", 400);
    }
    schedule.hoursPerDay = hours.toDecimal128();
  }

  if (source.shiftStart !== undefined) schedule.shiftStart = _trimmed(source.shiftStart);
  if (source.shiftEnd !== undefined) schedule.shiftEnd = _trimmed(source.shiftEnd);
  if (source.holidayCalendarId !== undefined) {
    schedule.holidayCalendarId = _objectId(source.holidayCalendarId);
  }

  return schedule;
};

const _readPayout = (payload) => {
  if (payload === undefined || payload === null) return undefined;
  const payout = {};
  if (payload.method !== undefined) payout.method = _trimmed(payload.method) || "bank";
  if (payload.bankName !== undefined) payout.bankName = _trimmed(payload.bankName);
  if (payload.accountName !== undefined) payout.accountName = _trimmed(payload.accountName);
  if (payload.accountNumber !== undefined) payout.accountNumber = _trimmed(payload.accountNumber);
  if (payload.iban !== undefined) payout.iban = _trimmed(payload.iban).toUpperCase();
  if (payload.swift !== undefined) payout.swift = _trimmed(payload.swift).toUpperCase();
  return payout;
};

const create = async (companyId, payload, actorId) => {
  const userId = _objectId(payload.userId);
  if (!userId) throw new ApiError("An employee has to be chosen", 400);

  if (!(await isCompanyMember(companyId, userId))) {
    // Refused rather than created: a profile for somebody who does not work
    // here is a payroll line for somebody who does not work here.
    throw new ApiError(
      "That person is not a member of this company. Invite them first, then create their financial profile.",
      400
    );
  }

  const existing = await Profile.findOne({ companyId, userId });
  if (existing) {
    throw new ApiError(
      "This employee already has a financial profile",
      409
    );
  }

  const settings = await settingsService.require(companyId);
  const currency = await _assertCurrency(
    companyId,
    payload.currency || settings.baseCurrency
  );

  const hireDate = _date(payload.hireDate, "Hire date");
  if (!hireDate) throw new ApiError("A hire date is required", 400);

  const branchId = _objectId(payload.branchId);
  if (branchId) await orgService.getBranch(companyId, branchId);
  const departmentId = _objectId(payload.departmentId);
  if (departmentId) await orgService.getDepartment(companyId, departmentId);

  const employeeNumber = _trimmed(payload.employeeNumber);
  if (employeeNumber !== "") {
    const clash = await Profile.findOne({ companyId, employeeNumber });
    if (clash) {
      throw new ApiError(`Employee number ${employeeNumber} is already used`, 409);
    }
  }

  const profile = await Profile.create({
    companyId,
    userId,
    employeeNumber,
    jobTitle: _trimmed(payload.jobTitle),
    branchId: branchId || null,
    departmentId: departmentId || null,
    managerUserId: _objectId(payload.managerUserId),
    employmentStatus: EMPLOYMENT_STATUSES.includes(_trimmed(payload.employmentStatus))
      ? _trimmed(payload.employmentStatus)
      : "active",
    hireDate,
    confirmationDate: _date(payload.confirmationDate, "Confirmation date"),
    payFrequency: _trimmed(payload.payFrequency) || "monthly",
    currency,
    workingSchedule: _readSchedule(payload.workingSchedule) || {},
    payout: _readPayout(payload.payout) || {},
    taxIdentifier: _trimmed(payload.taxIdentifier),
    isTaxExempt: Boolean(payload.isTaxExempt),
    taxRateOverride:
      payload.taxRateOverride === undefined || payload.taxRateOverride === null
        ? null
        : decimal(String(payload.taxRateOverride)).toDecimal128(),
    notes: _trimmed(payload.notes),
    createdBy: actorId ? String(actorId) : null,
  });

  if (branchId) await orgService.markBranchReferenced(companyId, branchId);
  if (departmentId) await orgService.markDepartmentReferenced(companyId, departmentId);

  await audit.record({
    companyId,
    actorId,
    action: "employeeProfile.created",
    targetType: "employeeProfile",
    targetId: profile._id,
    after: {
      userId: String(userId),
      currency,
      hireDate: hireDate.toISOString(),
      branchId,
      departmentId,
    },
  });

  return get(companyId, profile._id);
};

/**
 * Updates everything about a profile except the salary and the employment end.
 *
 * Salary goes through `salaryService.recordRevision`, and termination through
 * `terminate` — both because they are events with their own history, not
 * fields.
 */
const update = async (companyId, profileId, payload, actorId) => {
  const profile = await getById(companyId, profileId);

  const refused = ["currentRevisionId", "currentStructureId", "currentGross", "userId"].filter(
    (field) => payload[field] !== undefined
  );
  if (refused.length > 0) {
    throw new ApiError(
      `${refused.join(", ")} cannot be set directly. Salary changes are recorded as revisions, and a profile cannot be moved to another employee.`,
      400
    );
  }

  const before = {
    employeeNumber: profile.employeeNumber,
    jobTitle: profile.jobTitle,
    branchId: profile.branchId,
    departmentId: profile.departmentId,
    employmentStatus: profile.employmentStatus,
    currency: profile.currency,
  };

  if (payload.employeeNumber !== undefined) {
    const employeeNumber = _trimmed(payload.employeeNumber);
    if (employeeNumber !== "" && employeeNumber !== profile.employeeNumber) {
      const clash = await Profile.findOne({ companyId, employeeNumber });
      if (clash) {
        throw new ApiError(`Employee number ${employeeNumber} is already used`, 409);
      }
    }
    profile.employeeNumber = employeeNumber;
  }

  if (payload.jobTitle !== undefined) profile.jobTitle = _trimmed(payload.jobTitle);

  if (payload.branchId !== undefined) {
    const branchId = _objectId(payload.branchId);
    if (branchId) {
      await orgService.getBranch(companyId, branchId);
      await orgService.markBranchReferenced(companyId, branchId);
    }
    profile.branchId = branchId || null;
  }

  if (payload.departmentId !== undefined) {
    const departmentId = _objectId(payload.departmentId);
    if (departmentId) {
      await orgService.getDepartment(companyId, departmentId);
      await orgService.markDepartmentReferenced(companyId, departmentId);
    }
    profile.departmentId = departmentId || null;
  }

  if (payload.managerUserId !== undefined) {
    const managerUserId = _objectId(payload.managerUserId);
    if (managerUserId && !(await isCompanyMember(companyId, managerUserId))) {
      throw new ApiError("That manager is not a member of this company", 400);
    }
    profile.managerUserId = managerUserId;
  }

  if (payload.employmentStatus !== undefined) {
    const status = _trimmed(payload.employmentStatus);
    if (!EMPLOYMENT_STATUSES.includes(status)) {
      throw new ApiError(`${status} is not an employment status`, 400);
    }
    if (status === "terminated" && profile.employmentStatus !== "terminated") {
      throw new ApiError(
        "Terminating an employee is recorded with a date and a reason. Use the termination action.",
        400
      );
    }
    if (profile.employmentStatus === "terminated" && status !== "terminated") {
      profile.terminationDate = null;
      profile.terminationReason = "";
    }
    profile.employmentStatus = status;
  }

  if (payload.hireDate !== undefined) {
    const hireDate = _date(payload.hireDate, "Hire date");
    if (!hireDate) throw new ApiError("A hire date is required", 400);
    profile.hireDate = hireDate;
  }

  if (payload.confirmationDate !== undefined) {
    profile.confirmationDate = _date(payload.confirmationDate, "Confirmation date");
  }

  if (payload.payFrequency !== undefined) {
    profile.payFrequency = _trimmed(payload.payFrequency) || "monthly";
  }

  if (payload.currency !== undefined) {
    const currency = await _assertCurrency(companyId, payload.currency);
    if (currency !== profile.currency && profile.currentRevisionId) {
      throw new ApiError(
        "This employee already has a salary recorded in " +
          `${profile.currency}. Record a new salary revision in the new currency instead of changing the profile's currency, so the history stays readable.`,
        409
      );
    }
    profile.currency = currency;
  }

  const schedule = _readSchedule(payload.workingSchedule, profile.workingSchedule);
  if (schedule !== undefined) {
    profile.workingSchedule = { ...(profile.workingSchedule || {}), ...schedule };
  }

  const payout = _readPayout(payload.payout);
  if (payout !== undefined) {
    profile.payout = { ...(profile.payout || {}), ...payout };
  }

  if (payload.taxIdentifier !== undefined) {
    profile.taxIdentifier = _trimmed(payload.taxIdentifier);
  }
  if (payload.isTaxExempt !== undefined) {
    profile.isTaxExempt = Boolean(payload.isTaxExempt);
  }
  if (payload.taxRateOverride !== undefined) {
    profile.taxRateOverride =
      payload.taxRateOverride === null || payload.taxRateOverride === ""
        ? null
        : decimal(String(payload.taxRateOverride)).toDecimal128();
  }
  if (payload.notes !== undefined) profile.notes = _trimmed(payload.notes);

  profile.updatedBy = actorId ? String(actorId) : null;
  await profile.save();

  await audit.record({
    companyId,
    actorId,
    action: "employeeProfile.updated",
    targetType: "employeeProfile",
    targetId: profile._id,
    before,
    after: {
      employeeNumber: profile.employeeNumber,
      jobTitle: profile.jobTitle,
      branchId: profile.branchId,
      departmentId: profile.departmentId,
      employmentStatus: profile.employmentStatus,
      currency: profile.currency,
    },
  });

  return get(companyId, profile._id);
};

/**
 * Ends somebody's employment.
 *
 * Does not refuse when the employee still owes money — that is a fact about
 * the leaver, not a reason to pretend they still work here — but reports what
 * is outstanding, so whoever is processing the leaver sees it rather than
 * discovering it a month later.
 */
const terminate = async (companyId, profileId, payload, actorId) => {
  const profile = await getById(companyId, profileId);

  const terminationDate = _date(payload.terminationDate, "Termination date");
  if (!terminationDate) throw new ApiError("A termination date is required", 400);
  if (profile.hireDate && terminationDate < profile.hireDate) {
    throw new ApiError("The termination date is before the hire date", 400);
  }

  const reason = _trimmed(payload.terminationReason);
  if (!reason) throw new ApiError("A reason for the termination is required", 400);

  const before = {
    employmentStatus: profile.employmentStatus,
    terminationDate: profile.terminationDate,
  };

  profile.employmentStatus = "terminated";
  profile.terminationDate = terminationDate;
  profile.terminationReason = reason;
  profile.updatedBy = actorId ? String(actorId) : null;
  await profile.save();

  const open = await Obligation.find({
    companyId,
    userId: profile.userId,
    status: "disbursed",
  }).select("kind reference outstanding currency");

  await audit.record({
    companyId,
    actorId,
    action: "employeeProfile.terminated",
    targetType: "employeeProfile",
    targetId: profile._id,
    before,
    after: {
      terminationDate: terminationDate.toISOString(),
      terminationReason: reason,
      outstandingObligations: open.length,
    },
  });

  return {
    profile: await get(companyId, profile._id),
    outstandingObligations: open.map((obligation) => ({
      id: String(obligation._id),
      kind: obligation.kind,
      reference: obligation.reference,
      outstanding: String(obligation.outstanding),
      currency: obligation.currency,
    })),
  };
};

module.exports = {
  isCompanyMember,
  present,
  list,
  unprofiledMembers,
  findByUser,
  getById,
  get,
  create,
  update,
  terminate,
};
