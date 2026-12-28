import type { DiscordEventRecord } from "../discord/events.js";
import type { CopilotBridgeDiscordClient } from "./helpers.js";
import type { PersistedThreadSession } from "./store.js";

const MAX_PREVIEW = 1_700;
const MAX_FILE_LIST = 200;

const cut = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/**
 * Shows a request in the thread that will answer it, because it was written somewhere else.
 * Returns the request as if it had been sent there, so the answer replies to what was posted.
 */
export async function postRequest(
  client: Pick<CopilotBridgeDiscordClient, "sendMessage">,
  thread: PersistedThreadSession,
  request: DiscordEventRecord,
  heading: string,
  text: string,
): Promise<DiscordEventRecord> {
  const files = request.attachments.map((file) => `📎 ${file.filename}`).join("\n");
  const shown = [cut(text, MAX_PREVIEW), cut(files, MAX_FILE_LIST)].filter(Boolean).join("\n");
  const posted = await client.sendMessage(thread.thread_id, `${heading}\n>>> ${shown}`, { silent: true, repliedUser: false });
  return { ...request, id: posted.id, guild_id: thread.guild_id, channel_id: thread.thread_id, reply_to_message_id: null };
}

/** Tells Copilot when an admin writes in someone else's chat. Otherwise it would take them for the owner. */
export function adminNote(authorId: string, ownerId: string): { note?: string } {
  if (authorId === ownerId) return {};
  return {
    note: `This message is from an admin of this Teto. The chat belongs to someone else (user_id ${ownerId}). Answer the admin. Messages without this note are from the owner.`,
  };
}
