const mongoose = require("mongoose");

/**
 * A Files Box, and who may reach it.
 *
 * Boxes are a **local-first** feature in the client: they live in the app's
 * own Isar database and every operation works with no network at all. This
 * collection is the second, shared copy — the only thing that lets a box
 * reach another person, and the only authority on who may do what inside it.
 *
 * Two consequences the schema is shaped around.
 *
 * **The id comes from the client.** `boxId` is the uuid the app minted when
 * the box was created, possibly offline, and every item in that app already
 * references it. The server cannot assign its own: the client keeps its local
 * id after a push (see `FilesBoxRepository.addBox`), so a server-chosen id
 * would simply be discarded and the two would disagree forever. Mongo keeps
 * its own `_id`; `boxId` is the key everything else means.
 *
 * **Access is per box, not per company.** A box is shared with named people
 * at a level each, which is an ACL on one document — the same shape the
 * WhatsApp session shares use. It deliberately does *not* go through
 * `core/access/permissionModel`: that model answers "may this user act on
 * this *kind* of thing in this company", and box sharing answers "may this
 * user open *this* box". Folding one into the other would mean a grant on
 * "boxes" leaking across every box on the deployment.
 */

/**
 * Access a box can be held with, lowest to highest.
 *
 * Cumulative, and mirrored exactly by `BoxAccessLevel` in the Flutter client
 * (`lib/features/files_box/domain/models/box_share_model.dart`). The order of
 * this array *is* the ranking — `LEVELS.indexOf` is how "at least this much
 * access" is answered — so it must not be reordered.
 *
 * | Level        | view | download | upload/add | edit | delete files | manage box | delete box |
 * |--------------|------|----------|------------|------|--------------|------------|------------|
 * | `view`       |  ✓   |          |            |      |              |            |            |
 * | `download`   |  ✓   |    ✓     |            |      |              |            |            |
 * | `contribute` |  ✓   |    ✓     |     ✓      |      |              |            |            |
 * | `edit`       |  ✓   |    ✓     |     ✓      |  ✓   |      ✓       |            |            |
 * | `manage`     |  ✓   |    ✓     |     ✓      |  ✓   |      ✓       |     ✓      |            |
 * | `owner`      |  ✓   |    ✓     |     ✓      |  ✓   |      ✓       |     ✓      |     ✓      |
 */
const LEVELS = ["view", "download", "contribute", "edit", "manage", "owner"];

/** The levels that can be handed to somebody else. `owner` is not one. */
const GRANTABLE_LEVELS = LEVELS.filter((level) => level !== "owner");

/** Whether `level` is at least `required`. */
const atLeast = (level, required) =>
  LEVELS.indexOf(level) >= LEVELS.indexOf(required);

/**
 * One person a box was shared with.
 *
 * The display fields are a cache so the member list renders in one request,
 * exactly as the WhatsApp shares do. They are **display only** — every
 * authorization decision is made from `userId`, never from a name or an
 * email, so a stale cached name can mislead a reader but can never widen
 * anybody's access.
 */
const boxShareSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    permission: {
      type: String,
      enum: GRANTABLE_LEVELS,
      required: true,
      default: "view",
    },
    name: { type: String, default: "", trim: true },
    email: { type: String, default: "", trim: true, lowercase: true },
    photo: { type: String, default: "" },
    sharedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    sharedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const boxSchema = new mongoose.Schema(
  {
    /**
     * The client's own id for this box, and the key every item references.
     * Unique across the deployment because it is a uuid and because a second
     * row with the same id would make "which box is this" unanswerable.
     */
    boxId: { type: String, required: true, unique: true, trim: true },

    title: { type: String, required: true, trim: true },
    slug: { type: String, default: "", trim: true },

    /**
     * Taken from the verified token on create and never writable afterwards.
     * A request body that carries an owner is ignored — see
     * `boxValidator`, which rejects it outright rather than silently
     * dropping it.
     */
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    /** Cached for display, like the share fields. */
    ownerName: { type: String, default: "", trim: true },

    shares: { type: [boxShareSchema], default: [] },

    /**
     * When the box's *content* last changed, as reported by whichever client
     * changed it.
     *
     * Separate from the `updatedAt` that `timestamps` maintains, which moves
     * whenever anything on the row changes — including a share being added,
     * which is not a content change and must not make one device's copy look
     * stale to another. The sync reconcile compares this field.
     *
     * Client-reported, so it carries that device's clock. Two devices with
     * badly skewed clocks can therefore disagree about which edit is newer;
     * that is a known limit of last-writer-wins and the reason the field is
     * documented rather than trusted for anything but ordering.
     */
    contentUpdatedAt: { type: Date, default: Date.now, index: true },

    /** When the box was created, as the client reported it. */
    clientCreatedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (doc, ret) => {
        // `boxId` is the id this feature means everywhere, so it is what
        // goes out as `id`. Mongo's own `_id` is an implementation detail.
        ret.id = ret.boxId;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

// "The boxes this person owns", which is half of what a list request needs.
boxSchema.index({ ownerId: 1, contentUpdatedAt: -1 });

// The other half: "the boxes shared with this person". A multikey index on
// the embedded array, so the list query stays one indexed lookup rather than
// a collection scan filtered in memory.
boxSchema.index({ "shares.userId": 1 });

const Box = mongoose.model("Box", boxSchema);

module.exports = Box;
module.exports.Box = Box;
module.exports.LEVELS = LEVELS;
module.exports.GRANTABLE_LEVELS = GRANTABLE_LEVELS;
module.exports.atLeast = atLeast;
