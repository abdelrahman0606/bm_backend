const express = require("express");

const service = require("./scheduledTaskService");
const { validateCreate, validateUpdate, validateId, validateList } = require("./scheduledTaskValidator");
const { validatorMiddleware } = require("../../middlewares/validatorMiddleware");
const { verifyAuthToken } = require("../../middlewares/authMiddleware");
const { attachActor, actorOf } = require("../../core/access/accessMiddleware");

/**
 * Scheduled tasks, for anything that wants one: the app, another service, or
 * the AI agent. Everybody sees and changes only their own.
 */
const router = express.Router();
router.use(verifyAuthToken, attachActor);

const answer = (work, message, status = 200) => async (req, res, next) => {
  try {
    res.status(status).json({ success: true, data: await work(req), message });
  } catch (error) {
    next(error);
  }
};
const own = (req) => ({ userId: req.userId, id: req.params.id });

router.post("/", validateCreate, validatorMiddleware, answer((req) => service.create({
  identity: { userId: req.userId, actor: actorOf(req), authorization: req.headers.authorization },
  input: req.body,
}), "Task scheduled successfully", 201));

router.get("/", validateList, validatorMiddleware, answer((req) => service.list({
  userId: req.userId, status: req.query.status, page: Number(req.query.page) || 1, limit: Number(req.query.limit) || 20,
}), "Scheduled tasks fetched successfully"));

router.get("/:id", validateId, validatorMiddleware, answer((req) => service.get(own(req)), "Scheduled task fetched successfully"));
router.patch("/:id", validateUpdate, validatorMiddleware, answer((req) => service.update({ ...own(req), input: req.body }), "Scheduled task updated successfully"));
router.delete("/:id", validateId, validatorMiddleware, answer((req) => service.cancel(own(req)), "Scheduled task cancelled"));
router.post("/:id/pause", validateId, validatorMiddleware, answer((req) => service.pause(own(req)), "Scheduled task paused"));
router.post("/:id/resume", validateId, validatorMiddleware, answer((req) => service.resume(own(req)), "Scheduled task resumed"));
router.post("/:id/run", validateId, validatorMiddleware, answer((req) => service.runNow(own(req)), "Scheduled task is running now"));

module.exports = router;
