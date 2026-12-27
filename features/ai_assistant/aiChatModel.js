const mongoose = require("mongoose");

/**
 * One conversation with the assistant.
 *
 * The conversation lives here, not in the client: a request carries one
 * message and a `chatId`, and everything before it is read back from
 * `aiMessageModel`. That is what lets a turn survive a restart, and what lets
 * a confirmation be answered minutes later from a different device.
 */

/**
 * A write the model asked for and the person has not answered yet.
 *
 * Stored rather than held in memory because the person is on the other side
 * of an HTTP request: the turn that asked has already returned, and the
 * answer arrives as a new one. Nothing has been written while this is set.
 */
const pendingActionSchema = new mongoose.Schema(
  {
    /** Echoed back by the client, so a stale card cannot approve a new write. */
    confirmationId: { type: String, required: true },
    tool: { type: String, required: true },
    arguments: { type: mongoose.Schema.Types.Mixed, default: {} },
    /** What "always" would stop asking about. The tool, for almost every tool. */
    allowance: { type: String, default: null },

    /**
     * Which of those arguments name a file the client still has to upload,
     * as `{parameter, key}`.
     *
     * Stored rather than worked out again at confirmation time, because by
     * then the answer is arriving from a screen that may have been open for
     * minutes: this is what was asked about, and it is what the upload must
     * match.
     */
    attachments: {
      type: [
        new mongoose.Schema(
          {
            parameter: { type: String, required: true },
            key: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },

    /**
     * The device steps this call is waiting on, as
     * `{parameter, kind, prompt}`.
     *
     * Stored for the same reason `attachments` is, and it does the same job
     * at answering time: it is the whitelist. A value arriving for a
     * parameter that is not in this list is not accepted, so an answer to
     * "scan the office code" cannot carry a similarity score, a company id
     * or anything else the question never mentioned.
     */
    collect: {
      type: [
        new mongoose.Schema(
          {
            parameter: { type: String, required: true },
            kind: { type: String, required: true },
            prompt: { type: String, default: null },
          },
          { _id: false },
        ),
      ],
      default: [],
    },

    /** How costly this call was judged, so the client can show it as such. */
    risk: { type: String, default: null },
    /** The sentence the person was shown. */
    message: { type: String, default: "" },
    requestedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const aiChatSchema = new mongoose.Schema(
  {
    /** The signed-in user who owns it. A chat is never shared. */
    userId: {
      type: String,
      required: true,
      index: true,
    },

    /** Taken from the first thing asked, so a chat list reads as a list. */
    title: {
      type: String,
      default: "",
      trim: true,
    },

    /** Which model answered, kept so a chat that changed providers is legible. */
    provider: {
      type: String,
      default: null,
    },

    /**
     * The provider's own id for this conversation, for a provider that keeps
     * the history itself. Null for a stateless one, where the transcript
     * stored here is the conversation.
     */
    conversationRef: {
      type: String,
      default: null,
    },

    pendingAction: {
      type: pendingActionSchema,
      default: null,
    },

    /**
     * When this conversation stops to ask before changing something:
     * `always`, `smart` or `never`. See core/ai_agent/agentPolicy.js.
     *
     * Per chat rather than per user because it is a property of what is being
     * done, not of who is doing it: the same person wants to be asked while
     * clearing out companies and not while filling in a list.
     */
    confirmMode: {
      type: String,
      default: null,
    },

    /**
     * Operations the user has said not to ask about again in this chat —
     * the "allow always" answer.
     *
     * Scoped to the chat, and so ending with it. A standing permission to
     * delete without asking is not something to carry into next week's
     * conversation on the strength of one click.
     */
    allowAlways: {
      type: [String],
      default: [],
    },

    /**
     * Every file attached to this conversation so far, newest last.
     *
     * Per conversation and not per message, because a file outlives the
     * sentence it arrived with: somebody attaches a logo, is asked what the
     * company is called, answers in a message with nothing attached, and the
     * write that follows still needs that logo. Keeping these only for the
     * turn they arrived in is what made such a write fail with "the file has
     * not been uploaded" — the model remembered the file and nothing else
     * did.
     *
     * Descriptions only: a name, a type and a size. The bytes never reach
     * this server from here. They stay on the device until the person
     * approves a change that needs one, and go up through the app's own file
     * pipeline — see features/ai_assistant/README.md.
     */
    attachments: {
      type: [
        new mongoose.Schema(
          {
            key: { type: String, required: true },
            name: { type: String, required: true },
            mime: { type: String, default: null },
            sizeBytes: { type: Number, default: null },
            at: { type: Date, default: Date.now },
          },
          { _id: false },
        ),
      ],
      default: [],
    },

    /**
     * Rows this conversation has already identified, newest first.
     *
     * Names and ids, nothing else. Put back into the next turn's context so
     * that "and change its description" does not cost another lookup — the
     * expensive part of a turn being the round trip to the model, not the
     * database query. See core/ai_agent/agentRecall.js for what this is not.
     */
    knownEntities: {
      type: [
        new mongoose.Schema(
          {
            type: { type: String, required: true },
            id: { type: String, required: true },
            label: { type: String, default: "" },
          },
          { _id: false },
        ),
      ],
      default: [],
    },

    messageCount: {
      type: Number,
      default: 0,
    },

    /**
     * How many questions have been asked. Stamped onto every line a turn
     * produces, so a transcript can be read back grouped by the question that
     * caused it — a confirmation answered later belongs to the turn that
     * asked, not to a new one.
     */
    turnCount: {
      type: Number,
      default: 0,
    },

    lastMessageAt: {
      type: Date,
      default: Date.now,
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

// The chat list: this user's conversations, newest activity first.
aiChatSchema.index({ userId: 1, lastMessageAt: -1 });

module.exports = mongoose.model("AiChat", aiChatSchema);
