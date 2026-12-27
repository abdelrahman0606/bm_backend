const test = require("node:test");
const assert = require("node:assert/strict");

const { planAfterRun } = require("./scheduledTaskPlan");
const { STATUS, OUTCOME } = require("./scheduledTaskConstants");

/** What a task becomes after a run. */

const now = new Date("2026-12-24T15:00:05Z");
const startedAt = new Date("2026-12-24T15:00:00Z");
const daily = { unit: "day", interval: 1, weekdays: [], until: null, maxRuns: null };
const plan = (result, task = {}) =>
  planAfterRun({
    task: { attempt: 0, maxAttempts: 3, runCount: 0, failuresInARow: 0, repeat: null, firstRunAt: startedAt, timeZone: "UTC", ...task },
    result, startedAt, now,
  });

test("a one-off ends as what happened to it", () => {
  assert.equal(plan({ outcome: OUTCOME.OK }).set.status, STATUS.COMPLETED);
  assert.equal(plan({ outcome: OUTCOME.FAILED }).set.status, STATUS.FAILED);
  assert.equal(plan({ outcome: OUTCOME.MISSED }).set.status, STATUS.MISSED);
  assert.equal(plan({ outcome: OUTCOME.UNCERTAIN }).set.status, STATUS.UNCERTAIN);
  assert.equal(plan({ outcome: OUTCOME.OK }).set.nextRunAt, null);
});

test("only a failure known to have changed nothing is tried again", () => {
  assert.equal(plan({ outcome: OUTCOME.FAILED, retryable: true }).willRetry, true);
  assert.equal(plan({ outcome: OUTCOME.FAILED }).willRetry, false);
  // Even marked retryable: it may have gone out.
  assert.equal(plan({ outcome: OUTCOME.UNCERTAIN, retryable: true }).willRetry, false);
});

test("attempts are spaced out, and run out", () => {
  const failing = { outcome: OUTCOME.FAILED, retryable: true };
  assert.equal(plan(failing).set.nextRunAt - now, 60 * 1000);
  assert.equal(plan(failing, { attempt: 1 }).set.nextRunAt - now, 5 * 60 * 1000);
  assert.equal(plan(failing, { attempt: 2 }).set.status, STATUS.FAILED);
});

test("a repeating task goes on after a failure, and is paused after five in a row", () => {
  const once = plan({ outcome: OUTCOME.FAILED }, { repeat: daily });
  assert.equal(once.set.status, STATUS.SCHEDULED);
  assert.equal(once.set.nextRunAt.toISOString(), "2026-12-25T15:00:00.000Z");
  assert.equal(plan({ outcome: OUTCOME.FAILED }, { repeat: daily, failuresInARow: 4 }).set.status, STATUS.PAUSED);
  assert.equal(plan({ outcome: OUTCOME.OK }, { repeat: daily, failuresInARow: 4 }).set.failuresInARow, 0);
});

test("a retry that would land on the next run gives way to it", () => {
  const often = { ...daily, unit: "minute", interval: 5 };
  const result = plan({ outcome: OUTCOME.FAILED, retryable: true }, { repeat: often, attempt: 1 });
  assert.equal(result.willRetry, false);
  assert.equal(result.set.nextRunAt.toISOString(), "2026-12-24T15:05:00.000Z");
  assert.equal(result.set.attempt, 0);
});

test("a repeat ends after its last run, and at once when it can never succeed", () => {
  assert.equal(plan({ outcome: OUTCOME.OK }, { repeat: { ...daily, maxRuns: 3 }, runCount: 2 }).set.status, STATUS.COMPLETED);
  assert.equal(plan({ outcome: OUTCOME.FAILED, permanent: true }, { repeat: daily }).set.status, STATUS.FAILED);
});

test("cancelled while running: no more runs, but a one-off that finished still says so", () => {
  assert.equal(plan({ outcome: OUTCOME.OK }, { stopRequested: true, repeat: daily }).set.status, STATUS.CANCELLED);
  assert.equal(plan({ outcome: OUTCOME.OK }, { stopRequested: true }).set.status, STATUS.COMPLETED);
  assert.equal(plan({ outcome: OUTCOME.FAILED, retryable: true }, { stopRequested: true }).willRetry, false);
});
