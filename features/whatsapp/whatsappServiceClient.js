const axios = require("axios");

/**
 * The WhatsApp service, as this backend calls it.
 *
 * The sessions people link live in the service on port 6060, which holds the
 * browsers they run in. (`features/whatsapp` here has an older session manager
 * of its own; the app does not use it, and nobody's phone is linked to it.)
 *
 * Every call carries the caller's own bearer token. Both servers verify the
 * same tokens, so the service applies its own rules about who may send from
 * which session, and nothing on this side has to be trusted to repeat them.
 */

const FIND_TIMEOUT_MS = 45000;
const SEND_TIMEOUT_MS = 60000;

class WhatsappServiceError extends Error {
  constructor(message, { code = null, statusCode = null, uncertain = false } = {}) {
    super(message);
    this.name = "WhatsappServiceError";
    this.code = code;
    this.statusCode = statusCode;
    /** Whether the request may have been carried out all the same. */
    this.uncertain = uncertain;
  }
}

/**
 * Where the service is. It is the same project as the `bm_ai` model service,
 * so that address is the default and most installations set nothing.
 */
const _configuredBaseUrl = () =>
  (process.env.WHATSAPP_SERVICE_BASE_URL || process.env.AI_SERVICE_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "");

/** Failures that happen before anything has reached the service. */
const NEVER_ARRIVED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

const _readable = (error, { sending }) => {
  const status = error.response?.status ?? null;
  const body = error.response?.data;

  if (!error.response) {
    return NEVER_ARRIVED.has(error.code)
      ? new WhatsappServiceError("The WhatsApp service is not reachable right now.", {
          code: "UNREACHABLE",
        })
      : new WhatsappServiceError("The WhatsApp service did not answer in time.", {
          code: "NO_ANSWER",
          uncertain: sending,
        });
  }

  const said = [body?.message, body?.error].filter((part) => typeof part === "string" && part);
  return new WhatsappServiceError(
    said.join(": ") || `The WhatsApp service failed (${status}).`,
    // The service answers 500 for anything thrown while sending, including
    // things thrown after WhatsApp had already taken the message. NOT_SENT is
    // the exception: it looked, and the message was never created.
    {
      code: body?.code || null,
      statusCode: status,
      uncertain: sending && status >= 500 && body?.code !== "NOT_SENT",
    },
  );
};

/**
 * @param {string} options.authorization  The caller's `Authorization` header.
 */
const createWhatsappServiceClient = ({ authorization, baseUrl = null, http = axios } = {}) => {
  const request = async (method, path, { params, data, timeout = FIND_TIMEOUT_MS, sending = false }) => {
    const base = baseUrl || _configuredBaseUrl();
    if (!base) {
      throw new WhatsappServiceError(
        "WhatsApp is not configured on this server: set WHATSAPP_SERVICE_BASE_URL in config.env.",
        { code: "NOT_CONFIGURED" },
      );
    }
    if (!authorization) {
      throw new WhatsappServiceError("WhatsApp needs a signed-in user.", { code: "NO_TOKEN" });
    }

    try {
      const response = await http.request({
        method,
        url: `${base}/whatsapp${path}`,
        params,
        data,
        timeout,
        headers: { Authorization: authorization },
        // The token is for this service and must not follow a redirect.
        maxRedirects: 0,
      });
      return response.data;
    } catch (error) {
      throw _readable(error, { sending });
    }
  };

  return {
    /** The sessions the caller owns or was given access to. */
    listSessions: async () => {
      const body = await request("get", "", { params: { page: 1, limit: 50 } });
      return Array.isArray(body?.data) ? body.data : [];
    },

    /** Who a name, a phone number or a chat id refers to on a session. */
    findRecipients: async ({ sessionId, query, limit = 8 }) => {
      const body = await request("get", "/recipients", { params: { sessionId, query, limit } });
      return {
        matchedBy: body?.matchedBy ?? null,
        phone: body?.phone ?? null,
        recipients: Array.isArray(body?.recipients) ? body.recipients : [],
      };
    },

    sendText: async ({ sessionId, chatId, text }) => {
      const body = await request("post", "/messages", {
        data: { sessionId, chatId, text },
        timeout: SEND_TIMEOUT_MS,
        sending: true,
      });
      return { messageId: body?.messages?.[0]?.messageId ?? null };
    },
  };
};

module.exports = { createWhatsappServiceClient, WhatsappServiceError };
