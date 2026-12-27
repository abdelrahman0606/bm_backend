const { getEventDispatcher, EVENT_TYPES } = require("../../core/events/eventDispatcher");
const { resolveCompanyForUser } = require("../../core/access/companyResolver");
const NotificationHelper = require("../notifications/notificationHelper");
const { NotificationType, NotificationPriority } = require("../notifications/notificationEnums");
const { OUTCOME, ACTION_TYPES } = require("./scheduledTaskConstants");

/**
 * Telling somebody about work that was done while they were not looking.
 */

const TITLES = Object.freeze({
  [OUTCOME.OK]: "Scheduled task done",
  [OUTCOME.FAILED]: "Scheduled task failed",
  [OUTCOME.MISSED]: "Scheduled task missed",
  [OUTCOME.UNCERTAIN]: "Scheduled task: please check",
});

/** A notification to one person. Never throws: the work is already done. */
const notifyUser = async ({ userId, companyId = null, title, body, entityId, metadata = {}, priority = NotificationPriority.HIGH }) => {
  let company = companyId ? String(companyId) : null;
  if (!company) company = await resolveCompanyForUser(userId).catch(() => null);

  return NotificationHelper.send({
    companyId: company,
    userId,
    type: NotificationType.GENERAL,
    priority,
    title,
    body,
    createdBy: String(userId),
    action: { type: "scheduled_task", entityId: String(entityId), route: "/notifications" },
    metadata,
    // The stored kind belongs to a company; without one it is still pushed.
    withDatabase: Boolean(company),
  });
};

/**
 * The live event goes out for every run. A notification only for what the
 * person would want to be interrupted about: a one-off, or anything that went
 * wrong and will not be tried again.
 */
const announceRun = async ({ task, result, willRetry }) => {
  const id = String(task._id);
  const userId = String(task.userId);
  try {
    getEventDispatcher().sendToUser(
      userId,
      EVENT_TYPES.SCHEDULED_TASK,
      { taskId: id, title: task.title, status: task.status, outcome: result.outcome, summary: result.summary, nextRunAt: task.nextRunAt },
      { action: "task.ran" },
    );
    if (willRetry || (task.repeat && result.outcome === OUTCOME.OK)) return;
    // A reminder is already a notification; "reminder done" would be a second.
    if (result.outcome === OUTCOME.OK && task.action.name === "remind_me") return;
    await notifyUser({
      userId,
      companyId: task.companyId,
      title: TITLES[result.outcome],
      // "Sent to Ahmed Ali" says it all; an endpoint's "200" does not.
      body:
        result.outcome === OUTCOME.OK && task.action.type === ACTION_TYPES.AGENT_TOOL
          ? result.summary || task.title
          : `${task.title}${result.summary ? ` — ${result.summary}` : ""}`,
      entityId: id,
      priority: result.outcome === OUTCOME.OK ? NotificationPriority.NORMAL : NotificationPriority.HIGH,
      metadata: { taskId: id, status: task.status, outcome: result.outcome },
    });
  } catch (error) {
    console.error(`[scheduler] could not announce task ${id}: ${error.message}`);
  }
};

module.exports = { announceRun, notifyUser };
