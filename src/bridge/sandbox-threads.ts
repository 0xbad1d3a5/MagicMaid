import type { DiscordEventRecord } from "../discord/events.js";
import type { Outbox } from "../replies/outbox.js";
import type { Banners } from "./banners.js";
import type { Person } from "./chat.js";
import type { Chats } from "./chats.js";
import type { CopilotBridgeDiscordClient } from "./helpers.js";
import type { PersistedThreadSession } from "./store.js";
import type { ThreadController } from "./threads.js";

/** Not an emoji, so it takes the text colour in the channel list, like the pin. */
const NAME_PREFIX = "❒ ";
const MAX_NAME_LENGTH = 90;
const MAX_REQUEST_PREVIEW = 1_700;

export interface SandboxThreadsDeps {
  readonly client: CopilotBridgeDiscordClient;
  readonly chats: Chats;
  readonly threads: ThreadController;
  readonly banners: Banners;
  readonly outbox: Outbox;
  log(message: string): void;
}

/**
 * `!sandbox <request>`: a new thread whose Copilot can only reach the person's container. That's fixed for as long as
 * the thread exists. Discord says Teto owns it, so without its entry nobody can use it, instead of getting full access.
 */
export class SandboxThreads {
  constructor(private readonly deps: SandboxThreadsDeps) {}

  async open(event: DiscordEventRecord, person: Person, from: PersistedThreadSession | null, request: string): Promise<void> {
    const { client, chats, threads, banners, outbox } = this.deps;
    const { userId, settings } = person;
    if (!client.createThread) throw new Error("This Discord client can't open threads.");
    if (chats.sandboxAccess(userId).sandboxMode !== "docker") throw new Error("Sandboxes aren't set up on this Teto.");

    const parentId = from?.parent_channel_id ?? event.channel_id;
    const title = request.replace(/<[@#][^>]*>/g, "").replace(/\s+/g, " ").trim() || "Sandbox";
    const name = NAME_PREFIX + (title.length > MAX_NAME_LENGTH ? `${title.slice(0, MAX_NAME_LENGTH - 1).trimEnd()}…` : title);
    const created = await client.createThread(parentId, { name, type: 11, autoArchiveDuration: 1440 });
    const now = new Date().toISOString();
    const entry: PersistedThreadSession = {
      thread_id: created.id,
      guild_id: event.guild_id,
      parent_channel_id: parentId,
      owner_user_id: userId,
      session_id: null,
      name: created.name || name,
      type: 11,
      auto_archive_duration: 1440,
      archived: false,
      sandboxed: true,
      model: settings.model,
      reasoning_effort: settings.reasoningEffort,
      context_tier: settings.contextTier,
      created_at: now,
      last_used_at: now,
    };
    threads.sessions.set(created.id, entry);
    threads.persistSessions();
    this.deps.log(`[user:${userId}] Opened sandbox thread ${created.id}`);

    await client.addThreadMember?.(created.id, userId).catch(() => {});
    await outbox.send(event.channel_id, `📦 Working on it in <#${created.id}>. Everything there stays in your sandbox.`, event.id);
    await banners.post(created.id, { mode: "thread-forward", parentChannelId: parentId });
    const preview = request.length > MAX_REQUEST_PREVIEW ? `${request.slice(0, MAX_REQUEST_PREVIEW)}…` : request;
    // The answer replies to this, because the request itself is in another channel.
    const anchor = await client.sendMessage(created.id, `📦 *Sandbox request from* <@${userId}>\n>>> ${preview}`, { silent: true });
    chats.thread(entry).send({
      kind: "prompt",
      event: { ...event, id: anchor.id, channel_id: created.id, reply_to_message_id: null },
      cleanedText: request,
      threadId: created.id,
    });
  }
}
