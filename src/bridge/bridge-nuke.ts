import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { splitDiscordMessage, type PersistedProgressEntry } from "./bridge-format.js";
import {
  decodeSnowflakeTimestampMs,
  DEFAULT_NUKE_SUMMARY_SYSTEM_PROMPT,
  downloadDiscordAttachmentBytes,
  formatFairNukeTranscript,
  getBannerContentType,
  isVideoBannerFilename,
  MAX_NUKE_CARRY_OVER_FILES,
  ModelUnavailableError,
  NUKE_ACK_LINES,
  NUKE_CARRY_OVER_HEADER,
  NUKE_CARRY_OVER_SELECTOR_PROMPT,
  NUKE_KEEP_ACK_PREFIX,
  NUKE_SUMMARY_HEADER,
  NUKE_SUMMARY_MAX_AGE_MS,
  NUKE_SUMMARY_MAX_TRANSCRIPT_CHARS,
  NUKE_SUMMARY_TIMEOUT_MS,
  REPOSTER_WEBHOOK_NAME,
  withThreadPinPrefix,
  type CopilotBridgeDiscordClient,
  type CopilotCliRunner,
  type ExecutionLane,
  type NukeCarryOverPost,
  type NukeSnapshotMessage,
  type PendingThreadBannerInit,
  type ThreadRuntime,
  type UserRuntime,
} from "./bridge-helpers.js";
import { isModelUnavailableError, isModelUnavailableReplyText } from "./bridge-model-health.js";
import { buildSanitizedChildEnv, resolveCopilotCliInvocation } from "./bridge-roles.js";
import type {
  BridgeStore,
  PersistedBannerVideoRef,
  PersistedPendingNuke,
  PersistedThreadSession,
} from "./bridge-store.js";
import { redactToken, type CopilotBridgeConfig } from "../config.js";
import {
  DiscordApiError,
  MAX_MESSAGE_LENGTH,
  type DiscordClient,
  type MessageSummary,
} from "../discord/discord.js";
import type { DiscordEventRecord } from "../discord/events.js";

export interface NukeControllerDeps {
  readonly config: CopilotBridgeConfig;
  readonly client: CopilotBridgeDiscordClient;
  readonly store: BridgeStore;
  readonly cliRunner: CopilotCliRunner;
  readonly tokenProvider?: () => string | undefined;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly fetchFn: typeof fetch;
  readonly threadBannerOpeningWaitMs: number;
  readonly channelIds: Set<string>;
  readonly userRuntimes: ReadonlyMap<string, UserRuntime>;
  readonly threadSessions: Map<string, PersistedThreadSession>;
  readonly threadRuntimes: ReadonlyMap<string, ThreadRuntime>;
  readonly activeProgressEntries: Map<string, PersistedProgressEntry>;
  hasActiveScheduleForThread?: (threadId: string) => boolean;
  onChannelNuked?: (oldChannelId: string, newChannelId: string) => void;
  onThreadRemapped?: (oldThreadId: string, newThreadId: string, newParentChannelId?: string) => void;
  isDisposed(): boolean;
  isAcceptingNewEvents(): boolean;
  isChildThreadOf(channelId: string, parentChannelId: string): boolean;
  interruptActiveTurn(lane: ExecutionLane): boolean;
  dropQueuedPrompts(lane: ExecutionLane): number;
  disposeThreadRuntime(threadId: string, reason: string): void;
  persistThreadSessions(): void;
  persistActiveProgressEntries(): void;
  scheduleNoticeAutoDelete(channelId: string, messageId: string): void;
  resolveIdleWaiters(): void;
  proceedAfterChannelResolution(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    botUserId: string | null | undefined,
    botRoleIds: readonly string[] | undefined,
    threadEntry: PersistedThreadSession | null,
  ): void;
  guardModelHealthBeforeAction(
    runtime: UserRuntime,
    channelId: string,
    triggerMessageId: string,
    actionKind: "chat" | "nuke",
    progressMessageId: string | null,
  ): Promise<{ ok: boolean }>;
  handleModelOutage(
    runtime: UserRuntime,
    channelId: string,
    triggerMessageId: string,
    favoredModel: string,
    reason: string,
    progressMessageId: string | null,
    actionKind: "chat" | "nuke",
  ): Promise<"recovered" | "outage">;
  safeSendReply(channelId: string, content: string, replyToMessageId?: string): Promise<void>;
  log(message: string): void;
}

export class NukeController {
  private readonly deps: NukeControllerDeps;
  private readonly bannerVideoRefs = new Map<string, PersistedBannerVideoRef>();
  private readonly reposterWebhooks = new Map<string, { id: string; token: string }>();
  private readonly pendingThreadInits = new Map<string, PendingThreadBannerInit>();
  private readonly pendingNukes = new Map<string, PersistedPendingNuke>();
  private readonly nukingChannels = new Set<string>();
  private readonly carryingOverParents = new Set<string>();
  private recoveringNukesPromise: Promise<number> | null = null;

  constructor(deps: NukeControllerDeps) {
    this.deps = deps;
    if (deps.config.enabled) {
      const persistedBannerVideoRefs = deps.store.loadBannerVideoRefs();
      for (const [cid, ref] of Object.entries(persistedBannerVideoRefs)) {
        this.bannerVideoRefs.set(cid, ref);
      }
    }
  }

  hasPendingThreadInits(): boolean {
    return this.pendingThreadInits.size > 0;
  }

  isCarryingOverParent(parentId: string): boolean {
    return this.carryingOverParents.has(parentId);
  }

  capturePendingThreadInitEvent(
    event: DiscordEventRecord,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
  ): boolean {
    const pendingInit = this.pendingThreadInits.get(event.channel_id);
    if (!pendingInit) {
      return false;
    }
    if (!pendingInit.capturedMessages.some((m) => m.id === event.id)) {
      pendingInit.capturedMessages.push(event);
    }
    pendingInit.firstMessageArrived();
    const pendingRuntime = this.deps.userRuntimes.get(event.author.id);
    if (pendingRuntime && (!this.deps.config.mentionsOnly || event.mentions_bot)) {
      pendingInit.deferredBotEvents.push({
        event,
        runtime: pendingRuntime,
        botUserId,
        botRoleIds,
      });
    }
    return true;
  }

  maybeStartThreadBannerInit(entry: PersistedThreadSession): void {
    if (this.pendingThreadInits.has(entry.thread_id)) {
      return;
    }
    const assets = this.getConfiguredBannerAssets();
    if (assets.filePaths.length === 0 && assets.text.length === 0) {
      return;
    }
    let resolveFirstMessage!: () => void;
    const firstMessagePromise = new Promise<void>((resolve) => {
      resolveFirstMessage = resolve;
    });
    const initState: PendingThreadBannerInit = {
      threadId: entry.thread_id,
      guildId: entry.guild_id,
      parentChannelId: entry.parent_channel_id,
      ownerUserId: entry.owner_user_id,
      capturedMessages: [],
      deferredBotEvents: [],
      firstMessageArrived: resolveFirstMessage,
      waitTimer: null,
    };
    this.pendingThreadInits.set(entry.thread_id, initState);
    void this.initializeNewThreadWithBanner(entry, initState, firstMessagePromise);
  }

  dispose(): void {
    for (const init of this.pendingThreadInits.values()) {
      if (init.waitTimer) {
        clearTimeout(init.waitTimer);
        init.waitTimer = null;
      }
      init.firstMessageArrived();
    }
    this.pendingThreadInits.clear();
  }

  private upsertPendingNuke(entry: PersistedPendingNuke): void {
    this.pendingNukes.set(entry.old_channel_id, entry);
    this.deps.store.persistPendingNukes(Array.from(this.pendingNukes.values()));
  }

  private clearPendingNuke(oldChannelId: string): void {
    if (this.pendingNukes.delete(oldChannelId)) {
      this.deps.store.persistPendingNukes(Array.from(this.pendingNukes.values()));
    }
  }

  /**
   * Reconciles any in-flight `!nuke` channel swaps interrupted by a power cut or hard crash
   * so duplicate channels are never left behind:
   * - `creating` / `staging` (clone not revealed yet): deletes the unfinished/hidden clone and keeps the old channel.
   * - `revealed` (new channel already revealed with original permissions): deletes the old channel and updates channel allowlist.
   * Transient network/DNS errors keep the journal entry intact so Gateway READY retries automatically.
   */
  async recoverPendingNukes(): Promise<number> {
    if (!this.deps.config.enabled || this.deps.isDisposed()) {
      return 0;
    }
    if (this.recoveringNukesPromise) {
      return this.recoveringNukesPromise;
    }
    const run = (async (): Promise<number> => {
      const persisted = this.deps.store.readPendingNukes();
      if (persisted.length === 0) {
        return 0;
      }

      const listChannels = this.deps.client.listChannels;
      const deleteChannel = this.deps.client.deleteChannel;
      if (!listChannels || !deleteChannel) {
        return 0;
      }

      const remaining: PersistedPendingNuke[] = [];
      let reconciled = 0;

      for (const entry of persisted) {
        if (this.nukingChannels.has(entry.old_channel_id)) {
          remaining.push(entry);
          continue;
        }

        let channels: Awaited<ReturnType<DiscordClient["listChannels"]>>;
        try {
          channels = await listChannels.call(this.deps.client, entry.guild_id);
        } catch (err) {
          // Transient boot network/DNS error: keep entry on disk to retry when Gateway connects
          this.deps.log(
            `Deferring pending !nuke recovery for #${entry.name} (${entry.old_channel_id}): ${err instanceof Error ? err.message : String(err)}`,
          );
          remaining.push(entry);
          continue;
        }

        const oldExists = channels.some((c) => c.id === entry.old_channel_id);
        let newChannelId = entry.new_channel_id;
        let newExists = newChannelId ? channels.some((c) => c.id === newChannelId) : false;

        // Power cut mid-POST (phase="creating", new_channel_id=null): detect any orphaned clone created right around started_at
        if (!newChannelId && entry.phase === "creating") {
          const startedMs = Date.parse(entry.started_at);
          const oldIdBig = /^\d{17,22}$/.test(entry.old_channel_id)
            ? BigInt(entry.old_channel_id)
            : null;
          const orphan = channels.find((c) => {
            if (c.id === entry.old_channel_id) return false;
            if (c.type !== 0 && c.type !== 5) return false;
            if (c.name !== entry.name) return false;
            if ((c.category_id ?? null) !== (entry.parent_id ?? null)) return false;
            if (oldIdBig !== null && /^\d{17,22}$/.test(c.id) && BigInt(c.id) <= oldIdBig) {
              return false;
            }
            if (Number.isFinite(startedMs)) {
              const createdMs = decodeSnowflakeTimestampMs(c.id);
              if (
                createdMs === null ||
                createdMs < startedMs - 60_000 ||
                createdMs > startedMs + 300_000
              ) {
                return false;
              }
            }
            return true;
          });
          if (orphan) {
            newChannelId = orphan.id;
            newExists = true;
          }
        }

        const deleteIgnoring404 = async (targetChannelId: string): Promise<boolean> => {
          try {
            await deleteChannel.call(this.deps.client, targetChannelId);
            return true;
          } catch (err) {
            const status =
              err instanceof DiscordApiError
                ? err.status
                : typeof (err as { status?: unknown })?.status === "number"
                  ? (err as { status: number }).status
                  : 0;
            if (status === 404) {
              return true;
            }
            this.deps.log(
              `Failed to delete duplicate channel ${targetChannelId} during !nuke recovery: ${err instanceof Error ? err.message : String(err)}`,
            );
            return false;
          }
        };

        if (oldExists && newExists && newChannelId) {
          if (entry.phase === "revealed") {
            // New channel is already populated and visible: finish cutover by deleting old channel
            const ok = await deleteIgnoring404(entry.old_channel_id);
            if (!ok) {
              remaining.push(entry);
              continue;
            }
            if (this.deps.channelIds.has(entry.old_channel_id)) {
              this.deps.channelIds.delete(entry.old_channel_id);
              this.deps.channelIds.add(newChannelId);
            }
            this.deps.onChannelNuked?.(entry.old_channel_id, newChannelId);
            this.deps.log(
              `Recovered interrupted !nuke (phase=revealed) for #${entry.name}: deleted duplicate old channel ${entry.old_channel_id}, kept ${newChannelId}`,
            );
            reconciled += 1;
          } else {
            // Unfinished/hidden clone: roll back by deleting the clone, keeping original channel intact
            const ok = await deleteIgnoring404(newChannelId);
            if (!ok) {
              remaining.push({ ...entry, new_channel_id: newChannelId });
              continue;
            }
            this.deps.log(
              `Recovered interrupted !nuke (phase=${entry.phase}) for #${entry.name}: deleted duplicate staged clone ${newChannelId}, kept ${entry.old_channel_id}`,
            );
            reconciled += 1;
          }
        } else if (!oldExists && newExists && newChannelId) {
          // Old channel was already deleted before crash: just sync allowlist and clear WAL
          if (this.deps.channelIds.has(entry.old_channel_id)) {
            this.deps.channelIds.delete(entry.old_channel_id);
            this.deps.channelIds.add(newChannelId);
          }
          this.deps.onChannelNuked?.(entry.old_channel_id, newChannelId);
          this.deps.log(
            `Finalized completed !nuke journal for #${entry.name} (${entry.old_channel_id} -> ${newChannelId})`,
          );
          reconciled += 1;
        } else {
          // Only old exists (or neither): already clean
          this.deps.log(
            `Cleared stale !nuke journal entry for #${entry.name} (${entry.old_channel_id})`,
          );
        }
      }

      // Preserve any live in-memory pending nukes alongside any deferred recovery entries
      const merged = new Map<string, PersistedPendingNuke>();
      for (const r of remaining) {
        merged.set(r.old_channel_id, r);
      }
      for (const [k, v] of this.pendingNukes.entries()) {
        merged.set(k, v);
      }
      this.deps.store.persistPendingNukes(Array.from(merged.values()));
      return reconciled;
    })().finally(() => {
      this.recoveringNukesPromise = null;
    });

    this.recoveringNukesPromise = run;
    return run;
  }

  async handleNukeCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    botUserId?: string | null,
    keepInstructions?: string,
    threadEntry?: PersistedThreadSession | null,
  ): Promise<void> {
    if (!runtime.permissions.canNukeChannel) {
      await this.deps.safeSendReply(
        event.channel_id,
        "⛔ Your role does not have permission to nuke a channel.",
        event.id,
      );
      return;
    }

    // Running !nuke inside a thread recreates and clears that thread just like channel !nuke,
    // preserving its Copilot session, pin state, Maid's Report, and optional carry-over items.
    if (threadEntry) {
      await this.handleThreadNukeCommand(event, runtime, threadEntry, keepInstructions);
      return;
    }

    if (!this.deps.client.nukeChannel) {
      await this.deps.safeSendReply(
        event.channel_id,
        "⚠️ Channel nuking is not supported by this Discord client.",
        event.id,
      );
      return;
    }

    if (this.nukingChannels.has(event.channel_id)) {
      await this.deps.safeSendReply(
        event.channel_id,
        "A `!nuke` is already running in this channel.",
        event.id,
      );
      return;
    }

    for (const nukingId of this.nukingChannels) {
      if (this.deps.isChildThreadOf(nukingId, event.channel_id)) {
        await this.deps.safeSendReply(
          event.channel_id,
          `⚠️ A \`!nuke\` is currently running in thread <#${nukingId}> — wait for it to finish before nuking this channel.`,
          event.id,
        );
        return;
      }
    }

    for (const other of this.deps.userRuntimes.values()) {
      if (other.userId !== runtime.userId && other.activeTurn?.channelId === event.channel_id) {
        await this.deps.safeSendReply(
          event.channel_id,
          "⚠️ Another user's turn is currently running in this channel — wait for it to finish before running `!nuke`.",
          event.id,
        );
        return;
      }
    }

    for (const tr of this.deps.threadRuntimes.values()) {
      if (!this.deps.isChildThreadOf(tr.threadId, event.channel_id)) {
        continue;
      }
      if (tr.activeTurn || tr.busy) {
        await this.deps.safeSendReply(
          event.channel_id,
          `⚠️ An active Copilot turn is currently running in thread <#${tr.threadId}> (<@${tr.userId}>) — wait for it to finish before running \`!nuke\` in this channel.`,
          event.id,
        );
        return;
      }
      if (tr.queue.some((q) => q.kind === "prompt" || q.kind === "reset")) {
        await this.deps.safeSendReply(
          event.channel_id,
          `⚠️ A Copilot turn is queued in thread <#${tr.threadId}> (<@${tr.userId}>) — wait for it to finish before running \`!nuke\` in this channel.`,
          event.id,
        );
        return;
      }
    }

    if (runtime.activeTurn?.channelId === event.channel_id) {
      this.deps.interruptActiveTurn(runtime);
    }

    // Never run !nuke if our favored model (or summary model) is currently down/missing
    const nukeGate = await this.deps.guardModelHealthBeforeAction(
      runtime,
      event.channel_id,
      event.id,
      "nuke",
      null,
    );
    if (!nukeGate.ok) {
      return;
    }

    this.nukingChannels.add(event.channel_id);
    let ackMessageId: string | undefined;
    try {
      try {
        const ackLine = keepInstructions
          ? `${NUKE_KEEP_ACK_PREFIX} Packing up what you asked to keep and preparing a spotless new parlor… ✨`
          : (NUKE_ACK_LINES[Math.floor(Math.random() * NUKE_ACK_LINES.length)] ??
              NUKE_ACK_LINES[0]);
        const ack = await this.deps.client.sendMessage(event.channel_id, ackLine, {
          replyToMessageId: event.id,
          repliedUser: false,
          silent: true,
        });
        ackMessageId = ack.id;
      } catch (err) {
        this.deps.log(
          `Failed to post !nuke ack message: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const bannerAssets = this.getConfiguredBannerAssets();
      const bannerFilePaths = bannerAssets.filePaths;
      const bannerText = bannerAssets.text;

      // Discover active/pinned/scheduled (to carry over) and archived (to summarize & drop) threads BEFORE deleting the old channel
      interface ActiveThreadCarryOver {
        oldThreadId: string;
        name: string;
        type: 11 | 12;
        autoArchiveDuration?: number;
        ownerUserId: string | null;
        sessionId: string | null;
        manuallyPinned?: boolean;
        effectivelyPinned?: boolean;
      }
      interface ArchivedThreadToSummarize {
        threadId: string;
        name: string;
        ownerUserId: string | null;
        sessionId: string | null;
      }

      const isThreadScheduled = (tid: string): boolean =>
        Boolean(this.deps.hasActiveScheduleForThread?.(tid));

      const activeThreadsMap = new Map<string, ActiveThreadCarryOver>();
      const archivedThreadsMap = new Map<string, ArchivedThreadToSummarize>();

      if (this.deps.client.listActiveThreads && event.guild_id) {
        try {
          const activeList = await this.deps.client.listActiveThreads(event.guild_id);
          for (const t of activeList) {
            if (t.parent_id !== event.channel_id) continue;
            const mapped = this.deps.threadSessions.get(t.id);
            const manuallyPinned = Boolean(mapped?.pinned);
            const effectivelyPinned = manuallyPinned || isThreadScheduled(t.id);
            if (t.archived && !effectivelyPinned) {
              archivedThreadsMap.set(t.id, {
                threadId: t.id,
                name: t.name || mapped?.name || "(unnamed thread)",
                ownerUserId: mapped?.owner_user_id ?? t.owner_id ?? null,
                sessionId: mapped?.session_id ?? null,
              });
            } else {
              activeThreadsMap.set(t.id, {
                oldThreadId: t.id,
                name: t.name || mapped?.name || "(unnamed thread)",
                type: t.type === 12 ? 12 : 11,
                autoArchiveDuration: effectivelyPinned
                  ? 10080
                  : (t.auto_archive_duration ?? mapped?.auto_archive_duration),
                ownerUserId: mapped?.owner_user_id ?? t.owner_id ?? null,
                sessionId: mapped?.session_id ?? null,
                ...(manuallyPinned ? { manuallyPinned: true } : {}),
                ...(effectivelyPinned ? { effectivelyPinned: true } : {}),
              });
            }
          }
        } catch (err) {
          this.deps.log(
            `Failed to list active threads before !nuke: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (this.deps.client.listArchivedThreads) {
        try {
          const archivedList = await this.deps.client.listArchivedThreads(event.channel_id);
          for (const t of archivedList) {
            if (activeThreadsMap.has(t.id)) continue;
            const mapped = this.deps.threadSessions.get(t.id);
            const manuallyPinned = Boolean(mapped?.pinned);
            const effectivelyPinned = manuallyPinned || isThreadScheduled(t.id);
            if (effectivelyPinned) {
              // Manually pinned or scheduled threads always survive !nuke even if auto-archived while Teto was offline
              activeThreadsMap.set(t.id, {
                oldThreadId: t.id,
                name: t.name || mapped?.name || "(unnamed thread)",
                type: t.type === 12 ? 12 : 11,
                autoArchiveDuration: 10080,
                ownerUserId: mapped?.owner_user_id ?? t.owner_id ?? null,
                sessionId: mapped?.session_id ?? null,
                ...(manuallyPinned ? { manuallyPinned: true } : {}),
                effectivelyPinned: true,
              });
              continue;
            }
            archivedThreadsMap.set(t.id, {
              threadId: t.id,
              name: t.name || mapped?.name || "(unnamed thread)",
              ownerUserId: mapped?.owner_user_id ?? t.owner_id ?? null,
              sessionId: mapped?.session_id ?? null,
            });
          }
        } catch (err) {
          this.deps.log(
            `Failed to list archived threads before !nuke: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Merge any persisted thread sessions for this channel not already covered by Discord REST responses
      for (const mapped of this.deps.threadSessions.values()) {
        if (mapped.parent_channel_id !== event.channel_id) continue;
        if (activeThreadsMap.has(mapped.thread_id) || archivedThreadsMap.has(mapped.thread_id)) {
          continue;
        }
        const manuallyPinned = Boolean(mapped.pinned);
        const effectivelyPinned = manuallyPinned || isThreadScheduled(mapped.thread_id);
        if (
          effectivelyPinned &&
          (!this.deps.client.listActiveThreads || !this.deps.client.listArchivedThreads)
        ) {
          activeThreadsMap.set(mapped.thread_id, {
            oldThreadId: mapped.thread_id,
            name: mapped.name,
            type: mapped.type === 12 ? 12 : 11,
            autoArchiveDuration: 10080,
            ownerUserId: mapped.owner_user_id,
            sessionId: mapped.session_id,
            ...(manuallyPinned ? { manuallyPinned: true } : {}),
            effectivelyPinned: true,
          });
        } else if (mapped.archived && !effectivelyPinned) {
          archivedThreadsMap.set(mapped.thread_id, {
            threadId: mapped.thread_id,
            name: mapped.name,
            ownerUserId: mapped.owner_user_id,
            sessionId: mapped.session_id,
          });
        } else if (!this.deps.client.listActiveThreads) {
          // Only fall back to local active map if REST listActiveThreads wasn't available
          activeThreadsMap.set(mapped.thread_id, {
            oldThreadId: mapped.thread_id,
            name: mapped.name,
            type: mapped.type === 12 ? 12 : 11,
            autoArchiveDuration: effectivelyPinned ? 10080 : mapped.auto_archive_duration,
            ownerUserId: mapped.owner_user_id,
            sessionId: mapped.session_id,
            ...(manuallyPinned ? { manuallyPinned: true } : {}),
            ...(effectivelyPinned ? { effectivelyPinned: true } : {}),
          });
        }
      }

      const activeThreadsToCarry = Array.from(activeThreadsMap.values());
      const archivedThreadsToSummarize = Array.from(archivedThreadsMap.values());

      // Snapshot channel history + archived thread transcripts ONCE before deleting the old channel
      let snapshotMessages: NukeSnapshotMessage[] = [];
      let summaryTranscript: string | null = null;
      if ((this.deps.config.nukeSummaryEnabled || keepInstructions) && this.deps.client.getMessages) {
        try {
          const excludedIds = new Set<string>([event.id]);
          if (ackMessageId) {
            excludedIds.add(ackMessageId);
          }
          const parsedEventMs = Date.parse(event.timestamp);
          snapshotMessages = await this.fetchChannelMessagesForNuke(event.channel_id, {
            excludeMessageIds: excludedIds,
            bannerFilenames: bannerFilePaths.map((p) => path.basename(p).toLowerCase()),
            bannerText,
            maxMessages: this.deps.config.nukeSummaryMaxMessages ?? 1000,
            maxAgeMs: NUKE_SUMMARY_MAX_AGE_MS,
            anchorTimestampMs: Number.isFinite(parsedEventMs) ? parsedEventMs : Date.now(),
          });
          if (this.deps.config.nukeSummaryEnabled) {
            const mainPart = this.formatTranscriptFromNukeSnapshot(snapshotMessages);
            const archivedBlocks: string[] = [];
            for (const arch of archivedThreadsToSummarize.slice(0, 20)) {
              try {
                const archMsgs = await this.fetchChannelMessagesForNuke(arch.threadId, {
                  excludeMessageIds: new Set<string>(),
                  bannerFilenames: bannerAssets.filenames,
                  bannerText,
                  maxMessages: 200,
                  maxAgeMs: 0,
                });
                const archText = this.formatTranscriptFromNukeSnapshot(archMsgs);
                const ownerTag = arch.ownerUserId ? `owner:${arch.ownerUserId}` : "owner:unknown";
                const sidTag = arch.sessionId ? ` session:${arch.sessionId.slice(0, 8)}` : "";
                archivedBlocks.push(
                  `[Archived Thread: "${arch.name}" (${ownerTag}${sidTag})]\n${archText.trim() || "(no messages captured)"}`,
                );
              } catch (err) {
                this.deps.log(
                  `Failed to read archived thread ${arch.threadId} before !nuke: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            if (archivedBlocks.length > 0) {
              const archivedSection = `<archived_threads>\n${archivedBlocks.join("\n\n")}\n</archived_threads>`;
              summaryTranscript = mainPart.trim()
                ? `${mainPart}\n\n${archivedSection}`
                : archivedSection;
            } else {
              summaryTranscript = mainPart;
            }
          }
        } catch (err) {
          this.deps.log(
            `Failed to read channel messages before !nuke: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Resolve and download any requested carry-over items BEFORE deleting the old channel
      let carryOverPosts: NukeCarryOverPost[] = [];
      if (keepInstructions && snapshotMessages.length > 0) {
        try {
          carryOverPosts = await this.prepareNukeCarryOverPosts(
            snapshotMessages,
            keepInstructions,
            event.reply_to_message_id,
          );
        } catch (err) {
          if (err instanceof ModelUnavailableError) {
            // Abort !nuke BEFORE touching the channel and run recovery + model diagnostics
            if (ackMessageId && this.deps.client.deleteMessage) {
              await this.deps.client.deleteMessage(event.channel_id, ackMessageId).catch(() => {});
              ackMessageId = undefined;
            }
            await this.deps.handleModelOutage(
              runtime,
              event.channel_id,
              event.id,
              runtime.activeModel ?? err.modelName,
              err.message,
              null,
              "nuke",
            );
            return;
          }
          this.deps.log(
            `Failed to prepare !nuke carry-over items: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      let summaryPlaceholderId: string | undefined;

      const stageHeaderInNewChannel = async (newChannelId: string): Promise<void> => {
        if (bannerFilePaths.length > 0 || bannerText.length > 0) {
          await this.postBannerToChannel(newChannelId, { mode: "upload" });
        }

        // Reserve Teto's Maid's Report slot right under the lyrics before cutting over so
        // nobody can type above it while she finishes writing her report live.
        if (this.deps.config.nukeSummaryEnabled && summaryTranscript !== null) {
          try {
            if (!summaryTranscript.trim()) {
              await this.deps.client.sendMessage(
                newChannelId,
                await this.buildNukeSummaryMessage(""),
                { silent: true },
              );
            } else {
              const placeholder = await this.deps.client.sendMessage(
                newChannelId,
                `${NUKE_SUMMARY_HEADER}\n*Preparing my report for Goshujin-sama…* 🪶`,
                { silent: true },
              );
              summaryPlaceholderId = placeholder.id;
            }
          } catch (err) {
            this.deps.log(
              `Failed to post !nuke summary placeholder: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        // Stage carried-over items right below the Maid's Report before revealing the new channel
        if (carryOverPosts.length > 0) {
          for (const post of carryOverPosts) {
            try {
              const chunks = post.content
                ? splitDiscordMessage(post.content, MAX_MESSAGE_LENGTH)
                : [""];
              for (let i = 0; i < chunks.length; i++) {
                await this.deps.client.sendMessage(newChannelId, chunks[i], {
                  silent: true,
                  files: i === 0 && post.files && post.files.length > 0 ? post.files : undefined,
                });
              }
            } catch (err) {
              this.deps.log(
                `Failed to post !nuke carried-over item: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
      };

      let stagedPopulated = false;
      const nukeStartedAt = new Date().toISOString();
      const result = await this.deps.client.nukeChannel(event.channel_id, {
        stageHiddenForBotId: botUserId || undefined,
        onBeforeCreate: (source) => {
          this.upsertPendingNuke({
            guild_id: source.guild_id,
            old_channel_id: source.old_channel_id,
            new_channel_id: null,
            name: source.name,
            parent_id: source.parent_id,
            phase: "creating",
            started_at: nukeStartedAt,
          });
        },
        beforeDelete: async (created) => {
          stagedPopulated = true;
          this.upsertPendingNuke({
            guild_id: created.guild_id,
            old_channel_id: created.old_channel_id,
            new_channel_id: created.new_channel_id,
            name: created.name,
            parent_id: created.parent_id ?? null,
            phase: "staging",
            started_at: nukeStartedAt,
          });
          await stageHeaderInNewChannel(created.new_channel_id);
        },
        onAfterReveal: (created) => {
          this.upsertPendingNuke({
            guild_id: created.guild_id,
            old_channel_id: created.old_channel_id,
            new_channel_id: created.new_channel_id,
            name: created.name,
            parent_id: created.parent_id ?? null,
            phase: "revealed",
            started_at: nukeStartedAt,
          });
        },
        onRollbackComplete: () => {
          this.clearPendingNuke(event.channel_id);
        },
      });

      this.clearPendingNuke(event.channel_id);

      // Fallback for custom/mock Discord clients that ignore beforeDelete
      if (!stagedPopulated) {
        await stageHeaderInNewChannel(result.new_channel_id);
      }

      // Drop stale banner video ref and reposter webhook cache for the deleted channel
      if (result.old_channel_id !== result.new_channel_id) {
        this.forgetBannerVideoRef(result.old_channel_id);
        this.reposterWebhooks.delete(result.old_channel_id);
      }

      // Update in-memory channel allowlist if the old channel ID was explicitly listed
      if (this.deps.channelIds.has(result.old_channel_id)) {
        this.deps.channelIds.delete(result.old_channel_id);
        this.deps.channelIds.add(result.new_channel_id);
      }
      this.deps.onChannelNuked?.(result.old_channel_id, result.new_channel_id);

      // Carry over active (unarchived) threads into the new channel with their Copilot sessions preserved,
      // and clear archived/old thread mappings from the deleted channel.
      const deletedThreadIds = new Set<string>();
      for (const [tid, entry] of this.deps.threadSessions.entries()) {
        if (entry.parent_channel_id === result.old_channel_id) {
          deletedThreadIds.add(tid);
        }
      }
      for (const t of activeThreadsToCarry) {
        deletedThreadIds.add(t.oldThreadId);
      }

      let carriedOverCount = 0;
      const oldEntriesSnapshot = new Map<string, PersistedThreadSession>();
      for (const tid of deletedThreadIds) {
        this.deps.disposeThreadRuntime(tid, "parent channel nuked");
        const existing = this.deps.threadSessions.get(tid);
        if (existing) {
          oldEntriesSnapshot.set(tid, existing);
          this.deps.threadSessions.delete(tid);
        }
      }

      if (activeThreadsToCarry.length > 0 && this.deps.client.createThread) {
        this.carryingOverParents.add(result.new_channel_id);
        try {
          for (const active of activeThreadsToCarry) {
            try {
              const targetName = active.effectivelyPinned
                ? withThreadPinPrefix(active.name)
                : active.name;
              const created = await this.deps.client.createThread(result.new_channel_id, {
                name: targetName,
                type: active.type,
                autoArchiveDuration: active.effectivelyPinned
                  ? 10080
                  : (active.autoArchiveDuration ?? 1440),
              });
              const ownerId = active.ownerUserId;
              const prev = oldEntriesSnapshot.get(active.oldThreadId);
              const nowIso = new Date().toISOString();
              if (ownerId) {
                this.deps.threadSessions.set(created.id, {
                  thread_id: created.id,
                  guild_id: result.guild_id,
                  parent_channel_id: result.new_channel_id,
                  owner_user_id: ownerId,
                  session_id: active.sessionId,
                  name: created.name || targetName,
                  type: active.type,
                  ...(active.effectivelyPinned
                    ? { auto_archive_duration: 10080 }
                    : active.autoArchiveDuration
                      ? { auto_archive_duration: active.autoArchiveDuration }
                      : {}),
                  archived: false,
                  ...(active.manuallyPinned ? { pinned: true } : {}),
                  ...(prev?.model !== undefined ? { model: prev.model } : {}),
                  ...(prev?.reasoning_effort !== undefined
                    ? { reasoning_effort: prev.reasoning_effort }
                    : {}),
                  ...(prev?.context_tier !== undefined ? { context_tier: prev.context_tier } : {}),
                  created_at: prev?.created_at ?? nowIso,
                  last_used_at: prev?.last_used_at ?? nowIso,
                });
                if (this.deps.client.addThreadMember) {
                  await this.deps.client.addThreadMember(created.id, ownerId).catch((err) => {
                    this.deps.log(
                      `Failed to add owner ${ownerId} to carried-over thread ${created.id}: ${
                        err instanceof Error ? err.message : String(err)
                      }`,
                    );
                  });
                }
              }
              this.deps.onThreadRemapped?.(active.oldThreadId, created.id, result.new_channel_id);
              carriedOverCount += 1;
              if (bannerFilePaths.length > 0 || bannerText.length > 0) {
                await this.postBannerToChannel(created.id, {
                  mode: "thread-forward",
                  parentChannelId: result.new_channel_id,
                });
              }
              await this.deps.client
                .sendMessage(
                  created.id,
                  active.sessionId
                    ? `-# ✦ Thread carried over after \`!nuke\` · session \`${active.sessionId.slice(0, 8)}\` preserved`
                    : `-# ✦ Thread carried over after \`!nuke\` · ready to continue`,
                  { silent: true },
                )
                .catch(() => {});
            } catch (err) {
              this.deps.log(
                `Failed to carry over active thread "${active.name}" (${active.oldThreadId}): ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          }
        } finally {
          this.carryingOverParents.delete(result.new_channel_id);
        }
      }

      if (deletedThreadIds.size > 0 || carriedOverCount > 0) {
        this.deps.persistThreadSessions();
      }

      // Remove any tracked progress entries from the deleted channel or its threads
      let removedAny = false;
      for (const [mid, entry] of this.deps.activeProgressEntries.entries()) {
        if (entry.channel_id === result.old_channel_id || deletedThreadIds.has(entry.channel_id)) {
          this.deps.activeProgressEntries.delete(mid);
          removedAny = true;
        }
      }
      if (removedAny) {
        this.deps.persistActiveProgressEntries();
      }

      this.deps.log(
        `[user:${runtime.userId}] Nuked channel #${result.name} (${result.old_channel_id} -> ${result.new_channel_id}, overwrites=${result.overwrites_copied}, activeThreadsCarried=${carriedOverCount}, archivedThreadsSummarized=${archivedThreadsToSummarize.length})`,
      );

      try {
        const threadSummaryParts: string[] = [];
        if (carriedOverCount > 0) {
          threadSummaryParts.push(
            `${carriedOverCount} active thread${carriedOverCount === 1 ? "" : "s"} carried over`,
          );
        }
        if (archivedThreadsToSummarize.length > 0) {
          threadSummaryParts.push(
            `${archivedThreadsToSummarize.length} archived thread${archivedThreadsToSummarize.length === 1 ? "" : "s"} summarized in Maid's Report`,
          );
        }
        const threadSuffix =
          threadSummaryParts.length > 0 ? ` (${threadSummaryParts.join("; ")})` : "";
        const notice = await this.deps.client.sendMessage(
          result.new_channel_id,
          `💥 Channel nuked — all ${result.overwrites_copied} permission overwrite(s) & Copilot user sessions preserved${threadSuffix}. *(Use \`!reset\` to reset your Copilot session.)*`,
          { silent: true },
        );
        this.deps.scheduleNoticeAutoDelete(result.new_channel_id, notice.id);
      } catch (err) {
        this.deps.log(
          `Failed to post !nuke completion notice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Fill in Teto's Maid's Report live after cutover
      if (summaryPlaceholderId && summaryTranscript && summaryTranscript.trim()) {
        try {
          const summaryMessage = await this.buildNukeSummaryMessage(summaryTranscript, runtime);
          await this.deps.client.editMessage(
            result.new_channel_id,
            summaryPlaceholderId,
            summaryMessage,
          );
        } catch (err) {
          this.deps.log(
            `Failed to fill !nuke summary report: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      if (ackMessageId && this.deps.client.deleteMessage) {
        await this.deps.client.deleteMessage(event.channel_id, ackMessageId).catch(() => {});
      }
      const isForbidden =
        (err instanceof DiscordApiError && err.status === 403) ||
        (typeof (err as { status?: unknown })?.status === "number" &&
          (err as { status: number }).status === 403);
      if (isForbidden) {
        await this.deps.safeSendReply(
          event.channel_id,
          "⚠️ Missing permissions to nuke this channel (nothing was deleted). Grant **Manage Channels** and **Manage Roles** to this bot in **Server Settings → Roles → Teto**, then try `!nuke` again.",
          event.id,
        );
        return;
      }

      const safe = redactToken(
        err instanceof Error ? err.message : String(err),
        this.deps.tokenProvider?.(),
      ).slice(0, 300);
      this.deps.log(`[user:${runtime.userId}] !nuke failed: ${safe}`);
      await this.deps.safeSendReply(
        event.channel_id,
        `⚠️ Failed to nuke channel: ${safe}`,
        event.id,
      );
    } finally {
      this.nukingChannels.delete(event.channel_id);
    }
  }

  private async handleThreadNukeCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    threadEntry: PersistedThreadSession,
    keepInstructions?: string,
  ): Promise<void> {
    if (!this.deps.client.createThread || !this.deps.client.deleteChannel) {
      await this.deps.safeSendReply(
        event.channel_id,
        "⚠️ Thread nuking is not supported by this Discord client.",
        event.id,
      );
      return;
    }

    if (this.nukingChannels.has(event.channel_id)) {
      await this.deps.safeSendReply(
        event.channel_id,
        "A `!nuke` is already running in this thread.",
        event.id,
      );
      return;
    }

    if (this.nukingChannels.has(threadEntry.parent_channel_id)) {
      await this.deps.safeSendReply(
        event.channel_id,
        `⚠️ The parent channel (<#${threadEntry.parent_channel_id}>) is currently being nuked — wait for it to finish before running \`!nuke\` here.`,
        event.id,
      );
      return;
    }

    const existingThreadRuntime = this.deps.threadRuntimes.get(event.channel_id);
    if (existingThreadRuntime) {
      if (existingThreadRuntime.activeTurn) {
        this.deps.interruptActiveTurn(existingThreadRuntime);
      }
      this.deps.dropQueuedPrompts(existingThreadRuntime);
    }

    if (this.deps.config.nukeSummaryEnabled || keepInstructions) {
      const nukeGate = await this.deps.guardModelHealthBeforeAction(
        runtime,
        event.channel_id,
        event.id,
        "nuke",
        null,
      );
      if (!nukeGate.ok) {
        return;
      }
    }

    this.nukingChannels.add(event.channel_id);
    let ackMessageId: string | undefined;
    let createdThreadId: string | null = null;
    try {
      try {
        const ackLine = keepInstructions
          ? `${NUKE_KEEP_ACK_PREFIX} Packing up what you asked to keep and preparing a fresh thread… ✨`
          : (NUKE_ACK_LINES[Math.floor(Math.random() * NUKE_ACK_LINES.length)] ??
              NUKE_ACK_LINES[0]);
        const ack = await this.deps.client.sendMessage(event.channel_id, ackLine, {
          replyToMessageId: event.id,
          repliedUser: false,
          silent: true,
        });
        ackMessageId = ack.id;
      } catch (err) {
        this.deps.log(
          `Failed to post thread !nuke ack message: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const bannerAssets = this.getConfiguredBannerAssets();

      // Snapshot thread history BEFORE deleting it (for Maid's Report and !nuke <instructions>)
      let snapshotMessages: NukeSnapshotMessage[] = [];
      let summaryTranscript: string | null = null;
      if ((this.deps.config.nukeSummaryEnabled || keepInstructions) && this.deps.client.getMessages) {
        try {
          const excludedIds = new Set<string>([event.id]);
          if (ackMessageId) {
            excludedIds.add(ackMessageId);
          }
          const parsedEventMs = Date.parse(event.timestamp);
          snapshotMessages = await this.fetchChannelMessagesForNuke(event.channel_id, {
            excludeMessageIds: excludedIds,
            bannerFilenames: bannerAssets.filenames,
            bannerText: bannerAssets.text,
            maxMessages: this.deps.config.nukeSummaryMaxMessages ?? 1000,
            maxAgeMs: NUKE_SUMMARY_MAX_AGE_MS,
            anchorTimestampMs: Number.isFinite(parsedEventMs) ? parsedEventMs : Date.now(),
          });
          if (this.deps.config.nukeSummaryEnabled) {
            summaryTranscript = this.formatTranscriptFromNukeSnapshot(snapshotMessages);
          }
        } catch (err) {
          this.deps.log(
            `Failed to read thread messages before !nuke: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Resolve and download any requested carry-over items BEFORE touching the thread
      let carryOverPosts: NukeCarryOverPost[] = [];
      if (keepInstructions && snapshotMessages.length > 0) {
        try {
          carryOverPosts = await this.prepareNukeCarryOverPosts(
            snapshotMessages,
            keepInstructions,
            event.reply_to_message_id,
          );
        } catch (err) {
          if (err instanceof ModelUnavailableError) {
            if (ackMessageId && this.deps.client.deleteMessage) {
              await this.deps.client.deleteMessage(event.channel_id, ackMessageId).catch(() => {});
              ackMessageId = undefined;
            }
            await this.deps.handleModelOutage(
              runtime,
              event.channel_id,
              event.id,
              runtime.activeModel ?? err.modelName,
              err.message,
              null,
              "nuke",
            );
            return;
          }
          this.deps.log(
            `Failed to prepare thread !nuke carry-over items: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Create replacement thread in the same parent channel with matching title, type, timer & pin state
      const effectivelyPinned =
        Boolean(threadEntry.pinned) ||
        Boolean(this.deps.hasActiveScheduleForThread?.(threadEntry.thread_id));
      const targetName = effectivelyPinned
        ? withThreadPinPrefix(threadEntry.name)
        : threadEntry.name;
      const threadType: 11 | 12 = threadEntry.type === 12 ? 12 : 11;
      const autoArchiveDuration = effectivelyPinned
        ? 10080
        : (threadEntry.auto_archive_duration ?? 1440);

      let created;
      this.carryingOverParents.add(threadEntry.parent_channel_id);
      try {
        created = await this.deps.client.createThread(threadEntry.parent_channel_id, {
          name: targetName,
          type: threadType,
          autoArchiveDuration,
        });
      } finally {
        this.carryingOverParents.delete(threadEntry.parent_channel_id);
      }
      createdThreadId = created.id;

      if (this.deps.client.addThreadMember) {
        await this.deps.client
          .addThreadMember(created.id, threadEntry.owner_user_id)
          .catch((err) => {
            this.deps.log(
              `Failed to add owner ${threadEntry.owner_user_id} to nuked thread ${created.id}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
      }

      if (bannerAssets.filePaths.length > 0 || bannerAssets.text.length > 0) {
        await this.postBannerToChannel(created.id, {
          mode: "thread-forward",
          parentChannelId: threadEntry.parent_channel_id,
        });
      }

      // Stage Maid's Report placeholder & carried-over items in the new thread before deleting the old one
      let summaryPlaceholderId: string | undefined;
      if (this.deps.config.nukeSummaryEnabled && summaryTranscript !== null) {
        try {
          if (!summaryTranscript.trim()) {
            await this.deps.client.sendMessage(
              created.id,
              await this.buildNukeSummaryMessage(""),
              { silent: true },
            );
          } else {
            const placeholder = await this.deps.client.sendMessage(
              created.id,
              `${NUKE_SUMMARY_HEADER}\n*Preparing my report for Goshujin-sama…* 🪶`,
              { silent: true },
            );
            summaryPlaceholderId = placeholder.id;
          }
        } catch (err) {
          this.deps.log(
            `Failed to post thread !nuke summary placeholder: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (carryOverPosts.length > 0) {
        for (const post of carryOverPosts) {
          try {
            const chunks = post.content
              ? splitDiscordMessage(post.content, MAX_MESSAGE_LENGTH)
              : [""];
            for (let i = 0; i < chunks.length; i++) {
              await this.deps.client.sendMessage(created.id, chunks[i], {
                silent: true,
                files: i === 0 && post.files && post.files.length > 0 ? post.files : undefined,
              });
            }
          } catch (err) {
            this.deps.log(
              `Failed to post thread !nuke carried-over item: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      // Re-link the thread's Copilot session mapping to the new thread ID before deleting the old thread
      const newEntry: PersistedThreadSession = {
        thread_id: created.id,
        guild_id: threadEntry.guild_id,
        parent_channel_id: threadEntry.parent_channel_id,
        owner_user_id: threadEntry.owner_user_id,
        session_id: threadEntry.session_id,
        name: created.name || targetName,
        type: threadType,
        auto_archive_duration: autoArchiveDuration,
        archived: false,
        ...(threadEntry.pinned ? { pinned: true } : {}),
        ...(threadEntry.model !== undefined ? { model: threadEntry.model } : {}),
        ...(threadEntry.reasoning_effort !== undefined
          ? { reasoning_effort: threadEntry.reasoning_effort }
          : {}),
        ...(threadEntry.context_tier !== undefined
          ? { context_tier: threadEntry.context_tier }
          : {}),
        created_at: threadEntry.created_at,
        last_used_at: new Date().toISOString(),
      };
      this.deps.threadSessions.delete(threadEntry.thread_id);
      this.deps.threadSessions.set(created.id, newEntry);
      this.deps.persistThreadSessions();

      // Delete the old thread (rolling back the replacement thread if deletion fails)
      try {
        await this.deps.client.deleteChannel(threadEntry.thread_id);
      } catch (delErr) {
        this.deps.threadSessions.delete(created.id);
        this.deps.threadSessions.set(threadEntry.thread_id, threadEntry);
        this.deps.persistThreadSessions();
        await this.deps.client.deleteChannel(created.id).catch(() => {});
        createdThreadId = null;
        throw delErr;
      }
      this.deps.onThreadRemapped?.(threadEntry.thread_id, created.id, threadEntry.parent_channel_id);
      this.deps.disposeThreadRuntime(threadEntry.thread_id, "thread nuked");

      // Clean up any tracked progress entries from the deleted thread
      let removedAny = false;
      for (const [mid, entry] of this.deps.activeProgressEntries.entries()) {
        if (entry.channel_id === threadEntry.thread_id) {
          this.deps.activeProgressEntries.delete(mid);
          removedAny = true;
        }
      }
      if (removedAny) {
        this.deps.persistActiveProgressEntries();
      }

      this.deps.log(
        `[user:${runtime.userId}] Nuked thread "${newEntry.name}" (${threadEntry.thread_id} -> ${created.id}, session=${newEntry.session_id ?? "pending"})`,
      );

      try {
        const sidNote = newEntry.session_id ? ` (\`${newEntry.session_id.slice(0, 8)}\`)` : "";
        const pinNote = newEntry.pinned ? " · pinned" : "";
        const notice = await this.deps.client.sendMessage(
          created.id,
          `💥 Thread cleared — Copilot session preserved${sidNote}${pinNote}. *(Use \`!reset\` to reset this thread's session.)*`,
          { silent: true },
        );
        this.deps.scheduleNoticeAutoDelete(created.id, notice.id);
      } catch (err) {
        this.deps.log(
          `Failed to post thread !nuke completion notice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Fill in Teto's Maid's Report live after cutover
      if (summaryPlaceholderId && summaryTranscript && summaryTranscript.trim()) {
        try {
          const summaryMessage = await this.buildNukeSummaryMessage(summaryTranscript, runtime);
          await this.deps.client.editMessage(created.id, summaryPlaceholderId, summaryMessage);
        } catch (err) {
          this.deps.log(
            `Failed to fill thread !nuke summary report: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      if (createdThreadId && this.deps.client.deleteChannel) {
        await this.deps.client.deleteChannel(createdThreadId).catch(() => {});
        if (this.deps.threadSessions.has(createdThreadId)) {
          this.deps.threadSessions.delete(createdThreadId);
          this.deps.threadSessions.set(threadEntry.thread_id, threadEntry);
          this.deps.persistThreadSessions();
        }
      }
      if (ackMessageId && this.deps.client.deleteMessage) {
        await this.deps.client.deleteMessage(event.channel_id, ackMessageId).catch(() => {});
      }
      const isForbidden =
        (err instanceof DiscordApiError && err.status === 403) ||
        (typeof (err as { status?: unknown })?.status === "number" &&
          (err as { status: number }).status === 403);
      if (isForbidden) {
        await this.deps.safeSendReply(
          event.channel_id,
          "⚠️ Missing permissions to nuke this thread (nothing was deleted). Grant **Manage Threads** and **Create Public/Private Threads** to this bot, then try `!nuke` again.",
          event.id,
        );
        return;
      }

      const safe = redactToken(
        err instanceof Error ? err.message : String(err),
        this.deps.tokenProvider?.(),
      ).slice(0, 300);
      this.deps.log(`[user:${runtime.userId}] Thread !nuke failed: ${safe}`);
      await this.deps.safeSendReply(
        event.channel_id,
        `⚠️ Failed to nuke thread: ${safe}`,
        event.id,
      );
    } finally {
      this.nukingChannels.delete(event.channel_id);
    }
  }

  private getConfiguredBannerAssets(): {
    filePaths: string[];
    filenames: string[];
    text: string;
  } {
    const filePaths =
      this.deps.config.nukeBannerFilePaths && this.deps.config.nukeBannerFilePaths.length > 0
        ? this.deps.config.nukeBannerFilePaths
        : this.deps.config.nukeBannerFilePath
          ? [this.deps.config.nukeBannerFilePath]
          : [];
    const filenames = filePaths.map((p) => path.basename(p).toLowerCase());
    const bannerTextFilePath = this.deps.config.nukeBannerTextFilePath;
    let text = "";
    if (bannerTextFilePath) {
      try {
        if (existsSync(bannerTextFilePath)) {
          text = readFileSync(bannerTextFilePath, "utf8").trimEnd();
        } else {
          this.deps.log(`!nuke banner text file not found: ${bannerTextFilePath}`);
        }
      } catch (err) {
        this.deps.log(
          `Failed to read !nuke banner text file: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { filePaths, filenames, text };
  }

  private persistBannerVideoRefs(): void {
    const payload: Record<string, PersistedBannerVideoRef> = {};
    for (const [channelId, ref] of this.bannerVideoRefs.entries()) {
      payload[channelId] = ref;
    }
    this.deps.store.persistBannerVideoRefs(payload);
  }

  private rememberBannerVideoRef(channelId: string, messageId: string, filename: string): void {
    this.bannerVideoRefs.set(channelId, {
      channel_id: channelId,
      message_id: messageId,
      filename,
      updated_at: new Date().toISOString(),
    });
    this.persistBannerVideoRefs();
  }

  private forgetBannerVideoRef(channelId: string): void {
    if (this.bannerVideoRefs.delete(channelId)) {
      this.persistBannerVideoRefs();
    }
  }

  private async postBannerToChannel(
    channelId: string,
    options: { mode: "upload" | "thread-forward"; parentChannelId?: string },
  ): Promise<{
    bannerMessageIds: Set<string>;
    firstBannerMessageId: string | null;
    lastBannerMessageId: string | null;
  }> {
    const bannerMessageIds = new Set<string>();
    let firstBannerMessageId: string | null = null;
    let lastBannerMessageId: string | null = null;

    const recordPosted = (msg: MessageSummary | undefined) => {
      if (!msg?.id) return;
      bannerMessageIds.add(msg.id);
      if (!firstBannerMessageId) {
        firstBannerMessageId = msg.id;
      }
      lastBannerMessageId = msg.id;
    };

    const { filePaths, text } = this.getConfiguredBannerAssets();
    if (filePaths.length === 0 && text.length === 0) {
      return { bannerMessageIds, firstBannerMessageId, lastBannerMessageId };
    }

    try {
      for (const bannerFilePath of filePaths) {
        const filename = path.basename(bannerFilePath);
        const isVideo = isVideoBannerFilename(filename);

        if (
          options.mode === "thread-forward" &&
          isVideo &&
          options.parentChannelId &&
          this.deps.client.forwardMessage
        ) {
          const videoRef = this.bannerVideoRefs.get(options.parentChannelId);
          if (videoRef && videoRef.filename.toLowerCase() === filename.toLowerCase()) {
            try {
              const sent = await this.deps.client.forwardMessage(
                channelId,
                videoRef.channel_id,
                videoRef.message_id,
                { silent: true },
              );
              recordPosted(sent);
              continue;
            } catch (err) {
              this.deps.log(
                `Failed to forward banner video (${videoRef.channel_id}/${videoRef.message_id}) into ${channelId}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
              this.forgetBannerVideoRef(options.parentChannelId);
            }
          }
        }

        if (!existsSync(bannerFilePath)) {
          this.deps.log(`!nuke banner file not found: ${bannerFilePath}`);
          continue;
        }
        const data = readFileSync(bannerFilePath);
        const contentType = getBannerContentType(filename);
        const sent = await this.deps.client.sendMessage(channelId, "", {
          silent: true,
          files: [{ filename, data, contentType }],
        });
        recordPosted(sent);
        if (options.mode === "upload" && isVideo && sent?.id) {
          this.rememberBannerVideoRef(channelId, sent.id, filename);
        }
      }

      if (text.length > 0) {
        const sent = await this.deps.client.sendMessage(channelId, text, { silent: true });
        recordPosted(sent);
      }
    } catch (err) {
      this.deps.log(
        `Failed to post banner to ${channelId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return { bannerMessageIds, firstBannerMessageId, lastBannerMessageId };
  }

  private async getOrCreateReposterWebhook(
    parentChannelId: string,
  ): Promise<{ id: string; token: string } | null> {
    const cached = this.reposterWebhooks.get(parentChannelId);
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
          this.reposterWebhooks.set(parentChannelId, entry);
          return entry;
        }
      } catch (err) {
        this.deps.log(
          `Failed to list webhooks on channel ${parentChannelId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (!this.deps.client.createWebhook) {
      return null;
    }
    try {
      const created = await this.deps.client.createWebhook(parentChannelId, REPOSTER_WEBHOOK_NAME);
      if (created.id && created.token) {
        const entry = { id: created.id, token: created.token };
        this.reposterWebhooks.set(parentChannelId, entry);
        return entry;
      }
    } catch (err) {
      this.deps.log(
        `Failed to create reposter webhook on channel ${parentChannelId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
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
      this.deps.log(
        `Failed to resolve guild member ${author.id} for webhook repost: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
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
            this.reposterWebhooks.delete(options.parentChannelId);
            continue;
          }
          this.deps.log(
            `Webhook repost failed in thread ${options.threadId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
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
      this.deps.log(
        `Fallback repost failed in thread ${options.threadId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  private async initializeNewThreadWithBanner(
    entry: PersistedThreadSession,
    initState: PendingThreadBannerInit,
    firstMessagePromise: Promise<void>,
  ): Promise<void> {
    let didLock = false;
    const repostedByOrigId = new Map<string, MessageSummary>();

    try {
      // Wait briefly for the user's opening message so non-admin clients aren't rejected by a premature lock
      if (initState.capturedMessages.length === 0 && this.deps.threadBannerOpeningWaitMs > 0) {
        await Promise.race([
          firstMessagePromise,
          new Promise<void>((resolve) => {
            initState.waitTimer = setTimeout(() => {
              initState.waitTimer = null;
              resolve();
            }, this.deps.threadBannerOpeningWaitMs);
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
          this.deps.log(
            `Failed to lock new thread ${entry.thread_id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }

      const { bannerMessageIds, lastBannerMessageId } = await this.postBannerToChannel(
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
          this.deps.log(
            `Failed to inspect pre-banner messages in new thread ${entry.thread_id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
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
              this.deps.log(
                `Failed to delete original opening message ${orig.id} in thread ${entry.thread_id}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            });
          }
        }
      }
    } catch (err) {
      this.deps.log(
        `Failed to initialize banner for new thread ${entry.thread_id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      if (initState.waitTimer) {
        clearTimeout(initState.waitTimer);
        initState.waitTimer = null;
      }
      if (didLock && this.deps.client.updateThread) {
        await this.deps.client.updateThread(entry.thread_id, { locked: false }).catch((err) => {
          this.deps.log(
            `Failed to unlock new thread ${entry.thread_id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }
      this.pendingThreadInits.delete(entry.thread_id);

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
          if (entry.owner_user_id && entry.owner_user_id !== effectiveEvent.author.id) {
            void this.deps.safeSendReply(
              entry.thread_id,
              `⛔ Only the thread creator (<@${entry.owner_user_id}>) can access this thread's Copilot session.`,
              effectiveEvent.id,
            );
            continue;
          }
          this.deps.proceedAfterChannelResolution(
            effectiveEvent,
            deferred.runtime,
            deferred.botUserId,
            deferred.botRoleIds,
            entry,
          );
        }
      }

      this.deps.resolveIdleWaiters();
    }
  }

  private async fetchChannelMessagesForNuke(
    channelId: string,
    options: {
      excludeMessageIds: Set<string>;
      bannerFilenames: string[];
      bannerText: string;
      maxMessages: number;
      maxAgeMs?: number;
      anchorTimestampMs?: number;
    },
  ): Promise<NukeSnapshotMessage[]> {
    if (!this.deps.client.getMessages) {
      return [];
    }

    const collected: NukeSnapshotMessage[] = [];
    let before: string | undefined;
    const maxMessages = Math.max(1, Math.min(options.maxMessages, 2000));
    const maxAgeMs = options.maxAgeMs ?? NUKE_SUMMARY_MAX_AGE_MS;
    let cutoffMs: number | null = null;

    while (collected.length < maxMessages) {
      const batchLimit = Math.min(100, maxMessages - collected.length);
      const page = await this.deps.client.getMessages(channelId, {
        limit: batchLimit,
        before,
      });
      if (!page.messages || page.messages.length === 0) {
        break;
      }

      if (cutoffMs === null && maxAgeMs > 0) {
        const firstMsgMs = Date.parse(page.messages[0].timestamp ?? "");
        const baseAnchor = options.anchorTimestampMs ?? Date.now();
        const effectiveAnchor =
          Number.isFinite(firstMsgMs) && firstMsgMs > baseAnchor ? firstMsgMs : baseAnchor;
        cutoffMs = effectiveAnchor - maxAgeMs;
      }

      let hitAgeCutoff = false;
      for (const m of page.messages) {
        if (cutoffMs !== null && m.timestamp) {
          const msgMs = Date.parse(m.timestamp);
          if (Number.isFinite(msgMs) && msgMs < cutoffMs) {
            hitAgeCutoff = true;
            break;
          }
        }
        collected.push({
          id: m.id,
          authorId: m.author.id,
          authorLabel: m.author.global_name || m.author.username || "Unknown",
          isBot: Boolean(m.author.bot),
          replyToMessageId: m.reply_to_message_id ?? null,
          timestamp: m.timestamp ?? "",
          content: m.content ?? "",
          attachments: (m.attachments ?? []).map((a) => ({
            filename: a.filename,
            url: a.url,
            content_type: a.content_type ?? null,
            size: a.size ?? 0,
          })),
        });
      }
      if (hitAgeCutoff || page.messages.length < batchLimit) {
        break;
      }
      before = page.messages[page.messages.length - 1].id;
    }

    // Discord returns newest-first; reverse to chronological order
    collected.reverse();

    const normalizedBannerText = options.bannerText.trim();
    const bannerFileSet = new Set(options.bannerFilenames);
    const filtered: NukeSnapshotMessage[] = [];

    for (const msg of collected) {
      if (options.excludeMessageIds.has(msg.id)) {
        continue;
      }
      const trimmed = msg.content.trim();
      const attachments = msg.attachments;

      // Skip previous banner attachments, lyrics, notices, progress placeholders, acks, and prior maid reports
      if (
        trimmed.length === 0 &&
        attachments.length > 0 &&
        attachments.every((a) => bannerFileSet.has(a.filename.toLowerCase()))
      ) {
        continue;
      }
      if (normalizedBannerText && trimmed === normalizedBannerText) {
        continue;
      }
      if (
        trimmed.startsWith(NUKE_SUMMARY_HEADER) ||
        trimmed.startsWith("💥 Channel nuked") ||
        trimmed.startsWith("💥 Thread nuked") ||
        trimmed.startsWith("💥 Thread cleared") ||
        trimmed.startsWith("-# ✦ Thread carried over after `!nuke`") ||
        /^(?:(?:⚲|📍|📌)\s*)?🧵 Carried over after `!nuke`/u.test(trimmed) ||
        trimmed.startsWith("⏳") ||
        (this.deps.config.progressEmoji && trimmed.startsWith(this.deps.config.progressEmoji)) ||
        (this.deps.config.progressIntroEmoji &&
          trimmed.startsWith(this.deps.config.progressIntroEmoji)) ||
        trimmed.startsWith(NUKE_KEEP_ACK_PREFIX) ||
        NUKE_ACK_LINES.includes(trimmed)
      ) {
        continue;
      }
      if (trimmed.length === 0 && attachments.length === 0) {
        continue;
      }
      filtered.push(msg);
    }

    return filtered;
  }

  private formatTranscriptFromNukeSnapshot(messages: NukeSnapshotMessage[]): string {
    return formatFairNukeTranscript(messages, NUKE_SUMMARY_MAX_TRANSCRIPT_CHARS);
  }

  private async prepareNukeCarryOverPosts(
    messages: NukeSnapshotMessage[],
    keepInstructions: string,
    replyToMessageId: string | null,
  ): Promise<NukeCarryOverPost[]> {
    // Build a compact indexed catalog (1-based) keeping the most recent messages within budget
    const catalogLines: string[] = [];
    let totalChars = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      const idx = i + 1;
      const roleSuffix = msg.isBot ? " (bot)" : "";
      const replyTag = replyToMessageId && msg.id === replyToMessageId ? " [REPLIED_TO]" : "";
      const trimmed = msg.content.trim();
      const parts: string[] = [];
      if (trimmed.length > 0) {
        const clipped = trimmed.length > 500 ? `${trimmed.slice(0, 497)}...` : trimmed;
        parts.push(clipped.replace(/\r?\n+/g, " "));
      }
      if (msg.attachments.length > 0) {
        parts.push(
          `[attachments: ${msg.attachments.map((a) => `${a.filename} (${a.content_type ?? "file"})`).join(", ")}]`,
        );
      }
      const line = `[${idx}]${replyTag} ${msg.authorLabel}${roleSuffix}: ${parts.join(" ")}`;
      if (
        totalChars + line.length + 1 > NUKE_SUMMARY_MAX_TRANSCRIPT_CHARS &&
        catalogLines.length > 0
      ) {
        break;
      }
      catalogLines.push(line);
      totalChars += line.length + 1;
    }
    catalogLines.reverse();

    const fullPrompt = [
      NUKE_CARRY_OVER_SELECTOR_PROMPT,
      "",
      "<keep_instructions>",
      keepInstructions,
      "</keep_instructions>",
      "",
      "<channel_messages>",
      catalogLines.join("\n"),
      "</channel_messages>",
    ].join("\n");

    const invocation = resolveCopilotCliInvocation(
      this.deps.config.cliPath,
      process.platform,
      this.deps.baseEnv,
    );
    const model = this.deps.config.nukeSummaryModel || "auto";
    const cliArgs = [
      ...invocation.prefixArgs,
      "-p",
      fullPrompt,
      "--silent",
      "--no-auto-update",
      "--available-tools=",
      "--no-custom-instructions",
      "--disable-builtin-mcps",
      "--deny-tool",
      "shell",
      "--deny-tool",
      "write",
      "--deny-tool",
      "read",
      "--deny-tool",
      "url",
      "--deny-tool",
      "memory",
      "--model",
      model,
      "--context",
      "default",
    ];
    const childEnv = buildSanitizedChildEnv(this.deps.baseEnv, {
      copilotGithubToken: this.deps.config.copilotGithubToken,
    });

    const selectedItems: Array<{
      index: number;
      keep_text?: boolean;
      keep_attachments?: boolean;
      label?: string;
    }> = [];
    let extractedNotes = "";

    const res = await this.deps.cliRunner({
      command: invocation.command,
      args: cliArgs,
      cwd: this.deps.config.cwd,
      env: childEnv,
      timeoutMs: NUKE_SUMMARY_TIMEOUT_MS,
      preferStdin: true,
    });

    const rawOut = res.stdout.trim();
    const rawErrCombined = `${res.stderr ?? ""}\n${rawOut}`.trim();
    if (
      (!res.timedOut && res.exitCode !== 0 && isModelUnavailableError(rawErrCombined)) ||
      isModelUnavailableReplyText(rawOut)
    ) {
      const cleanReason = redactToken(
        rawErrCombined.split(/\r?\n/)[0] || rawOut,
        this.deps.tokenProvider?.(),
      ).slice(0, 260);
      throw new ModelUnavailableError(model, cleanReason);
    }

    if (!res.timedOut && res.exitCode === 0 && rawOut.length > 0) {
      const stripped = rawOut
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
      const jsonStart = stripped.indexOf("{");
      const jsonEnd = stripped.lastIndexOf("}");
      if (jsonStart !== -1 && jsonEnd > jsonStart) {
        try {
          const parsed = JSON.parse(stripped.slice(jsonStart, jsonEnd + 1)) as {
            items?: Array<{
              index?: unknown;
              keep_text?: unknown;
              keep_attachments?: unknown;
              label?: unknown;
            }>;
            notes?: unknown;
          };
          if (Array.isArray(parsed.items)) {
            for (const item of parsed.items) {
              const idx = typeof item.index === "number" ? Math.floor(item.index) : -1;
              if (idx >= 1 && idx <= messages.length) {
                selectedItems.push({
                  index: idx,
                  keep_text: Boolean(item.keep_text),
                  keep_attachments: Boolean(item.keep_attachments),
                  label: typeof item.label === "string" ? item.label.trim() : undefined,
                });
              }
            }
          }
          if (typeof parsed.notes === "string") {
            extractedNotes = redactToken(parsed.notes.trim(), this.deps.tokenProvider?.());
          }
        } catch (err) {
          this.deps.log(
            `Failed to parse !nuke carry-over JSON: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    // Fallback: if nothing parsed and the user explicitly replied to a message, keep that message
    if (selectedItems.length === 0 && !extractedNotes && replyToMessageId) {
      const replyIdx = messages.findIndex((m) => m.id === replyToMessageId);
      if (replyIdx >= 0) {
        const target = messages[replyIdx];
        selectedItems.push({
          index: replyIdx + 1,
          keep_text: target.content.trim().length > 0,
          keep_attachments: target.attachments.length > 0,
        });
      }
    }

    const posts: NukeCarryOverPost[] = [];
    const seenIndices = new Set<number>();
    let totalFilesDownloaded = 0;

    for (const sel of selectedItems) {
      if (seenIndices.has(sel.index)) {
        continue;
      }
      seenIndices.add(sel.index);
      const msg = messages[sel.index - 1];
      const files: Array<{ filename: string; data: Uint8Array; contentType?: string }> = [];
      if (sel.keep_attachments && msg.attachments.length > 0) {
        for (const att of msg.attachments) {
          if (totalFilesDownloaded >= MAX_NUKE_CARRY_OVER_FILES) {
            break;
          }
          const downloaded = await downloadDiscordAttachmentBytes(
            att,
            this.deps.fetchFn,
            (m) => this.deps.log(m),
          );
          if (downloaded) {
            files.push(downloaded);
            totalFilesDownloaded += 1;
          }
        }
      }

      const textParts: string[] = [];
      if (posts.length === 0) {
        textParts.push(NUKE_CARRY_OVER_HEADER);
      }
      if (sel.label) {
        textParts.push(`*${sel.label}*`);
      }
      if (sel.keep_text && msg.content.trim().length > 0) {
        textParts.push(redactToken(msg.content.trim(), this.deps.tokenProvider?.()));
      }

      const content = textParts.join("\n").trim();
      if (content.length > 0 || files.length > 0) {
        posts.push({
          content,
          files: files.length > 0 ? files : undefined,
        });
      }
    }

    if (extractedNotes.length > 0) {
      const headerPrefix = posts.length === 0 ? `${NUKE_CARRY_OVER_HEADER}\n` : "";
      posts.push({ content: `${headerPrefix}${extractedNotes}` });
    }

    return posts;
  }

  private async buildNukeSummaryMessage(
    transcript: string,
    runtime?: UserRuntime,
  ): Promise<string> {
    if (!transcript.trim()) {
      return `${NUKE_SUMMARY_HEADER}\nWelcome back, Goshujin-sama! All clean and fresh—nothing much happened since the last tidy-up, so I just kept the parlor spotless and the tea warm for you. 🫖✨`;
    }

    try {
      let instructions = DEFAULT_NUKE_SUMMARY_SYSTEM_PROMPT;
      const promptFilePath = this.deps.config.nukeSummaryPromptFilePath;
      if (promptFilePath) {
        if (existsSync(promptFilePath)) {
          const loaded = readFileSync(promptFilePath, "utf8").trim();
          if (loaded.length > 0) {
            instructions = loaded;
          }
        } else {
          this.deps.log(`!nuke summary prompt file not found: ${promptFilePath}`);
        }
      }

      const fullPrompt = [
        instructions,
        "",
        "<channel_transcript>",
        transcript,
        "</channel_transcript>",
      ].join("\n");

      const invocation = resolveCopilotCliInvocation(
        this.deps.config.cliPath,
        process.platform,
        this.deps.baseEnv,
      );
      const model = this.deps.config.nukeSummaryModel || "auto";
      const cliArgs = [
        ...invocation.prefixArgs,
        "-p",
        fullPrompt,
        "--silent",
        "--no-auto-update",
        "--available-tools=",
        "--no-custom-instructions",
        "--disable-builtin-mcps",
        "--deny-tool",
        "shell",
        "--deny-tool",
        "write",
        "--deny-tool",
        "read",
        "--deny-tool",
        "url",
        "--deny-tool",
        "memory",
        "--model",
        model,
        "--context",
        "default",
      ];
      const childEnv = buildSanitizedChildEnv(this.deps.baseEnv, {
        copilotGithubToken: this.deps.config.copilotGithubToken,
      });

      const res = await this.deps.cliRunner({
        command: invocation.command,
        args: cliArgs,
        cwd: this.deps.config.cwd,
        env: childEnv,
        timeoutMs: NUKE_SUMMARY_TIMEOUT_MS,
        preferStdin: true,
      });

      const rawSummary = redactToken(res.stdout.trim(), this.deps.tokenProvider?.());
      const combinedErr = redactToken(
        `${res.stderr ?? ""}\n${res.stdout ?? ""}`.trim(),
        this.deps.tokenProvider?.(),
      );
      if (
        (!res.timedOut && res.exitCode !== 0 && isModelUnavailableError(combinedErr)) ||
        isModelUnavailableReplyText(rawSummary)
      ) {
        const cleanReason = combinedErr.split(/\r?\n/)[0]?.slice(0, 220) || rawSummary;
        if (runtime) {
          runtime.modelOutage = {
            favoredModel: runtime.activeModel ?? model,
            reason: cleanReason,
            detectedAt: new Date().toISOString(),
            lastRefreshAttemptAt: 0,
            restartAttempts: 0,
            availableModels: runtime.acpClient?.getAvailableModels?.() ?? [],
            diagnosticModel: null,
            diagnosticSummary: null,
          };
        }
        return `${NUKE_SUMMARY_HEADER}\n⚠️ Summary model \`${model}\` is currently unavailable from GitHub Copilot (\`${cleanReason}\`). Normal chats & \`!nuke\` are paused until model availability recovers.`;
      }

      if (!res.timedOut && res.exitCode === 0 && rawSummary.length > 0) {
        const prefix = `${NUKE_SUMMARY_HEADER}\n`;
        const maxBody = MAX_MESSAGE_LENGTH - prefix.length;
        const body =
          rawSummary.length > maxBody ? `${rawSummary.slice(0, maxBody - 1)}…` : rawSummary;
        return `${prefix}${body}`;
      }

      this.deps.log(
        `!nuke summary CLI did not succeed (timedOut=${res.timedOut}, exitCode=${res.exitCode ?? "null"})`,
      );
    } catch (err) {
      this.deps.log(
        `Failed to generate !nuke summary: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return `${NUKE_SUMMARY_HEADER}\nApologies, Goshujin-sama—my report ink smudged while tidying up, though the parlor is spotless and ready for you! 🫖`;
  }
}
