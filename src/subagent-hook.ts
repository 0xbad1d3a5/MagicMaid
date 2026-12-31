/**
 * Copilot runs this before and after each subagent of a sandboxed chat (assets/copilot-plugin/hooks.json).
 * If it fails, Copilot doesn't start the subagent.
 */
import { text } from "node:stream/consumers";
import { checkSubagent } from "./subagents/subagent-rules.js";
import { SubagentSlots } from "./subagents/subagent-slots.js";

const { TETO_SUBAGENT_SLOTS: folder, TETO_SUBAGENT_CHAT: chat, TETO_SUBAGENT_LIMIT: limit } = process.env;
if (!folder || !chat || !limit) throw new Error("Not started by Teto.");

const reason = checkSubagent(process.argv.at(-1)!, JSON.parse(await text(process.stdin)), new SubagentSlots(folder), chat, Number(limit));
if (reason) console.log(JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: reason }));
