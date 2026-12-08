const crypto = require("crypto");
const path = require("path");

const ApiError = require("../../utils/apiError");

/**
 * Short-lived public URLs for media a network insists on *fetching* rather
 * than being handed.
 *
 * This exists because of a real asymmetry between the six networks. LinkedIn,
 * YouTube, TikTok and X all accept the bytes directly — upload and publish.
 * Instagram does not: its content-publishing API takes an `image_url` and
 * fetches it itself, and Facebook's photo endpoint is happiest doing the same.
 * So for those, the file has to be reachable from the internet for the few
 * seconds the network takes to collect it.
 *
 * How that is made safe:
 *
 *   * **the link is the credential, and it is signed.** A token carries the
 *     stored path and an expiry, HMAC-SHA256 over both with a server secret.
 *     Nothing else opens it, and a tampered token fails to verify rather than
 *     resolving to a different file;
 *   * **it expires in minutes.** Long enough for a fetch, short enough that a
 *     link captured from a log is useless;
 *   * **it is confined to the social media upload directory.** The path is
 *     re-checked after verification, so even a correctly signed token cannot
 *     name a file outside it;
 *   * **it reveals nothing about the account.** No user id, no post id in the
 *     clear — just an opaque token.
 *
 * A deployment with no public address cannot do this, and `publicBaseUrl`
 * returns null there. The Instagram adapter then refuses with a message
 * naming the setting, which is a far better outcome than a network timing out
 * on a loopback URL it could never reach.
 */

const TOKEN_TTL_MS = Number(
  process.env.SOCIAL_PUBLIC_MEDIA_TTL_MS || 15 * 60 * 1000,
);

const secret = () =>
  String(
    process.env.SOCIAL_PUBLIC_MEDIA_SECRET ||
      process.env.JWT_SECRET ||
      "",
  ).trim();

/**
 * The address a network can reach this server at.
 *
 * Taken from configuration rather than from the request, deliberately: a
 * `Host` header is attacker-controlled, and this URL is handed to a third
 * party that will fetch it.
 */
const publicBaseUrl = () => {
  const raw = String(
    process.env.SOCIAL_PUBLIC_BASE_URL || process.env.BASE_URL || "",
  ).trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
};

const base64Url = (buffer) =>
  buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const fromBase64Url = (value) =>
  Buffer.from(
    String(value).replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  );

const signature = (payload) =>
  base64Url(crypto.createHmac("sha256", secret()).update(payload).digest());

/** Everything this may serve lives under here. */
const allowedRoot = () =>
  path.join(process.cwd(), "uploads", "social_media");

const isInsideAllowedRoot = (storedPath) => {
  const absolute = path.isAbsolute(storedPath)
    ? storedPath
    : path.join(process.cwd(), storedPath);
  const resolved = path.resolve(absolute);
  const root = path.resolve(allowedRoot());
  return resolved === root || resolved.startsWith(root + path.sep);
};

/** Mints a token for one file. Throws when the server cannot sign. */
const sign = (storedPath, { ttlMs = TOKEN_TTL_MS } = {}) => {
  if (!secret()) {
    throw new ApiError(
      "This server cannot create public media links: set " +
        "SOCIAL_PUBLIC_MEDIA_SECRET (or JWT_SECRET) in config.env.",
      503,
    );
  }
  if (!isInsideAllowedRoot(storedPath)) {
    // Not a client-reachable path, so this is a programming error rather than
    // an attack — but refusing is still the only safe answer.
    throw new ApiError("That file cannot be shared publicly.", 400);
  }

  const payload = base64Url(
    Buffer.from(
      JSON.stringify({ p: storedPath, e: Date.now() + ttlMs }),
      "utf8",
    ),
  );
  return `${payload}.${signature(payload)}`;
};

/** The absolute URL for a token, or null when there is no public address. */
const urlFor = (storedPath, options) => {
  const base = publicBaseUrl();
  if (!base) return null;
  return `${base}/api/v1/social-public/media/${sign(storedPath, options)}`;
};

/**
 * Resolves a token back to a stored path, or throws.
 *
 * Verified in this order on purpose: signature first, so an expiry is only
 * read from a payload we produced; then expiry; then the directory check
 * again, so a token signed before a configuration change still cannot escape.
 */
const verify = (token) => {
  if (!secret()) throw new ApiError("Not found.", 404);

  const [payload, provided] = String(token || "").split(".");
  if (!payload || !provided) throw new ApiError("Not found.", 404);

  const expected = signature(payload);
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new ApiError("Not found.", 404);
  }

  let decoded;
  try {
    decoded = JSON.parse(fromBase64Url(payload).toString("utf8"));
  } catch {
    throw new ApiError("Not found.", 404);
  }

  if (!decoded?.p || !decoded?.e) throw new ApiError("Not found.", 404);
  if (Number(decoded.e) < Date.now()) {
    throw new ApiError("That media link has expired.", 410);
  }
  if (!isInsideAllowedRoot(decoded.p)) throw new ApiError("Not found.", 404);

  return decoded.p;
};

module.exports = {
  TOKEN_TTL_MS,
  publicBaseUrl,
  allowedRoot,
  isInsideAllowedRoot,
  sign,
  urlFor,
  verify,
};
