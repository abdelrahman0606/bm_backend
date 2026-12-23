const mongoose = require("mongoose");

const LeaveType = require("../models/leaveTypeModel");
const LeaveBalance = require("../models/leaveBalanceModel");
const LeaveRequest = require("../models/leaveRequestModel");
const employeeService = require("./employeeFinanceService");
const orgService = require("./orgService");
const workCalendar = require("./workCalendarService");
const audit = require("./accountingAuditService");
const { withTransaction } = require("./withTransaction");
const ApiError = require("../../../utils/apiError");
const { decimal } = require("../money");
const { LEAVE_PAY_KINDS, LEAVE_ACCRUALS } = require("../accountingConstants");

/**
 * Leave types, balances and requests.
 *
 * Phase 0 found no leave module in this project at all, and payroll cannot
 * work without one: with attendance alone, a day somebody spent on approved
 * paid leave is indistinguishable from a day they did not turn up. The brief
 * forbids treating those the same, so this is where the difference is
 * recorded.
 *
 * Three decisions worth stating:
 *
 *  1. **Days are counted, never subtracted.** `dayCount` comes from the
 *     employee's own working days and the company's holiday calendar, through
 *     `workCalendarService`. The difference between two dates would charge
 *     somebody for the weekend in the middle of their week off.
 *  2. **A pending request holds its days.** `pendingDays` on the balance is
 *     moved when a request is submitted, not when it is approved. Without
 *     that, two approvers looking at the same balance both approve and the
 *     employee ends the year three days over.
 *  3. **The pay policy is copied onto the request at approval.** A leave type
 *     whose policy changes in July must not change what June's approved leave
 *     was worth.
 */

const _trimmed = (value) =>
  String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

const _amount = (value, field, { required = true } = {}) => {
  if (value === undefined || value === null || value === "") {
    if (required) throw new ApiError(`${field} is required`, 400);
    return null;
  }
  const amount = decimal(String(value));
  if (amount.isNegative()) throw new ApiError(`${field} cannot be negative`, 400);
  return amount;
};

// ── Leave types ─────────────────────────────────────────────────────────────

const listTypes = ({ companyId, includeInactive = false }) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;
  return LeaveType.find(filter).sort({ name: 1 });
};

const getType = async (companyId, leaveTypeId) => {
  const type = await LeaveType.findOne({ companyId, _id: leaveTypeId });
  if (!type) throw new ApiError("Leave type not found", 404);
  return type;
};

const _readTypePayload = (payload, existing = null) => {
  const payKind = payload.payKind === undefined
    ? existing && existing.payKind
    : _trimmed(payload.payKind);

  if (!LEAVE_PAY_KINDS.includes(payKind)) {
    throw new ApiError(
      `Leave is paid, unpaid or partially paid (got ${payKind || "nothing"})`,
      400
    );
  }

  const accrual = payload.accrual === undefined
    ? (existing && existing.accrual) || "annualGrant"
    : _trimmed(payload.accrual);
  if (!LEAVE_ACCRUALS.includes(accrual)) {
    throw new ApiError(`${accrual} is not an accrual policy`, 400);
  }

  let paidPercent = null;
  if (payKind === "partiallyPaid") {
    const value =
      payload.paidPercent === undefined
        ? existing && existing.paidPercent
        : payload.paidPercent;
    const percent = _amount(value, "The paid percentage");
    if (percent.isZero() || percent.compare(decimal("100")) >= 0) {
      throw new ApiError(
        "Partially paid leave needs a percentage between 0 and 100. Use paid or unpaid leave for the ends of that range.",
        400
      );
    }
    paidPercent = percent;
  }

  return { payKind, accrual, paidPercent };
};

const createType = async (companyId, payload, actorId) => {
  const code = _trimmed(payload.code);
  const name = _trimmed(payload.name);
  if (!code) throw new ApiError("A leave type code is required", 400);
  if (!name) throw new ApiError("A leave type name is required", 400);

  const clash = await LeaveType.findOne({ companyId, code });
  if (clash) throw new ApiError(`Leave type code ${code} is already used`, 409);

  const { payKind, accrual, paidPercent } = _readTypePayload(payload);

  const type = await LeaveType.create({
    companyId,
    code,
    name,
    alternateName: _trimmed(payload.alternateName),
    payKind,
    paidPercent: paidPercent ? paidPercent.toDecimal128() : null,
    accrual,
    daysPerYear: (_amount(payload.daysPerYear, "Days per year", { required: false }) || decimal("0")).toDecimal128(),
    daysPerMonth: (_amount(payload.daysPerMonth, "Days per month", { required: false }) || decimal("0")).toDecimal128(),
    maxCarryOverDays: (_amount(payload.maxCarryOverDays, "Carry-over days", { required: false }) || decimal("0")).toDecimal128(),
    allowNegativeBalance: Boolean(payload.allowNegativeBalance),
    countsWeekends: Boolean(payload.countsWeekends),
    countsHolidays: Boolean(payload.countsHolidays),
    requiresApproval: payload.requiresApproval === undefined ? true : Boolean(payload.requiresApproval),
    requiresAttachment: Boolean(payload.requiresAttachment),
    maxConsecutiveDays: Number.isFinite(Number(payload.maxConsecutiveDays))
      ? Math.max(0, Number(payload.maxConsecutiveDays))
      : 0,
    isActive: payload.isActive === undefined ? true : Boolean(payload.isActive),
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: "leaveType.created",
    targetType: "leaveType",
    targetId: type._id,
    after: { code, name, payKind, accrual },
  });

  return type;
};

const updateType = async (companyId, leaveTypeId, payload, actorId) => {
  const type = await getType(companyId, leaveTypeId);
  const before = {
    code: type.code,
    name: type.name,
    payKind: type.payKind,
    accrual: type.accrual,
    isActive: type.isActive,
  };

  if (payload.code !== undefined) {
    const code = _trimmed(payload.code);
    if (!code) throw new ApiError("A leave type code is required", 400);
    if (code !== type.code) {
      const clash = await LeaveType.findOne({ companyId, code });
      if (clash) throw new ApiError(`Leave type code ${code} is already used`, 409);
      type.code = code;
    }
  }

  if (payload.name !== undefined) {
    const name = _trimmed(payload.name);
    if (!name) throw new ApiError("A leave type name is required", 400);
    type.name = name;
  }
  if (payload.alternateName !== undefined) {
    type.alternateName = _trimmed(payload.alternateName);
  }

  if (payload.payKind !== undefined || payload.paidPercent !== undefined || payload.accrual !== undefined) {
    const { payKind, accrual, paidPercent } = _readTypePayload(payload, type);
    type.payKind = payKind;
    type.accrual = accrual;
    type.paidPercent = paidPercent ? paidPercent.toDecimal128() : null;
  }

  if (payload.daysPerYear !== undefined) {
    type.daysPerYear = _amount(payload.daysPerYear, "Days per year").toDecimal128();
  }
  if (payload.daysPerMonth !== undefined) {
    type.daysPerMonth = _amount(payload.daysPerMonth, "Days per month").toDecimal128();
  }
  if (payload.maxCarryOverDays !== undefined) {
    type.maxCarryOverDays = _amount(payload.maxCarryOverDays, "Carry-over days").toDecimal128();
  }
  if (payload.allowNegativeBalance !== undefined) {
    type.allowNegativeBalance = Boolean(payload.allowNegativeBalance);
  }
  if (payload.countsWeekends !== undefined) type.countsWeekends = Boolean(payload.countsWeekends);
  if (payload.countsHolidays !== undefined) type.countsHolidays = Boolean(payload.countsHolidays);
  if (payload.requiresApproval !== undefined) type.requiresApproval = Boolean(payload.requiresApproval);
  if (payload.requiresAttachment !== undefined) {
    type.requiresAttachment = Boolean(payload.requiresAttachment);
  }
  if (payload.maxConsecutiveDays !== undefined) {
    type.maxConsecutiveDays = Math.max(0, Number(payload.maxConsecutiveDays) || 0);
  }
  if (payload.isActive !== undefined) type.isActive = Boolean(payload.isActive);

  type.updatedBy = actorId ? String(actorId) : null;
  await type.save();

  await audit.record({
    companyId,
    actorId,
    action: type.isActive ? "leaveType.updated" : "leaveType.deactivated",
    targetType: "leaveType",
    targetId: type._id,
    before,
    after: {
      code: type.code,
      name: type.name,
      payKind: type.payKind,
      accrual: type.accrual,
      isActive: type.isActive,
    },
  });

  return type;
};

const deleteType = async (companyId, leaveTypeId, actorId) => {
  const type = await getType(companyId, leaveTypeId);

  const used = await LeaveRequest.countDocuments({ companyId, leaveTypeId: type._id });
  if (used > 0 || type.isReferenced) {
    throw new ApiError(
      `${type.name} has ${used} request(s) against it and cannot be deleted. Deactivate it instead.`,
      409
    );
  }

  await LeaveBalance.deleteMany({ companyId, leaveTypeId: type._id });
  await LeaveType.deleteOne({ companyId, _id: type._id });

  await audit.record({
    companyId,
    actorId,
    action: "leaveType.deactivated",
    targetType: "leaveType",
    targetId: type._id,
    before: { code: type.code, name: type.name },
    note: "deleted while unused",
  });

  return { deleted: true };
};

// ── Balances ────────────────────────────────────────────────────────────────

const _yearOf = (value) => {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) throw new ApiError("That is not a valid date", 400);
  return date.getUTCFullYear();
};

/**
 * The balance row for one employee, type and year, created if it is missing.
 *
 * Creating it on demand is right: a balance is derived from the type's policy,
 * so there is nothing to lose by materialising it the first time somebody
 * asks, and a company that adds a leave type in March does not have to
 * backfill every employee.
 */
const ensureBalance = async (companyId, { userId, leaveTypeId, year }, session = null) => {
  const options = session ? { session } : {};

  const existing = await LeaveBalance.findOne(
    { companyId, userId, leaveTypeId, year },
    null,
    options
  );
  if (existing) return existing;

  const type = await getType(companyId, leaveTypeId);
  const entitled = type.accrual === "annualGrant" ? decimal(type.daysPerYear) : decimal("0");

  const [created] = await LeaveBalance.create(
    [
      {
        companyId,
        userId,
        leaveTypeId,
        year,
        entitledDays: entitled.toDecimal128(),
      },
    ],
    options
  );
  return created;
};

const balancesFor = async ({ companyId, userId, year = null }) => {
  const wantedYear = year ? Number(year) : new Date().getUTCFullYear();
  const types = await listTypes({ companyId });

  const rows = [];
  for (const type of types) {
    const balance = await ensureBalance(companyId, {
      userId,
      leaveTypeId: type._id,
      year: wantedYear,
    });
    rows.push({
      leaveTypeId: String(type._id),
      code: type.code,
      name: type.name,
      payKind: type.payKind,
      year: wantedYear,
      entitledDays: String(balance.entitledDays),
      carriedOverDays: String(balance.carriedOverDays),
      takenDays: String(balance.takenDays),
      pendingDays: String(balance.pendingDays),
      remainingDays: balance.remainingDays(),
      allowNegativeBalance: type.allowNegativeBalance,
    });
  }

  return rows;
};

/**
 * Changes a balance by hand, with a reason.
 *
 * Kept as an append-only adjustment rather than a setter: "why does this
 * employee have 3 extra days?" has to be answerable, and a field somebody
 * overwrote cannot answer it.
 */
const adjustBalance = async (companyId, payload, actorId) => {
  const userId = _objectId(payload.userId);
  const leaveTypeId = _objectId(payload.leaveTypeId);
  if (!userId || !leaveTypeId) {
    throw new ApiError("An employee and a leave type are both needed", 400);
  }

  const year = payload.year ? Number(payload.year) : new Date().getUTCFullYear();
  const days = decimal(String(payload.days === undefined ? "" : payload.days));
  if (days.isZero()) {
    throw new ApiError("An adjustment of zero days changes nothing", 400);
  }

  const reason = _trimmed(payload.reason);
  if (!reason) throw new ApiError("An adjustment needs a reason", 400);

  const balance = await ensureBalance(companyId, { userId, leaveTypeId, year });

  balance.adjustments.push({
    on: new Date(),
    days: days.toDecimal128(),
    reason,
    by: actorId ? String(actorId) : null,
  });
  balance.updatedBy = actorId ? String(actorId) : null;
  await balance.save();

  await audit.record({
    companyId,
    actorId,
    action: "leaveBalance.adjusted",
    targetType: "leaveBalance",
    targetId: balance._id,
    after: {
      userId: String(userId),
      leaveTypeId: String(leaveTypeId),
      year,
      days: days.toString(),
      reason,
      remaining: balance.remainingDays(),
    },
  });

  return balance;
};

// ── Requests ────────────────────────────────────────────────────────────────

const listRequests = async ({
  companyId,
  userId = null,
  leaveTypeId = null,
  status = null,
  from = null,
  to = null,
  limit = 50,
  skip = 0,
}) => {
  const filter = { companyId };

  const user = _objectId(userId);
  if (user) filter.userId = user;
  const type = _objectId(leaveTypeId);
  if (type) filter.leaveTypeId = type;
  const wanted = _trimmed(status);
  if (wanted) filter.status = wanted;

  if (from || to) {
    filter.fromDate = {};
    if (from) filter.fromDate.$gte = workCalendar.utcDay(from);
    if (to) filter.fromDate.$lte = workCalendar.utcDay(to);
  }

  const [items, total] = await Promise.all([
    LeaveRequest.find(filter).sort({ fromDate: -1 }).skip(skip).limit(limit),
    LeaveRequest.countDocuments(filter),
  ]);

  return { items, total };
};

const getRequest = async (companyId, requestId) => {
  const request = await LeaveRequest.findOne({ companyId, _id: requestId });
  if (!request) throw new ApiError("Leave request not found", 404);
  return request;
};

/** The working days and holidays that govern one employee's leave. */
const _calendarFor = async (companyId, profile, year) => {
  const scheduleCalendarId = profile.workingSchedule && profile.workingSchedule.holidayCalendarId;
  const calendar = scheduleCalendarId
    ? await orgService
        .listCalendars({ companyId, year })
        .then((calendars) =>
          calendars.find((entry) => String(entry._id) === String(scheduleCalendarId)) || null
        )
    : await orgService.calendarFor(companyId, year, profile.branchId);

  return {
    workDays: (profile.workingSchedule && profile.workingSchedule.workDays) || [],
    holidays: calendar ? calendar.days : [],
  };
};

/**
 * How many days a request would consume, without creating it.
 *
 * The screen calls this as the dates are picked, so the employee sees "3.5
 * working days" before submitting rather than discovering it afterwards.
 */
const previewDays = async (companyId, payload) => {
  const profile = _objectId(payload.profileId)
    ? await employeeService.getById(companyId, payload.profileId)
    : await employeeService.findByUser(companyId, payload.userId);
  if (!profile) throw new ApiError("Employee financial profile not found", 404);

  const type = await getType(companyId, payload.leaveTypeId);
  const from = workCalendar.utcDay(payload.fromDate);
  const to = workCalendar.utcDay(payload.toDate || payload.fromDate);
  const { workDays, holidays } = await _calendarFor(companyId, profile, from.getUTCFullYear());

  const dayCount = workCalendar.countLeaveDays({
    from,
    to,
    workDays,
    holidays,
    countsWeekends: type.countsWeekends,
    countsHolidays: type.countsHolidays,
    isHalfDay: Boolean(payload.isHalfDay),
  });

  const breakdown = workCalendar.describePeriod({ from, to, workDays, holidays });

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    dayCount,
    calendarDays: breakdown.calendarDays,
    scheduledDays: breakdown.scheduledDays,
    weekendDays: breakdown.weekendDays,
    holidayDays: breakdown.holidayDays,
    payKind: type.payKind,
    paidPercent: type.paidPercent === null || type.paidPercent === undefined ? null : String(type.paidPercent),
  };
};

const createRequest = async (companyId, payload, actorId) => {
  const profile = _objectId(payload.profileId)
    ? await employeeService.getById(companyId, payload.profileId)
    : await employeeService.findByUser(companyId, payload.userId);
  if (!profile) throw new ApiError("Employee financial profile not found", 404);

  const type = await getType(companyId, payload.leaveTypeId);
  if (!type.isActive) {
    throw new ApiError(`${type.name} is no longer offered`, 400);
  }

  const from = workCalendar.utcDay(payload.fromDate);
  const to = workCalendar.utcDay(payload.toDate || payload.fromDate);
  if (to < from) throw new ApiError("The leave ends before it starts", 400);

  const isHalfDay = Boolean(payload.isHalfDay);
  if (isHalfDay && from.getTime() !== to.getTime()) {
    throw new ApiError("A half day has to be a single date", 400);
  }

  const attachments = Array.isArray(payload.attachments)
    ? payload.attachments
        .filter((file) => file && _trimmed(file.fileId) !== "")
        .map((file) => ({
          fileId: _trimmed(file.fileId),
          name: _trimmed(file.name),
          size: Number(file.size) > 0 ? Number(file.size) : 0,
        }))
    : [];

  if (type.requiresAttachment && attachments.length === 0) {
    throw new ApiError(`${type.name} needs a document attached`, 400);
  }

  const { workDays, holidays } = await _calendarFor(companyId, profile, from.getUTCFullYear());
  const dayCount = decimal(
    workCalendar.countLeaveDays({
      from,
      to,
      workDays,
      holidays,
      countsWeekends: type.countsWeekends,
      countsHolidays: type.countsHolidays,
      isHalfDay,
    })
  );

  if (dayCount.isZero()) {
    throw new ApiError(
      "This period has no working days in it for this employee, so there is no leave to request.",
      400
    );
  }

  if (type.maxConsecutiveDays > 0 && dayCount.compare(decimal(String(type.maxConsecutiveDays))) > 0) {
    throw new ApiError(
      `${type.name} allows at most ${type.maxConsecutiveDays} consecutive days; this request is ${dayCount.toString()}`,
      400
    );
  }

  // An overlapping request is almost always a double submission.
  const overlapping = await LeaveRequest.findOne({
    companyId,
    userId: profile.userId,
    status: { $in: ["draft", "pending", "approved"] },
    fromDate: { $lte: to },
    toDate: { $gte: from },
  });
  if (overlapping) {
    throw new ApiError(
      `This overlaps leave already recorded from ${overlapping.fromDate
        .toISOString()
        .slice(0, 10)} to ${overlapping.toDate.toISOString().slice(0, 10)}`,
      409
    );
  }

  const year = from.getUTCFullYear();

  const request = await withTransaction(async (session) => {
    const options = session ? { session } : {};

    if (type.accrual !== "noBalance") {
      const balance = await ensureBalance(
        companyId,
        { userId: profile.userId, leaveTypeId: type._id, year },
        session
      );

      const remaining = decimal(balance.remainingDays());
      if (!type.allowNegativeBalance && dayCount.compare(remaining) > 0) {
        throw new ApiError(
          `${type.name}: ${remaining.toString()} day(s) left, and this request is ${dayCount.toString()}`,
          409
        );
      }

      await LeaveBalance.updateOne(
        { companyId, _id: balance._id },
        {
          $set: {
            pendingDays: decimal(balance.pendingDays).plus(dayCount).toDecimal128(),
          },
        },
        options
      );
    }

    const [created] = await LeaveRequest.create(
      [
        {
          companyId,
          userId: profile.userId,
          profileId: profile._id,
          leaveTypeId: type._id,
          leaveTypeCode: type.code,
          leaveTypeName: type.name,
          fromDate: from,
          toDate: to,
          dayCount: dayCount.toDecimal128(),
          isHalfDay,
          reason: _trimmed(payload.reason),
          attachments,
          status: type.requiresApproval ? "pending" : "approved",
          payKind: type.payKind,
          paidPercent: type.paidPercent || null,
          submittedBy: actorId ? String(actorId) : null,
          decidedBy: type.requiresApproval ? null : actorId ? String(actorId) : null,
          decidedAt: type.requiresApproval ? null : new Date(),
          createdBy: actorId ? String(actorId) : null,
        },
      ],
      options
    );

    // A type that needs no approval is taken immediately, so the days move
    // from pending to taken in the same transaction rather than sitting in
    // pending for ever.
    if (!type.requiresApproval && type.accrual !== "noBalance") {
      const balance = await LeaveBalance.findOne(
        { companyId, userId: profile.userId, leaveTypeId: type._id, year },
        null,
        options
      );
      await LeaveBalance.updateOne(
        { companyId, _id: balance._id },
        {
          $set: {
            pendingDays: decimal(balance.pendingDays).minus(dayCount).toDecimal128(),
            takenDays: decimal(balance.takenDays).plus(dayCount).toDecimal128(),
          },
        },
        options
      );
    }

    await LeaveType.updateOne(
      { companyId, _id: type._id, isReferenced: false },
      { $set: { isReferenced: true } },
      options
    );

    return created;
  });

  await audit.record({
    companyId,
    actorId,
    action: "leaveRequest.created",
    targetType: "leaveRequest",
    targetId: request._id,
    after: {
      userId: String(profile.userId),
      leaveType: type.code,
      from: from.toISOString(),
      to: to.toISOString(),
      dayCount: dayCount.toString(),
      status: request.status,
    },
  });

  return request;
};

/**
 * Approves or rejects a request, moving the days accordingly.
 *
 * Both directions release the pending hold; approval also adds to taken. The
 * two writes are one transaction, because a balance with days held by a
 * request that is no longer pending is a balance nobody can repair by hand.
 */
const decideRequest = async (companyId, requestId, payload, actorId) => {
  const request = await getRequest(companyId, requestId);

  if (!request.isOpen()) {
    throw new ApiError(
      `This request is already ${request.status} and cannot be decided again`,
      409
    );
  }

  const approve = Boolean(payload.approve);
  const note = _trimmed(payload.note);
  if (!approve && !note) {
    throw new ApiError("A rejected request needs a reason", 400);
  }

  const type = await getType(companyId, request.leaveTypeId);
  const year = request.fromDate.getUTCFullYear();
  const days = decimal(request.dayCount);

  const updated = await withTransaction(async (session) => {
    const options = session ? { session } : {};

    if (type.accrual !== "noBalance") {
      const balance = await ensureBalance(
        companyId,
        { userId: request.userId, leaveTypeId: request.leaveTypeId, year },
        session
      );

      const pending = decimal(balance.pendingDays);
      // Never below zero: a hold that has somehow already been released must
      // not turn into a negative pending figure.
      const releasedPending = pending.compare(days) >= 0 ? pending.minus(days) : decimal("0");

      await LeaveBalance.updateOne(
        { companyId, _id: balance._id },
        {
          $set: {
            pendingDays: releasedPending.toDecimal128(),
            takenDays: approve
              ? decimal(balance.takenDays).plus(days).toDecimal128()
              : balance.takenDays,
            updatedBy: actorId ? String(actorId) : null,
          },
        },
        options
      );
    }

    return LeaveRequest.findOneAndUpdate(
      { companyId, _id: request._id, status: request.status },
      {
        $set: {
          status: approve ? "approved" : "rejected",
          // The policy as it stands at the decision, frozen onto the request.
          payKind: type.payKind,
          paidPercent: type.paidPercent || null,
          decidedBy: actorId ? String(actorId) : null,
          decidedAt: new Date(),
          decisionNote: note,
          updatedBy: actorId ? String(actorId) : null,
        },
      },
      { new: true, ...options }
    );
  });

  if (!updated) {
    throw new ApiError(
      "This request changed while it was being decided. Read it again and retry.",
      409
    );
  }

  await audit.record({
    companyId,
    actorId,
    action: approve ? "leaveRequest.approved" : "leaveRequest.rejected",
    targetType: "leaveRequest",
    targetId: request._id,
    before: { status: request.status },
    after: { status: updated.status, dayCount: days.toString(), note },
  });

  return updated;
};

/** Withdraws a request, releasing whatever it was holding. */
const cancelRequest = async (companyId, requestId, payload, actorId) => {
  const request = await getRequest(companyId, requestId);

  if (request.status === "cancelled") return request;
  if (request.status === "rejected") {
    throw new ApiError("A rejected request has nothing to cancel", 409);
  }
  if (request.consumedByRunId) {
    throw new ApiError(
      "This leave has already been paid in a payroll run and cannot be cancelled. Record an adjustment instead.",
      409
    );
  }

  const type = await getType(companyId, request.leaveTypeId);
  const year = request.fromDate.getUTCFullYear();
  const days = decimal(request.dayCount);
  const wasApproved = request.status === "approved";

  const updated = await withTransaction(async (session) => {
    const options = session ? { session } : {};

    if (type.accrual !== "noBalance") {
      const balance = await ensureBalance(
        companyId,
        { userId: request.userId, leaveTypeId: request.leaveTypeId, year },
        session
      );

      const field = wasApproved ? "takenDays" : "pendingDays";
      const current = decimal(balance[field]);
      const released = current.compare(days) >= 0 ? current.minus(days) : decimal("0");

      await LeaveBalance.updateOne(
        { companyId, _id: balance._id },
        { $set: { [field]: released.toDecimal128(), updatedBy: actorId ? String(actorId) : null } },
        options
      );
    }

    return LeaveRequest.findOneAndUpdate(
      { companyId, _id: request._id, status: request.status },
      {
        $set: {
          status: "cancelled",
          decisionNote: _trimmed(payload && payload.reason),
          decidedBy: actorId ? String(actorId) : null,
          decidedAt: new Date(),
          updatedBy: actorId ? String(actorId) : null,
        },
      },
      { new: true, ...options }
    );
  });

  if (!updated) {
    throw new ApiError(
      "This request changed while it was being cancelled. Read it again and retry.",
      409
    );
  }

  await audit.record({
    companyId,
    actorId,
    action: "leaveRequest.cancelled",
    targetType: "leaveRequest",
    targetId: request._id,
    before: { status: request.status },
    after: { status: "cancelled", releasedDays: days.toString() },
  });

  return updated;
};

/**
 * The approved leave covering a period, for the payroll engine.
 *
 * Returns the requests themselves rather than a total, because payroll needs
 * to know which days were paid, which were partially paid and which were
 * unpaid — a single "days of leave" figure cannot answer that.
 */
const approvedLeaveBetween = ({ companyId, userId, from, to }) =>
  LeaveRequest.find({
    companyId,
    userId,
    status: "approved",
    fromDate: { $lte: workCalendar.utcDay(to) },
    toDate: { $gte: workCalendar.utcDay(from) },
  }).sort({ fromDate: 1 });

module.exports = {
  listTypes,
  getType,
  createType,
  updateType,
  deleteType,
  ensureBalance,
  balancesFor,
  adjustBalance,
  listRequests,
  getRequest,
  previewDays,
  createRequest,
  decideRequest,
  cancelRequest,
  approvedLeaveBetween,
};
