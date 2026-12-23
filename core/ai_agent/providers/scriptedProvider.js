const { AgentProvider, AgentProviderError, ProviderReply } = require("../agentProvider");

/**
 * A provider that answers from a list written in advance.
 *
 * This is what makes the loop testable without a model: a test hands it the
 * exact envelopes a model would send — a tool call, then an answer — and
 * asserts on what the runner did with them. It also stands in as a sanity
 * check in a deployment with no AI service configured at all, where it is
 * better to answer "no model is configured" than to time out.
 *
 * Every call it receives is recorded on `calls`, so a test can assert that
 * the catalogue, the reminder and the transcript went out as expected.
 */
class ScriptedProvider extends AgentProvider {
  constructor({ replies = [], conversationRef = null, keepsConversation = false } = {}) {
    super({ name: ScriptedProvider.providerName, model: "scripted", keepsConversation });
    this.replies = [...replies];
    this.calls = [];
    this._conversationRef = conversationRef;
    this._index = 0;
  }

  static get providerName() {
    return "scripted";
  }

  async complete({ system, messages, reminder = null, conversationRef = null }) {
    this.calls.push({ system, messages: [...messages], reminder, conversationRef });

    if (this._index >= this.replies.length) {
      throw new AgentProviderError(
        `The scripted provider has no reply number ${this._index + 1}.`,
        { provider: this.name },
      );
    }

    const next = this.replies[this._index];
    this._index += 1;

    const text = typeof next === "function" ? next({ system, messages, reminder }) : next;

    return new ProviderReply({
      text: typeof text === "string" ? text : JSON.stringify(text),
      conversationRef: this._conversationRef || conversationRef,
    });
  }

  get lastCall() {
    return this.calls[this.calls.length - 1] || null;
  }

  reset() {
    this._index = 0;
    this.calls = [];
  }
}

module.exports = { ScriptedProvider };
