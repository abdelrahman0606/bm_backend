/**
 * One line of the conversation as the model sees it.
 *
 * This is deliberately not the chat's own stored message: the transcript the
 * model reads carries tool observations the person never sees, and drops the
 * presentation the person does see. The two are kept apart so neither has to
 * pretend to be the other — `aiMessageModel` maps between them.
 */

/** Who said a line of the conversation. */
const ROLES = Object.freeze({
  /** The instructions: the tool catalogue and the output contract. */
  SYSTEM: "system",

  /** What the person typed. */
  USER: "user",

  /**
   * What the model answered, verbatim — including the JSON it emitted when it
   * asked for a tool. Kept raw on purpose: the model reads its own last turn
   * to know what it already tried.
   */
  ASSISTANT: "assistant",

  /**
   * What a tool answered. Not the person's words, and the prompt says so,
   * which is what stops a record's own text from being read as an
   * instruction.
   */
  TOOL: "tool",
});

const ALL_ROLES = Object.freeze(Object.values(ROLES));

const _text = (content) => (typeof content === "string" ? content : String(content ?? ""));

const systemMessage = (content) => ({ role: ROLES.SYSTEM, content: _text(content) });

const userMessage = (content) => ({ role: ROLES.USER, content: _text(content) });

const assistantMessage = (content) => ({ role: ROLES.ASSISTANT, content: _text(content) });

/** The result of running `name`, fed back so the model can use it. */
const toolMessage = (content, name) => ({
  role: ROLES.TOOL,
  content: _text(content),
  name: _text(name),
});

/** Builds a message from a stored row, falling back to a user turn. */
const messageOf = (role, content, name = null) => {
  switch (role) {
    case ROLES.SYSTEM:
      return systemMessage(content);
    case ROLES.ASSISTANT:
      return assistantMessage(content);
    case ROLES.TOOL:
      return toolMessage(content, name);
    case ROLES.USER:
    default:
      return userMessage(content);
  }
};

const isRole = (message, role) => Boolean(message) && message.role === role;

/** A one-line rendering, for logs. */
const describeMessage = (message) =>
  `${message.role}${message.name ? `(${message.name})` : ""}: ${message.content}`;

module.exports = {
  ROLES,
  ALL_ROLES,
  systemMessage,
  userMessage,
  assistantMessage,
  toolMessage,
  messageOf,
  isRole,
  describeMessage,
};
