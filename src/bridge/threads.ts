import type { CopilotBridgeConfig } from "../core/config.js";
import { DiscordApiError, isThreadChannelType } from "../discord/rest-client.js";
import type { ScheduleChannelResolution } from "../scheduler/scheduler.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { GatewayThreadInfo } from "../discord/gateway.js";
import {
  stripThreadPinPrefix,
  THREAD_PIN_EMOJI,
  withThreadPinPrefix,
  type BridgeThreadGateway,
  type CopilotBridgeDiscordClient,
} from "./helpers.js";
import type { Outbox } from "../replies/outbox.js";
import type { Chats } from "./chats.js";
import type { BridgeStore, PersistedThreadSession } from "./store.js";

export interface ThreadControllerDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly store: BridgeStore;
  readonly channelIds: ReadonlySet<string>;
  readonly outbox: Outbox;
  readonly initialThreadGateway?: BridgeThreadGateway;
  hasActiveScheduleForThread?: (threadId: string) => boolean;
  onThreadDeleted?: (threadId: string) => void;
  isDisposed(): boolean;
  isCarryingOverParent(parentChannelId: string): boolean;
  /** `!nuke` is replacing this channel or thread. */
  isNuking(channelId: string): boolean;
  /** A new thread was made in Discord. */
  onThreadOpened(entry: PersistedThreadSession): void;
  chats(): Chats;
  log(message: string): void;
}

export interface NewThread {
  threadId: string;
  guildId: string;
  parentId: string;
  ownerId: string;
  name?: string;
  type?: number;
  autoArchiveDuration?: number | null;
  archived?: boolean;
  /** Can't be changed later. */
  sandboxed?: boolean;
}

const MAX_TITLE_LENGTH = 90;

/** What someone wrote, as a thread name. Empty if only mentions are in it. */
export function threadTitle(text: string): string {
  const title = text.replace(/<[@#][^>]*>/g, "").replace(/\s+/g, " ").trim();
  return title.length > MAX_TITLE_LENGTH ? `${title.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…` : title;
}

/** Knows every thread and keeps it in step with Discord. The conversation in it is a `Chat`. */
export class ThreadController {
  private readonly deps: ThreadControllerDeps;
  readonly sessions = new Map<string, PersistedThreadSession>();
  private readonly nonThreadChannelIds = new Set<string>();
  private readonly unarchivingThreads = new Set<string>();
  private readonly renamingThreads = new Set<string>();
  private threadGateway?: BridgeThreadGateway;

  constructor(deps: ThreadControllerDeps) {
    this.deps = deps;
    this.threadGateway = deps.initialThreadGateway;
  }

  attachGateway(threadGateway: BridgeThreadGateway): void {
    this.threadGateway = threadGateway;
  }

  loadPersistedSessions(): void {
    const persistedThreads = this.deps.store.loadThreadSessionsMap();
    for (const [tid, entry] of Object.entries(persistedThreads)) {
      this.sessions.set(tid, entry);
    }
  }

  persistSessions(): void {
    const payload: Record<string, PersistedThreadSession> = {};
    for (const [tid, entry] of this.sessions.entries()) {
      payload[tid] = entry;
    }
    this.deps.store.persistThreadSessions(payload);
  }

  isEffectivelyPinned(entry: PersistedThreadSession): boolean {
    return Boolean(entry.pinned) || this.hasActiveSchedule(entry.thread_id);
  }

  hasActiveSchedule(threadId: string): boolean {
    return Boolean(this.deps.hasActiveScheduleForThread?.(threadId));
  }

  async syncThreadPinState(threadId: string): Promise<void> {
    if (this.deps.isDisposed()) {
      return;
    }
    const entry = this.sessions.get(threadId);
    if (!entry) {
      return;
    }
    const effectivelyPinned = this.isEffectivelyPinned(entry);
    if (effectivelyPinned) {
      const desiredName = withThreadPinPrefix(entry.name);
      if (this.deps.client.updateThread) {
        try {
          await this.deps.client.updateThread(entry.thread_id, {
            archived: false,
            autoArchiveDuration: 10080,
            ...(entry.name !== desiredName ? { name: desiredName } : {}),
          });
          entry.auto_archive_duration = 10080;
          entry.name = desiredName;
          entry.archived = false;
        } catch (err) {
          this.deps.log(
            `Failed to auto-pin scheduled thread ${entry.thread_id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      } else {
        entry.name = desiredName;
        entry.archived = false;
      }
      this.persistSessions();
      return;
    }

    const unpinnedName = stripThreadPinPrefix(entry.name);
    if (unpinnedName !== entry.name) {
      if (this.deps.client.updateThread) {
        try {
          await this.deps.client.updateThread(entry.thread_id, { name: unpinnedName });
          entry.name = unpinnedName;
        } catch (err) {
          this.deps.log(
            `Failed to auto-unpin thread ${entry.thread_id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      } else {
        entry.name = unpinnedName;
      }
      this.persistSessions();
      this.deps.log(
        `[user:${entry.owner_user_id}] Auto-unpinned thread "${entry.name}" (${entry.thread_id}) after all schedules completed`,
      );
    }
  }

  /** The channel most threads belong to. Unlike a setting, this stays right when `!nuke` replaces the channel. */
  mainChannelId(): string | undefined {
    const counts = new Map<string, number>();
    for (const { parent_channel_id: id } of this.sessions.values()) counts.set(id, (counts.get(id) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  /** What a channel is, asking Discord if needed. Registers threads it didn't know yet. */
  async resolveChannel(channelId: string): Promise<ScheduleChannelResolution | null> {
    const known = this.getKnownThreadInfoSync(channelId);
    if (known.isThread) {
      const parentId = known.entry?.parent_channel_id ?? known.gatewayInfo?.parentId ?? null;
      const guildId = known.entry?.guild_id ?? known.gatewayInfo?.guildId ?? null;
      const ownerId = known.entry?.owner_user_id ?? known.gatewayInfo?.ownerId ?? null;
      if (!known.entry && guildId && parentId && ownerId && this.deps.chats().people.has(ownerId)) {
        this.ensureThreadSession(channelId, guildId, parentId, ownerId, {
          name: known.gatewayInfo?.name,
          type: known.gatewayInfo?.type,
          autoArchiveDuration: known.gatewayInfo?.autoArchiveDuration,
          archived: known.gatewayInfo?.archived,
        });
      }
      return {
        guildId,
        isThread: true,
        parentChannelId: parentId,
        ownerUserId: ownerId,
      };
    }

    if (this.deps.client.getChannel) {
      try {
        const ch = await this.deps.client.getChannel(channelId);
        const isThread = isThreadChannelType(ch.type);
        if (isThread) {
          const parentId = ch.parent_id ?? null;
          const guildId = ch.guild_id ?? null;
          const ownerId = ch.owner_id ?? null;
          if (guildId && parentId && ownerId && this.deps.chats().people.has(ownerId)) {
            this.ensureThreadSession(channelId, guildId, parentId, ownerId, {
              name: ch.name ?? undefined,
              type: ch.type,
              autoArchiveDuration: ch.thread_metadata?.auto_archive_duration,
              archived: ch.thread_metadata?.archived,
            });
          }
          return {
            guildId,
            isThread: true,
            parentChannelId: parentId,
            ownerUserId: ownerId,
          };
        }
        return {
          guildId: ch.guild_id ?? null,
          isThread: false,
          parentChannelId: null,
          ownerUserId: null,
        };
      } catch (err) {
        this.deps.log(
          `Schedule channel resolution for ${channelId} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return null;
  }

  /** Someone's open threads, with pinned and recently used ones first. */
  activeThreadsOf(userId: string): PersistedThreadSession[] {
    return this.getThreadSessions()
      .filter((t) => t.owner_user_id === userId && (!t.archived || this.isEffectivelyPinned(t)))
      .sort(
        (a, b) =>
          Number(this.isEffectivelyPinned(b)) - Number(this.isEffectivelyPinned(a)) ||
          b.last_used_at.localeCompare(a.last_used_at),
      );
  }

  getThreadSessions(): PersistedThreadSession[] {
    return Array.from(this.sessions.values());
  }

  getThreadRuntimeStatus(threadId: string): {
    connected: boolean;
    pid: number | null;
    busy: boolean;
    queue_length: number;
  } | null {
    const chat = this.deps.chats().openThread(threadId);
    if (!chat) return null;
    return { connected: chat.worker.connected, pid: chat.worker.pid, busy: chat.busy, queue_length: chat.queueLength };
  }

  isAllowedParentOrChannel(channelId: string, parentId?: string | null): boolean {
    if (this.deps.channelIds.size === 0) {
      return true;
    }
    if (this.deps.channelIds.has(channelId)) {
      return true;
    }
    return Boolean(parentId && this.deps.channelIds.has(parentId));
  }

  isChildThreadOf(channelId: string, parentChannelId: string): boolean {
    const mapped = this.sessions.get(channelId);
    if (mapped) {
      return mapped.parent_channel_id === parentChannelId;
    }
    const gw = this.threadGateway?.getThreadInfo(channelId);
    if (gw) {
      return gw.parentId === parentChannelId;
    }
    return false;
  }

  getKnownThreadInfoSync(channelId: string): {
    isThread: boolean;
    entry?: PersistedThreadSession;
    gatewayInfo?: GatewayThreadInfo;
  } {
    const entry = this.sessions.get(channelId);
    const gatewayInfo = this.threadGateway?.getThreadInfo(channelId) ?? undefined;
    if (entry || gatewayInfo) {
      return { isThread: true, entry, gatewayInfo };
    }
    return { isThread: false };
  }

  isKnownNonThreadChannel(channelId: string): boolean {
    return this.nonThreadChannelIds.has(channelId);
  }

  markNonThreadChannel(channelId: string): void {
    this.nonThreadChannelIds.add(channelId);
  }

  handleThreadCreate(thread: GatewayThreadInfo): void {
    if (!this.deps.config.enabled || this.deps.isDisposed() || !thread.parentId) {
      return;
    }
    if (this.deps.isCarryingOverParent(thread.parentId)) {
      return;
    }
    if (!this.isAllowedParentOrChannel(thread.id, thread.parentId)) {
      return;
    }

    const existing = this.sessions.get(thread.id);
    if (existing) {
      existing.name = thread.name || existing.name;
      existing.archived = thread.archived;
      existing.parent_channel_id = thread.parentId;
      if (thread.autoArchiveDuration) {
        existing.auto_archive_duration = thread.autoArchiveDuration;
      }
      this.persistSessions();
      return;
    }

    if (!thread.ownerId || !this.deps.chats().people.has(thread.ownerId)) {
      return;
    }

    const entry = this.register({
      threadId: thread.id,
      guildId: thread.guildId,
      parentId: thread.parentId,
      ownerId: thread.ownerId,
      name: thread.name,
      type: thread.type,
      autoArchiveDuration: thread.autoArchiveDuration,
      archived: thread.archived,
    });
    this.deps.log(
      `[user:${thread.ownerId}] Registered Copilot thread session for "${entry.name}" (${thread.id}, parent=${thread.parentId})`,
    );

    if (thread.newlyCreated === true) {
      this.opened(entry);
    }
  }

  /**
   * Opens a thread in Discord for someone. Discord says Teto owns it, so only the entry makes it theirs:
   * without it, nobody can use the thread.
   */
  async create(thread: Omit<NewThread, "threadId"> & { name: string; autoArchiveDuration: number }): Promise<PersistedThreadSession> {
    const { client } = this.deps;
    if (!client.createThread) throw new Error("This Discord client can't open threads.");
    const { parentId, ownerId, name, autoArchiveDuration } = thread;
    const created = await client.createThread(parentId, { name, type: 11, autoArchiveDuration });
    const entry = this.register({ ...thread, threadId: created.id, name: created.name || name });
    this.deps.log(`[user:${ownerId}] Opened ${thread.sandboxed ? "sandbox " : ""}thread ${created.id}`);
    await client.addThreadMember?.(created.id, ownerId).catch(() => {});
    return entry;
  }

  /**
   * Deletes a thread for good, unless something still needs it. Then it returns why. Discord's delete event stops the
   * chat and forgets it, like when it's deleted by hand.
   */
  async delete(entry: PersistedThreadSession): Promise<string | null> {
    const { client, isNuking } = this.deps;
    const { thread_id: id } = entry;
    if (entry.pinned) return `📌 I kept <#${id}> because it's pinned. Use \`!unpin\` in it first.`;
    if (this.hasActiveSchedule(id)) {
      return `⏰ I kept <#${id}> because it has scheduled tasks. Delete them first: \`!schedule list here\` in it shows them.`;
    }
    if (isNuking(id) || isNuking(entry.parent_channel_id)) return "⏳ A `!nuke` is running there. Try again when it's done.";
    if (!client.deleteChannel) throw new Error("This Discord client can't delete threads.");
    await client.deleteChannel(id);
    this.deps.log(`[user:${entry.owner_user_id}] Deleted thread ${id}`);
    return null;
  }

  /** Puts the banner into a new, empty thread. */
  opened(entry: PersistedThreadSession): void {
    this.deps.onThreadOpened(entry);
  }

  handleThreadUpdate(thread: GatewayThreadInfo): void {
    if (!this.deps.config.enabled || this.deps.isDisposed()) {
      return;
    }
    const existing = this.sessions.get(thread.id);
    if (!existing) {
      if (
        thread.parentId &&
        thread.ownerId &&
        this.deps.chats().people.has(thread.ownerId) &&
        this.isAllowedParentOrChannel(thread.id, thread.parentId)
      ) {
        this.handleThreadCreate(thread);
      }
      return;
    }
    let changed = false;
    if (thread.name && thread.name !== existing.name) {
      existing.name = thread.name;
      changed = true;
    }
    if (thread.archived !== existing.archived) {
      existing.archived = thread.archived;
      changed = true;
    }
    if (thread.parentId && thread.parentId !== existing.parent_channel_id) {
      existing.parent_channel_id = thread.parentId;
      changed = true;
    }
    if (thread.autoArchiveDuration && thread.autoArchiveDuration !== existing.auto_archive_duration) {
      existing.auto_archive_duration = thread.autoArchiveDuration;
      changed = true;
    }
    if (changed) {
      this.persistSessions();
    }
    if (this.isEffectivelyPinned(existing)) {
      if (thread.archived) {
        void this.keepPinnedThreadActive(existing, "THREAD_UPDATE");
      } else if (thread.name) {
        const desiredName = withThreadPinPrefix(thread.name);
        if (thread.name.trim() !== desiredName) {
          void this.ensurePinnedThreadPrefix(existing, desiredName, "THREAD_UPDATE");
        }
      }
    } else if (thread.archived) {
      const chat = this.deps.chats().openThread(thread.id);
      if (chat?.idle && !chat.activeTurn) chat.close("thread archived");
    }
  }

  handleThreadDelete(thread: { id: string; guildId: string; parentId: string | null }): void {
    this.deps.chats().openThread(thread.id)?.close("thread deleted");
    if (this.sessions.delete(thread.id)) {
      this.persistSessions();
      this.deps.log(`Removed deleted thread session mapping for ${thread.id}`);
    }
    this.deps.onThreadDeleted?.(thread.id);
  }

  private async ensurePinnedThreadPrefix(
    entry: PersistedThreadSession,
    desiredName: string,
    reason: string,
  ): Promise<boolean> {
    if (!this.isEffectivelyPinned(entry) || this.deps.isDisposed() || !this.deps.client.updateThread) {
      return false;
    }
    if (this.renamingThreads.has(entry.thread_id)) {
      return false;
    }
    this.renamingThreads.add(entry.thread_id);
    try {
      await this.deps.client.updateThread(entry.thread_id, { name: desiredName });
      entry.name = desiredName;
      this.persistSessions();
      this.deps.log(
        `[user:${entry.owner_user_id}] Re-applied ${THREAD_PIN_EMOJI} prefix to pinned thread "${desiredName}" (${entry.thread_id}) via ${reason}`,
      );
      return true;
    } catch (err) {
      this.deps.log(
        `Failed to re-apply ${THREAD_PIN_EMOJI} prefix to pinned thread ${entry.thread_id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    } finally {
      this.renamingThreads.delete(entry.thread_id);
    }
  }

  private async keepPinnedThreadActive(
    entry: PersistedThreadSession,
    reason: string,
  ): Promise<boolean> {
    if (!this.isEffectivelyPinned(entry) || this.deps.isDisposed() || !this.deps.client.updateThread) {
      return false;
    }
    if (this.unarchivingThreads.has(entry.thread_id)) {
      return false;
    }
    this.unarchivingThreads.add(entry.thread_id);
    try {
      try {
        await this.deps.client.updateThread(entry.thread_id, {
          archived: false,
          autoArchiveDuration: 10080,
        });
        entry.auto_archive_duration = 10080;
      } catch (err) {
        const isBadRequest =
          (err instanceof DiscordApiError && err.status === 400) ||
          (typeof (err as { status?: unknown })?.status === "number" &&
            (err as { status: number }).status === 400);
        if (!isBadRequest) {
          throw err;
        }
        await this.deps.client.updateThread(entry.thread_id, { archived: false });
      }
      entry.archived = false;
      this.persistSessions();
      this.deps.log(
        `[user:${entry.owner_user_id}] Auto-unarchived pinned thread "${entry.name}" (${entry.thread_id}) via ${reason}`,
      );
      return true;
    } catch (err) {
      const isNotFound =
        (err instanceof DiscordApiError && err.status === 404) ||
        (typeof (err as { status?: unknown })?.status === "number" &&
          (err as { status: number }).status === 404);
      if (isNotFound) {
        this.sessions.delete(entry.thread_id);
        this.persistSessions();
        this.deps.log(
          `Pruned deleted pinned thread "${entry.name}" (${entry.thread_id}) during ${reason}`,
        );
        return false;
      }
      this.deps.log(
        `Failed to auto-unarchive pinned thread "${entry.name}" (${entry.thread_id}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    } finally {
      this.unarchivingThreads.delete(entry.thread_id);
    }
  }

  /** Catches up with threads that were archived, renamed or deleted while Teto was offline. */
  async reconcileThreads(): Promise<void> {
    if (!this.deps.config.enabled || this.deps.isDisposed()) {
      return;
    }
    for (const entry of Array.from(this.sessions.values())) {
      if (this.deps.isDisposed()) return;
      const pinned = this.isEffectivelyPinned(entry);
      if (this.deps.client.getChannel) {
        try {
          const ch = await this.deps.client.getChannel(entry.thread_id);
          const isArchived = Boolean(ch.thread_metadata?.archived);
          const currentName = ch.name?.trim() || entry.name;
          if (!pinned) {
            if (entry.archived !== isArchived || entry.name !== currentName) {
              entry.archived = isArchived;
              entry.name = currentName;
              this.persistSessions();
            }
            continue;
          }
          const desiredName = withThreadPinPrefix(currentName);
          if (isArchived) {
            await this.keepPinnedThreadActive(entry, "startup reconciliation");
          } else if (entry.archived) {
            entry.archived = false;
            this.persistSessions();
          }
          if (this.deps.client.updateThread && currentName !== desiredName) {
            try {
              await this.deps.client.updateThread(entry.thread_id, { name: desiredName });
              entry.name = desiredName;
              this.persistSessions();
            } catch (renameErr) {
              this.deps.log(
                `Failed to prefix pinned thread "${currentName}" (${entry.thread_id}): ${
                  renameErr instanceof Error ? renameErr.message : String(renameErr)
                }`,
              );
            }
          }
        } catch (err) {
          const isNotFound =
            (err instanceof DiscordApiError && err.status === 404) ||
            (typeof (err as { status?: unknown })?.status === "number" &&
              (err as { status: number }).status === 404);
          if (isNotFound) {
            this.handleThreadDelete({ id: entry.thread_id, guildId: entry.guild_id, parentId: entry.parent_channel_id });
          } else {
            this.deps.log(
              `Failed to check thread "${entry.name}" (${entry.thread_id}) on startup: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      } else if (pinned && entry.archived) {
        await this.keepPinnedThreadActive(entry, "startup reconciliation");
      }
    }
  }

  async handlePinThreadCommand(
    event: DiscordEventRecord,
    threadEntry: PersistedThreadSession | null,
    pin: boolean,
  ): Promise<void> {
    if (!threadEntry) {
      await this.deps.outbox.send(
        event.channel_id,
        "Run `!pin` or `!unpin` inside a Discord thread to pin or unpin that thread's Copilot session.",
        event.id,
      );
      return;
    }

    if (pin) {
      threadEntry.pinned = true;
      threadEntry.archived = false;
      const desiredName = withThreadPinPrefix(threadEntry.name);
      let timerNote = "";
      if (this.deps.client.updateThread) {
        try {
          await this.deps.client.updateThread(threadEntry.thread_id, {
            archived: false,
            autoArchiveDuration: 10080,
            ...(threadEntry.name !== desiredName ? { name: desiredName } : {}),
          });
          threadEntry.auto_archive_duration = 10080;
          threadEntry.name = desiredName;
          timerNote = " (7-day timer + silent auto-unarchive)";
        } catch (err) {
          this.deps.log(
            `Failed to bump auto_archive_duration while pinning thread ${threadEntry.thread_id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          timerNote = " (silent auto-unarchive active)";
        }
      }
      this.persistSessions();
      await this.deps.outbox.send(
        event.channel_id,
        `📌 Pinned **${stripThreadPinPrefix(threadEntry.name)}** — Teto will keep it unarchived${timerNote} and always carry it over across \`!nuke\`.`,
        event.id,
      );
      return;
    }

    const wasManuallyPinned = Boolean(threadEntry.pinned);
    const hasSchedulePin = Boolean(this.deps.hasActiveScheduleForThread?.(threadEntry.thread_id));
    delete threadEntry.pinned;

    if (hasSchedulePin) {
      this.persistSessions();
      await this.deps.outbox.send(
        event.channel_id,
        wasManuallyPinned
          ? `Removed manual pin from **${stripThreadPinPrefix(threadEntry.name)}**, but it will stay pinned until its active scheduled task(s) finish or are deleted (\`!schedule list\`).`
          : `Thread **${stripThreadPinPrefix(threadEntry.name)}** is auto-pinned by active scheduled task(s) — delete or let them finish (\`!schedule list\`) to auto-unpin it.`,
        event.id,
      );
      return;
    }

    const unpinnedName = stripThreadPinPrefix(threadEntry.name);
    if (this.deps.client.updateThread && unpinnedName !== threadEntry.name) {
      try {
        await this.deps.client.updateThread(threadEntry.thread_id, { name: unpinnedName });
        threadEntry.name = unpinnedName;
      } catch (err) {
        this.deps.log(
          `Failed to strip pin prefix on thread ${threadEntry.thread_id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    this.persistSessions();
    await this.deps.outbox.send(
      event.channel_id,
      wasManuallyPinned
        ? `Unpinned thread **${threadEntry.name}** — it will archive normally when inactive.`
        : `Thread **${threadEntry.name}** is not pinned.`,
      event.id,
    );
  }

  ensureThreadSession(
    threadId: string,
    guildId: string,
    parentChannelId: string,
    ownerUserId: string,
    meta: { name?: string; type?: number; autoArchiveDuration?: number | null; archived?: boolean },
  ): PersistedThreadSession {
    const existing = this.sessions.get(threadId);
    if (existing) {
      let dirty = false;
      if (meta.name && meta.name !== existing.name) {
        existing.name = meta.name;
        dirty = true;
      }
      if (meta.archived !== undefined && meta.archived !== existing.archived) {
        existing.archived = meta.archived;
        dirty = true;
      }
      if (parentChannelId && parentChannelId !== existing.parent_channel_id) {
        existing.parent_channel_id = parentChannelId;
        dirty = true;
      }
      if (dirty) {
        this.persistSessions();
      }
      return existing;
    }

    return this.register({ threadId, guildId, parentId: parentChannelId, ownerId: ownerUserId, ...meta });
  }

  /** Remembers a new thread. It starts with its owner's current model settings. */
  register(thread: NewThread): PersistedThreadSession {
    const settings = this.deps.chats().people.get(thread.ownerId)?.settings;
    const now = new Date().toISOString();
    const entry: PersistedThreadSession = {
      thread_id: thread.threadId,
      guild_id: thread.guildId,
      parent_channel_id: thread.parentId,
      owner_user_id: thread.ownerId,
      session_id: null,
      name: thread.name?.trim() || "(unnamed thread)",
      type: thread.type === 12 ? 12 : 11,
      ...(thread.autoArchiveDuration ? { auto_archive_duration: thread.autoArchiveDuration } : {}),
      archived: Boolean(thread.archived),
      ...(thread.sandboxed ? { sandboxed: true } : {}),
      ...(settings
        ? { model: settings.model, reasoning_effort: settings.reasoningEffort, context_tier: settings.contextTier }
        : {}),
      created_at: now,
      last_used_at: now,
    };
    this.sessions.set(entry.thread_id, entry);
    this.persistSessions();
    return entry;
  }
}
