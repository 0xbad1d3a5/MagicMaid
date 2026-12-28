import { can } from "../access/policy.js";
import type { CommandMatch } from "../commands/commands.js";
import type { CopilotBridgeConfig } from "../core/config.js";
import type { DiscordEventRecord } from "../discord/events.js";
import { isThreadChannelType, type MessageSummary } from "../discord/rest-client.js";
import { collectPrecedingUserMessages, onlyMentions, quoteOf, stripBotMention } from "../replies/format.js";
import type { Outbox } from "../replies/outbox.js";
import { isStatusText } from "../replies/status-board.js";
import type { VoiceCoordinator } from "../voice/voice-coordinator.js";
import type { Person } from "./chat.js";
import { actorOf, type Chats } from "./chats.js";
import type { ChatCommands } from "./chat-commands.js";
import type { CopilotBridgeDiscordClient } from "./helpers.js";
import type { PersistedThreadSession } from "./store.js";
import type { ThreadOpening } from "./thread-opening.js";
import type { ThreadController } from "./threads.js";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface MessageRouterDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly channelIds: ReadonlySet<string>;
  /** The text channel last used in each server, for voice chats that start without one. */
  readonly lastTextChannelByGuild: Map<string, string>;
  readonly chats: Chats;
  readonly threads: ThreadController;
  readonly commands: ChatCommands;
  readonly voice: VoiceCoordinator;
  readonly opening: ThreadOpening;
  readonly outbox: Outbox;
  redact(text: string): string;
  isAccepting(): boolean;
  isStopped(): boolean;
  log(message: string): void;
}

/** Decides what a Discord message is: whose, for which chat, and whether it's a command or for Copilot. */
export class MessageRouter {
  constructor(private readonly deps: MessageRouterDeps) {}

  handleEvent(
    event: DiscordEventRecord,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
  ): void {
    // Bots never start anything, and without an allowlist nobody does.
    if (!this.deps.isAccepting() || event.author.bot || this.deps.chats.people.size === 0) return;

    if (this.deps.opening.capture(event, botUserId, botRoleIds)) {
      return;
    }

    const person = this.deps.chats.people.get(event.author.id);
    if (!person) {
      return;
    }

    if (this.deps.config.mentionsOnly && !event.mentions_bot) {
      return;
    }

    // Some commands also work in the active voice channel's built-in text chat
    if (this.deps.voice.isActiveVoiceTextChannel(event.guild_id, event.channel_id)) {
      const match = this.matchCommand(event, stripBotMention(event.content, botUserId, botRoleIds), false);
      if (match?.command.inVoiceChat) {
        this.deps.commands.run(match, event, person, null, botUserId);
        return;
      }
      if (this.deps.channelIds.size > 0 && !this.deps.channelIds.has(event.channel_id)) {
        return;
      }
    }

    const known = this.deps.threads.getKnownThreadInfoSync(event.channel_id);
    if (!known.isThread) {
      const shouldProbeChannel =
        Boolean(this.deps.client.getChannel) && !this.deps.threads.isKnownNonThreadChannel(event.channel_id);
      if (shouldProbeChannel) {
        void this.resolveChannelAndDispatch(event, person, botUserId, botRoleIds);
        return;
      }
      if (this.deps.channelIds.size > 0 && !this.deps.channelIds.has(event.channel_id)) {
        return;
      }
      this.deps.lastTextChannelByGuild.set(event.guild_id, event.channel_id);
      this.receive(event, person, botUserId, botRoleIds, null);
      return;
    }

    // Known thread fast path
    const parentId = known.entry?.parent_channel_id ?? known.gatewayInfo?.parentId ?? null;
    if (!this.deps.threads.isAllowedParentOrChannel(event.channel_id, parentId)) {
      return;
    }
    const ownerId = known.entry?.owner_user_id ?? known.gatewayInfo?.ownerId ?? null;
    if (ownerId && !can(actorOf(person), "thread.use", ownerId)) {
      this.handleForeignThread(event, person, ownerId, botUserId, botRoleIds);
      return;
    }
    const threadEntry =
      known.entry ??
      this.deps.threads.ensureThreadSession(
        event.channel_id,
        event.guild_id,
        parentId ?? event.channel_id,
        ownerId ?? event.author.id,
        {
          name: known.gatewayInfo?.name,
          type: known.gatewayInfo?.type,
          autoArchiveDuration: known.gatewayInfo?.autoArchiveDuration,
          archived: false,
        },
      );
    this.receive(event, person, botUserId, botRoleIds, threadEntry);
  }

  /** Only counts while the message still waits. It never starts, stops or moves anything. */
  handleEdit(event: DiscordEventRecord, botUserId?: string | null, botRoleIds?: readonly string[]): void {
    if (event.author.bot) return;
    const written = stripBotMention(event.content, botUserId, botRoleIds);
    const match = this.matchCommand(event, written, false);
    // It's a different command now, but the message was already accepted as it was.
    if (match && match.route?.action !== "chat.queue") return;
    const text = match ? match.args : written;
    if (!text && event.attachments.length === 0) return;
    if (this.deps.chats.all().some((chat) => chat.editMessage(event.id, text, event.attachments))) {
      this.deps.log(`[user:${event.author.id}] Updated waiting message ${event.id} after an edit`);
    }
  }

  handleDelete(messageIds: ReadonlySet<string>): void {
    const dropped = this.deps.chats.all().reduce((sum, chat) => sum + chat.dropMessages(({ event }) => messageIds.has(event.id)), 0);
    if (dropped > 0) this.deps.log(`Removed ${dropped} waiting message(s) that were deleted in Discord`);
  }

  /** In someone else's thread, admins can use `!say` and commands that name a person; everything else is refused. */
  private handleForeignThread(
    event: DiscordEventRecord,
    person: Person,
    ownerId: string,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
  ): void {
    const canManage = can(actorOf(person), "thread.manage");
    const match = canManage ? this.deps.commands.match(stripBotMention(event.content, botUserId, botRoleIds), true) : null;
    if (match?.targetUserId || match?.route?.action === "chat.say") {
      this.deps.commands.run(match, event, person, null, botUserId);
      return;
    }
    void this.deps.outbox.send(
      event.channel_id,
      `⛔ Only the thread creator (<@${ownerId}>) can access this thread's Copilot session.${
        canManage ? " To write in it, use `!say <text>`. Admin commands that mention someone work here too, e.g. `!queue @name`." : ""
      }`,
      event.id,
      undefined,
      false,
    );
  }

  private async resolveChannelAndDispatch(
    event: DiscordEventRecord,
    person: Person,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
  ): Promise<void> {
    let threadEntry: PersistedThreadSession | null = null;
    if (this.deps.client.getChannel) {
      try {
        const ch = await this.deps.client.getChannel(event.channel_id);
        if (!this.deps.isAccepting()) return;
        if (isThreadChannelType(ch.type)) {
          const parentId = ch.parent_id ?? null;
          if (!this.deps.threads.isAllowedParentOrChannel(event.channel_id, parentId)) {
            return;
          }
          const ownerId = ch.owner_id ?? null;
          if (ownerId && !can(actorOf(person), "thread.use", ownerId)) {
            this.handleForeignThread(event, person, ownerId, botUserId, botRoleIds);
            return;
          }
          threadEntry = this.deps.threads.ensureThreadSession(
            event.channel_id,
            ch.guild_id ?? event.guild_id,
            parentId ?? event.channel_id,
            ownerId ?? event.author.id,
            {
              name: ch.name ?? undefined,
              type: ch.type,
              autoArchiveDuration: ch.thread_metadata?.auto_archive_duration,
              archived: false,
            },
          );
        } else {
          this.deps.threads.markNonThreadChannel(event.channel_id);
          if (this.deps.channelIds.size > 0 && !this.deps.channelIds.has(event.channel_id)) {
            return;
          }
          this.deps.lastTextChannelByGuild.set(event.guild_id, event.channel_id);
        }
      } catch (err) {
        this.deps.log(
          `Channel lookup for ${event.channel_id} failed: ${
            errorText(err)
          }`,
        );
        if (this.deps.channelIds.size > 0 && !this.deps.channelIds.has(event.channel_id)) {
          return;
        }
      }
    }
    if (!this.deps.isAccepting()) return;
    this.receive(event, person, botUserId, botRoleIds, threadEntry);
  }

  private matchCommand(event: DiscordEventRecord, text: string, inThread: boolean): CommandMatch | null {
    return this.deps.commands.match(text, inThread, this.deps.voice.isActiveVoiceTextChannel(event.guild_id, event.channel_id));
  }

  /** Handles a message whose chat is known. */
  receive(
    event: DiscordEventRecord,
    person: Person,
    botUserId: string | null | undefined,
    botRoleIds: readonly string[] | undefined,
    threadEntry: PersistedThreadSession | null,
  ): void {
    const initialCleanedText = stripBotMention(event.content, botUserId, botRoleIds);
    const initialMatch = this.matchCommand(event, initialCleanedText, Boolean(threadEntry));
    const usesQuotedMessage = !initialMatch || initialMatch.route?.usesQuotedMessage === true;

    // If replying to a message and Gateway didn't embed referenced_message, fetch it before dispatching
    if (
      event.reply_to_message_id &&
      !event.referenced_message &&
      usesQuotedMessage &&
      this.deps.client.getMessages
    ) {
      void this.resolveReferencedMessageAndDispatch(
        event,
        person,
        botUserId,
        botRoleIds,
        threadEntry,
      );
      return;
    }

    // A bare @mention right after the same user's unaddressed messages acts on those messages.
    if (
      !initialCleanedText &&
      !event.reply_to_message_id &&
      !event.forwarded &&
      event.attachments.length === 0 &&
      this.deps.client.getMessages
    ) {
      void this.collectPrecedingMessagesAndDispatch(event, person, botUserId, botRoleIds, threadEntry);
      return;
    }

    this.dispatchResolvedEvent(event, person, botUserId, botRoleIds, threadEntry);
  }

  private async reportMessageLookupFailure(event: DiscordEventRecord, error: unknown): Promise<void> {
    const detail = this.deps.redact(errorText(error));
    const replyId = event.reply_to_message_id;
    this.deps.log(replyId
      ? `Failed to fetch referenced message ${replyId}: ${detail}`
      : `Failed to fetch messages before bare mention ${event.id}: ${detail}`);
    if (!this.deps.isAccepting()) return;
    const source = replyId ? "the message you replied to" : "the messages before your mention";
    await this.deps.outbox.send(
      event.channel_id,
      `⚠️ I couldn't load ${source} from Discord. Nothing ran. Please resend your request and mention me in the same message.`,
      event.id,
    );
  }

  private async collectPrecedingMessagesAndDispatch(
    event: DiscordEventRecord,
    person: Person,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
    threadEntry: PersistedThreadSession | null = null,
  ): Promise<void> {
    let enrichedEvent = event;
    try {
      // Page back through history until the collection hits a stop condition or the channel's start.
      const anchor = { authorId: event.author.id, timestamp: event.timestamp };
      const history: MessageSummary[] = [];
      let collected: { messages: MessageSummary[]; complete: boolean } = { messages: [], complete: false };
      let before = event.id;
      while (!this.deps.isStopped()) {
        const page = await this.deps.client.getMessages!(event.channel_id, { before, limit: 100 });
        // Teto's status message can be between them.
        history.push(...page.messages.filter((m) => !(m.author.bot && isStatusText(m.content, this.deps.config))));
        collected = collectPrecedingUserMessages(history, anchor, botUserId, botRoleIds);
        if (collected.complete || page.messages.length < 100) break;
        before = page.messages[page.messages.length - 1].id;
      }
      const picked = collected.messages;
      if (picked.length > 0) {
        const forwarded = picked.flatMap((m) => m.forwarded ?? []);
        enrichedEvent = {
          ...event,
          ...(forwarded.length > 0 ? { forwarded } : {}),
          content: picked.map((m) => m.content).filter((c) => c.trim()).join("\n"),
          attachments: picked.flatMap((m) =>
            (m.attachments ?? []).map((att) => ({
              id: att.id,
              filename: att.filename,
              url: att.url,
              content_type: att.content_type ?? null,
              size: att.size,
            })),
          ),
        };
        this.deps.log(`[user:${person.userId}] Bare mention picked up ${picked.length} preceding message(s)`);
      } else if (history[0]?.author.id === person.userId && this.deps.chats.has(history[0].id)) {
        await this.deps.outbox.send(event.channel_id, "I already have your message above.", event.id);
        return;
      }
    } catch (err) {
      return this.reportMessageLookupFailure(event, err);
    }
    if (!this.deps.isAccepting()) {
      return;
    }
    this.dispatchResolvedEvent(enrichedEvent, person, botUserId, botRoleIds, threadEntry);
  }

  private async resolveReferencedMessageAndDispatch(
    event: DiscordEventRecord,
    person: Person,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
    threadEntry: PersistedThreadSession | null = null,
  ): Promise<void> {
    let enrichedEvent = event;
    const replyId = event.reply_to_message_id;
    if (replyId && this.deps.client.getMessages) {
      try {
        const page = await this.deps.client.getMessages(event.channel_id, {
          around: replyId,
          limit: 3,
        });
        const match = page.messages.find((m) => m.id === replyId);
        if (!match) {
          return this.reportMessageLookupFailure(event, "Referenced message not found in Discord history.");
        }
        enrichedEvent = {
          ...event,
          referenced_message: {
            id: match.id,
            author: {
              id: match.author.id,
              username: match.author.username,
              global_name: match.author.global_name ?? null,
              bot: Boolean(match.author.bot),
            },
            content: match.content ?? "",
            ...(match.forwarded ? { forwarded: match.forwarded } : {}),
            attachments: (match.attachments ?? []).map((att) => ({
              id: att.id,
              filename: att.filename,
              url: att.url,
              content_type: att.content_type ?? null,
              size: att.size,
            })),
          },
        };
      } catch (err) {
        return this.reportMessageLookupFailure(event, err);
      }
    }
    if (!this.deps.isAccepting()) {
      return;
    }
    this.dispatchResolvedEvent(enrichedEvent, person, botUserId, botRoleIds, threadEntry);
  }

  private dispatchResolvedEvent(
    event: DiscordEventRecord,
    person: Person,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
    threadEntry: PersistedThreadSession | null = null,
  ): void {
    let effectiveEvent = event;
    let cleanedText = stripBotMention(event.content, botUserId, botRoleIds);

    const quoted = event.referenced_message;
    if (quoted && !quoted.forwarded && onlyMentions(event, cleanedText)) {
      const quotedText = stripBotMention(quoted.content, botUserId, botRoleIds);
      if (!quotedText && quoted.attachments.length === 0) {
        effectiveEvent = { ...event, referenced_message: null };
      } else if (quoted.author.id === event.author.id) {
        // Mentioning Teto in reply to your own message sends that message. Someone else's stays a quote, so it can't
        // give orders or run commands as you.
        cleanedText = quotedText;
        effectiveEvent = {
          ...event,
          content: quoted.content,
          attachments: quoted.attachments.map((att) => ({ ...att })),
          referenced_message: null,
        };
      }
    }

    const match = this.matchCommand(event, cleanedText, Boolean(threadEntry));
    if (match) {
      this.deps.commands.run(match, effectiveEvent, person, threadEntry, botUserId);
      return;
    }

    if (!cleanedText && effectiveEvent.attachments.length === 0 && !quoteOf(effectiveEvent)) {
      void this.deps.outbox.send(
        effectiveEvent.channel_id,
        "Mention me with a message (or create a Discord thread for a separate session), or run `!help` for the full command list.",
        effectiveEvent.id,
      );
      return;
    }
    if (!can(actorOf(person), "chat.send", threadEntry?.owner_user_id ?? person.userId)) return;
    this.deps.commands.sendMessage(effectiveEvent, person, threadEntry, cleanedText, false);
  }
}
