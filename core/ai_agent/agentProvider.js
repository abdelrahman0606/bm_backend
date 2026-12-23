/**
 * The model behind the assistant.
 *
 * One method, because that is genuinely all the contract needs: text in, text
 * out. Everything else — the tool catalogue, the output contract, the loop —
 * is built on top of it, which is also what keeps the model swappable. A
 * different service, a model downloaded onto this server, or a fake in a
 * test, is one class in `providers/` and one line in the factory.
 *
 * Two kinds exist, and the difference is the only thing the runtime cares
 * about:
 *
 *  * **Stateless** (`keepsConversation === false`) — the whole transcript is
 *    sent every turn. An OpenAI-compatible endpoint, a local llama.cpp or
 *    Ollama server, anything with a `messages` array.
 *  * **Conversation-keeping** (`keepsConversation === true`) — the service
 *    holds the history and is addressed by a conversation id. Only what is
 *    new goes on the wire, so the instructions ride on the first message of a
 *    conversation and a reminder goes with every turn after it.
 *
 * `AgentRunner` does not branch on this: it passes the whole transcript and
 * the conversation reference, and a provider takes what it needs.
 */

/** The model could not be reached, or answered with nothing. */
class AgentProviderError extends Error {
  constructor(message, { statusCode = null, provider = null, cause = null } = {}) {
    super(message || "The assistant service failed.");
    this.name = "AgentProviderError";
    this.statusCode = statusCode;
    this.provider = provider;
    this.cause = cause;
  }
}

/**
 * What a provider answered.
 *
 * `conversationRef` is the service's own id for the conversation, carried
 * back so the caller can store it — a conversation-keeping service may move a
 * conversation to a new id, and losing that would silently start a fresh one
 * mid-chat, with the instructions gone.
 */
class ProviderReply {
  constructor({ text, conversationRef = null, usage = null, raw = null }) {
    this.text = String(text ?? "");
    this.conversationRef = conversationRef;
    this.usage = usage;
    this.raw = raw;
    Object.freeze(this);
  }
}

class AgentProvider {
  /**
   * @param {object} options
   * @param {string} options.name   How this provider is named in logs and in
   *                                `AI_PROVIDER`.
   * @param {string} options.model  The model it is talking to, for reporting.
   * @param {boolean} options.keepsConversation
   */
  constructor({ name, model = null, keepsConversation = false } = {}) {
    if (!name) throw new Error("A provider needs a name.");
    this.name = name;
    this.model = model;
    this.keepsConversation = Boolean(keepsConversation);
  }

  /**
   * Answers `messages`, which never include the system turn — `system` is
   * passed apart so a provider that takes one natively can use it.
   *
   * @param {object} request
   * @param {string} request.system            The instructions.
   * @param {Array}  request.messages          The transcript, oldest first.
   * @param {string} [request.reminder]        A one-paragraph restatement of
   *   the contract and the tool names. A stateless provider is sent the whole
   *   transcript every turn and has no use for it. A conversation-keeping one
   *   does: the instructions went out once, and nothing stops that turn from
   *   falling out of the model's effective context later in a long chat — at
   *   which point it starts answering that it has no way to do things it has
   *   fifteen tools for. Re-anchoring costs a few hundred bytes a turn.
   * @param {string|null} [request.conversationRef]
   * @param {AbortSignal} [request.signal]
   * @returns {Promise<ProviderReply>}
   */
  // eslint-disable-next-line no-unused-vars
  async complete(request) {
    throw new Error(`${this.name} does not implement complete().`);
  }

  /**
   * Whether the provider looks usable — configuration present, service
   * reachable. Reported by the status endpoint so a misconfiguration is
   * visible before somebody asks a question and gets a timeout.
   */
  async health() {
    return { ok: true, provider: this.name, model: this.model };
  }

  describe() {
    return {
      provider: this.name,
      model: this.model,
      keepsConversation: this.keepsConversation,
    };
  }
}

module.exports = { AgentProvider, AgentProviderError, ProviderReply };
