/**
 * When the agent stops and asks before it changes something.
 *
 * The old rule was one line — every write asks — and it was wrong in both
 * directions at once. Asking before creating a company is noise the user
 * clicks through without reading, and a habit of clicking through is exactly
 * how the one question that mattered gets approved too. Meanwhile deleting
 * forty companies asked forty times, which is not forty decisions: it is one
 * decision and thirty-nine chances to lose track of it.
 *
 * So the decision is made from two things the tool declares — whether it
 * writes, and how much the call at hand can cost — crossed with what the user
 * has said they want to be asked about.
 */

/** How much of the asking the user wants. */
const CONFIRM_MODES = Object.freeze({
  /** Every write asks, however small. */
  ALWAYS: "always",
  /** Only what can lose something, or reaches far, asks. The default. */
  SMART: "smart",
  /** Nothing asks. The agent acts, and the user reads what it did. */
  NEVER: "never",
});

const CONFIRM_MODE_VALUES = Object.freeze(Object.values(CONFIRM_MODES));

/** What a single call can cost if it was not what the user meant. */
const RISK = Object.freeze({
  /** Adds or edits something, and the user can see and undo the result. */
  LOW: "low",
  /** Takes something away, or touches many things, or others will see it. */
  HIGH: "high",
});

const RISK_VALUES = Object.freeze(Object.values(RISK));

/** The answers a confirmation can come back with. */
const CONFIRM_ANSWERS = Object.freeze({
  /** Do this one. Ask again next time. */
  ONCE: "once",
  /** Do this one, and stop asking for this operation in this chat. */
  ALWAYS: "always",
  /** Do not do it. */
  REJECT: "reject",
});

/** Reads a mode from configuration or a request, falling back to smart. */
const parseConfirmMode = (value, fallback = CONFIRM_MODES.SMART) => {
  const text = String(value ?? "").trim().toLowerCase();
  return CONFIRM_MODE_VALUES.includes(text) ? text : fallback;
};

/**
 * How risky this particular call is.
 *
 * A tool may declare `risk` as a value or as a function of the call, because
 * the same operation is not always the same size: one company and fifty
 * companies go through the same tool.
 *
 * The default for a write is HIGH, not LOW. A write tool added later and not
 * thought about asks until somebody decides it needn't — the cost of that
 * mistake is a question too many, and the cost of the other mistake is data.
 */
const riskOf = (tool, call) => {
  if (!tool) return RISK.LOW;

  const declared = typeof tool.risk === "function" ? tool.risk(call) : tool.risk;
  const text = String(declared ?? "").trim().toLowerCase();
  if (RISK_VALUES.includes(text)) return text;

  return tool.writes ? RISK.HIGH : RISK.LOW;
};

/** The name a standing "do not ask again" is kept under for this call. */
const allowanceOf = (tool, call) =>
  typeof tool.allowance === "function" ? tool.allowance(call) : tool.name;

/**
 * What the user wants to be asked about, for one chat.
 *
 * Immutable: granting a standing allowance returns a new policy rather than
 * changing this one, so a policy read at the start of a turn cannot widen
 * underneath that turn.
 */
class ConfirmationPolicy {
  constructor({ mode = CONFIRM_MODES.SMART, allowAlways = [] } = {}) {
    this.mode = parseConfirmMode(mode);
    this.allowAlways = Object.freeze(
      [...new Set((Array.isArray(allowAlways) ? allowAlways : []).map((name) => String(name).trim()).filter((name) => name !== ""))].sort(),
    );
    Object.freeze(this);
  }

  /** Whether the user has already said yes to this operation for good. */
  allowsWithoutAsking(toolName) {
    return this.allowAlways.includes(String(toolName));
  }

  /**
   * Whether this call stops the turn to ask.
   *
   * A read never asks, whatever the mode: there is nothing to approve.
   */
  requiresConfirmation(tool, call) {
    if (!tool || !tool.writes) return false;
    if (this.mode === CONFIRM_MODES.NEVER) return false;
    if (this.allowsWithoutAsking(allowanceOf(tool, call))) return false;
    if (this.mode === CONFIRM_MODES.ALWAYS) return true;
    return riskOf(tool, call) === RISK.HIGH;
  }

  /** The same policy, with one more operation the user need not be asked about. */
  withAlwaysAllowed(toolName) {
    const name = String(toolName ?? "").trim();
    if (name === "" || this.allowsWithoutAsking(name)) return this;
    return new ConfirmationPolicy({
      mode: this.mode,
      allowAlways: [...this.allowAlways, name],
    });
  }

  /** The same policy under a different mode, keeping what was allowed. */
  withMode(mode) {
    return new ConfirmationPolicy({ mode, allowAlways: this.allowAlways });
  }

  toJSON() {
    return { mode: this.mode, allowAlways: [...this.allowAlways] };
  }
}

/**
 * How a confirmation was answered.
 *
 * `approved` and `remember` rather than three booleans: "always" is "once"
 * plus a standing allowance, and writing it that way means no caller can
 * accidentally remember a refusal.
 */
const readConfirmAnswer = (value) => {
  if (typeof value === "boolean") {
    return { approved: value, remember: false };
  }
  const text = String(value ?? "").trim().toLowerCase();
  if (text === CONFIRM_ANSWERS.ALWAYS) return { approved: true, remember: true };
  if (text === CONFIRM_ANSWERS.ONCE || text === "true" || text === "yes") {
    return { approved: true, remember: false };
  }
  return { approved: false, remember: false };
};

module.exports = {
  CONFIRM_MODES,
  CONFIRM_MODE_VALUES,
  CONFIRM_ANSWERS,
  RISK,
  RISK_VALUES,
  ConfirmationPolicy,
  parseConfirmMode,
  riskOf,
  allowanceOf,
  readConfirmAnswer,
};
