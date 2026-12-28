import type { DiscordEventRecord } from "../discord/events.js";
import type { Outbox } from "../replies/outbox.js";
import type { Banners } from "./banners.js";
import type { Person } from "./chat.js";
import type { Chats } from "./chats.js";
import type { CopilotBridgeDiscordClient } from "./helpers.js";
import { postRequest } from "./relay.js";
import type { PersistedThreadSession } from "./store.js";
import { threadTitle, type ThreadController } from "./threads.js";

/** Not an emoji, so it takes the text colour in the channel list, like the pin. */
const NAME_PREFIX = "❒ ";

export interface SandboxThreadsDeps {
  readonly client: CopilotBridgeDiscordClient;
  readonly chats: Chats;
  readonly threads: ThreadController;
  readonly banners: Banners;
  readonly outbox: Outbox;
}

/**
 * `!sandbox <request>`: a new thread whose Copilot can only reach the person's container. That's fixed for as long as
 * the thread exists. Without its entry nobody can use it, instead of getting full access.
 */
export class SandboxThreads {
  constructor(private readonly deps: SandboxThreadsDeps) {}

  async open(event: DiscordEventRecord, person: Person, from: PersistedThreadSession | null, request: string): Promise<void> {
    const { client, chats, threads, banners, outbox } = this.deps;
    const { userId } = person;
    if (chats.sandboxAccess(userId).sandboxMode !== "docker") throw new Error("Sandboxes aren't set up on this Teto.");

    const parentId = from?.parent_channel_id ?? event.channel_id;
    const entry = await threads.create({
      guildId: event.guild_id,
      parentId,
      ownerId: userId,
      name: NAME_PREFIX + (threadTitle(request) || "Sandbox"),
      autoArchiveDuration: 1440,
      sandboxed: true,
    });
    await outbox.send(event.channel_id, `📦 Working on it in <#${entry.thread_id}>. Everything there stays in your sandbox.`, event.id);
    await banners.post(entry.thread_id, { mode: "thread-forward", parentChannelId: parentId });
    const posted = await postRequest(client, entry, event, `📦 *Sandbox request from* <@${userId}>`, request);
    chats.thread(entry).send({ kind: "prompt", event: posted, cleanedText: request, threadId: entry.thread_id });
  }
}
