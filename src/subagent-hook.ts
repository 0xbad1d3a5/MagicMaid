/**
 * Copilot runs this before and after each subagent of a sandboxed chat (assets/copilot-plugin/hooks.json).
 * If it fails, Copilot doesn't start the subagent.
 */
import { text } from "node:stream/consumers";
import { formatInstructions, readInstructionsFile } from "./bridge/instructions.js";
import { checkSubagent } from "./subagents/subagent-rules.js";
import { SubagentSlots } from "./subagents/subagent-slots.js";

const { TETO_SUBAGENT_SLOTS: folder, TETO_SUBAGENT_CHAT: chat, TETO_SUBAGENT_LIMIT: limit } = process.env;
if (!folder || !chat || !limit) throw new Error("Not started by Teto.");

const event = process.argv.at(-1)!;
if (event === "subagentStart") {
  // Subagents don't get their chat's system prompt, so this goes in front of their task.
  const instructions = formatInstructions(readInstructionsFile(process.env.TETO_USER_INSTRUCTIONS_FILE));
  const context = [instructions, process.env.TETO_SUBAGENT_NOTE, "Your task:"].filter(Boolean).join("\n\n");
  console.log(JSON.stringify({ additionalContext: context }));
}
const reason = checkSubagent(event, JSON.parse(await text(process.stdin)), new SubagentSlots(folder), chat, Number(limit));
if (reason) console.log(JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: reason }));
