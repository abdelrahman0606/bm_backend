const axios = require("axios");
const ApiError = require("../../../utils/apiError");
const { OUTCOME, ACTION_TYPES } = require("../scheduledTaskConstants");

/**
 * Calling one of our own endpoints later.
 *
 *   { service: "bm", method: "POST", path: "/companies", query: {}, body: {} }
 *
 * The request goes over HTTP with a token of the person's own, so the route's
 * validation and permission checks are the ones that apply. A path, never an
 * address: this server must not be made to call somewhere of the caller's
 * choosing.
 */

const METHODS = Object.freeze({ GET: "read", POST: "create", PUT: "update", PATCH: "update", DELETE: "delete" });

const TIMEOUT_MS = 90 * 1000;

const SERVICES = Object.freeze({
  /** This backend. */
  bm: () => `http://127.0.0.1:${process.env.PORT || 8000}/api/v1`,
  /** The service the WhatsApp sessions and the AI pages live in. */
  whatsapp: () =>
    (process.env.WHATSAPP_SERVICE_BASE_URL || process.env.AI_SERVICE_BASE_URL || "").trim().replace(/\/+$/, ""),
});

/** Signing in is not a task, and a task that makes tasks has no end. */
const FORBIDDEN = [/^\/auth(\/|$)/i, /^\/scheduled-tasks(\/|$)/i];

/** A plain path and nothing that could leave the base it is put on. */
const _checkedPath = (value) => {
  const path = String(value ?? "").trim();
  if (!/^(\/[A-Za-z0-9._~@:+-]+)+\/?$/.test(path) || path.split("/").some((part) => part === "." || part === "..")) {
    throw new ApiError('action.path must be a plain path such as "/companies". Put the query in action.query.', 400);
  }
  if (FORBIDDEN.some((pattern) => pattern.test(path))) {
    throw new ApiError(`${path} cannot be scheduled.`, 400);
  }
  return path;
};

const _object = (value, name) => {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new ApiError(`${name} must be an object.`, 400);
  return value;
};

const prepare = async (input) => {
  const service = String(input.service || "bm").trim().toLowerCase();
  if (!Object.hasOwn(SERVICES, service)) {
    throw new ApiError(`action.service must be one of: ${Object.keys(SERVICES).join(", ")}.`, 400);
  }
  const method = String(input.method || "").trim().toUpperCase();
  if (!Object.hasOwn(METHODS, method)) {
    throw new ApiError(`action.method must be one of: ${Object.keys(METHODS).join(", ")}.`, 400);
  }
  const path = _checkedPath(input.path);

  return {
    name: `${method} ${path}`,
    operation: METHODS[method],
    title: `${method} ${path}`,
    payload: {
      service,
      method,
      path,
      query: _object(input.query, "action.query"),
      body: _object(input.body, "action.body"),
    },
  };
};

/** Why a route said no: its message, or the first thing its validator found. */
const _reasonIn = (body) => {
  const first = Array.isArray(body?.errors) ? body.errors[0] : null;
  const said = body?.message ?? (first ? [first.path, first.msg].filter(Boolean).join(": ") : null);
  return typeof said === "string" ? `: ${said}` : "";
};

/** Failures from before the request arrived anywhere. */
const NEVER_ARRIVED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

const run = async ({ payload, identity, http = axios }) => {
  const base = SERVICES[payload.service]?.();
  if (!base) return { outcome: OUTCOME.FAILED, summary: `The ${payload.service} service has no address configured.` };

  const { method } = payload;
  try {
    const response = await http.request({
      method,
      url: `${base}${_checkedPath(payload.path)}`,
      params: payload.query,
      ...(method === "GET" ? {} : { data: payload.body }),
      headers: { Authorization: identity.authorization },
      timeout: TIMEOUT_MS,
      maxRedirects: 0,
    });
    return { outcome: OUTCOME.OK, summary: `${response.status}${_reasonIn(response.data)}` };
  } catch (error) {
    const status = error.response?.status;
    if (!status) {
      const certain = NEVER_ARRIVED.has(error.code) || method === "GET";
      return {
        outcome: certain ? OUTCOME.FAILED : OUTCOME.UNCERTAIN,
        retryable: certain,
        summary: certain ? "The service could not be reached." : "The service did not answer in time.",
      };
    }
    const summary = `${status}${_reasonIn(error.response.data)}`;
    // Turned away at the door, so nothing was done.
    if (status === 429 || status === 503) return { outcome: OUTCOME.FAILED, retryable: true, summary };
    // Broke somewhere inside, which may have been after the change was made.
    if (status >= 500 && method !== "GET") return { outcome: OUTCOME.UNCERTAIN, summary };
    return { outcome: OUTCOME.FAILED, retryable: status >= 500, summary };
  }
};

module.exports = { type: ACTION_TYPES.API_CALL, prepare, run };
