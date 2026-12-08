const mongoose = require("mongoose");

const { PLATFORMS } = require("./socialMediaPlatforms");

/**
 * A social media account this deployment may publish through.
 *
 * This row is the grant. It holds the sealed access and refresh tokens, which
 * is the whole reason the Flutter client cannot publish on its own and ships
 * no platform credential: the app sees only the public description of an
 * account (`toPublicJson` below), and every call to a network is made here.
 *
 * Three decisions worth stating.
 *
 * **Tokens are sealed, never stored in the clear.** A refresh token is a
 * standing permission to post as somebody; a database backup containing them
 * in the clear is a publishing breach, not a configuration mistake. They go
 * through `core/security/secretBox` (AES-256-GCM) and are `select: false`, so
 * a query has to ask for them deliberately.
 *
 * **`status` is the server's conclusion, not the network's error code.** The
 * client renders a different instruction for each value — reconnect, widen
 * the grant, choose a Page — so the distinction is made once, here, rather
 * than by every screen guessing from a message.
 *
 * **Assets are cached on the row.** The Pages, organisations or channels a
 * grant can publish to are discovered at consent time and kept, so the
 * account card and the composer render without a round trip to the network.
 * `assetId` is the one that was chosen; `assets` is what was on offer.
 */

/** Status values, identical to `SocialAccountStatus` in the Flutter client. */
const ACCOUNT_STATUSES = Object.freeze([
  "connected",
  "expired",
  "revoked",
  "insufficientPermissions",
  "disconnected",
  "error",
]);

/** The statuses that need the user to do something. */
const NEEDS_ATTENTION = Object.freeze([
  "expired",
  "revoked",
  "insufficientPermissions",
  "error",
]);

/**
 * One publishing target inside an account.
 *
 * `token` is the asset's own access token where the network issues one — a
 * Facebook Page token is not the user token and cannot be derived from it, so
 * it is kept here, sealed, beside the asset it belongs to.
 */
const assetSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    name: { type: String, default: "", trim: true },
    kind: { type: String, default: null, trim: true },
    avatarUrl: { type: String, default: null },
    isEligible: { type: Boolean, default: true },
    ineligibleReason: { type: String, default: null },
    /** Sealed. Present only for networks that issue a per-asset token. */
    token: { type: String, default: null, select: false },
    /** Extra identifiers a platform needs, e.g. a LinkedIn author URN. */
    urn: { type: String, default: null },
  },
  { _id: false },
);

/**
 * How an account was connected.
 *
 * Two mechanisms, kept apart because nothing about using them is shared:
 *
 * - `oauth` — the network granted this deployment a token. Publishing is an
 *   API call, the grant expires and refreshes, and scopes are meaningful.
 * - `browserSession` — the user signed in to the network in the application's
 *   own browser and the resulting cookie jar was handed over. Publishing
 *   drives a logged-in page in that user's own Chrome profile on this server.
 *   There is no token, no refresh, and no scope: there is a session, and it
 *   either still works or the user signs in again.
 */
const AUTH_METHODS = Object.freeze(["oauth", "browserSession"]);

/**
 * A captured browser session.
 *
 * `cookies` is the jar, sealed, and it is every bit as sensitive as a refresh
 * token — more so, because it is the account's whole web session and not a
 * scoped grant. It is `select: false` for the same reason the tokens above
 * are, and `cookieNames` exists so a human can diagnose a dead session
 * ("`xs` is gone") without anything ever reading the values.
 *
 * `profileKey` names the Chrome profile on this server that holds the live
 * session. The jar in this row is the copy that survives a restart or a
 * profile being wiped; the profile is what actually publishes.
 */
const browserSessionSchema = new mongoose.Schema(
  {
    /** Sealed JSON array of cookies. */
    cookies: { type: String, default: null, select: false },
    /** Sealed JSON map of origin → localStorage pairs. Rarely needed. */
    storage: { type: String, default: null, select: false },
    /**
     * The user agent the session was created with, replayed verbatim.
     * A jar presented by a different browser build is the single clearest
     * signal that a session has moved machines.
     */
    userAgent: { type: String, default: "" },
    /** Names only, never values. For diagnosing what the network dropped. */
    cookieNames: { type: [String], default: [] },
    capturedAt: { type: Date, default: null },
    /** Last time the server read a fresher jar back out of the profile. */
    refreshedAt: { type: Date, default: null },
    profileKey: { type: String, default: null },
  },
  { _id: false },
);

const socialAccountSchema = new mongoose.Schema(
  {
    /**
     * The owner, taken from the verified token and never from a request body.
     * Accounts are per user: a shared deployment where one person's grant
     * silently published as another is not a feature anyone asked for.
     */
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    platform: { type: String, enum: PLATFORMS, required: true, index: true },

    /** The network's own id for the authorising user. */
    remoteId: { type: String, default: "", trim: true },

    displayName: { type: String, default: "", trim: true },
    handle: { type: String, default: null, trim: true },
    avatarUrl: { type: String, default: null },

    /** The chosen publishing asset, and its cached description. */
    assetId: { type: String, default: null, trim: true },
    assetName: { type: String, default: null, trim: true },
    assetKind: { type: String, default: null, trim: true },

    assets: { type: [assetSchema], default: [] },

    status: {
      type: String,
      enum: ACCOUNT_STATUSES,
      default: "connected",
      index: true,
    },

    /** The server's own wording for a non-connected state, for the user. */
    statusMessage: { type: String, default: null },

    grantedScopes: { type: [String], default: [] },
    missingScopes: { type: [String], default: [] },

    /** Sealed OAuth material. Never leaves this process in the clear. */
    accessToken: { type: String, default: null, select: false },
    refreshToken: { type: String, default: null, select: false },

    /** Which of the two mechanisms above connected this account. */
    authMethod: {
      type: String,
      enum: AUTH_METHODS,
      default: "oauth",
      index: true,
    },

    /** Present only on a `browserSession` account. */
    browserSession: { type: browserSessionSchema, default: null },

    /** When the access token stops working, where the network says. */
    expiresAt: { type: Date, default: null },
    /** When the refresh token stops working. TikTok and X both have one. */
    refreshExpiresAt: { type: Date, default: null },

    connectedAt: { type: Date, default: Date.now },
    lastVerifiedAt: { type: Date, default: null },

    /** Preselected in the composer for its platform. One per platform. */
    isDefault: { type: Boolean, default: false },

    /** Cached for display, like every other cached name in this backend. */
    connectedByName: { type: String, default: "", trim: true },

    /** Last time analytics were read for this account, for the refresher. */
    analyticsFetchedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

/**
 * One row per (user, platform, remote account, asset).
 *
 * Sparse and partial rather than plain unique: `remoteId` is empty on a row
 * whose consent half-finished, and several of those must not collide. The
 * index is what makes re-consenting update the existing account instead of
 * leaving two rows that both claim the same Page.
 */
socialAccountSchema.index(
  { userId: 1, platform: 1, remoteId: 1, assetId: 1 },
  {
    unique: true,
    partialFilterExpression: { remoteId: { $type: "string", $ne: "" } },
  },
);

socialAccountSchema.index({ userId: 1, platform: 1, isDefault: 1 });

/** Whether this account can be published through right now. */
socialAccountSchema.methods.isPublishable = function isPublishable() {
  if (this.status !== "connected") return false;

  // A browser session publishes as whoever is signed in, so the Page or
  // channel requirement below does not apply in the same way: connecting one
  // always records a target, even when that target is the profile itself.
  if (this.authMethod === "browserSession") {
    return Boolean(this.browserSession && this.browserSession.capturedAt);
  }

  const { definitionOf } = require("./socialMediaPlatforms");
  const definition = definitionOf(this.platform);
  if (definition?.publishesThroughPage && !this.assetId) return false;
  return true;
};

/**
 * The account as the client may see it.
 *
 * The allow-list is the point: it is written as "these fields go out" rather
 * than "these fields are removed", so a token added to the schema later
 * cannot leak by being forgotten here.
 */
socialAccountSchema.methods.toPublicJson = function toPublicJson() {
  return {
    id: String(this._id),
    remoteId: this.remoteId || null,
    platform: this.platform,
    displayName: this.displayName || this.handle || "Account",
    handle: this.handle || null,
    avatarUrl: this.avatarUrl || null,
    assetId: this.assetId || null,
    assetName: this.assetName || null,
    assetKind: this.assetKind || null,
    status: this.status,
    statusMessage: this.statusMessage || null,
    grantedScopes: this.grantedScopes || [],
    missingScopes: this.missingScopes || [],
    connectedAt: this.connectedAt ? this.connectedAt.toISOString() : null,
    lastVerifiedAt: this.lastVerifiedAt
      ? this.lastVerifiedAt.toISOString()
      : null,
    expiresAt: this.expiresAt ? this.expiresAt.toISOString() : null,
    isDefault: Boolean(this.isDefault),
    connectedByName: this.connectedByName || null,
    isPublishable: this.isPublishable(),
    /**
     * The client renders a different card for each: an OAuth account shows
     * its scopes and its expiry, a browser one shows when it was last signed
     * in and offers to sign in again.
     */
    authMethod: this.authMethod || "oauth",
    sessionCapturedAt:
      this.browserSession && this.browserSession.capturedAt
        ? this.browserSession.capturedAt.toISOString()
        : null,
  };
};

/** The assets on offer, as the client's `SocialAccountAsset` reads them. */
socialAccountSchema.methods.toPublicAssets = function toPublicAssets() {
  return (this.assets || []).map((asset) => ({
    id: asset.id,
    name: asset.name,
    kind: asset.kind,
    avatarUrl: asset.avatarUrl,
    isEligible: asset.isEligible !== false,
    ineligibleReason: asset.ineligibleReason || null,
  }));
};

const SocialAccount =
  mongoose.models.SocialAccount ||
  mongoose.model("SocialAccount", socialAccountSchema);

module.exports = {
  SocialAccount,
  ACCOUNT_STATUSES,
  NEEDS_ATTENTION,
  AUTH_METHODS,
};
