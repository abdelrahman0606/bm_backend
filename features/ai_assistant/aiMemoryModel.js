const mongoose = require("mongoose");
const { MEMORY_KINDS, MAX_FACT_CHARS } = require("../../core/ai_agent/agentMemory");

/**
 * One thing the assistant remembers about one person.
 *
 * Per person and never shared: what somebody calls a company, and which
 * companies they have seen, is theirs. What each kind is for is in
 * core/ai_agent/agentMemory.js.
 */
const aiMemorySchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    kind: { type: String, required: true, enum: Object.values(MEMORY_KINDS) },

    /** What makes it the same memory: `company:<id>`, or the folded words. */
    key: { type: String, required: true, maxlength: 400 },

    /** An entity's kind of row, its id, its name, and what it gets called. */
    type: { type: String, default: null },
    refId: { type: String, default: null },
    label: { type: String, default: null },
    aliases: { type: [String], default: [] },

    /** A fact's words, or the kind of request a skill answers. */
    text: { type: String, default: null, maxlength: MAX_FACT_CHARS },
    /** The operations that carried a skill's request out, in order. */
    tools: { type: [String], default: [] },

    uses: { type: Number, default: 0 },
    lastUsedAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

// Two turns learning the same thing at once have to end in one memory.
aiMemorySchema.index({ userId: 1, kind: 1, key: 1 }, { unique: true });
aiMemorySchema.index({ userId: 1, kind: 1, lastUsedAt: -1 });

module.exports = mongoose.model("AiMemory", aiMemorySchema);
