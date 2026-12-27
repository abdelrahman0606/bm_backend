/** Where a task is in its life. */
const STATUS = Object.freeze({
  /** Waiting for `nextRunAt`. */
  SCHEDULED: "scheduled",
  RUNNING: "running",
  PAUSED: "paused",
  COMPLETED: "completed",
  FAILED: "failed",
  /** Its time passed while nothing was running to do it, by too long. */
  MISSED: "missed",
  /** It was started and nobody can say whether it was carried out. */
  UNCERTAIN: "uncertain",
  CANCELLED: "cancelled",
});

/** How one run ended. */
const OUTCOME = Object.freeze({
  OK: "ok",
  FAILED: "failed",
  MISSED: "missed",
  UNCERTAIN: "uncertain",
});

const ACTION_TYPES = Object.freeze({
  /** A request to one of our own APIs, as the person. */
  API_CALL: "api_call",
  /** Anything the AI agent can do, as the person. */
  AGENT_TOOL: "agent_tool",
});

const LIMITS = Object.freeze({
  /** Waiting or paused tasks one person may have. */
  ACTIVE_PER_USER: 200,
  MAX_ATTEMPTS: 5,
  DEFAULT_ATTEMPTS: 3,
  /** How late a run may start and still be worth doing. */
  DEFAULT_GRACE_MINUTES: 60,
  MAX_GRACE_MINUTES: 7 * 24 * 60,
  /** One run. The lease on it is a minute longer. */
  RUN_TIMEOUT_MS: 2 * 60 * 1000,
  LEASE_MS: 3 * 60 * 1000,
  /** Waits between attempts, in order. */
  RETRY_DELAYS_MS: Object.freeze([60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000]),
  /** A repeating task that fails this many runs in a row is paused. */
  PAUSE_AFTER_FAILURES: 5,
  HISTORY: 20,
  PAYLOAD_BYTES: 32 * 1024,
  MAX_AHEAD_MS: 5 * 366 * 24 * 60 * 60 * 1000,
});

/**
 * Which servers share a queue.
 *
 * A development machine is often pointed at the live database, and a task
 * must run where it was made: that is where the WhatsApp session is linked.
 */
const schedulerGroup = () =>
  (process.env.SCHEDULER_GROUP || process.env.NODE_ENV || "default").trim();

module.exports = { STATUS, OUTCOME, ACTION_TYPES, LIMITS, schedulerGroup };
