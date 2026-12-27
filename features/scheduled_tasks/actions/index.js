const ApiError = require("../../../utils/apiError");
const apiCallAction = require("./apiCallAction");
const agentToolAction = require("./agentToolAction");

/**
 * Every kind of thing a task can do.
 *
 * To add one: a module with a `type`, a `prepare(input, identity)` that checks
 * the request and returns `{ name, operation, title, payload }`, and a
 * `run({ payload, identity })` that returns `{ outcome, summary, retryable }`.
 * Then a line here and its type in ACTION_TYPES. The timer, the retries, the
 * repeats and the API are the same for all of them.
 */
const ACTIONS = new Map([apiCallAction, agentToolAction].map((action) => [action.type, action]));

const actionFor = (type) => {
  const action = ACTIONS.get(type);
  if (!action) throw new ApiError(`action.type must be one of: ${[...ACTIONS.keys()].join(", ")}.`, 400);
  return action;
};

module.exports = { actionFor };
