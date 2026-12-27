const {
  ToolCall,
  ToolOutcome,
  validateCall,
  confirmationTextOf,
  PARAM_TYPES,
} = require("../../../core/ai_agent/agentTool");
const { riskOf } = require("../../../core/ai_agent/agentPolicy");
const ApiError = require("../../../utils/apiError");
const { OUTCOME, ACTION_TYPES } = require("../scheduledTaskConstants");

/**
 * Doing later what the AI agent can do now.
 *
 *   { tool: "send_whatsapp_message", arguments: { to: "Ahmed", message: "hi" } }
 *
 * Every operation the agent has can be scheduled without writing anything
 * here. The call is settled when the task is made - which Ahmed, from which
 * account - so what was agreed to is what runs. Permission is asked twice:
 * then, and again when it runs.
 */

/** Its own tools: a task that makes tasks has no end. */
const OWN_CATEGORY = "schedule";

const _registryFor = (identity) => {
  // Required here because the scheduling tools in that registry come back to
  // this module through the service.
  const { buildToolRegistry } = require("../../ai_assistant/tools");
  return buildToolRegistry(identity);
};

/** Why this cannot be left to run by itself, or null. */
const _notSchedulable = (tool, call) => {
  if (!tool.writes) return `${tool.name} only reads, so there is nothing to schedule. Run it now.`;
  if (tool.category === OWN_CATEGORY) return `${tool.name} cannot itself be scheduled.`;
  if (tool.parameters.some((param) => param.type === PARAM_TYPES.DEVICE)) {
    return `${tool.name} needs the person and their device at the time, so it cannot be scheduled.`;
  }
  const file = tool.parameters.find((param) => param.type === PARAM_TYPES.ATTACHMENT && call.has(param.name));
  if (file) return `${tool.name} cannot be scheduled with a file. Leave out "${file.name}", or do it now.`;
  return null;
};

/**
 * Settles the call, or says why not.
 *
 * @returns {Promise<object|ToolOutcome>} An outcome when the person has to be
 *   asked something first, such as which of two Ahmeds.
 */
const settle = async (input, identity) => {
  const tool = _registryFor(identity).find(input.tool);
  if (!tool) return ToolOutcome.failure(`There is no operation named "${input.tool}".`);

  let call = new ToolCall(tool.name, input.arguments);
  const problem = _notSchedulable(tool, call) || validateCall(tool, call);
  if (problem) return ToolOutcome.failure(problem);
  if (typeof tool.gate === "function" && !(await tool.gate(call))) return ToolOutcome.denied(tool.deniedReason);

  if (typeof tool.prepare === "function") {
    const prepared = await tool.prepare(call);
    if (prepared instanceof ToolOutcome) return prepared;
    call = prepared;
  }

  const question = confirmationTextOf(tool, call);
  return {
    name: tool.name,
    operation: "run",
    title: question.replace(/\?(\s|$)/, "$1").slice(0, 200),
    question,
    risk: riskOf(tool, call),
    payload: { tool: tool.name, arguments: call.arguments },
  };
};

const prepare = async (input, identity) => {
  const settled = await settle(input, identity);
  if (settled instanceof ToolOutcome) {
    throw new ApiError(settled.error || settled.data?.hint || settled.summary, settled.denied ? 403 : 400);
  }
  return settled;
};

const run = async ({ payload, identity }) => {
  const tool = _registryFor(identity).find(payload.tool);
  if (!tool) return { outcome: OUTCOME.FAILED, summary: `There is no operation named "${payload.tool}" any more.` };

  const call = new ToolCall(tool.name, payload.arguments);
  try {
    if (typeof tool.gate === "function" && !(await tool.gate(call))) {
      return { outcome: OUTCOME.FAILED, summary: tool.deniedReason || "No longer allowed." };
    }
  } catch (error) {
    // Nothing has been started yet, so this one is certain.
    return { outcome: OUTCOME.FAILED, retryable: true, summary: `Permission could not be checked: ${error.message}` };
  }

  let outcome;
  try {
    outcome = await tool.handler(call, { signal: null });
  } catch (error) {
    // Refused by the service, in words written for a person. Anything else is
    // a crash part way, and the runner reports that as unknown.
    if (error.statusCode >= 400 && error.statusCode < 500) return { outcome: OUTCOME.FAILED, summary: error.message };
    throw error;
  }
  if (outcome.ok) return { outcome: OUTCOME.OK, summary: outcome.summary };
  return {
    outcome: outcome.uncertain ? OUTCOME.UNCERTAIN : OUTCOME.FAILED,
    retryable: outcome.retryable,
    summary: outcome.summary,
  };
};

module.exports = { type: ACTION_TYPES.AGENT_TOOL, prepare, run, settle };
