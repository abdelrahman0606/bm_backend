const axios = require("axios");

const { AgentProvider, AgentProviderError, ProviderReply } = require("../agentProvider");
const { ROLES } = require("../agentMessage");

/**
 * Any service that speaks the OpenAI chat-completions shape.
 *
 * That is one HTTP contract and a great many things behind it: OpenAI itself,
 * Groq, Together, and — the reason this exists — a model running on this
 * server. Ollama (`http://127.0.0.1:11434/v1`), llama.cpp's own server, LM
 * Studio and vLLM all answer `POST /chat/completions` with the same body, so
 * moving the assistant onto a downloaded model is a change to `config.env`
 * and nothing else.
 *
 * Stateless: the whole transcript is sent every turn, with real roles, so the
 * model sees who said what rather than being told in prose. A tool result
 * goes as a `tool`-shaped line only if the endpoint accepts one — many
 * local servers do not — so it is sent as a labelled `user` turn instead,
 * which every one of them accepts and which the prompt already explains.
 *
 * Native tool calling is deliberately not used. The contract in
 * `agentPrompt.js` is carried in the prompt so that every provider behaves the
 * same way and a model with no function-calling support is not a special
 * case; a provider that wanted to use the native API could override
 * `complete` and return the same `ProviderReply`.
 */
class OpenAiCompatibleProvider extends AgentProvider {
  constructor({
    baseUrl,
    model,
    apiKey = null,
    path = "/chat/completions",
    temperature = 0.1,
    maxTokens = 1024,
    timeout = 120000,
    headers = {},
    /**
     * Whether the endpoint understands `role: "tool"`. Off by default: a
     * local server that does not will answer 400, and a labelled user turn
     * works everywhere.
     */
    supportsToolRole = false,
    client = null,
  } = {}) {
    super({ name: OpenAiCompatibleProvider.providerName, model, keepsConversation: false });

    if (!baseUrl) {
      throw new Error(
        "The OpenAI-compatible provider needs a base URL. Set AI_OPENAI_BASE_URL in config.env.",
      );
    }
    if (!model) {
      throw new Error(
        "The OpenAI-compatible provider needs a model name. Set AI_OPENAI_MODEL in config.env.",
      );
    }

    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.path = path.startsWith("/") ? path : `/${path}`;
    this.temperature = temperature;
    this.maxTokens = maxTokens;
    this.supportsToolRole = Boolean(supportsToolRole);

    this._client =
      client ||
      axios.create({
        baseURL: this.baseUrl,
        timeout,
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          ...headers,
        },
      });
  }

  static get providerName() {
    return "openai";
  }

  async complete({ system, messages, conversationRef = null, signal = null }) {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new AgentProviderError("There is nothing to send.", { provider: this.name });
    }

    const payload = {
      model: this.model,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
      messages: [{ role: "system", content: system }, ...messages.map((m) => this._wire(m))],
      // Several local servers honour this and it is free insurance for the
      // contract; the ones that do not simply ignore it.
      response_format: { type: "json_object" },
    };

    let response;
    try {
      response = await this._client.post(this.path, payload, signal ? { signal } : undefined);
    } catch (error) {
      throw this._readableError(error);
    }

    const text = OpenAiCompatibleProvider._extractText(response.data);
    if (!text || text.trim() === "") {
      throw new AgentProviderError("The model answered with no text.", {
        statusCode: response.status,
        provider: this.name,
      });
    }

    return new ProviderReply({
      text,
      // Stateless: the transcript here is the conversation, so whatever the
      // caller stored is carried straight back.
      conversationRef,
      usage: response.data?.usage ?? null,
      raw: response.data,
    });
  }

  _wire(message) {
    if (message.role !== ROLES.TOOL) {
      return { role: message.role, content: message.content };
    }
    if (this.supportsToolRole) {
      return { role: "tool", name: message.name, content: message.content };
    }
    // The label is the same one the prompt tells the model to expect, so an
    // observation is never read as something the person typed.
    return { role: "user", content: `TOOL_RESULT(${message.name}): ${message.content}` };
  }

  async health() {
    try {
      // `/models` is part of the same shape and is what every local server
      // answers first; a 404 from one that does not have it still proves the
      // service is up, so only a transport failure counts as down.
      await this._client.get("/models");
      return { ok: true, provider: this.name, model: this.model, endpoint: this.baseUrl };
    } catch (error) {
      if (error.response) {
        return { ok: true, provider: this.name, model: this.model, endpoint: this.baseUrl };
      }
      return {
        ok: false,
        provider: this.name,
        model: this.model,
        endpoint: this.baseUrl,
        error: error.message,
      };
    }
  }

  describe() {
    return { ...super.describe(), endpoint: `${this.baseUrl}${this.path}` };
  }

  static _extractText(body) {
    if (!body || typeof body !== "object") return null;

    const choice = Array.isArray(body.choices) ? body.choices[0] : null;
    if (choice) {
      const content = choice.message?.content ?? choice.text;
      if (typeof content === "string" && content.trim() !== "") return content;
      // Some servers answer in content parts rather than a string.
      if (Array.isArray(content)) {
        const joined = content
          .map((part) => (typeof part === "string" ? part : part?.text))
          .filter((part) => typeof part === "string")
          .join("");
        if (joined.trim() !== "") return joined;
      }
    }

    // Ollama's own `/api/chat` shape, in case the base URL points at it.
    if (body.message && typeof body.message.content === "string") return body.message.content;
    if (typeof body.response === "string") return body.response;

    return null;
  }

  _readableError(error) {
    const status = error.response?.status ?? null;
    const data = error.response?.data;
    const detail =
      (data && typeof data === "object" && (data.error?.message || data.message || data.error)) ||
      null;

    if (detail) {
      return new AgentProviderError(String(detail), { statusCode: status, provider: this.name });
    }

    if (error.code === "ECONNREFUSED" || error.code === "ENOTFOUND") {
      return new AgentProviderError(
        `Could not reach the model at ${this.baseUrl}. Is it running?`,
        { provider: this.name, cause: error },
      );
    }

    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
      return new AgentProviderError("The model took too long to answer. Try again.", {
        provider: this.name,
        cause: error,
      });
    }

    return new AgentProviderError(
      status === null ? error.message || "The model failed." : `The model failed (${status}).`,
      { statusCode: status, provider: this.name, cause: error },
    );
  }
}

module.exports = { OpenAiCompatibleProvider };
