const express = require("express");
const { body } = require("express-validator");

const ApiError = require("../../utils/apiError");
const { actorOf } = require("../../core/access/accessMiddleware");
const { validatorMiddleware } = require("../../middlewares/validatorMiddleware");
const accountService = require("./aiAccountService");

/**
 * The account behind the assistant, for a master only: everyone's questions
 * are asked with it.
 *
 * Mounted under `/ai/account`, after the caller's role was read from the
 * database.
 */
const router = express.Router();

router.use((req, res, next) =>
  actorOf(req).isMaster ? next() : next(new ApiError("Only a master can manage the assistant's account.", 403)),
);

const answer = (message, work) => async (req, res, next) => {
  try {
    const data = await work(req);
    res.status(200).json({ success: true, data, message });
  } catch (error) {
    next(error);
  }
};

/** Who is signed in, and which page to sign in on. */
router.get("/", answer("Account read successfully", () => accountService.getAccount()));

/** Hand over a session made by signing in inside the app. */
router.put(
  "/",
  body("cookies").isArray({ min: 1, max: 10 }).withMessage("cookies must be a list"),
  // Its errors would repeat the value, which here is a secret.
  body("cookies.*.value").isString().withMessage("Each cookie needs a value").hide(),
  validatorMiddleware,
  answer("Account connected successfully", async (req) => {
    const cookies = req.body.cookies.map(({ name, value, domain }) => ({ name, value, domain }));
    const data = await accountService.connectAccount(cookies);
    console.log(`[ai] user ${req.userId} signed the assistant in to an account`);
    return data;
  }),
);

router.delete(
  "/",
  answer("Account disconnected successfully", async (req) => {
    const data = await accountService.disconnectAccount();
    console.log(`[ai] user ${req.userId} signed the assistant out of its account`);
    return data;
  }),
);

module.exports = router;
