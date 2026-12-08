const mongoose = require("mongoose");

/**
 * Publishing settings, per user.
 *
 * Small, and read far more often than written — the composer asks for it
 * every time it opens, because two of these change what it is allowed to do:
 *
 *   * `requireApproval` makes a post go to `pendingApproval` instead of
 *     straight to the pipeline;
 *   * `timezone` is the zone scheduling is *expressed* in, so two people in
 *     different places read the same scheduled moment. The wire is always UTC.
 *
 * `schedulerActive` is deliberately **not** stored: whether the worker is
 * running is a fact about this process, answered by `socialScheduler.isActive`
 * at the moment of the request. A stored flag would go stale the first time
 * somebody set `SOCIAL_SCHEDULER_DISABLED` and forgot, and a scheduled post
 * with no scheduler behind it never goes out — which the client says plainly
 * rather than letting the user find out the next morning.
 */
const socialSettingsSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },

    requireApproval: { type: Boolean, default: false },
    timezone: { type: String, default: null, trim: true },
    defaultCategories: { type: [String], default: [] },

    /** How often analytics are re-read from the networks. */
    analyticsRefreshHours: { type: Number, default: 6 },
  },
  { timestamps: true },
);

const SocialSettings =
  mongoose.models.SocialSettings ||
  mongoose.model("SocialSettings", socialSettingsSchema);

module.exports = { SocialSettings };
