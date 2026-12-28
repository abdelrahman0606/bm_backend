const express = require("express");

const router = express.Router();
const aiAssistantService = require("./aiAssistantService");
const memoryService = require("./aiMemoryService");
const {
  validateSendMessage,
  validateConfirmation,
  validateConfirmMode,
  validateRevokeAllowance,
  validateChatId,
  validateRenameChat,
  validateListChats,
  validateListMemory,
} = require("./aiAssistantValidator");
const { validatorMiddleware } = require("../../middlewares/validatorMiddleware");
const { verifyAuthToken } = require("../../middlewares/authMiddleware");
const { attachActor, actorOf } = require("../../core/access/accessMiddleware");

/**
 * The assistant's HTTP surface.
 *
 * `POST /message` is the whole feature from a client's point of view: one
 * message in, one answer out. The tool calls, the model round trips and the
 * conversation are all behind it.
 *
 * Every route requires authentication and carries the caller's own role and
 * grants, because that is what the tools close over — the assistant can reach
 * exactly what the signed-in user can reach, and nothing is taken from the
 * request body.
 */
router.use(verifyAuthToken, attachActor);
router.use("/account", require("./aiAccountRoute"));

/**
 * What the assistant is and what it can do.
 *
 * Mounted before `/chats/:id` so a configuration check needs no chat.
 */
router.get("/status", async (req, res, next) => {
  try {
    const data = await aiAssistantService.describeAssistant({
      userId: req.userId,
      actor: actorOf(req),
    });
    res.status(200).json({
      success: true,
      data,
      message: "Assistant status fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Ask something.
 *
 * ```json
 * {"message": "how many companies do we have?", "chatId": "6ef8f1b1…"}
 * ```
 *
 * ```json
 * {"success": true, "data": {
 *   "type": "text",
 *   "reply": "There are 4 companies: …",
 *   "chatId": "6ef8f1b1…",
 *   "steps": [{"tool": "count_companies", "ok": true, "summary": "4 companies"}]
 * }}
 * ```
 *
 * `chatId` is optional on the first message of a conversation and comes back
 * in the answer; every message after it carries what was last returned.
 *
 * A turn that wants to change something answers `"type":
 * "confirmation_request"` with a `confirmation` object and writes nothing —
 * the client shows it and answers with `POST /confirm`.
 */
router.post("/message", validateSendMessage, validatorMiddleware, async (req, res, next) => {
  try {
    const data = await aiAssistantService.sendMessage({
      userId: req.userId,
      actor: actorOf(req),
      // Used for this turn and never stored: see tools/whatsappTools.js.
      authorization: req.headers.authorization,
      chatId: req.body.chatId || null,
      message: req.body.message,
      locale: req.body.locale || req.headers["accept-language"] || null,
      companyId: req.body.companyId || null,
      timeZone: req.body.timeZone || null,
      platform: req.body.platform || null,
      // Descriptions of what the user attached. No bytes come through this
      // route, and none are wanted: see core/ai_agent/agentAttachment.js.
      attachments: req.body.attachments || [],
      confirmMode: req.body.confirmMode || null,
    });

    res.status(200).json({
      success: true,
      data,
      message: "Message answered successfully",
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Answer a confirmation.
 *
 * `answer` is one of `once`, `always` or `reject`. The first two run the
 * write the assistant asked about and carry on from its result, and
 * `always` additionally stops this chat asking about that operation again;
 * `reject` tells the model it was refused, which it is told not to retry.
 * Either way the turn ends in words. `approved: true|false` is the older
 * two-way form and still works.
 *
 * `uploads` carries the files the confirmation asked for, keyed by the
 * attachment key it named — the point at which bytes exist on the server is
 * after the person has said yes, and not before.
 *
 * `values` carries what the device went and did for a turn that came back as
 * `collect_request`: the scanned code, the face scan, the location fix,
 * keyed by the parameter each step named. Answering with a value is the
 * approval — somebody who scanned the office code has said yes by scanning
 * it — so a `collect` answer needs no separate `approved`.
 */
router.post("/confirm", validateConfirmation, validatorMiddleware, async (req, res, next) => {
  try {
    const data = await aiAssistantService.answerConfirmation({
      userId: req.userId,
      actor: actorOf(req),
      authorization: req.headers.authorization,
      chatId: req.body.chatId,
      confirmationId: req.body.confirmationId || null,
      approved: req.body.approved === true || req.body.approved === "true",
      answer: req.body.answer || null,
      uploads: req.body.uploads || {},
      values: req.body.values || {},
      timeZone: req.body.timeZone || null,
      platform: req.body.platform || null,
      locale: req.body.locale || req.headers["accept-language"] || null,
      companyId: req.body.companyId || null,
    });

    res.status(200).json({
      success: true,
      data,
      message: "Confirmation answered successfully",
    });
  } catch (error) {
    next(error);
  }
});

/**
 * What the assistant remembers about the caller: names it knows, things they
 * asked it to remember, and requests it has learned. `?kind=` narrows it to
 * `entity`, `fact` or `skill`.
 */
router.get("/memory", validateListMemory, validatorMiddleware, async (req, res, next) => {
  try {
    const data = await memoryService.list({ userId: req.userId, kind: req.query.kind || null });
    res.status(200).json({ success: true, data, message: "Memory fetched successfully" });
  } catch (error) {
    next(error);
  }
});

/** Forget one of them. */
router.delete("/memory/:id", validateChatId, validatorMiddleware, async (req, res, next) => {
  try {
    const data = await memoryService.forget({ userId: req.userId, id: req.params.id });
    res.status(200).json({ success: true, data, message: "Memory forgotten" });
  } catch (error) {
    next(error);
  }
});

/** Forget everything. The application's own data is not touched. */
router.delete("/memory", async (req, res, next) => {
  try {
    const data = await memoryService.forgetAll({ userId: req.userId });
    res.status(200).json({ success: true, data, message: "Memory cleared" });
  } catch (error) {
    next(error);
  }
});

/** What this conversation stops to ask about. */
router.get(
  "/chats/:id/confirm-policy",
  validateChatId,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const data = await aiAssistantService.getConfirmPolicy({
        userId: req.userId,
        chatId: req.params.id,
      });
      res.status(200).json({ success: true, data, message: "Policy read successfully" });
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Change when this conversation stops to ask: `always`, `smart` or `never`.
 *
 * Standing allowances are cleared by the change — see `setConfirmMode`.
 */
router.put(
  "/chats/:id/confirm-mode",
  validateConfirmMode,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const data = await aiAssistantService.setConfirmMode({
        userId: req.userId,
        chatId: req.params.id,
        mode: req.body.mode,
      });
      res.status(200).json({ success: true, data, message: "Mode changed successfully" });
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Ask about this operation again after all.
 *
 * With no `tool`, every standing allowance in the chat is taken back.
 */
router.delete(
  "/chats/:id/allowances",
  validateRevokeAllowance,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const data = await aiAssistantService.revokeAllowance({
        userId: req.userId,
        chatId: req.params.id,
        tool: req.body.tool || null,
      });
      res.status(200).json({ success: true, data, message: "Allowance revoked successfully" });
    } catch (error) {
      next(error);
    }
  },
);

/** The caller's conversations, newest activity first. */
router.get("/chats", validateListChats, validatorMiddleware, async (req, res, next) => {
  try {
    const result = await aiAssistantService.listChats({
      userId: req.userId,
      page: req.query.page,
      limit: req.query.limit,
    });

    res.status(200).json({
      success: true,
      data: result.chats,
      pagination: result.pagination,
      message: "Chats fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

/**
 * One conversation and its messages.
 *
 * `?include=all` returns the envelopes the model emitted and the tool
 * observations it read as well, which is what a debugging view wants.
 */
router.get("/chats/:id", validateChatId, validatorMiddleware, async (req, res, next) => {
  try {
    const data = await aiAssistantService.getChat({
      userId: req.userId,
      chatId: req.params.id,
      limit: req.query.limit,
      includeInternal: req.query.include === "all",
    });

    res.status(200).json({
      success: true,
      data,
      message: "Chat fetched successfully",
    });
  } catch (error) {
    next(error);
  }
});

router.patch("/chats/:id", validateRenameChat, validatorMiddleware, async (req, res, next) => {
  try {
    const data = await aiAssistantService.renameChat({
      userId: req.userId,
      chatId: req.params.id,
      title: req.body.title,
    });

    res.status(200).json({
      success: true,
      data,
      message: "Chat renamed successfully",
    });
  } catch (error) {
    next(error);
  }
});

router.delete("/chats/:id", validateChatId, validatorMiddleware, async (req, res, next) => {
  try {
    const data = await aiAssistantService.deleteChat({
      userId: req.userId,
      chatId: req.params.id,
    });

    res.status(200).json({
      success: true,
      data,
      message: "Chat deleted successfully",
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Withdraw a pending confirmation without asking anything else.
 *
 * For a client that closes the card rather than answering it — the pending
 * write has to be cleared on this side too, or the next question would find
 * it still open.
 */
router.delete(
  "/chats/:id/pending",
  validateChatId,
  validatorMiddleware,
  async (req, res, next) => {
    try {
      const data = await aiAssistantService.cancelPendingAction({
        userId: req.userId,
        chatId: req.params.id,
        confirmationId: req.query.confirmationId || null,
      });

      res.status(200).json({
        success: true,
        data,
        message: "Pending action cancelled",
      });
    } catch (error) {
      next(error);
    }
  },
);

module.exports = router;
