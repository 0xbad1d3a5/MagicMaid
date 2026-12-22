import { randomUUID } from "node:crypto";
import type { AcpClientLike } from "../acp/acp-daemon-protocol.js";
import type { CopilotBridgeConfig } from "../config.js";
import { DiscordApiError } from "../discord/discord.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { GatewayThreadInfo } from "../discord/gateway.js";
import {
  stripThreadPinPrefix,
  THREAD_PIN_EMOJI,
  withThreadPinPrefix,
  type BridgeThreadGateway,
  type CopilotBridgeDiscordClient,
  type ExecutionLane,
  type ThreadRuntime,
  type UserRuntime,
} from "./bridge-helpers.js";
import type { BridgeStore, PersistedThreadSession } from "./bridge-store.js";

export interface ThreadControllerDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly store: BridgeStore;
  readonly channelIds: ReadonlySet<string>;
  readonly userRuntimes: ReadonlyMap<string, UserRuntime>;
  readonly threadAcpIdleTimeoutMs: number;
  readonly initialThreadGateway?: BridgeThreadGateway;
  hasActiveScheduleForThread?: (threadId: string) => boolean;
  onThreadDeleted?: (threadId: string) => void;
  isDisposed(): boolean;
  isCarryingOverParent(parentChannelId: string): boolean;
  maybeStartThreadBannerInit(entry: PersistedThreadSession): void;
  createAcpClientForThread(runtime: UserRuntime, threadId: string): AcpClientLike;
  interruptActiveTurn(lane: ExecutionLane): boolean;
  safeSendReply(channelId: string, content: string, replyToMessageId?: string): Promise<void>;
  log(message: string): void;
}

export class ThreadController {
  private readonly deps: ThreadControllerDeps;
  readonly sessions = new Map<string, PersistedThreadSession>();
  readonly runtimes = new Map<string, ThreadRuntime>();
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
    return Boolean(entry.pinned) || Boolean(this.deps.hasActiveScheduleForThread?.(entry.thread_id));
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

  getThreadSessions(): PersistedThreadSession[] {
    return Array.from(this.sessions.values());
  }

  getThreadRuntimeStatus(threadId: string): {
    connected: boolean;
    pid: number | null;
    busy: boolean;
    queue_length: number;
  } | null {
    const tr = this.runtimes.get(threadId);
    if (!tr) return null;
    return {
      connected: tr.acpClient ? tr.acpClient.connected : false,
      pid: tr.acpClient ? tr.acpClient.pid : null,
      busy: tr.busy,
      queue_length: tr.queue.length,
    };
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

    if (!thread.ownerId || !this.deps.userRuntimes.has(thread.ownerId)) {
      return;
    }

    const ownerRt = this.deps.userRuntimes.get(thread.ownerId);
    const nowIso = new Date().toISOString();
    const entry: PersistedThreadSession = {
      thread_id: thread.id,
      guild_id: thread.guildId,
      parent_channel_id: thread.parentId,
      owner_user_id: thread.ownerId,
      session_id: this.deps.config.mode === "cli" ? randomUUID() : null,
      name: thread.name || "(unnamed thread)",
      type: thread.type === 12 ? 12 : 11,
      ...(thread.autoArchiveDuration ? { auto_archive_duration: thread.autoArchiveDuration } : {}),
      archived: thread.archived,
      ...(ownerRt
        ? {
            model: ownerRt.activeModel,
            reasoning_effort: ownerRt.activeReasoningEffort,
            context_tier: ownerRt.activeContextTier,
          }
        : {}),
      created_at: nowIso,
      last_used_at: nowIso,
    };
    this.sessions.set(thread.id, entry);
    this.persistSessions();
    this.deps.log(
      `[user:${thread.ownerId}] Registered Copilot thread session for "${entry.name}" (${thread.id}, parent=${thread.parentId})`,
    );

    if (thread.newlyCreated === true) {
      this.deps.maybeStartThreadBannerInit(entry);
    }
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
        this.deps.userRuntimes.has(thread.ownerId) &&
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
      const tr = this.runtimes.get(thread.id);
      if (tr && !tr.busy && !tr.draining && tr.queue.length === 0 && !tr.activeTurn) {
        this.disposeThreadRuntime(thread.id, "thread archived");
      }
    }
  }

  handleThreadDelete(thread: { id: string; guildId: string; parentId: string | null }): void {
    this.disposeThreadRuntime(thread.id, "thread deleted");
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
      await this.deps.safeSendReply(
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
      await this.deps.safeSendReply(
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
      await this.deps.safeSendReply(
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
    await this.deps.safeSendReply(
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

    const ownerRt = this.deps.userRuntimes.get(ownerUserId);
    const nowIso = new Date().toISOString();
    const created: PersistedThreadSession = {
      thread_id: threadId,
      guild_id: guildId,
      parent_channel_id: parentChannelId,
      owner_user_id: ownerUserId,
      session_id: this.deps.config.mode === "cli" ? randomUUID() : null,
      name: meta.name?.trim() || "(unnamed thread)",
      type: meta.type === 12 ? 12 : 11,
      ...(meta.autoArchiveDuration ? { auto_archive_duration: meta.autoArchiveDuration } : {}),
      archived: Boolean(meta.archived),
      ...(ownerRt
        ? {
            model: ownerRt.activeModel,
            reasoning_effort: ownerRt.activeReasoningEffort,
            context_tier: ownerRt.activeContextTier,
          }
        : {}),
      created_at: nowIso,
      last_used_at: nowIso,
    };
    this.sessions.set(threadId, created);
    this.persistSessions();
    return created;
  }

  getOrCreateThreadRuntime(runtime: UserRuntime, threadId: string): ThreadRuntime {
    let tr = this.runtimes.get(threadId);
    if (!tr) {
      tr = {
        threadId,
        userId: runtime.userId,
        acpClient: null,
        queue: [],
        busy: false,
        draining: false,
        activeTurn: null,
        idleTimer: null,
        lastError: null,
      };
      this.runtimes.set(threadId, tr);
    }
    if (tr.idleTimer) {
      clearTimeout(tr.idleTimer);
      tr.idleTimer = null;
    }
    if (this.deps.config.mode === "acp" && !tr.acpClient) {
      tr.acpClient = this.deps.createAcpClientForThread(runtime, threadId);
    }
    return tr;
  }

  scheduleThreadIdleReap(tr: ThreadRuntime): void {
    if (tr.idleTimer) {
      clearTimeout(tr.idleTimer);
      tr.idleTimer = null;
    }
    if (this.deps.isDisposed() || this.deps.threadAcpIdleTimeoutMs <= 0) {
      return;
    }
    tr.idleTimer = setTimeout(() => {
      tr.idleTimer = null;
      if (
        this.deps.isDisposed() ||
        tr.busy ||
        tr.draining ||
        tr.queue.length > 0 ||
        (tr.deferred?.length ?? 0) > 0 ||
        tr.activeTurn
      ) {
        return;
      }
      this.disposeThreadRuntime(tr.threadId, "idle timeout");
    }, this.deps.threadAcpIdleTimeoutMs);
    tr.idleTimer.unref();
  }

  disposeThreadRuntime(threadId: string, reason: string): void {
    const tr = this.runtimes.get(threadId);
    if (!tr) {
      return;
    }
    if (tr.idleTimer) {
      clearTimeout(tr.idleTimer);
      tr.idleTimer = null;
    }
    tr.queue.length = 0;
    if (tr.activeTurn) {
      this.deps.interruptActiveTurn(tr);
      tr.activeTurn = null;
    }
    const hadAcp = Boolean(tr.acpClient);
    if (tr.acpClient?.destroy) {
      tr.acpClient.destroy();
    } else {
      tr.acpClient?.stop();
    }
    tr.acpClient = null;
    this.runtimes.delete(threadId);
    if (hadAcp) {
      this.deps.log(`[user:${tr.userId}/thread:${threadId}] Stopped thread ACP process (${reason})`);
    }
  }

  stopAllRuntimes(detachOnly: boolean): void {
    for (const tr of this.runtimes.values()) {
      if (tr.idleTimer) {
        clearTimeout(tr.idleTimer);
        tr.idleTimer = null;
      }
      tr.queue.length = 0;
      // Call stop() BEFORE aborting activeTurn so RemoteAcpClient marks itself detached first!
      tr.acpClient?.stop();
      tr.acpClient = null;
      if (tr.activeTurn) {
        tr.activeTurn.progress.stopTimer();
        if (!detachOnly) {
          tr.activeTurn.interrupted = true;
          tr.activeTurn.abortController.abort();
        }
        tr.activeTurn = null;
      }
    }
    this.runtimes.clear();
  }

  hasBusyRuntimes(): boolean {
    for (const tr of this.runtimes.values()) {
      if (tr.draining || tr.busy || tr.queue.length > 0) {
        return true;
      }
    }
    return false;
  }
}
