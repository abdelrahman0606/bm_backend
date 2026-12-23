const FiscalYear = require("../models/fiscalYearModel");
const FinancialPeriod = require("../models/financialPeriodModel");
const JournalEntry = require("../models/journalEntryModel");
const settingsService = require("./settingsService");
const audit = require("./accountingAuditService");
const ApiError = require("../../../utils/apiError");

/**
 * Fiscal years, the period grid, and the gate every posting passes through.
 *
 * Periods are **generated**, never typed. A grid entered by hand acquires a
 * gap (a date that belongs to no period, so nothing dated then can post at
 * all) or an overlap (a date in two periods, so which one closes decides
 * whether it can post). Both are unrecoverable from a date-to-period lookup,
 * so the only way to create periods here is from a fiscal year's own dates.
 *
 * All date arithmetic is UTC. A period boundary that moves with the server's
 * timezone would put the same transaction in different months on different
 * machines.
 */

const _utc = (year, month, day) => new Date(Date.UTC(year, month, day));

/** Midnight UTC on the day of `value`. */
const startOfDay = (value) => {
  const at = new Date(value);
  return _utc(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
};

/** 23:59:59.999 UTC on the day of `value`. */
const endOfDay = (value) => {
  const at = startOfDay(value);
  return new Date(at.getTime() + 24 * 60 * 60 * 1000 - 1);
};

const _pad2 = (value) => String(value).padStart(2, "0");

// ── Fiscal years ────────────────────────────────────────────────────────────

/**
 * Creates a fiscal year opening in `startYear`, using the company's
 * configured start month and day.
 *
 * The end is the day before the next year's start, so consecutive years abut
 * exactly: no gap, no overlap, whatever the start date is.
 */
const createFiscalYear = async (companyId, { startYear, code }, actorId) => {
  const settings = await settingsService.require(companyId);

  const year = Number(startYear);
  if (!Number.isInteger(year) || year < 1970 || year > 2200) {
    throw new ApiError("A fiscal year needs a four-digit start year", 400);
  }

  const startDate = _utc(
    year,
    settings.fiscalYearStartMonth - 1,
    settings.fiscalYearStartDay
  );
  const nextStart = _utc(
    year + 1,
    settings.fiscalYearStartMonth - 1,
    settings.fiscalYearStartDay
  );
  const endDate = new Date(nextStart.getTime() - 1);

  // A year that starts in January is named for that year; one that straddles
  // the calendar says so, because "FY2026" is ambiguous for an April start.
  const derivedCode =
    settings.fiscalYearStartMonth === 1 && settings.fiscalYearStartDay === 1
      ? `FY${year}`
      : `FY${year}/${String(year + 1).slice(-2)}`;

  const existing = await FiscalYear.findOne({
    companyId,
    $or: [
      { code: code || derivedCode },
      { startDate: { $lte: endDate }, endDate: { $gte: startDate } },
    ],
  });
  if (existing) {
    throw new ApiError(
      `A fiscal year covering that range already exists (${existing.code})`,
      409
    );
  }

  const fiscalYear = await FiscalYear.create({
    companyId,
    code: code || derivedCode,
    startDate,
    endDate,
    status: "open",
    createdBy: actorId ? String(actorId) : null,
  });

  await audit.record({
    companyId,
    actorId,
    action: "fiscalYear.created",
    targetType: "fiscalYear",
    targetId: fiscalYear._id,
    after: {
      code: fiscalYear.code,
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
    },
  });

  return fiscalYear;
};

const listFiscalYears = (companyId) =>
  FiscalYear.find({ companyId }).sort({ startDate: -1 });

// ── The period grid ─────────────────────────────────────────────────────────

/**
 * Generates the periods for a fiscal year, from the company's configured
 * period length.
 *
 * Idempotent: a period whose code already exists is left alone, so running
 * this twice cannot duplicate a month or reopen a closed one. Always
 * generates the annual period as well, which is what year-end reporting and
 * closing entries are bounded by.
 */
const generatePeriods = async (companyId, fiscalYearId, actorId) => {
  const settings = await settingsService.require(companyId);
  const fiscalYear = await FiscalYear.findOne({ companyId, _id: fiscalYearId });
  if (!fiscalYear) throw new ApiError("Fiscal year not found", 404);

  const months = settings.periodLength === "quarterly" ? 3 : 1;
  const kind = settings.periodLength === "quarterly" ? "quarter" : "month";

  const planned = [];
  let cursor = new Date(fiscalYear.startDate);
  let index = 1;

  while (cursor.getTime() <= new Date(fiscalYear.endDate).getTime()) {
    const next = _utc(
      cursor.getUTCFullYear(),
      cursor.getUTCMonth() + months,
      cursor.getUTCDate()
    );
    const periodEnd = new Date(
      Math.min(next.getTime() - 1, new Date(fiscalYear.endDate).getTime())
    );

    const code =
      kind === "month"
        ? `${cursor.getUTCFullYear()}-${_pad2(cursor.getUTCMonth() + 1)}`
        : `${fiscalYear.code}-Q${index}`;

    planned.push({
      companyId,
      fiscalYearId: fiscalYear._id,
      code,
      name:
        kind === "month"
          ? cursor.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })
          : `Quarter ${index} ${fiscalYear.code}`,
      kind,
      startDate: cursor,
      endDate: periodEnd,
      status: "open",
    });

    cursor = next;
    index += 1;
  }

  // The annual period, which the monthly ones nest inside. It has its own
  // `kind`, so a date-to-period lookup for posting (which asks for the
  // smallest kind) never confuses the two.
  planned.push({
    companyId,
    fiscalYearId: fiscalYear._id,
    code: fiscalYear.code,
    name: `Full year ${fiscalYear.code}`,
    kind: "year",
    startDate: fiscalYear.startDate,
    endDate: fiscalYear.endDate,
    status: "open",
  });

  const existing = await FinancialPeriod.find({
    companyId,
    code: { $in: planned.map((period) => period.code) },
  }).select("code");
  const already = new Set(existing.map((period) => period.code));

  const toCreate = planned.filter((period) => !already.has(period.code));
  if (toCreate.length > 0) {
    await FinancialPeriod.insertMany(toCreate);
  }

  await audit.record({
    companyId,
    actorId,
    action: "period.generated",
    targetType: "fiscalYear",
    targetId: fiscalYear._id,
    after: { created: toCreate.length, skipped: already.size },
  });

  return FinancialPeriod.find({ companyId, fiscalYearId: fiscalYear._id }).sort({
    kind: 1,
    startDate: 1,
  });
};

const listPeriods = ({ companyId, fiscalYearId, kind, status }) => {
  const filter = { companyId };
  if (fiscalYearId) filter.fiscalYearId = fiscalYearId;
  if (kind) filter.kind = kind;
  if (status) filter.status = status;
  return FinancialPeriod.find(filter).sort({ startDate: 1, kind: 1 });
};

/**
 * The posting period a date falls in: the smallest kind the company uses.
 *
 * Throws rather than returning null, because every caller is on the way to
 * posting something and "no period" is a configuration problem the operator
 * has to fix, not a condition a posting routine can work around.
 */
const periodForDate = async (companyId, date) => {
  const settings = await settingsService.require(companyId);
  const kind = settings.periodLength === "quarterly" ? "quarter" : "month";
  const at = startOfDay(date);

  const period = await FinancialPeriod.findOne({
    companyId,
    kind,
    startDate: { $lte: at },
    endDate: { $gte: at },
  });

  if (!period) {
    throw new ApiError(
      `No open accounting period covers ${at.toISOString().slice(0, 10)}. Create the fiscal year and generate its periods first.`,
      409
    );
  }

  return period;
};

/** The fiscal year a date falls in. */
const fiscalYearForDate = async (companyId, date) => {
  const at = startOfDay(date);
  const fiscalYear = await FiscalYear.findOne({
    companyId,
    startDate: { $lte: at },
    endDate: { $gte: at },
  });
  if (!fiscalYear) {
    throw new ApiError(
      `No fiscal year covers ${at.toISOString().slice(0, 10)}`,
      409
    );
  }
  return fiscalYear;
};

/**
 * The gate. Resolves the period and the fiscal year for a date and refuses
 * the write if either is closed, or if the date is on or before the lock date.
 *
 * Everything that posts, edits a draft, or reverses goes through this — which
 * is why it returns what it resolved, so the caller does not look it up twice.
 */
const assertPostable = async (companyId, date, { settings } = {}) => {
  const config = settings || (await settingsService.require(companyId));
  settingsService.assertNotLocked(config, date);

  const period = await periodForDate(companyId, date);
  if (!period.isOpen()) {
    throw new ApiError(
      `Period ${period.code} is closed; nothing dated inside it can be posted or changed.`,
      409
    );
  }

  const fiscalYear = await fiscalYearForDate(companyId, date);
  if (fiscalYear.status === "closed") {
    throw new ApiError(
      `Fiscal year ${fiscalYear.code} is closed; nothing dated inside it can be posted or changed.`,
      409
    );
  }

  return { settings: config, period, fiscalYear };
};

/**
 * Closes a period.
 *
 * Two refusals that are not negotiable:
 *
 *  - a period with **draft entries** inside it cannot close. A draft left in
 *    a closed period can never be posted and can never be deleted by its
 *    author, so it becomes a permanent piece of unexplained work in progress.
 *  - periods close **in order**. Closing March while February is open means
 *    February can still move after March's figures were reported, which is
 *    exactly what closing is supposed to prevent.
 */
const closePeriod = async (companyId, periodId, { note = "" } = {}, actorId) => {
  const period = await FinancialPeriod.findOne({ companyId, _id: periodId });
  if (!period) throw new ApiError("Period not found", 404);
  if (period.status === "closed") {
    throw new ApiError(`Period ${period.code} is already closed`, 409);
  }

  const drafts = await JournalEntry.countDocuments({
    companyId,
    status: "draft",
    date: { $gte: period.startDate, $lte: period.endDate },
  });
  if (drafts > 0) {
    throw new ApiError(
      `Period ${period.code} still has ${drafts} draft ${drafts === 1 ? "entry" : "entries"}. Post or delete them before closing.`,
      409
    );
  }

  const earlierOpen = await FinancialPeriod.findOne({
    companyId,
    kind: period.kind,
    status: "open",
    endDate: { $lt: period.startDate },
  }).sort({ startDate: 1 });
  if (earlierOpen) {
    throw new ApiError(
      `Close ${earlierOpen.code} first; periods close in order.`,
      409
    );
  }

  period.status = "closed";
  period.closedBy = actorId ? String(actorId) : null;
  period.closedAt = new Date();
  period.closingNote = note;
  await period.save();

  await audit.record({
    companyId,
    actorId,
    action: "period.closed",
    targetType: "financialPeriod",
    targetId: period._id,
    before: { status: "open" },
    after: { status: "closed" },
    note,
  });

  return period;
};

/**
 * Reopens a period.
 *
 * Allowed, audited, and refused if a later period of the same kind is already
 * closed: reopening February under a closed March would let February move
 * after March was reported, which is the thing closing exists to stop. Close
 * forward, reopen backward — in that order or not at all.
 */
const reopenPeriod = async (companyId, periodId, { note = "" } = {}, actorId) => {
  const settings = await settingsService.require(companyId);
  const period = await FinancialPeriod.findOne({ companyId, _id: periodId });
  if (!period) throw new ApiError("Period not found", 404);
  if (period.status === "open") {
    throw new ApiError(`Period ${period.code} is already open`, 409);
  }

  settingsService.assertNotLocked(settings, period.endDate);

  const laterClosed = await FinancialPeriod.findOne({
    companyId,
    kind: period.kind,
    status: "closed",
    startDate: { $gt: period.endDate },
  }).sort({ startDate: -1 });
  if (laterClosed) {
    throw new ApiError(
      `${laterClosed.code} is closed and comes after ${period.code}. Reopen later periods first.`,
      409
    );
  }

  period.status = "open";
  period.reopenedBy = actorId ? String(actorId) : null;
  period.reopenedAt = new Date();
  period.closingNote = note;
  await period.save();

  await audit.record({
    companyId,
    actorId,
    action: "period.reopened",
    targetType: "financialPeriod",
    targetId: period._id,
    before: { status: "closed" },
    after: { status: "open" },
    note,
  });

  return period;
};

/** Closes a fiscal year, which requires every one of its periods closed. */
const closeFiscalYear = async (companyId, fiscalYearId, { note = "" } = {}, actorId) => {
  const fiscalYear = await FiscalYear.findOne({ companyId, _id: fiscalYearId });
  if (!fiscalYear) throw new ApiError("Fiscal year not found", 404);
  if (fiscalYear.status === "closed") {
    throw new ApiError(`${fiscalYear.code} is already closed`, 409);
  }

  const open = await FinancialPeriod.countDocuments({
    companyId,
    fiscalYearId: fiscalYear._id,
    kind: { $ne: "year" },
    status: "open",
  });
  if (open > 0) {
    throw new ApiError(
      `${fiscalYear.code} still has ${open} open ${open === 1 ? "period" : "periods"}`,
      409
    );
  }

  fiscalYear.status = "closed";
  fiscalYear.closedBy = actorId ? String(actorId) : null;
  fiscalYear.closedAt = new Date();
  await fiscalYear.save();

  await FinancialPeriod.updateOne(
    { companyId, fiscalYearId: fiscalYear._id, kind: "year" },
    {
      $set: {
        status: "closed",
        closedBy: actorId ? String(actorId) : null,
        closedAt: new Date(),
        closingNote: note,
      },
    }
  );

  await audit.record({
    companyId,
    actorId,
    action: "fiscalYear.closed",
    targetType: "fiscalYear",
    targetId: fiscalYear._id,
    before: { status: "open" },
    after: { status: "closed" },
    note,
  });

  return fiscalYear;
};

module.exports = {
  startOfDay,
  endOfDay,
  createFiscalYear,
  listFiscalYears,
  generatePeriods,
  listPeriods,
  periodForDate,
  fiscalYearForDate,
  assertPostable,
  closePeriod,
  reopenPeriod,
  closeFiscalYear,
};
