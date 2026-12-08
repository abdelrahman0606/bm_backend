const axios = require("axios");

/**
 * The one HTTP client every network call goes through, and the one place a
 * network's error becomes something a user can read.
 *
 * Why this is not just `axios` at each call site:
 *
 * **Redaction.** Every one of these requests carries a bearer token, and
 * axios puts the whole request config on the error it throws. Logging that
 * error — which something always eventually does — writes an access token to
 * disk. So errors are converted here, immediately, into a plain object that
 * cannot carry one, and the conversion is the only thing callers see.
 *
 * **Translation.** `{"error":{"code":190,"error_subcode":460}}` is not a
 * message. The networks each have their own error envelope and their own way
 * of saying "your grant died", "you are rate limited" and "that caption is
 * too long", and the difference matters: the first needs the user to
 * reconnect, the second is worth retrying automatically, the third will never
 * succeed however many times it is tried. `classify` makes that call once.
 *
 * **Retryability is decided here, not guessed by the UI.** A target whose
 * failure is not retryable does not offer a retry button, because offering
 * one that cannot work is how somebody retries twenty times.
 */

/** Generous: a video upload to YouTube is not a fast request. */
const DEFAULT_TIMEOUT_MS = Number(process.env.SOCIAL_HTTP_TIMEOUT_MS || 120000);

const client = axios.create({
  timeout: DEFAULT_TIMEOUT_MS,
  maxContentLength: 512 * 1024 * 1024,
  maxBodyLength: 512 * 1024 * 1024,
  // Never throw on a status: every response is classified below, so a 400
  // from a network is data, not an exception.
  validateStatus: null,
});

/** Anything that looks like a credential, gone before a message is kept. */
const redact = (text) =>
  String(text || "")
    .replace(/(access_?token|refresh_?token|client_secret|bearer)[=:"\s]+[\w.\-~+/]+/gi, "$1=[redacted]")
    .slice(0, 2000);

/**
 * A network's own wording for what went wrong, dug out of whichever envelope
 * it uses. Returns null when the body says nothing useful, so the caller can
 * fall back to the status.
 */
const messageOf = (body) => {
  if (!body) return null;
  if (typeof body === "string") return redact(body);

  // Meta (Facebook, Instagram)
  if (body.error && typeof body.error === "object") {
    const error = body.error;
    const parts = [
      error.error_user_msg,
      error.message,
      error.error_user_title,
    ].filter(Boolean);
    if (parts.length) return redact(parts[0]);
  }

  // X
  if (body.detail) return redact(body.detail);
  if (Array.isArray(body.errors) && body.errors.length) {
    const first = body.errors[0];
    return redact(first.detail || first.message || JSON.stringify(first));
  }

  // TikTok
  if (body.error && typeof body.error === "string") {
    return redact(body.error_description || body.error);
  }
  if (body.error_description) return redact(body.error_description);

  // LinkedIn
  if (body.message) return redact(body.message);

  // Google / YouTube
  if (body.error_summary) return redact(body.error_summary);

  return null;
};

/** The network's own code, for the history and for support conversations. */
const codeOf = (body, status) => {
  if (!body || typeof body !== "object") return status ? `http_${status}` : null;

  if (body.error && typeof body.error === "object") {
    const { code, error_subcode: sub, type } = body.error;
    if (code != null) return sub != null ? `${code}.${sub}` : String(code);
    if (type) return String(type);
  }
  if (body.error && typeof body.error === "string") return body.error;
  if (body.serviceErrorCode != null) return String(body.serviceErrorCode);
  if (Array.isArray(body.errors) && body.errors[0]?.code != null) {
    return String(body.errors[0].code);
  }
  return status ? `http_${status}` : null;
};

/**
 * Meta subcodes that mean "the grant is gone", as opposed to the generic 190
 * which can also mean a malformed token.
 */
const META_GRANT_SUBCODES = new Set([458, 459, 460, 463, 464, 467, 492]);

/**
 * What a failure is, in the three terms anything downstream acts on.
 *
 * `needsConsent` puts the account into `expired`/`revoked` and tells the user
 * to reconnect. `isRetryable` is what makes the worker try again and what
 * makes the client offer a retry. Everything else is a permanent refusal and
 * says so.
 */
const classify = ({ status, body }) => {
  const message = messageOf(body);
  const code = codeOf(body, status);

  const metaError = body && typeof body.error === "object" ? body.error : null;
  const metaCode = metaError?.code;
  const metaSub = metaError?.error_subcode;

  // A dead or revoked grant. Nothing retried will fix it; the user must
  // reconnect, which is a different instruction from "try again".
  const needsConsent =
    status === 401 ||
    metaCode === 190 ||
    metaCode === 102 ||
    META_GRANT_SUBCODES.has(metaSub) ||
    code === "invalid_grant" ||
    code === "access_denied";

  // A grant that works but is missing a permission. Also not retryable, and
  // also the user's to fix — with a wider scope rather than a reconnect.
  const needsWiderAccess =
    (status === 403 && !needsConsent) || metaCode === 200 || metaCode === 10;

  // Worth trying again: rate limits, the network being briefly unwell, and
  // the transport failing before a response existed at all.
  const isRetryable =
    status === 429 ||
    status === 408 ||
    (status >= 500 && status <= 599) ||
    status === 0 ||
    metaCode === 1 ||
    metaCode === 2 ||
    metaCode === 4 ||
    metaCode === 17 ||
    metaCode === 32 ||
    metaCode === 341 ||
    metaCode === 613;

  return {
    message:
      message ||
      (status === 0
        ? "The network could not be reached."
        : `The network refused the request (${status}).`),
    code,
    status,
    needsConsent: Boolean(needsConsent),
    needsWiderAccess: Boolean(needsWiderAccess),
    isRetryable: Boolean(isRetryable) && !needsConsent && !needsWiderAccess,
  };
};

/**
 * Makes one request and returns `{ok, status, data}` or `{ok:false, failure}`.
 *
 * Never throws for a network condition, which is what lets the publisher
 * treat "the post was refused" and "the post timed out" as the same kind of
 * outcome with different retryability, instead of one being a value and the
 * other an exception.
 */
const request = async (config) => {
  let response;
  try {
    response = await client.request({ ...config, validateStatus: null });
  } catch (error) {
    // No response at all: DNS, TLS, a dropped socket, our own timeout.
    return {
      ok: false,
      status: 0,
      failure: classify({
        status: 0,
        body: {
          error_description: redact(error.message || "The request failed."),
          error: error.code || "transport_error",
        },
      }),
    };
  }

  const { status, data, headers } = response;

  // Headers are returned, lower-cased, because two of the six networks answer
  // with the thing we need in one: LinkedIn puts a new post's id in
  // `x-restli-id` and leaves the body empty, and Google's resumable upload
  // puts the upload address in `location`. Reading them from the response
  // rather than guessing is the difference between a working publish and a
  // post whose id we never learn.
  const lowered = {};
  Object.entries(headers || {}).forEach(([key, value]) => {
    lowered[String(key).toLowerCase()] = value;
  });

  if (status >= 200 && status < 300) {
    return { ok: true, status, data, headers: lowered };
  }

  return {
    ok: false,
    status,
    data,
    headers: lowered,
    failure: classify({ status, body: data }),
  };
};

/** `request`, but a failure throws the classified object. For call sites
 * where a failure genuinely cannot be carried on from — a token exchange. */
const requestOrThrow = async (config) => {
  const result = await request(config);
  if (result.ok) return result.data;
  const error = new Error(result.failure.message);
  Object.assign(error, result.failure);
  error.isSocialNetworkFailure = true;
  throw error;
};

module.exports = {
  client,
  request,
  requestOrThrow,
  classify,
  redact,
  messageOf,
  codeOf,
  DEFAULT_TIMEOUT_MS,
};
