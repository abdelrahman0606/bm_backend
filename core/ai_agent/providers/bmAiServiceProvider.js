const axios = require("axios");

const { AgentProvider, AgentProviderError, ProviderReply } = require("../agentProvider");
const { ROLES } = require("../agentMessage");

/**
 * The AI chat service that already runs beside this backend, in its own
 * project: text in, text out, with the conversation kept on its side.
 *
 * ## The contract
 *
 * `POST {baseUrl}{messagePath}`
 *
 * ```json
 * {"message": "how many companies do we have?", "chatId": "6ef8f1b1-…"}
 * ```
 *
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "type": "text",
 *     "reply": "{\"action\":\"count_companies\",…}",
 *     "children": [{"text": "…", "type": "div", "index": 0}],
 *     "chatId": "c8181029-…"
 *   }
 * }
 * ```
 *
 * ## Why this one is different
 *
 * The endpoint takes **one message**, not a transcript: the service keeps the
 * conversation itself and addresses it by `chatId`. That inverts how the rest
 * of the runtime works, where the transcript is held here and sent whole — so
 * the adapting happens in this file rather than in `AgentRunner`, which goes
 * on passing the transcript it holds.
 *
 * What follows from it:
 *
 *  * **Only the newest line goes on the wire.** The runner appends exactly
 *    one message before each round trip — the user's turn, or a tool's result
 *    — and everything before it the service already has.
 *  * **The instructions ride on the first message of a conversation**, ahead
 *    of the first question, rather than being a turn of their own. Sending
 *    them separately would cost a round trip and an answer nobody reads.
 *  * **`chatId` comes from the service, never from here.** It is returned as
 *    `conversationRef` and stored on the chat, because the service may move a
 *    conversation to a new id — losing it would silently start a fresh
 *    conversation mid-chat, with the instructions gone.
 *  * **A tool result is labelled**, as `TOOL_RESULT(tool_name): {…}`, because
 *    the service has one role for everything we send. Without the label the
 *    model would read a company record as something the user typed, and the
 *    prompt says so explicitly.
 */
class BmAiServiceProvider extends AgentProvider {
  constructor({
    baseUrl,
    messagePath = "/ai/message",
    model = null,
    timeout = 60000,
    headers = {},
    client = null,
  } = {}) {
    super({ name: BmAiServiceProvider.providerName, model, keepsConversation: true });

    if (!baseUrl) {
      throw new Error(
        "The AI service provider needs a base URL. Set AI_SERVICE_BASE_URL in config.env.",
      );
    }

    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.messagePath = messagePath.startsWith("/") ? messagePath : `/${messagePath}`;

    this._client =
      client ||
      axios.create({
        baseURL: this.baseUrl,
        timeout,
        headers: { "Content-Type": "application/json", ...headers },
      });
  }

  static get providerName() {
    return "bm_ai";
  }

  async complete({ system, messages, reminder = null, conversationRef = null, signal = null }) {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new AgentProviderError("There is nothing to send.", { provider: this.name });
    }

    const latest = messages[messages.length - 1];
    if (latest.role === ROLES.ASSISTANT) {
      // The model's own turn is already in the service's history. Sending it
      // back would have it answer itself.
      throw new AgentProviderError(
        "The newest message is the model's own turn; there is nothing to ask.",
        { provider: this.name },
      );
    }

    const isNewConversation = !conversationRef;

    let response;
    try {
      response = await this._client.post(
        this.messagePath,
        {
          message: this._wireMessage({ system, latest, isNewConversation, reminder }),
          ...(conversationRef ? { chatId: conversationRef } : {}),
        },
        signal ? { signal } : undefined,
      );
    } catch (error) {
      throw this._readableError(error);
    }

    const body = response.data;

    // An envelope that says it failed carries the reason; a transport that
    // returned 200 would otherwise look like success with no text.
    if (body && typeof body === "object" && body.success === false) {
      throw new AgentProviderError(
        BmAiServiceProvider._messageFrom(body) || "The assistant service refused the request.",
        { statusCode: response.status, provider: this.name },
      );
    }

    const nextRef = BmAiServiceProvider._conversationRefOf(body) || conversationRef;
    // Before the text is read at all: sometimes this service answers with a
    // piece of its own page instead of the model's message.
    const furniture = BmAiServiceProvider._pageFurnitureOf(body);
    if (furniture !== null) {
      throw new AgentProviderError(
        `The assistant service answered with a heading from its own page ` +
          `("${furniture}") instead of the model's message. The turn was not ` +
          `answered; ask again.`,
        { statusCode: response.status, provider: this.name },
      );
    }

    const text = BmAiServiceProvider._extractText(body);

    if (!text || text.trim() === "") {
      throw new AgentProviderError(
        'The assistant service answered with no text. Expected {"success":true,"data":{"reply":"…"}}.',
        { statusCode: response.status, provider: this.name },
      );
    }

    return new ProviderReply({ text, conversationRef: nextRef, raw: body });
  }

  /** The one string the endpoint takes. */
  _wireMessage({ system, latest, isNewConversation, reminder }) {
    const content =
      latest.role === ROLES.TOOL
        ? `TOOL_RESULT(${latest.name}): ${latest.content}`
        : latest.content;

    if (isNewConversation) {
      return `${system}\n\n# The first thing to answer\n\n${content}`;
    }

    // Every turn after the first re-states the contract and the tool names.
    // The catalogue itself went out once, on the first message, and the
    // service's own history is the only thing keeping it in context — a long
    // chat can push it out, and when it does the model starts answering that
    // it has no way to do something it has a tool for.
    if (!reminder) return content;
    return `${content}\n\n${reminder}`;
  }

  async health() {
    return {
      ok: true,
      provider: this.name,
      model: this.model,
      endpoint: `${this.baseUrl}${this.messagePath}`,
    };
  }

  describe() {
    return { ...super.describe(), endpoint: `${this.baseUrl}${this.messagePath}` };
  }

  static _conversationRefOf(body) {
    const data = body && typeof body === "object" ? body.data : null;
    if (data && typeof data === "object" && typeof data.chatId === "string") {
      const id = data.chatId.trim();
      if (id !== "") return id;
    }
    return null;
  }

  /**
   * The model's reply.
   *
   * `data.reply` is the contract. `data.children` is the same text split for
   * rendering, and is read only as a fallback — joining it back together
   * gives the reply when `reply` itself is missing.
   */
  /**
   * The heading this answer is made of, when that is all it is made of.
   *
   * This service reads its answer off a rendered page, and that read can land
   * on the wrong node: a turn comes back as
   * `{"type":"text","reply":"ChatGPT","children":[{"text":"ChatGPT","type":"h4"}]}`
   * — the page's own title, labelled as a heading, where the model's message
   * should be. A real message comes back in a `div`.
   *
   * Worth refusing rather than passing on, because the word is a plausible
   * sentence. It reached the person as the assistant's considered answer to
   * "create a company called test company": one word, no tools run, nothing
   * created, and nothing to say what had gone wrong.
   *
   * Returns the heading's text, or null when the answer is a real one.
   */
  static _pageFurnitureOf(body) {
    const children = body && typeof body === "object" ? body.data?.children : null;
    if (!Array.isArray(children) || children.length === 0) return null;

    const isHeading = (child) =>
      child && typeof child === "object" && /^h[1-6]$/i.test(String(child.type || ""));

    if (!children.every(isHeading)) return null;

    const text = children
      .map((child) => child.text)
      .filter((value) => typeof value === "string")
      .join(" ")
      .trim();

    return text === "" ? null : text;
  }

  static _extractText(body) {
    if (typeof body === "string") return body;
    if (!body || typeof body !== "object") return null;

    const data = body.data;
    if (typeof data === "string" && data.trim() !== "") return data;
    if (!data || typeof data !== "object") return null;

    const reply = data.reply;
    if (typeof reply === "string" && reply.trim() !== "") return reply;

    // `"type": "json"` — the service parsed our envelope for us and sends it
    // back as a real object. Encoding it again hands the parser exactly what
    // the model wrote, which is better than reading it out of `children`:
    // that is a rendering split, and joining it back is a reconstruction.
    if (reply && typeof reply === "object") {
      const encoded = JSON.stringify(reply);
      if (encoded && encoded !== "{}" && encoded !== "[]") return encoded;
    }

    if (Array.isArray(data.children)) {
      const joined = data.children
        .filter((child) => child && typeof child === "object")
        .map((child) => child.text)
        .filter((text) => typeof text === "string")
        .join("\n")
        .trim();
      if (joined !== "") return joined;
    }

    return null;
  }

  static _messageFrom(body) {
    for (const key of ["message", "error", "detail"]) {
      const value = body[key];
      if (typeof value === "string" && value.trim() !== "") return value;
    }
    return null;
  }

  _readableError(error) {
    const status = error.response?.status ?? null;
    const data = error.response?.data;

    if (data && typeof data === "object") {
      const message = BmAiServiceProvider._messageFrom(data);
      if (message) {
        return new AgentProviderError(message, { statusCode: status, provider: this.name });
      }
    }

    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
      return new AgentProviderError("The assistant took too long to answer. Try again.", {
        statusCode: status,
        provider: this.name,
        cause: error,
      });
    }

    if (error.code === "ECONNREFUSED" || error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") {
      return new AgentProviderError("Could not reach the assistant service.", {
        provider: this.name,
        cause: error,
      });
    }

    return new AgentProviderError(
      status === null
        ? error.message || "The assistant service failed."
        : `The assistant service failed (${status}).`,
      { statusCode: status, provider: this.name, cause: error },
    );
  }
}

module.exports = { BmAiServiceProvider };
