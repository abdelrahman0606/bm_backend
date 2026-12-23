const mongoose = require("mongoose");

const OvertimeRule = require("../models/overtimeRuleModel");
const OvertimeRecord = require("../models/overtimeRecordModel");
const employeeService = require("./employeeFinanceService");
const orgService = require("./orgService");
const workCalendar = require("./workCalendarService");
const audit = require("./accountingAuditService");
const ApiError = require("../../../utils/apiError");
const { decimal, ROUND_DOWN } = require("../money");
const { OVERTIME_KINDS } = require("../accountingConstants");

/**
 * Overtime rules, and the records payroll pays from.
 *
 * The brief requires overtime to come from **approved records**, and Phase 0
 * found that is also the only thing possible here: the attendance document is
 * a single check-in timestamp with no check-out, so hours worked cannot be
 * derived from it, let alone hours beyond a shift.
 *
 * Two decisions:
 *
 *  1. **The payable hours are the server's.** A claim is hours somebody says
 *     they worked; `payableHours` is what the rule makes of that claim after
 *     its minimum, its rounding and its daily cap. A client cannot send
 *     payable hours, because that is the figure money is calculated from.
 *  2. **The multiplier freezes at approval.** A company that raises its
 *     holiday multiplier in June has not changed what May's approved overtime
 *     was worth.
 */

const _trimmed = (value) =>
  String(value === undefined || value === null ? "" : value).trim();

const _objectId = (value) => {
  const raw = _trimmed(value);
  return mongoose.Types.ObjectId.isValid(raw) ? raw : null;
};

// ── Rules ───────────────────────────────────────────────────────────────────

const listRules = ({ companyId, includeInactive = false }) => {
  const filter = { companyId };
  if (!includeInactive) filter.isActive = true;
  return OvertimeRule.find(filter).sort({ kind: 1 });
};

const getRule = async (companyId, kind) => {
  const rule = await OvertimeRule.findOne({ companyId, kind, isActive: true });
  if (!rule) {
    throw new ApiError(
      `No overtime rule is configured for ${kind} overtime. Configure one before approving a claim, so the multiplier is the company's rather than this code's.`,
      409
    );
  }
  return rule;
};

const saveRule = async (companyId, payload, actorId) => {
  const kind = _trimmed(payload.kind);
  if (!OVERTIME_KINDS.includes(kind)) {
    throw new ApiError(
      `Overtime is weekday, weekend, holiday or night (got ${kind || "nothing"})`,
      400
    );
  }

  const multiplier = decimal(String(payload.multiplier === undefined ? "" : payload.multiplier));
  if (!multiplier.isPositive()) {
    throw new ApiError("An overtime multiplier has to be greater than zero", 400);
  }

  const minimumMinutes = Math.max(0, Number(payload.minimumMinutes) || 0);
  const roundingMinutes = Math.max(0, Number(payload.roundingMinutes) || 0);
  const maxHoursPerDay = decimal(String(payload.maxHoursPerDay === undefined ? "0" : payload.maxHoursPerDay || "0"));
  if (maxHoursPerDay.isNegative()) {
    throw new ApiError("A daily overtime cap cannot be negative", 400);
  }

  const existing = await OvertimeRule.findOne({ companyId, kind });

  if (existing) {
    const before = {
      multiplier: String(existing.multiplier),
      minimumMinutes: existing.minimumMinutes,
      roundingMinutes: existing.roundingMinutes,
      isActive: existing.isActive,
    };

    existing.multiplier = multiplier.toDecimal128();
    existing.minimumMinutes = minimumMinutes;
    existing.roundingMinutes = roundingMinutes;
    existing.maxHoursPerDay = maxHoursPerDay.toDecimal128();
    if (payload.requiresApproval !== undefined) {
      existing.requiresApproval = Boolean(payload.requiresApproval);
    }
    if (payload.isActive !== undefined) existing.isActive = Boolean(payload.isActive);
    existing.updatedBy = actorId ? String(actorId) : null;
    await existing.save();

    await audit.record({
      companyId,
      actorId,
      action: existing.isActive ? "overtimeRule.updated" : "overtimeRule.deactivated",
      targetType: "overtimeRule",
      targetId: existing._id,
      before,
      after: {
        multiplier: String(existing.multiplier),
        minimumMinutes,
        roundingMinutes,
        isActive: existing.isActive,
      },
    });

    return existing;
  }

  const rule = await OvertimeRule.create({
    companyId,
    kind,
    multiplier: multiplier.toDecimal128(),
    minimumMinutes,
    roundingMinutes,
    maxHoursPerDay: maxHoursPerDay.toDecimal128(),
    requiresApproval:
      payload.requiresApproval === undefined ? true : Boolean(payload.requiresApproval),
    isActive: payload.isActive === undefined ? true : Boolean(payload.isActive),
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: "overtimeRule.created",
    targetType: "overtimeRule",
    targetId: rule._id,
    after: { kind, multiplier: multiplier.toString(), minimumMinutes, roundingMinutes },
  });

  return rule;
};

/**
 * What a rule makes of a claim.
 *
 * Pure arithmetic, exported so the test suite can exercise it without a
 * database: a claim under the minimum pays nothing, a claim is rounded **up**
 * to the rule's unit (rounding a worked half hour down to zero would be the
 * company helping itself to the time), and the daily cap is applied last.
 */
const payableHoursFor = (claimedHours, rule) => {
  const claimed = decimal(String(claimedHours));
  if (!claimed.isPositive()) return decimal("0").toString();

  const minutes = claimed.times(decimal("60"));

  const minimum = decimal(String(rule.minimumMinutes || 0));
  if (minimum.isPositive() && minutes.compare(minimum) < 0) {
    return decimal("0").toString();
  }

  let payableMinutes = minutes;
  const unit = Number(rule.roundingMinutes || 0);
  if (unit > 0) {
    const units = minutes.dividedBy(decimal(String(unit)), 0, ROUND_DOWN);
    const exact = units.times(decimal(String(unit)));
    payableMinutes = exact.compare(minutes) < 0
      ? units.plus(decimal("1")).times(decimal(String(unit)))
      : exact;
  }

  let hours = payableMinutes.dividedBy(decimal("60"), 4);

  const cap = decimal(String(rule.maxHoursPerDay || 0));
  if (cap.isPositive() && hours.compare(cap) > 0) {
    hours = cap;
  }

  return hours.toString();
};

// ── Records ─────────────────────────────────────────────────────────────────

const listRecords = async ({
  companyId,
  userId = null,
  status = null,
  from = null,
  to = null,
  limit = 50,
  skip = 0,
}) => {
  const filter = { companyId };

  const user = _objectId(userId);
  if (user) filter.userId = user;
  const wanted = _trimmed(status);
  if (wanted) filter.status = wanted;

  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = workCalendar.utcDay(from);
    if (to) filter.date.$lte = workCalendar.utcDay(to);
  }

  const [items, total] = await Promise.all([
    OvertimeRecord.find(filter).sort({ date: -1 }).skip(skip).limit(limit),
    OvertimeRecord.countDocuments(filter),
  ]);

  return { items, total };
};

const getRecord = async (companyId, recordId) => {
  const record = await OvertimeRecord.findOne({ companyId, _id: recordId });
  if (!record) throw new ApiError("Overtime record not found", 404);
  return record;
};

/**
 * The kind of overtime a date is, for this employee.
 *
 * Offered so a client does not have to guess: the same Friday is weekend
 * overtime for one employee and weekday overtime for another, because the
 * working week is per employee.
 */
const kindForDate = async (companyId, profile, date) => {
  const day = workCalendar.utcDay(date);
  const calendar = await orgService.calendarFor(
    companyId,
    day.getUTCFullYear(),
    profile.branchId
  );
  const info = workCalendar.classifyDay(day, {
    workDays: (profile.workingSchedule && profile.workingSchedule.workDays) || [],
    holidays: calendar ? calendar.days : [],
  });

  if (info.kind === "holiday") return "holiday";
  if (info.kind === "weekend") return "weekend";
  return "weekday";
};

const createRecord = async (companyId, payload, actorId) => {
  const profile = _objectId(payload.profileId)
    ? await employeeService.getById(companyId, payload.profileId)
    : await employeeService.findByUser(companyId, payload.userId);
  if (!profile) throw new ApiError("Employee financial profile not found", 404);

  const date = workCalendar.utcDay(payload.date);
  if (profile.hireDate && date < profile.hireDate) {
    throw new ApiError("That date is before this employee was hired", 400);
  }

  const claimed = decimal(String(payload.claimedHours === undefined ? "" : payload.claimedHours));
  if (!claimed.isPositive()) {
    throw new ApiError("The hours claimed have to be greater than zero", 400);
  }
  if (claimed.compare(decimal("24")) > 0) {
    throw new ApiError("A day has 24 hours", 400);
  }

  const kind = _trimmed(payload.kind) || (await kindForDate(companyId, profile, date));
  if (!OVERTIME_KINDS.includes(kind)) {
    throw new ApiError(`${kind} is not a kind of overtime`, 400);
  }

  const rule = await getRule(companyId, kind);

  const record = await OvertimeRecord.create({
    companyId,
    userId: profile.userId,
    profileId: profile._id,
    date,
    kind,
    claimedHours: claimed.toDecimal128(),
    // Nothing is payable until it is approved, so this stays zero for now.
    payableHours: decimal("0").toDecimal128(),
    multiplier: rule.multiplier,
    reason: _trimmed(payload.reason),
    status: rule.requiresApproval ? "pending" : "approved",
    submittedBy: actorId ? String(actorId) : null,
    createdBy: actorId ? String(actorId) : null,
  });

  if (!rule.requiresApproval) {
    record.payableHours = decimal(payableHoursFor(claimed, rule)).toDecimal128();
    record.decidedBy = actorId ? String(actorId) : null;
    record.decidedAt = new Date();
    await record.save();
  }

  await audit.record({
    companyId,
    actorId,
    action: "overtimeRecord.created",
    targetType: "overtimeRecord",
    targetId: record._id,
    after: {
      userId: String(profile.userId),
      date: date.toISOString(),
      kind,
      claimedHours: claimed.toString(),
      status: record.status,
    },
  });

  return record;
};

const updateRecord = async (companyId, recordId, payload, actorId) => {
  const record = await getRecord(companyId, recordId);

  if (record.status !== "draft" && record.status !== "pending") {
    throw new ApiError(
      `This claim is already ${record.status} and cannot be changed. Submit a new claim instead.`,
      409
    );
  }

  const before = {
    claimedHours: String(record.claimedHours),
    kind: record.kind,
    date: record.date,
  };

  if (payload.claimedHours !== undefined) {
    const claimed = decimal(String(payload.claimedHours));
    if (!claimed.isPositive() || claimed.compare(decimal("24")) > 0) {
      throw new ApiError("The hours claimed have to be between zero and 24", 400);
    }
    record.claimedHours = claimed.toDecimal128();
  }

  if (payload.kind !== undefined) {
    const kind = _trimmed(payload.kind);
    if (!OVERTIME_KINDS.includes(kind)) {
      throw new ApiError(`${kind} is not a kind of overtime`, 400);
    }
    const rule = await getRule(companyId, kind);
    record.kind = kind;
    record.multiplier = rule.multiplier;
  }

  if (payload.date !== undefined) {
    record.date = workCalendar.utcDay(payload.date);
  }

  if (payload.reason !== undefined) record.reason = _trimmed(payload.reason);

  record.updatedBy = actorId ? String(actorId) : null;
  await record.save();

  await audit.record({
    companyId,
    actorId,
    action: "overtimeRecord.updated",
    targetType: "overtimeRecord",
    targetId: record._id,
    before,
    after: {
      claimedHours: String(record.claimedHours),
      kind: record.kind,
      date: record.date,
    },
  });

  return record;
};

/**
 * Approves or rejects a claim.
 *
 * Approval is where the rule is applied and the multiplier frozen, so the
 * record carries everything payroll needs and nothing payroll has to look up
 * again later.
 */
const decideRecord = async (companyId, recordId, payload, actorId) => {
  const record = await getRecord(companyId, recordId);

  if (record.status !== "draft" && record.status !== "pending") {
    throw new ApiError(
      `This claim is already ${record.status} and cannot be decided again`,
      409
    );
  }

  const approve = Boolean(payload.approve);
  const note = _trimmed(payload.note);
  if (!approve && !note) {
    throw new ApiError("A rejected claim needs a reason", 400);
  }

  const rule = await getRule(companyId, record.kind);
  const payable = approve
    ? decimal(payableHoursFor(record.claimedHours, rule))
    : decimal("0");

  if (approve && payable.isZero()) {
    throw new ApiError(
      `This claim is below the ${rule.minimumMinutes}-minute minimum for ${record.kind} overtime, so approving it would pay nothing. Reject it, or lower the minimum.`,
      409
    );
  }

  const updated = await OvertimeRecord.findOneAndUpdate(
    { companyId, _id: record._id, status: record.status },
    {
      $set: {
        status: approve ? "approved" : "rejected",
        payableHours: payable.toDecimal128(),
        multiplier: rule.multiplier,
        decidedBy: actorId ? String(actorId) : null,
        decidedAt: new Date(),
        decisionNote: note,
        updatedBy: actorId ? String(actorId) : null,
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new ApiError(
      "This claim changed while it was being decided. Read it again and retry.",
      409
    );
  }

  await audit.record({
    companyId,
    actorId,
    action: approve ? "overtimeRecord.approved" : "overtimeRecord.rejected",
    targetType: "overtimeRecord",
    targetId: record._id,
    before: { status: record.status },
    after: {
      status: updated.status,
      claimedHours: String(updated.claimedHours),
      payableHours: String(updated.payableHours),
      multiplier: String(updated.multiplier),
      note,
    },
  });

  return updated;
};

const cancelRecord = async (companyId, recordId, payload, actorId) => {
  const record = await getRecord(companyId, recordId);

  if (record.consumedByRunId) {
    throw new ApiError(
      "This overtime has already been paid in a payroll run and cannot be cancelled. Record an adjustment instead.",
      409
    );
  }
  if (record.status === "cancelled") return record;

  const before = { status: record.status };
  record.status = "cancelled";
  record.payableHours = decimal("0").toDecimal128();
  record.decisionNote = _trimmed(payload && payload.reason);
  record.decidedBy = actorId ? String(actorId) : null;
  record.decidedAt = new Date();
  record.updatedBy = actorId ? String(actorId) : null;
  await record.save();

  await audit.record({
    companyId,
    actorId,
    action: "overtimeRecord.cancelled",
    targetType: "overtimeRecord",
    targetId: record._id,
    before,
    after: { status: "cancelled" },
  });

  return record;
};

/**
 * The approved overtime in a period, for the payroll engine.
 *
 * Grouped by kind, because each kind has its own multiplier and a single
 * "hours of overtime" total cannot be priced.
 */
const approvedOvertimeBetween = async ({ companyId, userId, from, to }) => {
  const records = await OvertimeRecord.find({
    companyId,
    userId,
    status: "approved",
    date: { $gte: workCalendar.utcDay(from), $lte: workCalendar.utcDay(to) },
  }).sort({ date: 1 });

  const byKind = new Map();
  for (const record of records) {
    const key = record.kind;
    const current = byKind.get(key) || {
      kind: key,
      hours: decimal("0"),
      multiplier: decimal(record.multiplier),
      recordIds: [],
    };
    current.hours = current.hours.plus(decimal(record.payableHours));
    current.recordIds.push(String(record._id));
    byKind.set(key, current);
  }

  return {
    records,
    byKind: [...byKind.values()].map((entry) => ({
      kind: entry.kind,
      hours: entry.hours.toString(),
      multiplier: entry.multiplier.toString(),
      recordIds: entry.recordIds,
    })),
  };
};

module.exports = {
  listRules,
  getRule,
  saveRule,
  payableHoursFor,
  listRecords,
  getRecord,
  kindForDate,
  createRecord,
  updateRecord,
  decideRecord,
  cancelRecord,
  approvedOvertimeBetween,
};
