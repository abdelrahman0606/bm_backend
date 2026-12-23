const mongoose = require("mongoose");

const Contract = require("../models/employmentContractModel");
const Profile = require("../../accounting/models/employeeFinancialProfileModel");
const User = require("../../users/userModel");
const { companyMembersFilter } = require("../../companies/companyMembers");
const ApiError = require("../../../utils/apiError");
const { withTransaction } = require("../../accounting/services/withTransaction");
const { asDay, today, addDays } = require("./hrDates");
const {
  contractStatusOn,
  contractDaysRemaining,
} = require("./contractStatus");
const {
  CONTRACT_KINDS,
  TERM_CONTRACT_KINDS,
  CONTRACT_RENEWALS,
  SETTABLE_CONTRACT_STATUSES,
  TERMINATION_REASONS,
  DEFAULT_RENEWAL_NOTICE_DAYS,
} = require("../hrConstants");

/**
 * Employment contracts.
 *
 * Like `employeeFinanceService`, this file keeps **no employee list**. `User`
 * is the employee record and `companyMembers.js` answers who works here; a
 * contract for somebody that filter says no to is refused, so HR cannot write
 * a contract for a person the rest of the application does not believe exists.
 *
 * Two rules in here are the ones worth knowing:
 *
 *  1. **One active contract per employee per company.** Not a uniqueness
 *     index, because a terminated or superseded contract must stay in the
 *     collection and a partial index cannot express "active, in this company,
 *     for this user" across renewals. So it is checked here, inside the same
 *     transaction that writes.
 *
 *  2. **A renewal is two writes or none.** The old contract becomes `renewed`
 *     and points forward; the new one points back. Half of that is a company
 *     with two active contracts for one person, or a gap where somebody is
 *     employed by nothing.
 */

const _trimmed = (value) =>
  String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

const _requiredId = (value, field) => {
  const id = _objectId(value);
  if (!id) throw new ApiError(`${field} is not a valid id`, 400);
  return id;
};

const _number = (value, field, { min = 0 } = {}) => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new ApiError(`${field} must be a number`, 400);
  }
  if (parsed < min) {
    throw new ApiError(`${field} cannot be less than ${min}`, 400);
  }
  return parsed;
};

/** The user fields a contract screen shows beside the contract. */
const _USER_FIELDS = "fullName email phone photo role employeeType jobs status";

/**
 * Whether `userId` works for `companyId`, by the project's own definition.
 *
 * The same filter the user directory uses, deliberately — a second notion of
 * membership written here would drift from the first within a week.
 */
const isCompanyMember = async (companyId, userId) => {
  const id = _objectId(userId);
  if (!id) return false;
  const filter = await companyMembersFilter(companyId);
  return Boolean(await User.exists({ $and: [{ _id: id }, filter] }));
};

/**
 * A contract as the API returns it: the stored document, plus the two things
 * that are computed rather than stored.
 *
 * `status` here **overrides** the stored one. A caller that needs to know what
 * was actually decided reads `storedStatus`, which is kept alongside precisely
 * so the override is visible rather than a trick.
 */
const present = (contract, asOf = today()) => {
  if (!contract) return null;
  const plain = typeof contract.toJSON === "function" ? contract.toJSON() : { ...contract };
  const derived = contractStatusOn(plain, asOf);
  return {
    ...plain,
    storedStatus: plain.status,
    status: derived,
    daysRemaining: contractDaysRemaining(plain, asOf),
    isInForce: derived === "active" || derived === "expiring",
  };
};

/**
 * The fields a client may set, normalized.
 *
 * `status` is not among them beyond `draft`/`active`: `terminated`, `renewed`
 * and `cancelled` are the outcomes of the operations below, and letting a PUT
 * write one would let a client mark a contract renewed without a renewal
 * existing.
 */
const _readWritable = (payload = {}, { partial = false } = {}) => {
  const data = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(payload, key);

  if (!partial || has("kind")) {
    const kind = _trimmed(payload.kind);
    if (!CONTRACT_KINDS.includes(kind)) {
      throw new ApiError(
        `kind must be one of: ${CONTRACT_KINDS.join(", ")}`,
        400
      );
    }
    data.kind = kind;
  }

  if (!partial || has("startDate")) {
    const startDate = asDay(payload.startDate, "startDate");
    if (!startDate) throw new ApiError("startDate is required", 400);
    data.startDate = startDate;
  }

  if (!partial || has("endDate")) data.endDate = asDay(payload.endDate, "endDate");
  if (has("probationEndDate")) {
    data.probationEndDate = asDay(payload.probationEndDate, "probationEndDate");
  }

  if (has("contractNumber")) data.contractNumber = _trimmed(payload.contractNumber);
  if (has("jobTitle")) data.jobTitle = _trimmed(payload.jobTitle);
  if (has("notes")) data.notes = _trimmed(payload.notes);

  for (const field of ["departmentId", "branchId", "managerUserId", "profileId"]) {
    if (has(field)) data[field] = _objectId(payload[field]);
  }

  if (has("noticePeriodDays")) {
    data.noticePeriodDays = _number(payload.noticePeriodDays, "noticePeriodDays") ?? 0;
  }
  if (has("workingHoursPerWeek")) {
    data.workingHoursPerWeek =
      _number(payload.workingHoursPerWeek, "workingHoursPerWeek") ?? 0;
  }
  if (has("annualLeaveDays")) {
    data.annualLeaveDays = _number(payload.annualLeaveDays, "annualLeaveDays") ?? 0;
  }
  if (has("renewalNoticeDays")) {
    data.renewalNoticeDays =
      _number(payload.renewalNoticeDays, "renewalNoticeDays") ??
      DEFAULT_RENEWAL_NOTICE_DAYS;
  }

  if (has("renewal")) {
    const renewal = _trimmed(payload.renewal) || "none";
    if (!CONTRACT_RENEWALS.includes(renewal)) {
      throw new ApiError(
        `renewal must be one of: ${CONTRACT_RENEWALS.join(", ")}`,
        400
      );
    }
    data.renewal = renewal;
  }

  if (has("status")) {
    const status = _trimmed(payload.status) || "draft";
    if (!SETTABLE_CONTRACT_STATUSES.includes(status)) {
      throw new ApiError(
        `status can only be set to: ${SETTABLE_CONTRACT_STATUSES.join(", ")}. ` +
          "Terminating, renewing and cancelling have their own operations.",
        400
      );
    }
    data.status = status;
  }

  for (const flag of ["signedByEmployee", "signedByCompany"]) {
    if (has(flag)) data[flag] = Boolean(payload[flag]);
  }
  if (has("signedAt")) data.signedAt = asDay(payload.signedAt, "signedAt");

  if (has("attachments")) {
    const raw = Array.isArray(payload.attachments) ? payload.attachments : [];
    data.attachments = raw
      .map((item) => ({
        fileId: _trimmed(item?.fileId),
        name: _trimmed(item?.name),
        size: Number(item?.size) > 0 ? Number(item.size) : 0,
        kind: _trimmed(item?.kind),
        uploadedAt: asDay(item?.uploadedAt, "uploadedAt") || new Date(),
      }))
      .filter((item) => item.fileId !== "");
  }

  if (has("wageReference") && payload.wageReference) {
    const wage = payload.wageReference;
    data.wageReference = {
      revisionId: _objectId(wage.revisionId),
      gross:
        wage.gross === undefined || wage.gross === null || wage.gross === ""
          ? null
          : mongoose.Types.Decimal128.fromString(String(wage.gross)),
      currency: _trimmed(wage.currency).toUpperCase(),
      payFrequency: _trimmed(wage.payFrequency),
    };
  }

  return data;
};

/**
 * The checks that need the whole contract in view, not one field at a time.
 *
 * Run on the merged result of a create or an update, so a PUT that moves only
 * `startDate` is still checked against the end date already stored.
 */
const _validateShape = (contract) => {
  const kind = contract.kind;
  const endDate = contract.endDate ? new Date(contract.endDate) : null;
  const startDate = new Date(contract.startDate);

  if (TERM_CONTRACT_KINDS.includes(kind) && !endDate) {
    throw new ApiError(
      `a ${kind} contract must have an end date — only a permanent contract may be open-ended`,
      400
    );
  }

  if (kind === "permanent" && endDate) {
    throw new ApiError(
      "a permanent contract cannot have an end date; use fixedTerm if the engagement ends",
      400
    );
  }

  if (endDate && endDate <= startDate) {
    throw new ApiError("endDate must be after startDate", 400);
  }

  const probation = contract.probationEndDate
    ? new Date(contract.probationEndDate)
    : null;
  if (probation) {
    if (probation < startDate) {
      throw new ApiError("probationEndDate cannot be before startDate", 400);
    }
    if (endDate && probation > endDate) {
      throw new ApiError("probationEndDate cannot be after endDate", 400);
    }
  }
};

/**
 * Refuses a second contract in force for the same employee.
 *
 * Checked inside the caller's transaction, against the one field that decides
 * it — the **stored** status, since a contract whose dates have run out is
 * still the active one until somebody renews or terminates it, and quietly
 * allowing a second would leave the company unable to say which applies.
 */
const _assertNoOtherActive = async (
  { companyId, userId, excludeId },
  session
) => {
  const query = {
    companyId,
    userId,
    status: "active",
  };
  if (excludeId) query._id = { $ne: excludeId };

  const existing = await Contract.findOne(query)
    .select("_id contractNumber startDate endDate")
    .session(session || null);

  if (existing) {
    const label = existing.contractNumber
      ? `contract ${existing.contractNumber}`
      : `the contract starting ${new Date(existing.startDate)
          .toISOString()
          .slice(0, 10)}`;
    throw new ApiError(
      `this employee already has an active contract (${label}). ` +
        "Renew or terminate it before activating another.",
      409
    );
  }
};

/** Creates a contract. */
const createContract = async (companyId, payload, userId, { session } = {}) => {
  const company = _requiredId(companyId, "companyId");
  const employeeId = _requiredId(payload?.userId, "userId");

  if (!(await isCompanyMember(company, employeeId))) {
    throw new ApiError(
      "that user is not a member of this company, so no contract can be written for them",
      400
    );
  }

  const data = _readWritable(payload);
  _validateShape(data);

  const run = async (txn) => {
    if ((data.status || "draft") === "active") {
      await _assertNoOtherActive({ companyId: company, userId: employeeId }, txn);
    }

    // Link the finance profile when one exists and the caller did not name it,
    // so payroll and HR agree on who this contract is for without the client
    // having to know the profile's id.
    let profileId = data.profileId ?? null;
    if (!profileId) {
      const profile = await Profile.findOne({ companyId: company, userId: employeeId })
        .select("_id")
        .session(txn || null);
      profileId = profile ? profile._id : null;
    }

    const created = await Contract.create(
      [
        {
          ...data,
          companyId: company,
          userId: employeeId,
          profileId,
          createdBy: userId ? String(userId) : null,
          updatedBy: userId ? String(userId) : null,
        },
      ],
      txn ? { session: txn } : {}
    );
    return created[0];
  };

  const contract = session ? await run(session) : await withTransaction(run);
  return present(contract);
};

/** Updates a contract that has not been decided yet. */
const updateContract = async (companyId, contractId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(contractId, "id");

  const contract = await Contract.findOne({ _id: id, companyId: company });
  if (!contract) throw new ApiError("Contract not found", 404);

  if (["terminated", "renewed", "cancelled"].includes(contract.status)) {
    throw new ApiError(
      `a ${contract.status} contract cannot be edited — its terms are the record of what was agreed`,
      409
    );
  }

  const data = _readWritable(payload, { partial: true });
  const merged = {
    kind: data.kind ?? contract.kind,
    startDate: data.startDate ?? contract.startDate,
    endDate: Object.prototype.hasOwnProperty.call(data, "endDate")
      ? data.endDate
      : contract.endDate,
    probationEndDate: Object.prototype.hasOwnProperty.call(data, "probationEndDate")
      ? data.probationEndDate
      : contract.probationEndDate,
  };
  _validateShape(merged);

  return withTransaction(async (txn) => {
    const activating =
      data.status === "active" && contract.status !== "active";
    if (activating) {
      await _assertNoOtherActive(
        {
          companyId: company,
          userId: contract.userId,
          excludeId: contract._id,
        },
        txn
      );
    }

    Object.assign(contract, data);
    contract.updatedBy = userId ? String(userId) : null;
    await contract.save(txn ? { session: txn } : {});
    return present(contract);
  });
};

/**
 * Renews a contract: closes the old one and writes its successor, atomically.
 *
 * The successor inherits everything the old contract said and overrides only
 * what the caller changes, because a renewal is usually the same job on new
 * dates — making the client resend the whole contract would be how a job
 * title quietly gets lost.
 */
const renewContract = async (companyId, contractId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(contractId, "id");

  const previous = await Contract.findOne({ _id: id, companyId: company });
  if (!previous) throw new ApiError("Contract not found", 404);

  if (previous.status === "renewed") {
    throw new ApiError(
      "this contract has already been renewed; open the contract that replaced it",
      409
    );
  }
  if (["cancelled", "terminated"].includes(previous.status)) {
    throw new ApiError(
      `a ${previous.status} contract cannot be renewed; write a new contract instead`,
      409
    );
  }

  const base = previous.toObject();
  const overrides = _readWritable(
    {
      // Carried from the old contract unless the caller says otherwise.
      kind: base.kind,
      jobTitle: base.jobTitle,
      departmentId: base.departmentId,
      branchId: base.branchId,
      managerUserId: base.managerUserId,
      profileId: base.profileId,
      noticePeriodDays: base.noticePeriodDays,
      renewal: base.renewal,
      renewalNoticeDays: base.renewalNoticeDays,
      workingHoursPerWeek: base.workingHoursPerWeek,
      annualLeaveDays: base.annualLeaveDays,
      ...payload,
      // A renewal is a new term: its own dates are never inherited.
      startDate: payload?.startDate,
      endDate: payload?.endDate,
      status: "active",
    },
    { partial: false }
  );

  _validateShape(overrides);

  if (previous.endDate && overrides.startDate <= new Date(previous.endDate)) {
    throw new ApiError(
      "the renewal cannot start before the contract it replaces has ended",
      400
    );
  }

  return withTransaction(async (txn) => {
    await _assertNoOtherActive(
      {
        companyId: company,
        userId: previous.userId,
        excludeId: previous._id,
      },
      txn
    );

    const created = await Contract.create(
      [
        {
          ...overrides,
          companyId: company,
          userId: previous.userId,
          contractNumber: _trimmed(payload?.contractNumber),
          renewedFromContractId: previous._id,
          attachments: [],
          createdBy: userId ? String(userId) : null,
          updatedBy: userId ? String(userId) : null,
        },
      ],
      txn ? { session: txn } : {}
    );
    const successor = created[0];

    previous.status = "renewed";
    previous.renewedToContractId = successor._id;
    previous.updatedBy = userId ? String(userId) : null;
    await previous.save(txn ? { session: txn } : {});

    return { previous: present(previous), contract: present(successor) };
  });
};

/** Ends a contract, with the reason recorded. */
const terminateContract = async (companyId, contractId, payload, userId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(contractId, "id");

  const contract = await Contract.findOne({ _id: id, companyId: company });
  if (!contract) throw new ApiError("Contract not found", 404);

  if (contract.status === "terminated") {
    throw new ApiError("this contract is already terminated", 409);
  }
  if (contract.status === "renewed") {
    throw new ApiError(
      "this contract was superseded by a renewal; terminate the one in force",
      409
    );
  }

  const reason = _trimmed(payload?.terminationReason);
  if (!TERMINATION_REASONS.includes(reason)) {
    throw new ApiError(
      `terminationReason must be one of: ${TERMINATION_REASONS.join(", ")}`,
      400
    );
  }

  const terminationDate = asDay(payload?.terminationDate, "terminationDate") || today();
  if (terminationDate < new Date(contract.startDate)) {
    throw new ApiError(
      "terminationDate cannot be before the contract started",
      400
    );
  }

  contract.status = "terminated";
  contract.terminationDate = terminationDate;
  contract.terminationReason = reason;
  contract.terminationNote = _trimmed(payload?.terminationNote);
  contract.terminationNoticeGivenAt = asDay(
    payload?.terminationNoticeGivenAt,
    "terminationNoticeGivenAt"
  );
  contract.updatedBy = userId ? String(userId) : null;
  await contract.save();

  return present(contract);
};

/** Lists contracts in a company, newest term first. */
const listContracts = async (companyId, query = {}) => {
  const company = _requiredId(companyId, "companyId");
  const asOf = today();

  const filter = { companyId: company };
  const employeeId = _objectId(query.userId);
  if (employeeId) filter.userId = employeeId;
  if (query.kind && CONTRACT_KINDS.includes(_trimmed(query.kind))) {
    filter.kind = _trimmed(query.kind);
  }

  const limit = Number(query.limit) > 0 ? Math.min(Number(query.limit), 200) : 50;
  const skip = Number(query.skip) > 0 ? Number(query.skip) : 0;

  const [rows, total] = await Promise.all([
    Contract.find(filter)
      .sort({ startDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate("userId", _USER_FIELDS),
    Contract.countDocuments(filter),
  ]);

  let contracts = rows.map((row) => present(row, asOf));

  // Filtering by a derived status has to happen after the status is derived.
  // Done here rather than in the query because `expiring` is not a value the
  // database holds — no index could answer it, and pretending otherwise by
  // storing it is the thing this feature refuses to do.
  const wanted = _trimmed(query.status);
  if (wanted) {
    contracts = contracts.filter((contract) => contract.status === wanted);
  }

  return { contracts, total, limit, skip, filteredByDerivedStatus: Boolean(wanted) };
};

/** One contract, with the renewal chain it sits in. */
const getContract = async (companyId, contractId) => {
  const company = _requiredId(companyId, "companyId");
  const id = _requiredId(contractId, "id");

  const contract = await Contract.findOne({ _id: id, companyId: company }).populate(
    "userId",
    _USER_FIELDS
  );
  if (!contract) throw new ApiError("Contract not found", 404);

  return present(contract);
};

/**
 * The contract in force for an employee right now, or null.
 *
 * Reads the stored status, not the derived one: a contract whose end date has
 * passed is still the one that governs until somebody acts on it, and
 * answering `null` would make an employee look unemployed the morning their
 * contract lapsed.
 */
const currentContractFor = async (companyId, employeeUserId) => {
  const company = _requiredId(companyId, "companyId");
  const employee = _requiredId(employeeUserId, "userId");

  const contract = await Contract.findOne({
    companyId: company,
    userId: employee,
    status: "active",
  }).sort({ startDate: -1 });

  return present(contract);
};

/**
 * Contracts that need a renewal decision within `withinDays`.
 *
 * This is the list that makes the derived status useful: nothing sweeps the
 * collection, so somebody has to look, and this is what they look at. Sorted
 * by end date so the most urgent is first, and contracts that already lapsed
 * are included — those are the ones most in need of attention, not least.
 */
const expiringContracts = async (companyId, { withinDays, includeExpired = true } = {}) => {
  const company = _requiredId(companyId, "companyId");
  const asOf = today();
  const window = Number.isFinite(Number(withinDays))
    ? Number(withinDays)
    : DEFAULT_RENEWAL_NOTICE_DAYS;

  const rows = await Contract.find({
    companyId: company,
    status: "active",
    endDate: { $ne: null, $lte: addDays(asOf, window) },
  })
    .sort({ endDate: 1 })
    .populate("userId", _USER_FIELDS);

  const contracts = rows
    .map((row) => present(row, asOf))
    .filter((contract) => includeExpired || contract.status !== "expired");

  return {
    contracts,
    asOf,
    withinDays: window,
    expiredCount: contracts.filter((contract) => contract.status === "expired").length,
  };
};

module.exports = {
  createContract,
  updateContract,
  renewContract,
  terminateContract,
  listContracts,
  getContract,
  currentContractFor,
  expiringContracts,
  // Exported for the tests and for `/hr/me`, which presents a contract it
  // fetched itself rather than going through a list.
  present,
  isCompanyMember,
};
