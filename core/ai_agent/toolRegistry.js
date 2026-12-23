const { describeTool } = require("./agentTool");

/**
 * Everything the assistant is allowed to do, in one place.
 *
 * The registry is the single source for both halves of the contract: the
 * catalogue the model is shown, and the lookup the runner does when the model
 * names a tool. They cannot drift, because there is only one list.
 *
 * A registry is built per request, because what a tool may reach depends on
 * who is asking — the actor is closed over by the handlers, not read out of a
 * global.
 */
class ToolRegistry {
  constructor() {
    this._tools = new Map();
  }

  /**
   * Registering the same name twice is a programming error, not a late
   * surprise: the second tool would be unreachable and the model would be
   * shown a catalogue that does not match what runs.
   */
  register(tool) {
    if (this._tools.has(tool.name)) {
      throw new Error(`A tool named "${tool.name}" is already registered.`);
    }
    this._tools.set(tool.name, tool);
    return this;
  }

  registerAll(tools) {
    (tools || []).forEach((tool) => this.register(tool));
    return this;
  }

  clear() {
    this._tools.clear();
    return this;
  }

  find(name) {
    if (!name) return null;

    const direct = this._tools.get(name);
    if (direct) return direct;

    // Models reach for a near-miss of a name they have been shown — a dot for
    // an underscore, or a plural. Matching that costs one lookup and saves a
    // whole wasted step.
    const normalized = ToolRegistry.normalize(name);
    for (const [key, tool] of this._tools) {
      if (ToolRegistry.normalize(key) === normalized) return tool;
    }
    return null;
  }

  static normalize(name) {
    return String(name).toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  get tools() {
    return [...this._tools.values()];
  }

  get names() {
    return [...this._tools.keys()];
  }

  get size() {
    return this._tools.size;
  }

  get isEmpty() {
    return this._tools.size === 0;
  }

  /** The catalogue as a plain array, for a discovery endpoint. */
  describeAll() {
    return this.tools.map(describeTool);
  }

  /**
   * The catalogue as it goes into the system prompt.
   *
   * JSON rather than prose: the model has to answer in JSON naming these
   * parameters, and showing it the same shape it must produce is what keeps
   * the argument names right.
   */
  describe() {
    return JSON.stringify(this.describeAll(), null, 2);
  }
}

module.exports = { ToolRegistry };
