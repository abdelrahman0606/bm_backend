const mongoose = require("mongoose");
const { ROLES, ALL_ROLES } = require("../../core/ai_agent/agentMessage");

/**
 * One line of a conversation, stored once for two readers.
 *
 * The model's transcript and the person's chat are not the same thing: the
 * transcript carries the JSON envelopes the model emitted and the tool
 * observations it read, and the chat carries bubbles. Rather than keep two
 * collections in step, a row holds both — `role`/`content`/`toolName` are the
 * model's view, and `visibleText` is the person's, null when there is nothing
 * for them to see.
 *
 * Keeping the model's own words verbatim matters: it reads its last turn to
 * know what it already tried, so an envelope that was summarized away would
 * cost it that.
 */
const aiMessageSchema = new mongoose.Schema(
  {
    chat: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AiChat",
      required: true,
      index: true,
    },

    /** Denormalized so a chat's messages can be swept with its owner. */
    userId: {
      type: String,
      required: true,
      index: true,
    },

    role: {
      type: String,
      required: true,
      enum: ALL_ROLES,
    },

    /** Verbatim, as the model sees it. */
    content: {
      type: String,
      default: "",
    },

    /** The tool this line came from, for a `tool` row only. */
    toolName: {
      type: String,
      default: null,
    },

    /**
     * What the person sees in the chat, or null for a line that is internal
     * to the run — an envelope asking for a tool, or an observation.
     */
    visibleText: {
      type: String,
      default: null,
    },

    /** The one line shown on a tool activity tile. */
    toolSummary: {
      type: String,
      default: null,
    },

    /** Whether that tool succeeded, for the same tile. */
    toolOk: {
      type: Boolean,
      default: null,
    },

    /**
     * Whether this line is replayed to the model on the next turn.
     *
     * False for a line that exists only so the chat reads correctly on a
     * reload — the error bubble shown when a turn broke. Feeding the
     * application's own apology back as something the assistant said would
     * teach it to apologise.
     */
    includeInTranscript: {
      type: Boolean,
      default: true,
    },

    /**
     * An answer the application gave without asking the model. A provider that
     * keeps the conversation itself has not heard it, and is told next time.
     */
    direct: {
      type: Boolean,
      default: false,
    },

    /** Shown as a failure in the chat rather than as an answer. */
    isError: {
      type: Boolean,
      default: false,
    },

    /** Which turn of the conversation produced this line. */
    turn: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
    toObject: {
      virtuals: true,
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

// Reading a transcript back is always "this chat, oldest first".
aiMessageSchema.index({ chat: 1, createdAt: 1 });

/** The rows a person's chat is built from. */
aiMessageSchema.statics.visibleRoles = [ROLES.USER, ROLES.ASSISTANT];

module.exports = mongoose.model("AiMessage", aiMessageSchema);
