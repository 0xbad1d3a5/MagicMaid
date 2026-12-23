import { can } from "../access/policy.js";
import type { DiscordEventRecord } from "../discord/events.js";
import { DiscordApiError, MAX_MESSAGE_LENGTH, type MessageSummary } from "../discord/rest-client.js";
import { splitDiscordMessage } from "../replies/format.js";
import type { Outbox } from "../replies/outbox.js";
import type { Banners } from "./banners.js";
import type { Person } from "./chat.js";
import { actorOf, type Chats } from "./chats.js";
import { downloadDiscordAttachmentBytes, REPOSTER_WEBHOOK_NAME, type CopilotBridgeDiscordClient } from "./helpers.js";
import type { PersistedThreadSession } from "./store.js";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A new thread whose banner isn't posted yet. */
interface PendingThread {
  threadId: string;
  guildId: string;
  parentChannelId: string;
  ownerUserId: string;
  capturedMessages: DiscordEventRecord[];
  deferredBotEvents: Array<{
    event: DiscordEventRecord;
    person: Person;
    botUserId?: string | null;
    botRoleIds?: readonly string[];
  }>;
  firstMessageArrived: () => void;
  waitTimer: ReturnType<typeof setTimeout> | null;
}

export interface ThreadOpeningDeps {
  readonly mentionsOnly: boolean;
  readonly client: CopilotBridgeDiscordClient;
  readonly fetchFn: typeof fetch;
  readonly banners: Banners;
  readonly chats: Chats;
  readonly outbox: Outbox;
  /** How long the first message may take before the banner is posted without it. */
  readonly openingWaitMs: number;
  isDisposed(): boolean;
  isAcceptingNewEvents(): boolean;
  /** No thread is being set up any more. */
  settled(): void;
  /** Handles a message that was held back. */
  receive(
    event: DiscordEventRecord,
    person: Person,
    botUserId: string | null | undefined,
    botRoleIds: readonly string[] | undefined,
    threadEntry: PersistedThreadSession | null,
  ): void;
  log(message: string): void;
}

/** Puts the banner above the first message of a new thread, by reposting what was written before it. */
export class ThreadOpening {
  private readonly pending = new Map<string, PendingThread>();
  private readonly webhooks = new Map<string, { id: string; token: string }>();

  constructor(private readonly deps: ThreadOpeningDeps) {}

  /** For channels that no longer exist. */
  forgetWebhook(channelId: string): void {
    this.webhooks.delete(channelId);
  }

  get idle(): boolean {
    return this.pending.size === 0;
  }

  /** Holds a message back while its thread is being set up. Returns false if it isn't. */
  capture(
    event: DiscordEventRecord,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
  ): boolean {
    const pendingInit = this.pending.get(event.channel_id);
    if (!pendingInit) {
      return false;
    }
    if (!pendingInit.capturedMessages.some((m) => m.id === event.id)) {
      pendingInit.capturedMessages.push(event);
    }
    pendingInit.firstMessageArrived();
    const person = this.deps.chats.people.get(event.author.id);
    if (person && (!this.deps.mentionsOnly || event.mentions_bot)) {
      pendingInit.deferredBotEvents.push({
        event,
        person,
        botUserId,
        botRoleIds,
      });
    }
    return true;
  }

  /** Posts the banner above a new thread's first messages, if one is configured. */
  start(entry: PersistedThreadSession): void {
    if (this.pending.has(entry.thread_id)) {
      return;
    }
    const assets = this.deps.banners.assets();
    if (assets.filePaths.length === 0 && assets.text.length === 0) {
      return;
    }
    let resolveFirstMessage!: () => void;
    const firstMessagePromise = new Promise<void>((resolve) => {
      resolveFirstMessage = resolve;
    });
    const initState: PendingThread = {
      threadId: entry.thread_id,
      guildId: entry.guild_id,
      parentChannelId: entry.parent_channel_id,
      ownerUserId: entry.owner_user_id,
      capturedMessages: [],
      deferredBotEvents: [],
      firstMessageArrived: resolveFirstMessage,
      waitTimer: null,
    };
    this.pending.set(entry.thread_id, initState);
    void this.open(entry, initState, firstMessagePromise);
  }

  stop(): void {
    for (const init of this.pending.values()) {
      if (init.waitTimer) {
        clearTimeout(init.waitTimer);
        init.waitTimer = null;
      }
      init.firstMessageArrived();
    }
    this.pending.clear();
  }

  private async getOrCreateReposterWebhook(
    parentChannelId: string,
  ): Promise<{ id: string; token: string } | null> {
    const cached = this.webhooks.get(parentChannelId);
    if (cached) {
      return cached;
    }
    if (this.deps.client.listChannelWebhooks) {
      try {
        const existing = await this.deps.client.listChannelWebhooks(parentChannelId);
        const reusable = existing.find(
          (wh) =>
            typeof wh.token === "string" &&
            wh.token.length > 0 &&
            wh.name === REPOSTER_WEBHOOK_NAME,
        );
        if (reusable && reusable.token) {
          const entry = { id: reusable.id, token: reusable.token };
          this.webhooks.set(parentChannelId, entry);
          return entry;
        }
      } catch (err) {
        this.deps.log(`Failed to list webhooks on channel ${parentChannelId}: ${errorText(err)}`);
      }
    }
    if (!this.deps.client.createWebhook) {
      return null;
    }
    try {
      const created = await this.deps.client.createWebhook(parentChannelId, REPOSTER_WEBHOOK_NAME);
      if (created.id && created.token) {
        const entry = { id: created.id, token: created.token };
        this.webhooks.set(parentChannelId, entry);
        return entry;
      }
    } catch (err) {
      this.deps.log(`Failed to create reposter webhook on channel ${parentChannelId}: ${errorText(err)}`);
    }
    return null;
  }

  private async resolveUserDisplayAndAvatar(
    guildId: string,
    author: { id: string; username: string; global_name: string | null },
  ): Promise<{ username: string; avatarUrl?: string }> {
    const fallbackName = author.global_name || author.username || "User";
    if (!this.deps.client.getGuildMember || !guildId) {
      return { username: fallbackName };
    }
    try {
      const member = await this.deps.client.getGuildMember(guildId, author.id);
      const user = member.user;
      const username = member.nick || user?.global_name || user?.username || fallbackName;
      let avatarUrl: string | undefined;
      if (member.avatar) {
        const ext = member.avatar.startsWith("a_") ? "gif" : "png";
        avatarUrl = `https://cdn.discordapp.com/guilds/${guildId}/users/${author.id}/avatars/${member.avatar}.${ext}?size=256`;
      } else if (user?.avatar) {
        const ext = user.avatar.startsWith("a_") ? "gif" : "png";
        avatarUrl = `https://cdn.discordapp.com/avatars/${author.id}/${user.avatar}.${ext}?size=256`;
      }
      return { username, avatarUrl };
    } catch (err) {
      this.deps.log(`Failed to resolve guild member ${author.id} for webhook repost: ${errorText(err)}`);
      return { username: fallbackName };
    }
  }

  private async repostMessageAsUser(options: {
    guildId: string;
    parentChannelId: string;
    threadId: string;
    author: { id: string; username: string; global_name: string | null };
    content: string;
    attachments: Array<{ filename: string; url: string; content_type: string | null; size: number }>;
  }): Promise<MessageSummary | null> {
    const files: Array<{ filename: string; data: Uint8Array; contentType?: string }> = [];
    for (const att of options.attachments) {
      const downloaded = await downloadDiscordAttachmentBytes(
        att,
        this.deps.fetchFn,
        (m) => this.deps.log(m),
      );
      if (downloaded) {
        files.push(downloaded);
      }
    }
    const trimmed = options.content.trim();
    if (!trimmed && files.length === 0) {
      return null;
    }

    const { username, avatarUrl } = await this.resolveUserDisplayAndAvatar(
      options.guildId,
      options.author,
    );
    const chunks = options.content
      ? splitDiscordMessage(options.content, MAX_MESSAGE_LENGTH)
      : [""];

    if (this.deps.client.executeWebhook) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const webhook = await this.getOrCreateReposterWebhook(options.parentChannelId);
        if (!webhook) break;
        try {
          let firstPosted: MessageSummary | null = null;
          for (let i = 0; i < chunks.length; i++) {
            const posted = await this.deps.client.executeWebhook(webhook.id, webhook.token, {
              content: chunks[i],
              username,
              avatarUrl,
              threadId: options.threadId,
              silent: true,
              allowMentions: false,
              files: i === 0 && files.length > 0 ? files : undefined,
            });
            if (!firstPosted) {
              firstPosted = posted;
            }
          }
          return firstPosted;
        } catch (err) {
          const status =
            err instanceof DiscordApiError
              ? err.status
              : typeof (err as { status?: unknown })?.status === "number"
                ? (err as { status: number }).status
                : 0;
          if (attempt === 0 && (status === 401 || status === 404)) {
            this.webhooks.delete(options.parentChannelId);
            continue;
          }
          this.deps.log(`Webhook repost failed in thread ${options.threadId}: ${errorText(err)}`);
          break;
        }
      }
    }

    // Fallback: repost as Teto with author attribution so user content is never lost
    try {
      const prefixed = trimmed ? `**${username}:** ${options.content}` : `**${username}:**`;
      const fallbackChunks = splitDiscordMessage(prefixed, MAX_MESSAGE_LENGTH);
      let firstPosted: MessageSummary | null = null;
      for (let i = 0; i < fallbackChunks.length; i++) {
        const posted = await this.deps.client.sendMessage(options.threadId, fallbackChunks[i], {
          silent: true,
          repliedUser: false,
          files: i === 0 && files.length > 0 ? files : undefined,
        });
        if (!firstPosted) {
          firstPosted = posted;
        }
      }
      return firstPosted;
    } catch (err) {
      this.deps.log(`Fallback repost failed in thread ${options.threadId}: ${errorText(err)}`);
      return null;
    }
  }

  private async open(
    entry: PersistedThreadSession,
    initState: PendingThread,
    firstMessagePromise: Promise<void>,
  ): Promise<void> {
    let didLock = false;
    const repostedByOrigId = new Map<string, MessageSummary>();

    try {
      // Wait briefly for the user's opening message so non-admin clients aren't rejected by a premature lock
      if (initState.capturedMessages.length === 0 && this.deps.openingWaitMs > 0) {
        await Promise.race([
          firstMessagePromise,
          new Promise<void>((resolve) => {
            initState.waitTimer = setTimeout(() => {
              initState.waitTimer = null;
              resolve();
            }, this.deps.openingWaitMs);
            initState.waitTimer.unref();
          }),
        ]);
        if (initState.waitTimer) {
          clearTimeout(initState.waitTimer);
          initState.waitTimer = null;
        }
      }

      if (this.deps.isDisposed()) {
        return;
      }

      if (this.deps.client.updateThread) {
        try {
          await this.deps.client.updateThread(entry.thread_id, { locked: true });
          didLock = true;
        } catch (err) {
          this.deps.log(`Failed to lock new thread ${entry.thread_id}: ${errorText(err)}`);
        }
      }

      const { bannerMessageIds, lastBannerMessageId } = await this.deps.banners.post(
        entry.thread_id,
        {
          mode: "thread-forward",
          parentChannelId: entry.parent_channel_id,
        },
      );

      // Collect all non-bot user messages that appeared before the end of the banner
      interface RelocatableMessage {
        id: string;
        author: { id: string; username: string; global_name: string | null };
        content: string;
        attachments: Array<{
          filename: string;
          url: string;
          content_type: string | null;
          size: number;
        }>;
      }
      const byId = new Map<string, RelocatableMessage>();
      for (const captured of initState.capturedMessages) {
        if (captured.id === entry.thread_id || bannerMessageIds.has(captured.id)) continue;
        byId.set(captured.id, {
          id: captured.id,
          author: {
            id: captured.author.id,
            username: captured.author.username,
            global_name: captured.author.global_name ?? null,
          },
          content: captured.content,
          attachments: captured.attachments.map((a) => ({
            filename: a.filename,
            url: a.url,
            content_type: a.content_type ?? null,
            size: a.size,
          })),
        });
      }

      if (this.deps.client.getMessages && lastBannerMessageId) {
        try {
          const page = await this.deps.client.getMessages(entry.thread_id, { limit: 25 });
          const lastBannerBig = BigInt(lastBannerMessageId);
          for (const msg of page.messages) {
            if (msg.author.bot || msg.id === entry.thread_id || bannerMessageIds.has(msg.id)) {
              continue;
            }
            try {
              if (BigInt(msg.id) >= lastBannerBig) continue;
            } catch {
              continue;
            }
            if (!byId.has(msg.id)) {
              byId.set(msg.id, {
                id: msg.id,
                author: {
                  id: msg.author.id,
                  username: msg.author.username,
                  global_name: msg.author.global_name ?? null,
                },
                content: msg.content,
                attachments: msg.attachments.map((a) => ({
                  filename: a.filename,
                  url: a.url,
                  content_type: a.content_type ?? null,
                  size: a.size,
                })),
              });
            }
          }
        } catch (err) {
          this.deps.log(`Failed to inspect pre-banner messages in new thread ${entry.thread_id}: ${errorText(err)}`);
        }
      }

      const preBannerMessages = Array.from(byId.values()).sort((a, b) => {
        try {
          const da = BigInt(a.id);
          const db = BigInt(b.id);
          return da < db ? -1 : da > db ? 1 : 0;
        } catch {
          return a.id.localeCompare(b.id);
        }
      });

      for (const orig of preBannerMessages) {
        if (!orig.content.trim() && orig.attachments.length === 0) {
          continue;
        }
        const reposted = await this.repostMessageAsUser({
          guildId: entry.guild_id,
          parentChannelId: entry.parent_channel_id,
          threadId: entry.thread_id,
          author: orig.author,
          content: orig.content,
          attachments: orig.attachments,
        });
        if (reposted) {
          repostedByOrigId.set(orig.id, reposted);
          if (this.deps.client.deleteMessage) {
            await this.deps.client.deleteMessage(entry.thread_id, orig.id).catch((err) => {
              this.deps.log(`Failed to delete original opening message ${orig.id} in thread ${entry.thread_id}: ${errorText(err)}`);
            });
          }
        }
      }
    } catch (err) {
      this.deps.log(`Failed to initialize banner for new thread ${entry.thread_id}: ${errorText(err)}`);
    } finally {
      if (initState.waitTimer) {
        clearTimeout(initState.waitTimer);
        initState.waitTimer = null;
      }
      if (didLock && this.deps.client.updateThread) {
        await this.deps.client.updateThread(entry.thread_id, { locked: false }).catch((err) => {
          this.deps.log(`Failed to unlock new thread ${entry.thread_id}: ${errorText(err)}`);
        });
      }
      this.pending.delete(entry.thread_id);

      // Replay any deferred Copilot-triggering events BEFORE resolving idle waiters so
      // waitForIdle() / gracefulStop() wait for the opening prompt's turn to complete too.
      if (!this.deps.isDisposed() && this.deps.isAcceptingNewEvents()) {
        for (const deferred of initState.deferredBotEvents) {
          const reposted = repostedByOrigId.get(deferred.event.id);
          const effectiveEvent: DiscordEventRecord = reposted
            ? {
                ...deferred.event,
                id: reposted.id,
                ...(reposted.attachments.length > 0 ? { attachments: reposted.attachments } : {}),
              }
            : deferred.event;
          if (entry.owner_user_id && !can(actorOf(deferred.person), "thread.use", entry.owner_user_id)) {
            void this.deps.outbox.send(
              entry.thread_id,
              `⛔ Only the thread creator (<@${entry.owner_user_id}>) can access this thread's Copilot session.`,
              effectiveEvent.id,
            );
            continue;
          }
          this.deps.receive(
            effectiveEvent,
            deferred.person,
            deferred.botUserId,
            deferred.botRoleIds,
            entry,
          );
        }
      }

      this.deps.settled();
    }
  }
}
