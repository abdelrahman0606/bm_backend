/**
 * Reads a model's reply into a decision.
 *
 * A provider answers with text, so everything here is defensive. A model told
 * to answer in JSON will, most of the time, also wrap it in a code fence, or
 * greet you first, or close with "let me know if that helps" — and none of
 * that should cost the person a turn. The order is: take the text at its
 * word, then dig the JSON out of it, then fall back to showing the prose.
 */

/** Keys a model uses for the tool it wants, in the order they are trusted. */
const ACTION_KEYS = ["action", "tool", "tool_name", "function", "operation", "command"];

const PARAMETER_KEYS = ["parameters", "params", "arguments", "args", "input", "payload", "data"];

const REPLY_KEYS = [
  "reply",
  "final_answer",
  "final",
  "answer",
  "response",
  "message",
  "text",
  "content",
  "output",
];

const THOUGHT_KEYS = ["thought", "reasoning", "reason", "plan"];

/** Values in the action field that mean "no tool, I am answering". */
const NON_ACTIONS = new Set([
  "none",
  "null",
  "final",
  "finish",
  "final_answer",
  "answer",
  "reply",
  "respond",
  "no_action",
  "noop",
  "done",
]);

/**
 * What the model decided to do with a turn.
 *
 * Exactly one of the two things: call a tool, or answer the person. A
 * response that asks for both is read as a tool call, because answering
 * before the tool has run would be answering without the facts.
 */
class AgentDecision {
  constructor({ raw, wasJson, thought = null, action = null, parameters = {}, reply = null }) {
    this.raw = raw;
    this.wasJson = Boolean(wasJson);
    this.thought = thought;
    this.action = action;
    this.parameters = parameters || {};
    this.reply = reply;
    Object.freeze(this);
  }

  static toolCall({ raw, action, parameters = {}, thought = null }) {
    return new AgentDecision({ raw, wasJson: true, action, parameters, thought });
  }

  static answer({ raw, reply, thought = null, wasJson = true }) {
    return new AgentDecision({ raw, wasJson, reply, thought });
  }

  /**
   * The model answered in prose instead of the contract.
   *
   * Shown to the person as-is rather than treated as an error: a chatty
   * answer to "hello" is still a correct answer, and refusing it would make
   * the assistant feel broken over a formatting slip.
   */
  static plainText(raw) {
    return AgentDecision.answer({ raw, reply: String(raw ?? "").trim(), wasJson: false });
  }

  get isToolCall() {
    return typeof this.action === "string" && this.action.trim() !== "";
  }

  get isAnswer() {
    return !this.isToolCall && typeof this.reply === "string" && this.reply.trim() !== "";
  }
}

/** `raw` with the markdown code fence around it removed. */
const _unfence = (raw) => {
  const match = /```(?:json|JSON)?\s*([\s\S]*?)\s*```/m.exec(raw);
  const inner = match && match[1] ? match[1].trim() : null;
  return inner || raw;
};

const _tryDecode = (text) => {
  try {
    const decoded = JSON.parse(text);
    if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) return decoded;
    // A bare array of one object: some models answer that way.
    if (Array.isArray(decoded) && decoded.length === 1 && decoded[0] && typeof decoded[0] === "object") {
      return decoded[0];
    }
  } catch (_error) {
    return null;
  }
  return null;
};

/** The first JSON object in `raw`, or null when there is none. */
const _extractObject = (raw) => {
  const text = _unfence(String(raw ?? "")).trim();
  if (text === "") return null;

  const whole = _tryDecode(text);
  if (whole) return whole;

  // Scan for a balanced object. Done by hand rather than with a regular
  // expression because the values are nested and may hold braces inside
  // strings, which no regex over this is going to get right.
  const start = text.indexOf("{");
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const char = text[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return _tryDecode(text.slice(start, i + 1));
    }
  }

  // Unterminated: a reply cut off mid-object. Closing it is worth one try,
  // since the action and its arguments usually came first.
  if (depth > 0) return _tryDecode(text.slice(start) + "}".repeat(depth));
  return null;
};

/** Whatever the model wrote around the JSON, with the JSON taken out. */
const _stripJson = (raw) => {
  const text = _unfence(String(raw ?? "")).trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return text;
  return (text.slice(0, start) + text.slice(end + 1)).trim();
};

const _firstString = (map, keys) => {
  for (const key of keys) {
    const value = map[key];
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed !== "" && trimmed !== "null") return trimmed;
      continue;
    }
    if (typeof value !== "object") return String(value);
  }
  return null;
};

/**
 * The arguments, whether they arrived nested under a parameters key or flat
 * alongside the action — both shapes turn up.
 */
const _parameters = (map) => {
  for (const key of PARAMETER_KEYS) {
    const value = map[key];
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
    if (typeof value === "string" && value.trim().startsWith("{")) {
      try {
        const decoded = JSON.parse(value);
        if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) return decoded;
      } catch (_error) {
        // Not JSON after all; fall through to the flat reading.
      }
    }
  }

  const reserved = new Set([...ACTION_KEYS, ...PARAMETER_KEYS, ...REPLY_KEYS, ...THOUGHT_KEYS]);
  return Object.entries(map).reduce((flat, [key, value]) => {
    if (!reserved.has(key)) flat[key] = value;
    return flat;
  }, {});
};

const parse = (raw) => {
  const text = String(raw ?? "");
  const map = _extractObject(text);
  if (!map) return AgentDecision.plainText(text);

  const thought = _firstString(map, THOUGHT_KEYS);
  const action = _firstString(map, ACTION_KEYS);
  const reply = _firstString(map, REPLY_KEYS);

  if (action && !NON_ACTIONS.has(action.toLowerCase())) {
    return AgentDecision.toolCall({
      raw: text,
      action,
      parameters: _parameters(map),
      thought,
    });
  }

  if (reply && reply.trim() !== "") {
    return AgentDecision.answer({ raw: text, reply: reply.trim(), thought });
  }

  // Valid JSON that says nothing useful. The prose around it, if any, is more
  // likely to be the answer than an empty envelope is.
  const prose = _stripJson(text);
  return AgentDecision.plainText(prose !== "" ? prose : text);
};

module.exports = { AgentDecision, parse };
