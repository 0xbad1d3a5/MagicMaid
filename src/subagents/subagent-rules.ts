import type { SubagentSlots } from "./subagent-slots.js";

/** What Copilot tells a hook. `agentId` is only there when a subagent did it. */
export interface HookInput {
  toolName?: string;
  toolCallId?: string;
  agentId?: string;
}

/** Called by Copilot around every subagent of a sandboxed chat. Returns why it may not start, or null. */
export function checkSubagent(event: string, input: HookInput, slots: SubagentSlots, chat: string, limit: number): string | null {
  if (event === "subagentStop") slots.release(chat);
  if (event === "postToolUseFailure" && !input.agentId) slots.release(chat, input.toolCallId);
  if (event !== "preToolUse") return null;

  if (input.agentId) return "Subagents can't start or message other subagents. Do this yourself.";
  // It would wake one that has finished, without a new check.
  if (input.toolName === "write_agent") return "Subagents can't be messaged here. Start a new one with everything it needs to know.";
  if (slots.take(limit, chat, input.toolCallId ?? "")) return null;
  return `This user already has ${limit} subagents running, counting all their chats. Wait for one to finish, or do this yourself.`;
}
