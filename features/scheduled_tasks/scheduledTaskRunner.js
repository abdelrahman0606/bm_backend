const store = require("./scheduledTaskStore");
const { actionFor } = require("./actions");
const { loadIdentity } = require("./taskIdentity");
const { planAfterRun } = require("./scheduledTaskPlan");
const { announceRun } = require("./scheduledTaskNotifier");
const { OUTCOME, LIMITS } = require("./scheduledTaskConstants");

/** Carrying out one claimed task, from the claim to the saved result. */

const _failed = (summary, extra = {}) => ({ outcome: OUTCOME.FAILED, summary, ...extra });

/** Gives up waiting, not running: what was started may still finish. */
const _withTimeout = async (work, ms) => {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ outcome: OUTCOME.UNCERTAIN, summary: "It did not finish in time." }), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const _perform = async (task, now) => {
  const lateMinutes = (now.getTime() - new Date(task.nextRunAt).getTime()) / 60000;
  if (lateMinutes > task.graceMinutes) {
    return { outcome: OUTCOME.MISSED, summary: `Its time passed ${Math.round(lateMinutes)} minutes ago, while the server was not running.` };
  }

  let identity;
  try {
    identity = await loadIdentity(task.userId);
  } catch (error) {
    return _failed(`The account could not be read: ${error.message}`, { retryable: true });
  }
  if (!identity) return _failed("The account it belongs to can no longer sign in.", { permanent: true });

  try {
    const action = actionFor(task.action.type);
    const companyId = task.companyId ? String(task.companyId) : null;
    return await _withTimeout(
      action.run({ payload: task.action.payload, identity: { ...identity, companyId } }),
      LIMITS.RUN_TIMEOUT_MS,
    );
  } catch (error) {
    // Thrown from inside the work, so how far it got is not known.
    return { outcome: OUTCOME.UNCERTAIN, summary: error.message };
  }
};

/**
 * Saves the result, trying again if the database blinks.
 *
 * Worth insisting on: the work is done, and a result that is not saved leaves
 * a finished task looking like one that was cut off.
 */
const _close = async (task, result, startedAt) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const stopRequested = await store.stopRequested(task);
      const plan = planAfterRun({ task: { ...task, stopRequested }, result, startedAt, now: new Date() });
      const saved = await store.finish(task, plan);
      if (saved) await announceRun({ task: saved, result, willRetry: plan.willRetry });
      return saved;
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
};

const runTask = async (task) => {
  const startedAt = new Date();
  return _close(task, await _perform(task, startedAt), startedAt);
};

/**
 * Settles runs cut off by a crash or a restart.
 *
 * Not run again. There is no telling whether the message went out before the
 * server stopped, so the person is told exactly that.
 */
const recover = async (now) => {
  for (const task of await store.abandoned(now)) {
    await _close(
      task,
      { outcome: OUTCOME.UNCERTAIN, summary: "The server stopped while this was running. It may or may not have been done." },
      new Date(task.lockedUntil.getTime() - LIMITS.LEASE_MS),
    );
  }
};

module.exports = { runTask, recover };
