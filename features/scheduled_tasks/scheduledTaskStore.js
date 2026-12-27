const { randomUUID } = require("node:crypto");
const ScheduledTask = require("./scheduledTaskModel");
const { STATUS, LIMITS, schedulerGroup } = require("./scheduledTaskConstants");

/** The scheduler's half of the collection: claiming a run and closing it. */

const _mine = () => ({ group: schedulerGroup() });

/**
 * Takes the most overdue task. One atomic update, so two servers on the same
 * queue can never both have it.
 */
const claimNext = (now) =>
  ScheduledTask.findOneAndUpdate(
    { ..._mine(), status: STATUS.SCHEDULED, nextRunAt: { $lte: now } },
    {
      $set: {
        status: STATUS.RUNNING,
        lockId: randomUUID(),
        lockedUntil: new Date(now.getTime() + LIMITS.LEASE_MS),
      },
    },
    { sort: { nextRunAt: 1 }, returnDocument: "after" },
  ).lean();

/** The next task due, or the next claim to expire, whichever is first. */
const nextWakeAt = async () => {
  const [waiting, claimed] = await Promise.all([
    ScheduledTask.findOne({ ..._mine(), status: STATUS.SCHEDULED, nextRunAt: { $ne: null } })
      .sort({ nextRunAt: 1 }).select("nextRunAt").lean(),
    ScheduledTask.findOne({ ..._mine(), status: STATUS.RUNNING })
      .sort({ lockedUntil: 1 }).select("lockedUntil").lean(),
  ]);
  const times = [waiting?.nextRunAt, claimed?.lockedUntil].filter(Boolean).map((d) => d.getTime());
  return times.length > 0 ? new Date(Math.min(...times)) : null;
};

/** Runs whose server went away in the middle of them. */
const abandoned = (now) =>
  ScheduledTask.find({ ..._mine(), status: STATUS.RUNNING, lockedUntil: { $lte: now } }).limit(50).lean();

/**
 * Saves what a run came to, if the claim is still ours.
 *
 * @returns {Promise<object|null>} The saved task, or null when the claim had
 *   expired and somebody else has settled it.
 */
const finish = (task, plan) =>
  ScheduledTask.findOneAndUpdate(
    { _id: task._id, status: STATUS.RUNNING, lockId: task.lockId },
    { $set: plan.set, $push: { history: { $each: [plan.run], $slice: -LIMITS.HISTORY } } },
    { returnDocument: "after" },
  ).lean();

/** Read fresh: it may have been asked for since the claim. */
const stopRequested = async (task) => {
  const row = await ScheduledTask.findById(task._id).select("stopRequested").lean();
  return row?.stopRequested === true;
};

module.exports = { claimNext, nextWakeAt, abandoned, finish, stopRequested };
