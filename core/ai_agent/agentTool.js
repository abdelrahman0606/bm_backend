/**
 * Something the assistant can do in the application.
 *
 * A tool is one operation over one resource, named the way the model will
 * have to say it. Everything the model knows about it comes from `name`,
 * `description` and `parameters`, so those are written for a reader who
 * cannot see the code.
 *
 * Nothing here knows about Express, Mongoose or any feature: a tool is a
 * description plus an async handler, and the runtime only ever calls the
 * handler. That is what lets the tools live with the feature that owns them.
 */

/**
 * The JSON types a tool parameter can take.
 *
 * Kept to what a prompt can describe unambiguously: a model that is told
 * "integer" sends `3`, one told "any" sends whatever it feels like.
 */
const PARAM_TYPES = Object.freeze({
  STRING: "string",
  INTEGER: "integer",
  NUMBER: "number",
  BOOLEAN: "boolean",
  STRING_LIST: "string_list",
  OBJECT: "object",
  /**
   * A file the user attached, named by its key.
   *
   * The model writes a key; the runner swaps it for the uploaded file just
   * before the handler runs. A handler therefore receives an object, never
   * the key — see core/ai_agent/agentAttachment.js.
   */
  ATTACHMENT: "attachment",
});

const PARAM_TYPE_LABELS = Object.freeze({
  [PARAM_TYPES.STRING]: "string",
  [PARAM_TYPES.INTEGER]: "integer",
  [PARAM_TYPES.NUMBER]: "number",
  [PARAM_TYPES.BOOLEAN]: "boolean",
  [PARAM_TYPES.STRING_LIST]: "array of strings",
  [PARAM_TYPES.OBJECT]: "object",
  [PARAM_TYPES.ATTACHMENT]: "the key of an attached file",
});

/** Values a model writes into a parameter it has no value for. */
const _EMPTY_VALUES = new Set(["", "null", "undefined", "none", "nil", "n/a"]);

/**
 * A tool call as the model asked for it, with the arguments read back in the
 * types the tool declared.
 *
 * A model sends `"5"` where `5` was asked for often enough that coercing is
 * the rule here rather than the exception: a run should not fail over a
 * quoted number.
 */
class ToolCall {
  constructor(tool, args = {}) {
    this.tool = String(tool || "");
    this.arguments = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  }

  has(key) {
    return this.getString(key) !== null;
  }

  getString(key) {
    const value = this.arguments[key];
    if (value === null || value === undefined) return null;
    if (typeof value === "object") return null;
    const trimmed = String(value).trim();
    if (_EMPTY_VALUES.has(trimmed.toLowerCase())) return null;
    return trimmed;
  }

  getInt(key) {
    const value = this.arguments[key];
    if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
    const text = this.getString(key);
    if (text === null) return null;
    const parsed = Number.parseInt(text, 10);
    return Number.isNaN(parsed) ? null : parsed;
  }

  getNumber(key) {
    const value = this.arguments[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    const text = this.getString(key);
    if (text === null) return null;
    const parsed = Number.parseFloat(text);
    return Number.isNaN(parsed) ? null : parsed;
  }

  getBool(key) {
    const value = this.arguments[key];
    if (typeof value === "boolean") return value;
    const text = this.getString(key);
    if (text === null) return null;
    const lowered = text.toLowerCase();
    if (["true", "yes", "1", "y"].includes(lowered)) return true;
    if (["false", "no", "0", "n"].includes(lowered)) return false;
    return null;
  }

  getStringList(key) {
    const value = this.arguments[key];
    if (Array.isArray(value)) {
      return value
        .filter((entry) => entry !== null && entry !== undefined)
        .map((entry) => String(entry).trim())
        .filter((entry) => entry !== "");
    }
    const text = this.getString(key);
    if (text === null) return [];
    return text
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");
  }

  getObject(key) {
    const value = this.arguments[key];
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
    const text = this.getString(key);
    if (text === null) return null;
    try {
      const decoded = JSON.parse(text);
      return decoded && typeof decoded === "object" && !Array.isArray(decoded) ? decoded : null;
    } catch (_error) {
      return null;
    }
  }

  /** An integer clamped into range, which is what every `limit` wants. */
  getIntInRange(key, { min, max, fallback }) {
    const value = this.getInt(key);
    if (value === null) return fallback;
    return Math.min(Math.max(value, min), max);
  }

  toString() {
    return `${this.tool}(${JSON.stringify(this.arguments)})`;
  }

  toJSON() {
    return { tool: this.tool, arguments: this.arguments };
  }
}

/**
 * What running a tool produced.
 *
 * Two audiences, which is why there are two fields rather than one: `data`
 * goes back to the model and should be plain structured facts, `summary` is
 * the one line the person sees in the transcript.
 */
class ToolOutcome {
  constructor({ ok, summary, data = null, error = null, cancelled = false, denied = false }) {
    this.ok = Boolean(ok);
    this.summary = String(summary ?? "");
    this.data = data;
    this.error = error;
    this.cancelled = Boolean(cancelled);
    this.denied = Boolean(denied);
    Object.freeze(this);
  }

  static success({ summary, data = null }) {
    return new ToolOutcome({ ok: true, summary, data });
  }

  static failure(error, { summary } = {}) {
    return new ToolOutcome({ ok: false, summary: summary ?? error, error });
  }

  /**
   * The person was asked to confirm a change and said no.
   *
   * Not a failure: nothing went wrong, and the model must be told the
   * difference or it retries what it was just refused.
   */
  static cancelled(reason = null) {
    const text = reason || "The user declined this action. Do not retry it.";
    return new ToolOutcome({
      ok: false,
      cancelled: true,
      summary: reason || "Cancelled by the user",
      error: text,
    });
  }

  /** The signed-in user holds no grant for this tool. */
  static denied(reason = null) {
    const text =
      reason ||
      "The signed-in user is not allowed to do this. Tell them, and do not try another way around it.";
    return new ToolOutcome({
      ok: false,
      denied: true,
      summary: "Not allowed",
      error: text,
    });
  }

  /** The shape the model is shown. */
  toJSON() {
    return {
      ok: this.ok,
      ...(this.cancelled ? { cancelled: true } : {}),
      ...(this.denied ? { denied: true } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.data !== null && this.data !== undefined ? { data: this.data } : {}),
    };
  }
}

/**
 * One argument a tool takes, as the model is told about it.
 *
 * `allowed` is listed in the prompt and enforced before the handler runs;
 * `example` pins the shape down for a model that would otherwise guess.
 */
const defineParam = ({
  name,
  description,
  type = PARAM_TYPES.STRING,
  required = false,
  allowed = null,
  example = undefined,
}) => {
  if (!name || typeof name !== "string") {
    throw new Error("A tool parameter needs a name.");
  }
  if (!description || typeof description !== "string") {
    throw new Error(`Parameter "${name}" needs a description: the model reads it.`);
  }
  if (!PARAM_TYPE_LABELS[type]) {
    throw new Error(`Parameter "${name}" has an unknown type "${type}".`);
  }
  return Object.freeze({
    name,
    description,
    type,
    required: Boolean(required),
    allowed: Array.isArray(allowed) && allowed.length > 0 ? Object.freeze([...allowed]) : null,
    example,
  });
};

const describeParam = (param) => ({
  type: PARAM_TYPE_LABELS[param.type],
  required: param.required,
  description: param.description,
  ...(param.allowed ? { allowed: [...param.allowed] } : {}),
  ...(param.example !== undefined ? { example: param.example } : {}),
});

/**
 * Declares a tool. Throws at definition time rather than at call time: a tool
 * with no description is a tool the model cannot use, and finding that out on
 * boot is cheaper than finding it out from a confused answer.
 */
const defineTool = ({
  name,
  description,
  handler,
  parameters = [],
  writes = false,
  risk = null,
  confirmation = null,
  gate = null,
  deniedReason = null,
  category = null,
}) => {
  if (!name || typeof name !== "string" || !/^[a-z][a-z0-9_]*$/.test(name)) {
    throw new Error(
      `Tool name "${name}" must be lower_snake_case: the model has to type it exactly.`,
    );
  }
  if (!description || typeof description !== "string") {
    throw new Error(`Tool "${name}" needs a description: it is all the model knows about it.`);
  }
  if (typeof handler !== "function") {
    throw new Error(`Tool "${name}" needs a handler.`);
  }

  const params = parameters.map((param) =>
    // Accept a plain object so a tool file does not have to import defineParam.
    Object.isFrozen(param) && param.type ? param : defineParam(param),
  );

  const names = new Set();
  params.forEach((param) => {
    if (names.has(param.name)) {
      throw new Error(`Tool "${name}" declares "${param.name}" twice.`);
    }
    names.add(param.name);
  });

  return Object.freeze({
    name,
    description,
    parameters: Object.freeze(params),

    /**
     * Whether running this changes something — creating, updating, deleting,
     * sending. A write is never run on the model's say-so alone unless the
     * user has said it may be: whether the runner suspends the turn and asks
     * first is `ConfirmationPolicy`'s decision, and this is the flag it
     * decides about.
     */
    writes: Boolean(writes),

    /**
     * How much this costs if it was not what the user meant — `RISK.LOW` or
     * `RISK.HIGH` from agentPolicy, or a function of the call for an
     * operation whose size varies. It is what "smart" mode reads.
     *
     * Left out, a write counts as high: see `riskOf`. So a tool declares
     * this to be asked about *less*, which is the direction that wants the
     * deliberate act.
     */
    risk,

    /** What the person is asked before a `writes` tool runs. */
    confirmation,

    /**
     * Asked before the handler, so a tool the signed-in user has no grant for
     * is refused here rather than by the service. This is not the security
     * boundary — the services and the permission engine are — it keeps the
     * assistant from offering and attempting what it already knows will be
     * refused.
     */
    gate,

    /** Why `gate` said no, phrased for the model to relay. */
    deniedReason,

    /** A grouping shown in the catalogue, so a long list stays readable. */
    category,

    handler,
  });
};

/** This tool as the prompt presents it. */
const describeTool = (tool) => ({
  name: tool.name,
  ...(tool.category ? { category: tool.category } : {}),
  description: tool.description,
  writes: tool.writes,
  parameters: tool.parameters.reduce((shape, param) => {
    shape[param.name] = describeParam(param);
    return shape;
  }, {}),
});

/**
 * The argument names the model sent that this tool does not take, and the
 * required ones it left out.
 *
 * Checked before the handler so the model gets "you forgot `id`" back as an
 * observation it can act on, instead of a crash.
 */
const validateCall = (tool, call) => {
  const known = new Set(tool.parameters.map((param) => param.name));
  const unknown = Object.keys(call.arguments).filter((key) => !known.has(key));
  const problems = [];

  if (unknown.length > 0) {
    problems.push(`unknown parameters: ${unknown.join(", ")}`);
  }

  tool.parameters.forEach((param) => {
    // Asked in the parameter's own type. `getString` returns null for
    // anything object-shaped, so a model that sent a proper JSON array for a
    // list — which is exactly what the prompt asks it for — was told it had
    // forgotten a required parameter it had just filled in correctly.
    const present = (() => {
      if (param.type === PARAM_TYPES.STRING_LIST) {
        return call.getStringList(param.name).length > 0;
      }
      if (param.type === PARAM_TYPES.OBJECT) {
        return call.getObject(param.name) !== null;
      }
      return call.getString(param.name) !== null;
    })();

    if (param.required && !present) {
      problems.push(`missing required parameter: ${param.name}`);
      return;
    }

    // Only a scalar has a set of allowed values; a list or an object has no
    // single value to compare against one.
    if (param.allowed && present) {
      const value = call.getString(param.name);
      if (value !== null && !param.allowed.includes(value)) {
        problems.push(
          `${param.name} must be one of: ${param.allowed.join(", ")} (got "${value}")`,
        );
      }
    }
  });

  return problems.length === 0 ? null : problems.join("; ");
};

/** The sentence the person is shown when a tool needs their word first. */
const confirmationTextOf = (tool, call) => {
  if (typeof tool.confirmation === "function") {
    const text = tool.confirmation(call);
    if (text && String(text).trim()) return String(text).trim();
  }
  return `${tool.name} — ${JSON.stringify(call.arguments)}`;
};

module.exports = {
  PARAM_TYPES,
  PARAM_TYPE_LABELS,
  ToolCall,
  ToolOutcome,
  defineParam,
  describeParam,
  defineTool,
  describeTool,
  validateCall,
  confirmationTextOf,
};
