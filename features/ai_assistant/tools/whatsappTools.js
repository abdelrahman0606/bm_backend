const { defineTool, ToolCall, ToolOutcome } = require("../../../core/ai_agent/agentTool");
const { RISK } = require("../../../core/ai_agent/agentPolicy");
const engine = require("../../../core/access/permissionEngine");
const { scopeEnforced } = require("../../../core/access/accessConfig");
const {
  createWhatsappServiceClient,
  WhatsappServiceError,
} = require("../../whatsapp/whatsappServiceClient");
const userService = require("../../users/userService");

/**
 * Sending WhatsApp messages from the assistant.
 *
 * A message cannot be taken back once it is read, and it goes out under the
 * person's own name. So the recipient is worked out *before* the question is
 * asked, and the question names them with their number: what is approved is one
 * message, to one chat, from one account, and exactly that is what is sent.
 */

const CATEGORY = "whatsapp";

const _digits = (value) => String(value ?? "").replace(/\D/g, "");

const _briefSession = (session) => ({
  account: session.sessionName,
  phone: session.phone,
  online: Boolean(session.online),
  can_send: Boolean(session.canWrite),
  mine: Boolean(session.isOwner),
});

const _briefRecipient = (recipient) => ({
  name: recipient.name,
  phone: recipient.phone ? `+${recipient.phone}` : null,
  is_group: recipient.isGroup,
  chat_id: recipient.chatId,
});

const _describeRecipient = ({ name, phone, isGroup }) => {
  if (isGroup) return `the group "${name || "unnamed"}"`;
  if (name && phone) return `${name} (+${phone})`;
  return name || (phone ? `+${phone}` : "this chat");
};

/** The service's refusal, in words the model can pass on. */
const _explain = (error) => {
  if (!(error instanceof WhatsappServiceError)) throw error;
  if (error.code === "QR_REQUIRED") {
    return ToolOutcome.failure(
      "That WhatsApp account is logged out. The user has to open WhatsApp in " +
        "the app and scan the QR code again. Nothing was sent.",
    );
  }
  if (error.uncertain) {
    return ToolOutcome.failure(
      `${error.message} The message may or may not have gone out. Tell the user ` +
        "to check the chat, and do not send it again unless they ask.",
      { summary: "Not certain it was sent", uncertain: true },
    );
  }
  return ToolOutcome.failure(`${error.message} Nothing was sent.`, {
    // 401 without QR_REQUIRED is an account still reconnecting.
    retryable: error.code === "UNREACHABLE" || [401, 429].includes(error.statusCode),
  });
};

/** The account to send from: the one asked for, or the only sensible one. */
const _chooseSession = (sessions, from) => {
  const usable = sessions.filter((session) => session.canWrite && session.sessionId);
  if (usable.length === 0) {
    return ToolOutcome.failure(
      sessions.length === 0
        ? "The user has no WhatsApp account linked. They can link one from the WhatsApp screen."
        : "The user can read the WhatsApp accounts shared with them, but may not send from any.",
    );
  }

  const wanted = String(from ?? "").trim().toLowerCase();
  const wantedDigits = _digits(wanted).replace(/^0+/, "");
  const matching = wanted
    ? usable.filter(
        (session) =>
          String(session.sessionName || "").toLowerCase().includes(wanted) ||
          (wantedDigits.length >= 4 && _digits(session.phone).endsWith(wantedDigits)),
      )
    : usable;

  if (matching.length === 1) return matching[0];
  const online = matching.filter((session) => session.online);
  if (online.length === 1) return online[0];

  return ToolOutcome.success({
    summary: matching.length === 0 ? "No such WhatsApp account" : "Several WhatsApp accounts",
    data: {
      sent: false,
      accounts: (matching.length === 0 ? usable : matching).map(_briefSession),
      hint: "Ask the user which account to send from, then pass its phone as `from`.",
    },
  });
};

/**
 * An employee's number, for a name nobody on WhatsApp is saved under.
 *
 * Read as the caller, so this finds only people they may already see.
 */
const _employeesNamed = async ({ whatsapp, actor, sessionId, name }) => {
  if (scopeEnforced() && !engine.canAny(actor, "member", "view")) return [];

  const { users } = await userService.getAllUsers({ page: 0, limit: 5, search: name }, actor);
  const found = await Promise.all(
    users
      .filter((user) => user.phone)
      .map(async (user) => {
        const { recipients } = await whatsapp.findRecipients({ sessionId, query: user.phone });
        return recipients.map((recipient) => ({
          ...recipient,
          name: user.fullName || recipient.name,
          exact: String(user.fullName || "").trim().toLowerCase() === name.trim().toLowerCase(),
        }));
      }),
  );
  return found.flat();
};

const _lookUp = async ({ whatsapp, actor, sessionId, query }) => {
  const found = await whatsapp.findRecipients({ sessionId, query });
  if (found.recipients.length > 0 || found.matchedBy !== "name") return found;
  return {
    ...found,
    recipients: await _employeesNamed({ whatsapp, actor, sessionId, name: query }),
  };
};

const listAccounts = ({ whatsapp }) =>
  defineTool({
    name: "list_whatsapp_accounts",
    category: CATEGORY,
    description:
      "The WhatsApp accounts linked in the app that the signed-in user can " +
      "use, and whether each is online. Not needed before sending a message.",
    handler: async () => {
      try {
        const sessions = await whatsapp.listSessions();
        return ToolOutcome.success({
          summary: `${sessions.length} WhatsApp account(s)`,
          data: { count: sessions.length, accounts: sessions.map(_briefSession) },
        });
      } catch (error) {
        return _explain(error);
      }
    },
  });

const sendMessage = ({ whatsapp, actor }) =>
  defineTool({
    name: "send_whatsapp_message",
    category: CATEGORY,
    description:
      "Send a WhatsApp text message from the user's linked account, to a " +
      "person or a group. Takes a name or a phone number as the user said it " +
      "and finds the chat itself, so nothing has to be looked up first. Text " +
      "only: it cannot send a file or a picture. Send the user's own words; " +
      "write the message yourself only if they asked you to.",
    writes: true,
    // Other people read it, and it cannot be unsent once they have.
    risk: RISK.HIGH,
    parameters: [
      {
        name: "to",
        required: true,
        description:
          "Who gets it: a phone number, the name of a contact, employee or " +
          "group, or a chat_id this tool returned earlier.",
        example: "Ahmed Ali",
      },
      { name: "message", required: true, description: "The exact text to send." },
      {
        name: "from",
        description:
          "Which linked account to send from, by its phone or name. Leave out " +
          "unless the user named one or was asked.",
      },
    ],

    // Runs before the question, so the question can say who this really is.
    prepare: async (call) => {
      const query = call.getString("to");
      try {
        const session = _chooseSession(await whatsapp.listSessions(), call.getString("from"));
        if (session instanceof ToolOutcome) return session;

        const { recipients, phone } = await _lookUp({
          whatsapp,
          actor,
          sessionId: session.sessionId,
          query,
        });
        if (recipients.length === 0) {
          return ToolOutcome.failure(
            phone
              ? `+${phone} is not on WhatsApp, so nothing was sent. Ask the user to check the number.`
              : `Nobody called "${query}" was found in WhatsApp or among the employees. ` +
                  "Nothing was sent. Ask the user for their phone number.",
          );
        }

        const exact = recipients.filter((recipient) => recipient.exact);
        const [chosen] = exact.length === 1 ? exact : recipients;
        if (exact.length !== 1 && recipients.length > 1) {
          return ToolOutcome.success({
            summary: `${recipients.length} contacts match "${query}"`,
            data: {
              sent: false,
              matches: recipients.map(_briefRecipient),
              hint: "Ask the user which one they mean, then pass that chat_id as `to`.",
            },
          });
        }

        return new ToolCall(call.tool, {
          ...call.arguments,
          resolved: {
            sessionId: session.sessionId,
            from: _digits(session.phone),
            chatId: chosen.chatId,
            name: chosen.name || null,
            phone: chosen.phone || null,
            isGroup: Boolean(chosen.isGroup),
          },
        });
      } catch (error) {
        return _explain(error);
      }
    },

    confirmation: (call) => {
      const resolved = call.getObject("resolved") || { name: call.getString("to") };
      const from = resolved.from ? ` from +${resolved.from}` : "";
      return (
        `Send a WhatsApp message to ${_describeRecipient(resolved)}${from}? ` +
        `It will say: "${call.getString("message")}"`
      );
    },

    handler: async (call) => {
      // Written by `prepare` and by nothing else: it is not a parameter, so a
      // model that writes one is refused before it gets this far.
      const resolved = call.getObject("resolved");
      if (!resolved) return ToolOutcome.failure("No recipient was worked out, so nothing was sent.");

      try {
        await whatsapp.sendText({
          sessionId: resolved.sessionId,
          chatId: resolved.chatId,
          text: call.getString("message"),
        });
      } catch (error) {
        return _explain(error);
      }

      const recipient = _describeRecipient(resolved);
      return ToolOutcome.success({
        summary: `Sent to ${recipient}`,
        data: { sent: true, to: recipient, from: resolved.from ? `+${resolved.from}` : null },
      });
    },
  });

const buildWhatsappTools = ({ actor, authorization = null, whatsapp = null }) => {
  const context = {
    actor,
    whatsapp: whatsapp || createWhatsappServiceClient({ authorization }),
  };
  return [listAccounts(context), sendMessage(context)];
};

module.exports = { buildWhatsappTools };
