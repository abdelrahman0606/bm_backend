const AuditEvent = require("../models/accountingAuditModel");

/**
 * Writes the accounting audit trail.
 *
 * Awaited by its callers, not fire-and-forget: a change is never reported as
 * done while its record is still in flight.
 *
 * A failure to write is logged and swallowed rather than thrown, for the same
 * reason Device Control's audit service does it — the alternative is failing
 * an operation that has already committed, which leaves the caller believing
 * nothing happened when something did. Losing an audit row is bad; lying
 * about the state of the books is worse.
 */
const record = async ({
  companyId,
  actorId = null,
  actorKind = "user",
  action,
  targetType,
  targetId,
  before = null,
  after = null,
  note = "",
}) => {
  try {
    return await AuditEvent.create({
      companyId: String(companyId),
      actorId: actorId ? String(actorId) : null,
      actorKind,
      action,
      targetType,
      targetId: String(targetId),
      before,
      after,
      note,
      at: new Date(),
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("[accounting] audit write failed", {
      action,
      targetType,
      targetId,
      message: error.message,
    });
    return null;
  }
};

/** One company's trail, newest first. */
const list = async ({
  companyId,
  targetType,
  targetId,
  action,
  from,
  to,
  limit = 100,
  skip = 0,
}) => {
  const filter = { companyId: String(companyId) };
  if (targetType) filter.targetType = targetType;
  if (targetId) filter.targetId = String(targetId);
  if (action) filter.action = action;
  if (from || to) {
    filter.at = {};
    if (from) filter.at.$gte = new Date(from);
    if (to) filter.at.$lte = new Date(to);
  }

  const [events, total] = await Promise.all([
    AuditEvent.find(filter)
      .sort({ at: -1 })
      .skip(skip)
      .limit(Math.min(limit, 500)),
    AuditEvent.countDocuments(filter),
  ]);

  return { events, total };
};

/**
 * The fields that differ between two plain objects, as `{before, after}`
 * pairs — so an audit row carries the change rather than the document.
 */
const diff = (before = {}, after = {}, fields) => {
  const keys = fields || [
    ...new Set([...Object.keys(before || {}), ...Object.keys(after || {})]),
  ];

  const changedBefore = {};
  const changedAfter = {};

  for (const key of keys) {
    const left = before ? before[key] : undefined;
    const right = after ? after[key] : undefined;
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      changedBefore[key] = left === undefined ? null : left;
      changedAfter[key] = right === undefined ? null : right;
    }
  }

  return { before: changedBefore, after: changedAfter };
};

module.exports = { record, list, diff };
