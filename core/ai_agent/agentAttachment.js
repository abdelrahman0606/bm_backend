/**
 * Files the user attached to a message, as the agent is allowed to see them.
 *
 * The bytes never reach the model, and never reach this process either. What
 * travels is a description — a key, a name, a type, a size — and the model may
 * do exactly one thing with it: pass the key where a tool asks for a file.
 *
 * The key is resolved into a real uploaded file only when the tool actually
 * runs, and only from what the *client* supplied alongside its confirmation.
 * So the worst a confused model can do is name a file that is not there, which
 * comes back as a missing attachment rather than as a write with the wrong
 * file in it. It cannot invent a file: there is nothing to invent, because the
 * resolved value is never anything the model wrote.
 */

/**
 * Keys are the model's to repeat, not to compose, so they are deliberately
 * dull: a short word the prompt can carry and the parser cannot mangle. The
 * limit is not about storage — it is so a key cannot smuggle a sentence.
 */
const KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

const MAX_ATTACHMENTS = 10;

/** `20 KB`, `1.4 MB`, or nothing at all when the size is unknown. */
const _humanSize = (bytes) => {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const _text = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
};

/**
 * One attached file, described.
 *
 * Note what is absent: a path, a URL, a handle, anything that could be read.
 * A name and a type are enough for the model to tell a logo from a contract,
 * which is the whole of what it needs to decide which parameter to put it in.
 */
class AgentAttachment {
  constructor({ key, name = null, mime = null, sizeBytes = null }) {
    const cleanKey = _text(key);
    if (cleanKey === null) {
      throw new TypeError("an attachment needs a key");
    }
    if (!KEY_PATTERN.test(cleanKey)) {
      throw new TypeError(
        `attachment key "${cleanKey}" is not usable: letters, digits, "_" and "-" only, at most 32 characters`,
      );
    }

    this.key = cleanKey;
    this.name = _text(name);
    this.mime = _text(mime);
    this.sizeBytes =
      typeof sizeBytes === "number" && Number.isFinite(sizeBytes) && sizeBytes >= 0
        ? Math.round(sizeBytes)
        : null;

    Object.freeze(this);
  }

  /** Whether this looks like something that can be shown as a picture. */
  get isImage() {
    return this.mime !== null && this.mime.toLowerCase().startsWith("image/");
  }

  /** The one line the prompt carries for this file. */
  describe() {
    const facts = [this.mime, _humanSize(this.sizeBytes)].filter((value) => value !== null);
    const name = this.name === null ? "an unnamed file" : `"${this.name}"`;
    return facts.length === 0
      ? `- ${this.key}: ${name}`
      : `- ${this.key}: ${name} (${facts.join(", ")})`;
  }

  toJSON() {
    return {
      key: this.key,
      name: this.name,
      mime: this.mime,
      sizeBytes: this.sizeBytes,
    };
  }
}

/**
 * Reads what the client sent into attachments, refusing anything doubtful.
 *
 * Refusing rather than dropping: a file the user attached and the assistant
 * then never mentions is worse than an error, because the user watches it go
 * and assumes it arrived.
 */
const normaliseAttachments = (list) => {
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list)) {
    throw new TypeError("attachments must be a list");
  }
  if (list.length > MAX_ATTACHMENTS) {
    throw new TypeError(`too many attachments: at most ${MAX_ATTACHMENTS} per message`);
  }

  const seen = new Set();
  return list.map((entry) => {
    if (!entry || typeof entry !== "object") {
      throw new TypeError("each attachment must be an object with a key");
    }
    const attachment = new AgentAttachment(entry);
    if (seen.has(attachment.key)) {
      throw new TypeError(`two attachments share the key "${attachment.key}"`);
    }
    seen.add(attachment.key);
    return attachment;
  });
};

/** The attachments block of the system prompt, or an empty string. */
const describeAttachments = (attachments = []) => {
  if (!Array.isArray(attachments) || attachments.length === 0) return "";
  const lines = attachments.map((attachment) =>
    attachment instanceof AgentAttachment
      ? attachment.describe()
      : new AgentAttachment(attachment).describe(),
  );
  return lines.join("\n");
};

/**
 * Every parameter of this call that names a file, with the key it names.
 *
 * Reads the tool's declaration, not the arguments' shape: a parameter is a
 * file because the tool says so, never because the value happened to look
 * like one.
 */
const attachmentSlots = ({ tool, args = {} }) => {
  if (!tool || !Array.isArray(tool.parameters)) return [];
  return tool.parameters
    .filter((param) => param.type === "attachment")
    .map((param) => ({ parameter: param.name, key: _text(args[param.name]) }))
    .filter((slot) => slot.key !== null);
};

/**
 * Swaps each attachment key in `args` for the uploaded file behind it.
 *
 * `uploads` comes from the client and nowhere else. A key with nothing behind
 * it is reported in `missing` and left out of the arguments entirely, rather
 * than passed through as a string: a handler that receives the word "file_1"
 * where it expects a file writes that word into the database.
 */
const resolveAttachments = ({ tool, args = {}, uploads = {} }) => {
  const slots = attachmentSlots({ tool, args });
  if (slots.length === 0) return { args, missing: [] };

  const source = uploads && typeof uploads === "object" ? uploads : {};
  const resolved = { ...args };
  const missing = [];

  slots.forEach(({ parameter, key }) => {
    const upload = Object.prototype.hasOwnProperty.call(source, key) ? source[key] : null;
    if (upload === null || upload === undefined || typeof upload !== "object") {
      missing.push({ parameter, key });
      delete resolved[parameter];
      return;
    }
    resolved[parameter] = upload;
  });

  return { args: resolved, missing };
};

module.exports = {
  AgentAttachment,
  KEY_PATTERN,
  MAX_ATTACHMENTS,
  normaliseAttachments,
  describeAttachments,
  attachmentSlots,
  resolveAttachments,
};
