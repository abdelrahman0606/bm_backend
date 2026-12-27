const { nextOccurrence } = require("../../core/scheduler/recurrence");
const { STATUS, OUTCOME, LIMITS } = require("./scheduledTaskConstants");

/**
 * What becomes of a task after a run. Pure: a task and a result in, the
 * fields to save out.
 *
 * The rule that matters is that only a result known to have changed nothing
 * is tried again. One nobody can vouch for is not: a message sent twice is
 * worse than one reported as unknown.
 *
 * @param {object} result `{ outcome, summary, retryable, permanent }`
 */
const planAfterRun = ({ task, result, startedAt, now }) => {
  const summary = String(result.summary || "").slice(0, 500);
  const run = { at: startedAt, finishedAt: now, outcome: result.outcome, summary };
  const ok = result.outcome === OUTCOME.OK;
  const base = {
    lastRunAt: startedAt,
    lastOutcome: result.outcome,
    lastSummary: summary,
    lockId: null,
    lockedUntil: null,
  };

  const mayRetry =
    result.outcome === OUTCOME.FAILED &&
    result.retryable === true &&
    !task.stopRequested &&
    task.attempt + 1 < task.maxAttempts;
  const retryAt = mayRetry
    ? new Date(now.getTime() + LIMITS.RETRY_DELAYS_MS[Math.min(task.attempt, LIMITS.RETRY_DELAYS_MS.length - 1)])
    : null;

  const runCount = task.runCount + 1;
  const following =
    !task.repeat || result.permanent || (task.repeat.maxRuns && runCount >= task.repeat.maxRuns)
      ? null
      : nextOccurrence({ repeat: task.repeat, anchor: task.firstRunAt, after: now, timeZone: task.timeZone });

  // A retry that would land on top of the next run is not worth making.
  if (retryAt && (!following || retryAt < following)) {
    return {
      run,
      willRetry: true,
      set: { ...base, status: STATUS.SCHEDULED, nextRunAt: retryAt, attempt: task.attempt + 1 },
    };
  }

  const failuresInARow = ok ? 0 : task.failuresInARow + 1;
  const set = { ...base, runCount, attempt: 0, failuresInARow, stopRequested: false };

  if (task.stopRequested && task.repeat) {
    return { run, willRetry: false, set: { ...set, status: STATUS.CANCELLED, nextRunAt: null } };
  }
  if (following) {
    const pause = failuresInARow >= LIMITS.PAUSE_AFTER_FAILURES;
    return {
      run,
      willRetry: false,
      set: { ...set, status: pause ? STATUS.PAUSED : STATUS.SCHEDULED, nextRunAt: following },
    };
  }

  const ended = {
    [OUTCOME.OK]: STATUS.COMPLETED,
    [OUTCOME.FAILED]: STATUS.FAILED,
    [OUTCOME.MISSED]: STATUS.MISSED,
    [OUTCOME.UNCERTAIN]: STATUS.UNCERTAIN,
  }[result.outcome];
  // A repeating task that has had all its runs is finished, however the last went.
  return {
    run,
    willRetry: false,
    set: { ...set, status: task.repeat && !result.permanent ? STATUS.COMPLETED : ended, nextRunAt: null },
  };
};

module.exports = { planAfterRun };
