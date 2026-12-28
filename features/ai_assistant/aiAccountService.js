const axios = require("axios");

const ApiError = require("../../utils/apiError");
const { configuredProviderName } = require("../../core/ai_agent/providers/providerFactory");
const { BmAiServiceProvider } = require("../../core/ai_agent/providers/bmAiServiceProvider");

/**
 * The account the AI service is signed in to.
 *
 * The browser is in the other project, which cannot tell who is a master. So
 * it answers only this backend, which proves itself with AI_SERVICE_KEY. The
 * session passes through here and is not stored or logged.
 */

// It opens a page to ask who is signed in, and may have to start the browser.
const TIMEOUT_MS = 90000;

const call = async (method, data) => {
  // Another model has no account to sign in to.
  if (configuredProviderName() !== BmAiServiceProvider.providerName) {
    throw new ApiError("The configured AI provider does not use a signed-in account.", 409);
  }
  const base = (process.env.AI_SERVICE_BASE_URL || "").trim().replace(/\/+$/, "");
  const key = (process.env.AI_SERVICE_KEY || "").trim();
  if (!base || !key) {
    throw new ApiError(`${base ? "AI_SERVICE_KEY" : "AI_SERVICE_BASE_URL"} is not set in config.env on this server.`, 503);
  }

  let response;
  try {
    response = await axios.request({
      method,
      url: `${base}/ai/account`,
      data,
      headers: { "x-service-key": key },
      timeout: TIMEOUT_MS,
      validateStatus: () => true,
    });
  } catch (error) {
    // The axios error holds the request, and the request holds the session.
    const late = ["ECONNABORTED", "ETIMEDOUT"].includes(error.code);
    throw new ApiError(late ? "The AI server took too long to answer. Try again." : "Could not reach the AI server.", 502);
  }

  const body = response.data;
  if (response.status === 200 && body && body.data) return body.data;
  if (response.status === 404) {
    throw new ApiError("The AI server does not have the account feature yet. Update it.", 502);
  }
  // A 401 or 403 from there is about the two servers, not about the person,
  // and the app would answer a 401 by signing them in again.
  const status = [400, 422, 503].includes(response.status) ? response.status : 502;
  const message = body && typeof body.message === "string" ? body.message : null;
  throw new ApiError(message || `The AI server failed (${response.status}).`, status);
};

module.exports = {
  getAccount: () => call("GET"),
  connectAccount: (cookies) => call("PUT", { cookies }),
  disconnectAccount: () => call("DELETE"),
};
