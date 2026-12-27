const mongoose = require("mongoose");
const { STATUS, OUTCOME, ACTION_TYPES, LIMITS } = require("./scheduledTaskConstants");
const { UNITS, WEEKDAYS } = require("../../core/scheduler/recurrence");

/**
 * Something to do later, once or again and again.
 *
 * `action` says what: its type decides who carries it out, and `payload` is
 * whatever that type needs. A new kind of task is a new action type, not a
 * new collection - see actions/index.js.
 */
const actionSchema = new mongoose.Schema(
  {
    type: { type: String, enum: Object.values(ACTION_TYPES), required: true },
    /** The endpoint or the operation: "POST /companies", "send_whatsapp_message". */
    name: { type: String, required: true },
    /** What it does in a word, for filtering: create, update, delete, read, run. */
    operation: { type: String, required: true },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { _id: false, minimize: false },
);

const repeatSchema = new mongoose.Schema(
  {
    unit: { type: String, enum: UNITS, required: true },
    interval: { type: Number, default: 1 },
    weekdays: { type: [{ type: String, enum: WEEKDAYS }], default: [] },
    until: { type: Date, default: null },
    maxRuns: { type: Number, default: null },
  },
  { _id: false },
);

const runSchema = new mongoose.Schema(
  {
    at: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    outcome: { type: String, enum: Object.values(OUTCOME), required: true },
    summary: { type: String, default: "" },
  },
  { _id: false },
);

const scheduledTaskSchema = new mongoose.Schema(
  {
    /** Whose it is, and who it runs as. */
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    companyId: { type: mongoose.Schema.Types.ObjectId, ref: "Company", default: null },
    title: { type: String, required: true, trim: true, maxlength: 300 },
    /** Where it was made: "api" or "ai". */
    source: { type: String, enum: ["api", "ai"], default: "api" },
    action: { type: actionSchema, required: true },

    status: { type: String, enum: Object.values(STATUS), default: STATUS.SCHEDULED },
    /** The first run. Repeats are counted from it. */
    firstRunAt: { type: Date, required: true },
    /** The next one, or null when there is none. What the timer reads. */
    nextRunAt: { type: Date, default: null },
    timeZone: { type: String, required: true },
    repeat: { type: repeatSchema, default: null },

    graceMinutes: { type: Number, default: LIMITS.DEFAULT_GRACE_MINUTES },
    maxAttempts: { type: Number, default: LIMITS.DEFAULT_ATTEMPTS },
    /** Attempts at the run in hand. Back to 0 for the next one. */
    attempt: { type: Number, default: 0 },
    runCount: { type: Number, default: 0 },
    failuresInARow: { type: Number, default: 0 },
    lastRunAt: { type: Date, default: null },
    lastOutcome: { type: String, default: null },
    lastSummary: { type: String, default: null },
    history: { type: [runSchema], default: [] },

    /** Which servers may run it. See schedulerGroup. */
    group: { type: String, required: true },
    /** The claim on a run: a new id each time, so only its holder can finish it. */
    lockId: { type: String, default: null },
    lockedUntil: { type: Date, default: null },
    /** Cancelled while running: let this run end and make no more. */
    stopRequested: { type: Boolean, default: false },
  },
  { timestamps: true },
);

// What the timer asks for: the earliest waiting task, and expired claims.
scheduledTaskSchema.index({ group: 1, status: 1, nextRunAt: 1 });
scheduledTaskSchema.index({ group: 1, status: 1, lockedUntil: 1 });
// A person's own list.
scheduledTaskSchema.index({ userId: 1, status: 1, nextRunAt: 1 });

module.exports = mongoose.models.ScheduledTask || mongoose.model("ScheduledTask", scheduledTaskSchema);
