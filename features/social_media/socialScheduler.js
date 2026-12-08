const analytics = require("./socialAnalyticsService");
const publishService = require("./socialPublishService");

/**
 * The background worker that makes publishing independent of the app.
 *
 * This is what "scheduling is the server's" actually means. A scheduled post
 * is a target in the queue with a time on it; this timer is the thing that
 * notices the time has come. Nothing in the Flutter client holds a timer, and
 * closing the app changes nothing.
 *
 * Two jobs on one timer:
 *
 *   **publishing** — every target whose time has passed, plus any target left
 *   queued by a worker that died mid-publish (its lease expires and the next
 *   tick picks it up). One mechanism covers the scheduled case and the crash
 *   case, which is why there is no separate recovery pass.
 *
 *   **analytics** — the published targets whose figures are stale. Far less
 *   often, and bounded per tick: metrics are not urgent and a network's rate
 *   limit spent re-reading last March's numbers is a limit not available for
 *   publishing.
 *
 * The properties the design depends on, the same ones `gmailScheduler` states:
 *
 * - **Ticks never overlap.** A slow tick would otherwise have two sweeps
 *   competing for the same leases.
 * - **One target's failure never stops the sweep.** A revoked grant must not
 *   leave every post behind it in the queue unpublished.
 * - **A failing tick never takes the process down.** The next one retries.
 * - **Safe on more than one instance.** The claim in
 *   `socialPublishService.claimTarget` is atomic, so a second instance finds
 *   the target taken and moves on.
 */

const DEFAULT_INTERVAL_MS = Number(
  process.env.SOCIAL_SCHEDULER_INTERVAL_MS || 30 * 1000,
);

/** Analytics are swept on their own, much slower, cadence. */
const ANALYTICS_EVERY_MS = Number(
  process.env.SOCIAL_ANALYTICS_SWEEP_MS || 30 * 60 * 1000,
);

/** Targets published per tick. Bounds tick duration and quota spend. */
const PUBLISH_LIMIT = Number(process.env.SOCIAL_PUBLISH_LIMIT || 10);
const ANALYTICS_LIMIT = Number(process.env.SOCIAL_ANALYTICS_LIMIT || 20);

let timer = null;
let running = false;
let started = false;
let lastAnalyticsSweep = 0;

const isDisabled = () => process.env.SOCIAL_SCHEDULER_DISABLED === "true";

/**
 * Whether scheduled posts will actually go out.
 *
 * Read by `GET /social/settings` and shown in the client. A scheduled post
 * with no scheduler behind it never publishes, and saying so before somebody
 * schedules a week of content is the entire point of surfacing it.
 */
const isActive = () => started && !isDisabled();

const tick = async () => {
  if (running) return;
  running = true;

  try {
    const published = await publishService.drain({ limit: PUBLISH_LIMIT });
    if (published.length) {
      const failed = published.filter((result) => result.failed).length;
      console.log(
        `[social-scheduler] ${published.length} target(s) processed` +
          (failed ? `, ${failed} failed` : ""),
      );
    }
  } catch (error) {
    console.error(`[social-scheduler] publish sweep failed: ${error.message}`);
  }

  try {
    if (Date.now() - lastAnalyticsSweep >= ANALYTICS_EVERY_MS) {
      lastAnalyticsSweep = Date.now();
      const refreshed = await analytics.refreshStale({ limit: ANALYTICS_LIMIT });
      if (refreshed.length) {
        console.log(
          `[social-scheduler] refreshed metrics for ${refreshed.length} target(s)`,
        );
      }
    }
  } catch (error) {
    console.error(`[social-scheduler] analytics sweep failed: ${error.message}`);
  }

  running = false;
};

const start = ({ intervalMs = DEFAULT_INTERVAL_MS } = {}) => {
  if (timer) return timer;

  if (isDisabled()) {
    console.log(
      "[social-scheduler] disabled by SOCIAL_SCHEDULER_DISABLED; scheduled " +
        "posts will NOT publish on this instance",
    );
    return null;
  }

  started = true;
  // The first tick is immediate: a restart should publish anything that came
  // due while the process was down, not wait out an interval first.
  setImmediate(() => {
    tick().catch((error) =>
      console.error(`[social-scheduler] first tick failed: ${error.message}`),
    );
  });

  timer = setInterval(() => {
    tick().catch((error) =>
      console.error(`[social-scheduler] tick failed: ${error.message}`),
    );
  }, intervalMs);

  // Never hold the process open on our own account.
  if (typeof timer.unref === "function") timer.unref();

  console.log(`[social-scheduler] started, every ${intervalMs}ms`);
  return timer;
};

const stop = () => {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  started = false;
};

module.exports = {
  DEFAULT_INTERVAL_MS,
  ANALYTICS_EVERY_MS,
  PUBLISH_LIMIT,
  ANALYTICS_LIMIT,
  isDisabled,
  isActive,
  tick,
  start,
  stop,
};
