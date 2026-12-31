import type { SubagentSlots } from "./subagent-slots.js";

/** What Copilot tells a hook. `agentId` is only there when a subagent did it. */
export interface HookInput {
  toolName?: string;
  toolCallId?: string;
  toolArgs?: Record<string, unknown>;
  agentId?: string;
}

const AGENT_TYPE = "general-purpose";
/** Would let a subagent cost more than the chat it belongs to. */
const MODEL_OPTIONS = ["model", "reasoning_effort", "context_tier"];

/** Called by Copilot around every subagent of a sandboxed chat. Returns why it may not start, or null. */
export function checkSubagent(event: string, input: HookInput, slots: SubagentSlots, chat: string, limit: number): string | null {
  if (event === "subagentStop") slots.release(chat);
  if (event === "postToolUseFailure" && !input.agentId) slots.release(chat, input.toolCallId);
  if (event !== "preToolUse") return null;

  if (input.agentId) return "Subagents can't start or message other subagents. Do this yourself.";
  // It would wake one that has finished, without a new check.
  if (input.toolName === "write_agent") return "Subagents can't be messaged here. Start a new one with everything it needs to know.";
  const args = input.toolArgs ?? {};
  if (args.agent_type !== AGENT_TYPE) return `Only agent_type "${AGENT_TYPE}" is available here.`;
  if (MODEL_OPTIONS.some((option) => args[option])) return `Subagents use this chat's model. Leave out ${MODEL_OPTIONS.join(", ")}.`;
  if (slots.take(limit, chat, input.toolCallId ?? "")) return null;
  return `This user already has ${limit} subagents running, counting all their chats. Wait for one to finish, or do this yourself.`;
}
