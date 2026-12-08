const mongoose = require("mongoose");

const { PLATFORMS } = require("./socialMediaPlatforms");

/**
 * A consent flow that has been started but not finished.
 *
 * Holding this server-side is what makes the exchange safe, exactly as
 * `GoogleOAuthRequest` does for Drive and Gmail: the PKCE verifier, the
 * redirect URI and the scope list never leave the server, so a client can
 * only come back with a `state` we issued and a `code` for the redirect URI
 * we chose.
 *
 * Single use (`usedAt`) and self-expiring, so a state cannot be replayed —
 * the only protection against a captured redirect being spent twice.
 */
const socialOAuthRequestSchema = new mongoose.Schema(
  {
    state: { type: String, required: true, unique: true, index: true },

    /**
     * The caller. Never null: unlike signing in, connecting a publishing
     * account always happens inside a session, and the exchange refuses a
     * state whose owner is not the caller.
     */
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    platform: { type: String, enum: PLATFORMS, required: true },

    /** PKCE verifier. Stays here; only its SHA-256 challenge went out. */
    codeVerifier: { type: String, default: null, select: false },

    scopes: { type: [String], default: [] },

    /** Which client started it, for the redirect allow list. */
    client: { type: String, default: "web", trim: true },

    /**
     * The exact redirect URI handed to the network. The token exchange must
     * repeat it byte for byte, so it is stored rather than rebuilt.
     */
    redirectUri: { type: String, required: true },

    /**
     * Set when repairing an existing account, so a finished flow updates that
     * row even if the user picked a different profile on the consent screen.
     */
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SocialAccount",
      default: null,
    },

    usedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

// Mongo drops finished and abandoned flows on its own; nothing has to sweep.
socialOAuthRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const SocialOAuthRequest =
  mongoose.models.SocialOAuthRequest ||
  mongoose.model("SocialOAuthRequest", socialOAuthRequestSchema);

module.exports = { SocialOAuthRequest };
