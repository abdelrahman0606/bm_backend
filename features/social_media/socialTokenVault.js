const secretBox = require("../../core/security/secretBox");
const ApiError = require("../../utils/apiError");

/**
 * Sealing and opening the OAuth material for social accounts.
 *
 * A thin wrapper over `core/security/secretBox` rather than a second crypto
 * implementation — one AES-256-GCM routine, one key, one place to get it
 * wrong. What this layer adds is wording: `secretBox`'s messages talk about
 * Google tokens, and an operator debugging a failed Facebook publish needs to
 * be told which key to set, not sent looking at Drive.
 *
 * The key is the deployment's stored-token key, `GOOGLE_TOKEN_ENCRYPTION_KEY`
 * (see `secretBox.KEY_ENV`). Sharing it is deliberate: its job is "secrets
 * this server stores and reads back", and a second key for the same job would
 * double the number of things an operator can forget to copy when moving a
 * deployment — which is the realistic failure, not a key compromise confined
 * to one feature.
 *
 * What this does not do: protect against a compromise of the running process.
 * Whoever can read `process.env` can open these. It raises the cost of a
 * database-only compromise, which is the one that actually happens.
 */

/** Whether tokens can be stored at all on this deployment. */
const isConfigured = () => secretBox.isConfigured();

/** Refuses with something an operator can act on. */
const assertConfigured = () => {
  if (isConfigured()) return;
  throw new ApiError(
    `${secretBox.KEY_ENV} is not configured on this server, so a social ` +
      "media account cannot be connected: its access and refresh tokens are " +
      "stored sealed and there is no key to seal them with. Generate one " +
      "with `openssl rand -base64 32` and set it in config.env. If accounts " +
      "were connected against another deployment, copy that deployment's " +
      "key instead of making a new one.",
    503,
  );
};

/** Seals a token. Null in, null out, so optional fields need no branch. */
const seal = (plaintext) => {
  if (plaintext === null || plaintext === undefined || plaintext === "") {
    return null;
  }
  assertConfigured();
  return secretBox.seal(plaintext);
};

/**
 * Opens a sealed token.
 *
 * A value that opens under no configured key is a key problem, not a revoked
 * grant, and is reported as one — treating it as "no token" would quietly
 * overwrite the only copy with a reconnect prompt.
 */
const open = (sealed) => {
  if (sealed === null || sealed === undefined || sealed === "") return null;
  try {
    return secretBox.open(sealed);
  } catch (error) {
    if (error.isKeyFailure) {
      const wrapped = new ApiError(
        "A stored social media token could not be decrypted with any " +
          `configured key. Check ${secretBox.KEY_ENV} (and ` +
          `${secretBox.OLD_KEYS_ENV} if it was rotated). The account has not ` +
          "been changed.",
        503,
      );
      wrapped.isKeyFailure = true;
      throw wrapped;
    }
    throw error;
  }
};

module.exports = {
  KEY_ENV: secretBox.KEY_ENV,
  isConfigured,
  assertConfigured,
  seal,
  open,
  needsResealing: secretBox.needsResealing,
};
