const { defineTool, ToolOutcome, PARAM_TYPES } = require("../../../core/ai_agent/agentTool");
const { RISK } = require("../../../core/ai_agent/agentPolicy");
const { MEMORY_KINDS } = require("../../../core/ai_agent/agentMemory");
const memoryService = require("../aiMemoryService");

/**
 * What the person can have the assistant remember, and take back.
 *
 * Names and ways of doing things are learned without anybody asking. These
 * are for what only the person can say, and for seeing and undoing all of it.
 */

const CATEGORY = "memory";

const rememberThis = ({ userId }) =>
  defineTool({
    name: "remember_this",
    category: CATEGORY,
    description:
      "Remember something for every later conversation with this user: how " +
      "they like to be answered, or a lasting fact about their work. Use it " +
      'when they say "remember", "always" or "from now on", or tell you what ' +
      "they prefer. Only what the user said themselves, in their own message.",
    writes: true,
    risk: RISK.LOW,
    parameters: [
      {
        name: "note",
        required: true,
        description: "What to remember, as one short sentence that makes sense on its own.",
        example: "Prefers short answers in Arabic",
      },
    ],
    confirmation: (call) => `Remember this: "${call.getString("note")}"?`,
    handler: async (call) => {
      const memory = await memoryService.remember({ userId, text: call.getString("note") });
      return ToolOutcome.success({ summary: "Remembered", data: { remembered: memory.text } });
    },
  });

const showMemory = ({ userId }) =>
  defineTool({
    name: "show_memory",
    category: CATEGORY,
    description: "What you remember about this user from other conversations, with the id of each memory.",
    handler: async () => {
      const all = await memoryService.list({ userId });
      const of = (kind) => all.filter((row) => row.kind === kind);
      return ToolOutcome.success({
        summary: `${all.length} memories`,
        data: {
          facts: of(MEMORY_KINDS.FACT).map(({ id, text }) => ({ id, text })),
          known_names: of(MEMORY_KINDS.ENTITY).slice(0, 20).map(({ id, type, label }) => ({ id, type, name: label })),
          known_names_total: of(MEMORY_KINDS.ENTITY).length,
          learned_requests: of(MEMORY_KINDS.SKILL).slice(0, 10).map(({ id, text }) => ({ id, text })),
        },
      });
    },
  });

const forgetMemory = ({ userId }) =>
  defineTool({
    name: "forget_memory",
    category: CATEGORY,
    description:
      "Forget one memory by the id show_memory gives, or all of them. This " +
      "is only what you remember; it deletes nothing in the application.",
    writes: true,
    risk: (call) => (call.getBool("everything") ? RISK.HIGH : RISK.LOW),
    parameters: [
      { name: "memory_id", description: "The memory's id, from show_memory." },
      { name: "everything", type: PARAM_TYPES.BOOLEAN, description: "True to forget all of it." },
    ],
    confirmation: (call) =>
      call.getBool("everything") ? "Forget everything I remember about you?" : "Forget this memory?",
    handler: async (call) => {
      if (call.getBool("everything")) {
        const { deleted } = await memoryService.forgetAll({ userId });
        return ToolOutcome.success({ summary: `Forgot ${deleted} memories`, data: { forgotten: deleted } });
      }
      const id = call.getString("memory_id");
      if (!id) return ToolOutcome.failure("Say which memory: give its memory_id, or everything: true.");
      const memory = await memoryService.forget({ userId, id });
      return ToolOutcome.success({ summary: "Forgotten", data: { forgotten: memory.text || memory.label } });
    },
  });

const buildMemoryTools = (context) => [rememberThis(context), showMemory(context), forgetMemory(context)];

module.exports = { buildMemoryTools };
