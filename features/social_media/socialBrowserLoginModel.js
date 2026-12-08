const mongoose = require("mongoose");

const { BROWSER_PLATFORMS } = require("./socialBrowserProfiles");

/**
 * A browser sign-in that has been started but not finished.
 *
 * The same device as `SocialOAuthRequest`, for the same reason: the client
 * comes back with a handle this server issued, not with a claim about what it
 * is allowed to do. Here that matters more, not less — the payload arriving
 * at the end is a live session for somebody's social media account, so the
 * server has to be able to say "I asked for this, from this user, for this
 * network, three minutes ago".
 *
 * What is deliberately **not** here: the cookie jar. This row is the request,
 * not the result. The jar arrives once, is replayed into the user's profile,
 * and is sealed onto the account row — it is never stored on a pending row,
 * where it would outlive the flow and be readable by anything that could read
 * a request.
 *
 * Single use (`usedAt`) and self-expiring, so a captured handle cannot be
 * spent twice or kept.
 */
const socialBrowserLoginSchema = new mongoose.Schema(
  {
    /** The handle the client quotes back. Unguessable, issued here. */
    sessionId: { type: String, required: true, unique: true, index: true },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    platform: { type: String, enum: BROWSER_PLATFORMS, required: true },

    /**
     * Set when repairing an existing account. A sign-in that comes back as a
     * different profile than the one being repaired is still saved — it is a
     * real account the user signed in to — but it updates that account's row
     * rather than this one's.
     */
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SocialAccount",
      default: null,
    },

    /**
     * The user agent the server told the client to present, and the one the
     * client reported using. They should match; a mismatch is recorded rather
     * than rejected, because a webview may refuse to be overridden and a
     * working session is still worth having.
     */
    requestedUserAgent: { type: String, default: "" },
    reportedUserAgent: { type: String, default: "" },

    /** Which client platform asked, for diagnosing a webview's behaviour. */
    client: { type: String, default: "", trim: true },

    usedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

socialBrowserLoginSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const SocialBrowserLogin =
  mongoose.models.SocialBrowserLogin ||
  mongoose.model("SocialBrowserLogin", socialBrowserLoginSchema);

module.exports = { SocialBrowserLogin };
