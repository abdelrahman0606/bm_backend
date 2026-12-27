const { defineTool, ToolCall, ToolOutcome, PARAM_TYPES } = require("../../../core/ai_agent/agentTool");
const { RISK } = require("../../../core/ai_agent/agentPolicy");
const { UNITS, resolveTimeZone, formatInZone, describeRepeat } = require("../../../core/scheduler/recurrence");
const taskService = require("../../scheduled_tasks/scheduledTaskService");
const agentToolAction = require("../../scheduled_tasks/actions/agentToolAction");
const { notifyUser } = require("../../scheduled_tasks/scheduledTaskNotifier");
const { STATUS } = require("../../scheduled_tasks/scheduledTaskConstants");

/**
 * Doing things later from the chat.
 *
 * There is one tool for scheduling, and it takes the name of another. So
 * anything the assistant can do now it can do later, including what is added
 * after this was written.
 *
 * What is to be done is settled and asked about when it is scheduled, because
 * nobody will be there to ask when it runs.
 */

/** Its own tools may not be scheduled: see actions/agentToolAction.js. */
const CATEGORY = "schedule";

const ACTIVE = [STATUS.SCHEDULED, STATUS.RUNNING, STATUS.PAUSED];

const TIME_PARAMS = [
  {
    name: "in_minutes",
    type: PARAM_TYPES.NUMBER,
    description: 'For "in five minutes" or "after an hour": how many minutes from now. Never work out the clock time yourself.',
    example: 5,
  },
  {
    name: "run_at",
    description:
      'For a date or a clock time: the user\'s local time as YYYY-MM-DDTHH:mm, with no "Z" and no offset. Read it against user_local_time.',
    example: "2026-12-25T09:00",
  },
];

/** The model's words for a time, as the service takes them. */
const _askedTime = (call, zone) => {
  const minutes = call.getNumber("in_minutes");
  const runAt = call.getString("run_at");
  if (runAt && /(Z|[+-]\d{2}:?\d{2})$/i.test(runAt.replace(/^\d{4}-\d{2}-\d{2}/, ""))) {
    // It may be UTC, or the local time with a Z put on it. Hours apart, and
    // there is no telling which, so it is asked for again.
    throw new Error('Write run_at in the user\'s local time, without "Z" or an offset.');
  }
  return {
    delaySeconds: minutes === null ? undefined : minutes * 60,
    runAt: minutes === null ? runAt : undefined,
    timeZone: zone,
  };
};

const _minutes = (seconds) => {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return `${Math.round(seconds)} seconds`;
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${hours} hour${hours === 1 ? "" : "s"}${rest ? ` ${rest} minutes` : ""}`;
};

const _brief = (task) => ({
  id: String(task._id),
  title: task.title,
  status: task.status,
  next_run: task.nextRunAt ? formatInZone(task.nextRunAt, task.timeZone) : null,
  ...(task.repeat ? { repeats: describeRepeat(task.repeat, task.timeZone) } : {}),
  ...(task.lastOutcome ? { last_result: `${task.lastOutcome}: ${task.lastSummary}` } : {}),
});

const scheduleTask = ({ identity, zone, companyId }) =>
  defineTool({
    name: "schedule_task",
    category: CATEGORY,
    description:
      "Do one of the other operations later, or again and again. Use it " +
      "whenever the user gives a time for something: \"send Ahmed a WhatsApp " +
      "in 5 minutes\" is this with operation send_whatsapp_message. For " +
      "\"remind me\", the operation is remind_me. Give in_minutes or run_at. " +
      "It works out names itself, so nothing has to be looked up first.",
    writes: true,
    // As risky as what it will do, once it does it.
    risk: (call) => call.getObject("settled")?.risk ?? RISK.HIGH,
    // "Stop asking" about a scheduled message is not leave to schedule a
    // deletion, so the allowance is for this operation and no other.
    allowance: (call) => `schedule_task:${call.getString("operation")}`,
    parameters: [
      { name: "operation", required: true, description: "The name of the operation to run then, from this same list.", example: "send_whatsapp_message" },
      {
        name: "arguments",
        type: PARAM_TYPES.OBJECT,
        required: true,
        description: "The parameters of that operation, exactly as it describes them.",
        example: { to: "Ahmed", message: "On my way" },
      },
      ...TIME_PARAMS,
      { name: "repeat", allowed: [...UNITS], description: "Only for something that repeats: the unit it repeats by. The first run is at in_minutes or run_at." },
      { name: "repeat_every", type: PARAM_TYPES.INTEGER, description: "How many of those units between runs. 1 if left out.", example: 1 },
      { name: "weekdays", type: PARAM_TYPES.STRING_LIST, description: "With repeat week: which days, as sun, mon, tue, wed, thu, fri, sat." },
      { name: "repeat_until", description: "When a repeat ends, in the user's local time as YYYY-MM-DDTHH:mm. Leave out for no end." },
      { name: "title", description: "A few words naming the task, in the user's language." },
    ],

    prepare: async (call) => {
      const unit = call.getString("repeat");
      const asked = {
        ..._askedTime(call, zone),
        repeat: unit
          ? {
              unit,
              interval: call.getInt("repeat_every") ?? 1,
              weekdays: call.getStringList("weekdays"),
              until: call.getString("repeat_until"),
            }
          : null,
      };
      // The time first: it is the cheaper of the two to be told is wrong.
      const timing = taskService.readTiming(asked);

      const settled = await agentToolAction.settle(
        { tool: call.getString("operation"), arguments: call.getObject("arguments") },
        identity,
      );
      if (settled instanceof ToolOutcome) return settled;

      return new ToolCall(call.tool, {
        ...call.arguments,
        settled,
        when: {
          ...asked,
          // A clock time is fixed now. A delay is counted from the answer, so
          // it is not used up while the question is on the screen.
          runAt: asked.delaySeconds === undefined ? timing.firstRunAt.toISOString() : undefined,
          shown: formatInZone(timing.firstRunAt, timing.timeZone),
          repeats: describeRepeat(timing.repeat, timing.timeZone),
        },
      });
    },

    confirmation: (call) => {
      const settled = call.getObject("settled");
      const when = call.getObject("when");
      if (!settled || !when) return `Schedule ${call.getString("operation")}?`;
      const time = when.delaySeconds ? `in ${_minutes(when.delaySeconds)} (about ${when.shown})` : `on ${when.shown}`;
      return `Schedule this ${time}${when.repeats ? `, then ${when.repeats}` : ""}? ${settled.question}`;
    },

    handler: async (call) => {
      const settled = call.getObject("settled");
      const when = call.getObject("when");
      if (!settled || !when) return ToolOutcome.failure("Nothing was worked out, so nothing was scheduled.");

      const task = await taskService.save({
        identity,
        companyId,
        source: "ai",
        type: agentToolAction.type,
        title: call.getString("title"),
        prepared: settled,
        timing: taskService.readTiming(when),
      });
      return ToolOutcome.success({
        summary: `Scheduled for ${formatInZone(task.nextRunAt, task.timeZone)}`,
        data: { scheduled: true, note: "It has not been done yet. The user is notified when it runs.", task: _brief(task) },
      });
    },
  });

const listTasks = ({ identity }) =>
  defineTool({
    name: "list_scheduled_tasks",
    category: CATEGORY,
    description:
      "What the user has scheduled, soonest first, with the id of each. Shows " +
      "what is still to come unless include_finished is true, which adds what " +
      "has already run and how it went.",
    parameters: [
      { name: "include_finished", type: PARAM_TYPES.BOOLEAN, description: "Also show tasks that ran, failed or were cancelled." },
    ],
    handler: async (call) => {
      const { tasks, pagination } = await taskService.list({
        userId: identity.userId,
        status: call.getBool("include_finished") ? undefined : ACTIVE,
        limit: 25,
      });
      return ToolOutcome.success({
        summary: `${pagination.total} scheduled task(s)`,
        data: { total: pagination.total, tasks: tasks.map(_brief) },
      });
    },
  });

const cancelTasks = ({ identity }) =>
  defineTool({
    name: "cancel_scheduled_tasks",
    category: CATEGORY,
    description: "Cancel one or more scheduled tasks, so they do not run. Takes the ids from list_scheduled_tasks.",
    writes: true,
    risk: (call) => (call.getStringList("ids").length > 1 ? RISK.HIGH : RISK.LOW),
    parameters: [
      { name: "ids", type: PARAM_TYPES.STRING_LIST, required: true, description: "The ids of the tasks to cancel." },
    ],
    // So the question names them, and an id that was made up is caught first.
    prepare: async (call) => {
      const ids = [...new Set(call.getStringList("ids"))];
      if (ids.some((id) => !/^[a-f0-9]{24}$/i.test(id))) {
        return ToolOutcome.failure("Those are not task ids. Get them from list_scheduled_tasks.");
      }
      const tasks = await Promise.all(ids.map((id) => taskService.get({ userId: identity.userId, id })));
      return new ToolCall(call.tool, { ids, titles: tasks.map((task) => task.title) });
    },
    confirmation: (call) => {
      const titles = call.getStringList("titles");
      const named = titles.slice(0, 5).map((title) => `"${title}"`).join(", ");
      const more = titles.length > 5 ? ` and ${titles.length - 5} more` : "";
      return `Cancel ${named || "these scheduled tasks"}${more}?`;
    },
    handler: async (call) => {
      const results = await Promise.all(
        call.getStringList("ids").map(async (id) => {
          try {
            const task = await taskService.cancel({ userId: identity.userId, id });
            const running = task.status === STATUS.RUNNING;
            return { id, title: task.title, cancelled: !running, ...(running ? { note: "It is running right now and will finish this run." } : {}) };
          } catch (error) {
            return { id, cancelled: false, note: error.message };
          }
        }),
      );
      const done = results.filter((result) => result.cancelled).length;
      const summary = `${done} of ${results.length} cancelled`;
      return done === 0 ? ToolOutcome.failure(results.map((r) => r.note).join(" "), { summary }) : ToolOutcome.success({ summary, data: { results } });
    },
  });

const rescheduleTask = ({ identity, zone }) =>
  defineTool({
    name: "reschedule_task",
    category: CATEGORY,
    description: "Move a scheduled task to another time. What it does and how it repeats stay the same. Takes its id from list_scheduled_tasks.",
    writes: true,
    risk: RISK.LOW,
    parameters: [{ name: "id", required: true, description: "The id of the task." }, ...TIME_PARAMS],
    confirmation: (call) => {
      const minutes = call.getNumber("in_minutes");
      return `Move this scheduled task to ${minutes === null ? call.getString("run_at") : `${_minutes(minutes * 60)} from now`}?`;
    },
    handler: async (call) => {
      const id = call.getString("id");
      if (!/^[a-f0-9]{24}$/i.test(id)) return ToolOutcome.failure("That is not a task id. Get it from list_scheduled_tasks.");
      const time = _askedTime(call, zone);
      if (time.runAt === null) return ToolOutcome.failure("Say when: in_minutes or run_at.");
      const task = await taskService.update({ userId: identity.userId, id, input: time });
      return ToolOutcome.success({
        summary: `Moved to ${formatInZone(task.nextRunAt, task.timeZone)}`,
        data: { task: _brief(task) },
      });
    },
  });

const remindMe = ({ identity, companyId }) =>
  defineTool({
    name: "remind_me",
    // Not the schedule category: this one is there to be scheduled.
    category: "reminders",
    description: "Send the signed-in user a notification. For a reminder at a time, schedule it with schedule_task.",
    writes: true,
    // Reaches nobody but the person who asked for it.
    risk: RISK.LOW,
    parameters: [{ name: "message", required: true, description: "What to remind them of, in their language." }],
    confirmation: (call) => `Remind you: "${call.getString("message")}"?`,
    handler: async (call) => {
      const sent = await notifyUser({
        userId: identity.userId,
        companyId,
        title: "Reminder",
        body: call.getString("message"),
        entityId: identity.userId,
      });
      return sent
        ? ToolOutcome.success({ summary: "Reminder sent", data: { reminded: true } })
        : ToolOutcome.failure("The notification could not be sent.");
    },
  });

const buildScheduleTools = ({ userId, actor, authorization = null, timeZone = null, companyId = null }) => {
  const context = { identity: { userId, actor, authorization }, zone: resolveTimeZone(timeZone), companyId };
  return [scheduleTask, listTasks, rescheduleTask, cancelTasks, remindMe].map((build) => build(context));
};

module.exports = { buildScheduleTools };
