const ScheduledTask = require("./scheduledTaskModel");
const ApiError = require("../../utils/apiError");
const { TaskScheduler } = require("../../core/scheduler/taskScheduler");
const {
  ScheduleError,
  parseDateTime,
  normaliseRepeat,
  resolveTimeZone,
  nextOccurrence,
} = require("../../core/scheduler/recurrence");
const store = require("./scheduledTaskStore");
const runner = require("./scheduledTaskRunner");
const { actionFor } = require("./actions");
const { STATUS, LIMITS, schedulerGroup } = require("./scheduledTaskConstants");

/**
 * Making, reading and changing scheduled tasks, and the one timer behind them.
 *
 * Everything that saves a run time goes through `_saved`, which tells the
 * timer. That call is the only link between the two.
 */

const scheduler = new TaskScheduler({
  store: { claimNext: store.claimNext, nextWakeAt: store.nextWakeAt, recover: runner.recover },
  run: runner.runTask,
});

/** Statuses a task can still run from. */
const ACTIVE = Object.freeze([STATUS.SCHEDULED, STATUS.RUNNING, STATUS.PAUSED]);

const isDisabled = () => process.env.SCHEDULER_DISABLED === "true";

const start = () => {
  if (isDisabled()) {
    console.log("[scheduler] disabled by SCHEDULER_DISABLED; scheduled tasks will not run on this server");
    return Promise.resolve();
  }
  return scheduler.start().then(() => {
    console.log(`[scheduler] started for group "${schedulerGroup()}"`);
  });
};

const stop = () => scheduler.stop();

const _saved = (task) => {
  if (task.status === STATUS.SCHEDULED && task.nextRunAt) scheduler.notify(task.nextRunAt);
  return task;
};

const _asApiError = (work) => {
  try {
    return work();
  } catch (error) {
    if (error instanceof ScheduleError) throw new ApiError(error.message, 400);
    throw error;
  }
};

/**
 * Turns "in five minutes" or "2026-12-25T09:00" into a moment.
 *
 * `delaySeconds` wins when both are there: it is counted here, so it does not
 * depend on anybody's clock.
 */
const readTiming = ({ runAt, delaySeconds, repeat, timeZone }, now = new Date()) =>
  _asApiError(() => {
    const zone = resolveTimeZone(timeZone, now);
    let at;
    if (delaySeconds !== undefined && delaySeconds !== null) {
      const seconds = Number(delaySeconds);
      if (!Number.isFinite(seconds) || seconds < 1) throw new ScheduleError("delaySeconds must be at least 1.");
      at = new Date(now.getTime() + seconds * 1000);
    } else if (runAt) {
      at = parseDateTime(runAt, zone);
      // A minute's grace: "at 17:00", sent at 17:00:20, means now.
      if (at.getTime() < now.getTime() - 60 * 1000) throw new ScheduleError("That time has already passed.");
    } else {
      throw new ScheduleError("Say when: runAt, or delaySeconds.");
    }
    if (at.getTime() > now.getTime() + LIMITS.MAX_AHEAD_MS) throw new ScheduleError("That is too far ahead.");

    const rule = normaliseRepeat(repeat, zone);
    // "Every Sunday", made on a Wednesday, starts on Sunday.
    const first = rule?.weekdays.length
      ? nextOccurrence({ repeat: rule, anchor: at, after: new Date(at.getTime() - 1), timeZone: zone })
      : at;
    if (!first || (rule?.until && rule.until < first)) throw new ScheduleError("It would end before it first ran.");
    return { firstRunAt: first, timeZone: zone, repeat: rule };
  });

const _intIn = (value, { min, max, fallback, name }) => {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new ApiError(`${name} must be a whole number from ${min} to ${max}.`, 400);
  }
  return number;
};

/** Saves a task whose action has already been checked by its `prepare`. */
const save = async ({ identity, companyId = null, source = "api", title, type, prepared, timing, graceMinutes, maxAttempts }) => {
  // Better refused than accepted by a server that will never run it.
  if (isDisabled()) throw new ApiError("Scheduled tasks are switched off on this server.", 503);
  if (Buffer.byteLength(JSON.stringify(prepared.payload)) > LIMITS.PAYLOAD_BYTES) {
    throw new ApiError("That is too much data for a scheduled task.", 400);
  }
  const waiting = await ScheduledTask.countDocuments({
    userId: identity.userId,
    status: { $in: ACTIVE },
  });
  if (waiting >= LIMITS.ACTIVE_PER_USER) {
    throw new ApiError(`You already have ${waiting} scheduled tasks, which is the most allowed. Cancel some first.`, 409);
  }

  const task = await ScheduledTask.create({
    userId: identity.userId,
    companyId,
    source,
    title: String(title || prepared.title).trim().slice(0, 300),
    action: { type, name: prepared.name, operation: prepared.operation, payload: prepared.payload },
    firstRunAt: timing.firstRunAt,
    nextRunAt: timing.firstRunAt,
    timeZone: timing.timeZone,
    repeat: timing.repeat,
    graceMinutes: _intIn(graceMinutes, { min: 1, max: LIMITS.MAX_GRACE_MINUTES, fallback: LIMITS.DEFAULT_GRACE_MINUTES, name: "graceMinutes" }),
    maxAttempts: _intIn(maxAttempts, { min: 1, max: LIMITS.MAX_ATTEMPTS, fallback: LIMITS.DEFAULT_ATTEMPTS, name: "maxAttempts" }),
    group: schedulerGroup(),
  });
  return _saved(task);
};

/** Checks everything about a request, then saves it. */
const create = async ({ identity, input }) => {
  const { action = {} } = input;
  const timing = readTiming(input);
  const prepared = await actionFor(action.type).prepare(action, identity);
  return save({
    identity,
    title: input.title,
    companyId: input.companyId || null,
    type: action.type,
    prepared,
    timing,
    graceMinutes: input.graceMinutes,
    maxAttempts: input.maxAttempts,
  });
};

/** What is still to come, soonest first; anything else, latest change first. */
const list = async ({ userId, status, page = 1, limit = 20 }) => {
  const upcoming = Boolean(status) && [].concat(status).every((one) => ACTIVE.includes(one));
  const filter = { userId, ...(status ? { status: { $in: [].concat(status) } } : {}) };
  const [tasks, total] = await Promise.all([
    ScheduledTask.find(filter)
      .sort(upcoming ? { nextRunAt: 1 } : { updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select("-history -lockId -lockedUntil -group"),
    ScheduledTask.countDocuments(filter),
  ]);
  return { tasks, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

const _own = { notFound: () => new ApiError("There is no such scheduled task", 404) };

const get = async ({ userId, id }) => {
  const task = await ScheduledTask.findOne({ _id: id, userId }).select("-lockId -lockedUntil -group");
  if (!task) throw _own.notFound();
  return task;
};

/**
 * Changes a task only while it is in one of `from`, in one step, so a change
 * can never land on a run that has just started.
 */
const _change = async ({ userId, id, from, update, refusal }) => {
  const task = await ScheduledTask.findOneAndUpdate(
    { _id: id, userId, status: { $in: from } },
    update,
    { returnDocument: "after" },
  ).select("-lockId -lockedUntil -group");
  if (task) return _saved(task);
  const current = await get({ userId, id });
  throw new ApiError(`${refusal} It is ${current.status}.`, 409);
};

/** A new title, a new time, or both. */
const update = async ({ userId, id, input }) => {
  const current = await get({ userId, id });
  const set = {};
  if (input.title) set.title = String(input.title).trim().slice(0, 300);

  const retimed = ["runAt", "delaySeconds", "repeat", "timeZone"].some((key) => input[key] !== undefined);
  if (retimed) {
    const timing = readTiming({
      runAt: input.runAt ?? (input.delaySeconds === undefined ? current.nextRunAt : undefined),
      delaySeconds: input.delaySeconds,
      repeat: input.repeat === undefined ? current.repeat?.toObject?.() ?? current.repeat : input.repeat,
      timeZone: input.timeZone ?? current.timeZone,
    });
    Object.assign(set, { ...timing, nextRunAt: timing.firstRunAt, attempt: 0, runCount: 0 });
  }
  if (Object.keys(set).length === 0) throw new ApiError("There is nothing to change.", 400);

  return _change({
    userId, id, from: [STATUS.SCHEDULED, STATUS.PAUSED], update: { $set: set }, refusal: "This task can no longer be changed.",
  });
};

/** Kept, not deleted: what was going to happen is part of the record. */
const cancel = async ({ userId, id }) => {
  const running = await ScheduledTask.findOneAndUpdate(
    { _id: id, userId, status: STATUS.RUNNING },
    { $set: { stopRequested: true } },
    { returnDocument: "after" },
  ).select("-lockId -lockedUntil -group");
  // Already under way, so this run cannot be called back. There are no more.
  if (running) return running;
  return _change({
    userId, id,
    from: [STATUS.SCHEDULED, STATUS.PAUSED],
    update: { $set: { status: STATUS.CANCELLED, nextRunAt: null } },
    refusal: "This task cannot be cancelled.",
  });
};

const pause = ({ userId, id }) =>
  _change({ userId, id, from: [STATUS.SCHEDULED], update: { $set: { status: STATUS.PAUSED } }, refusal: "Only a waiting task can be paused." });

const resume = async ({ userId, id }) => {
  const task = await get({ userId, id });
  const now = new Date();
  let { nextRunAt } = task;
  if (nextRunAt && nextRunAt < now) {
    nextRunAt = nextOccurrence({ repeat: task.repeat, anchor: task.firstRunAt, after: now, timeZone: task.timeZone });
    if (!nextRunAt) throw new ApiError("Its time passed while it was paused. Give it a new time.", 409);
  }
  return _change({
    userId, id, from: [STATUS.PAUSED],
    update: { $set: { status: STATUS.SCHEDULED, nextRunAt, failuresInARow: 0 } },
    refusal: "Only a paused task can be resumed.",
  });
};

/** Brings the next run forward to now. A repeating one keeps its times. */
const runNow = ({ userId, id }) =>
  _change({
    userId, id,
    from: [STATUS.SCHEDULED, STATUS.FAILED, STATUS.MISSED],
    update: { $set: { status: STATUS.SCHEDULED, nextRunAt: new Date(), attempt: 0 } },
    refusal: "This task cannot be run now.",
  });

module.exports = {
  scheduler, isDisabled, start, stop, readTiming, save, create, list, get, update, cancel, pause, resume, runNow,
};
