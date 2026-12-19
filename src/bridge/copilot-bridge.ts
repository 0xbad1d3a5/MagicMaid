import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type {
  AcpClientLike,
  AcpTurnMetadata,
  AcpTurnSummary,
  AcpWorkerSpec,
} from "../acp/acp-daemon-protocol.js";
import {
  buildSideQuestionCliArgs,
  buildSideQuestionPrompt,
  extractRecentSessionContext,
  resolveSideQuestionDisabledMcpServers,
} from "./bridge-ask.js";
import {
  collectPrecedingUserMessages,
  extractConciseSentences,
  formatBridgePrompt,
  formatProgressMessage,
  splitDiscordMessage,
  stripBotMention,
  TurnProgressTracker,
  type PersistedProgressEntry,
  type ProgressState,
} from "./bridge-format.js";
import {
  buildCopilotCliArgs,
  DEFAULT_THREAD_ACP_IDLE_TIMEOUT_MS,
  DEFAULT_THREAD_BANNER_OPENING_WAIT_MS,
  DEFAULT_TYPING_INTERVAL_MS,
  downloadDiscordImagesForAcp,
  formatFairNukeTranscript,
  spawnCopilotCli,
  stripThreadPinPrefix,
  type ActivePromptTurn,
  type BridgeThreadGateway,
  type BridgeVoiceController,
  type BridgeVoiceGateway,
  type CopilotBridgeDiscordClient,
  type CopilotBridgeOptions,
  type CopilotBridgeStatus,
  type CopilotBridgeUserStatus,
  type CopilotCliRunner,
  type CopilotCliRunRequest,
  type CopilotCliRunResult,
  type ExecutionLane,
  type NukeSnapshotMessage,
  type PromptScheduledContext,
  type PromptVoiceContext,
  type QueueItem,
  type ThreadRuntime,
  type UserRuntime,
} from "./bridge-helpers.js";
import {
  clearCopilotCliCaches,
  isModelUnavailableError,
  isModelUnavailableReplyText,
} from "./bridge-model-health.js";
import { ModelController } from "./bridge-models.js";
import { NukeController } from "./bridge-nuke.js";
import {
  buildSanitizedChildEnv,
  resolveCopilotCliInvocation,
  resolveRolePermissions,
  resolveSandboxMcpScriptPath,
  type RolePermissionProfile,
  type RoleSandboxConfig,
} from "./bridge-roles.js";
import {
  BridgeStore,
  type PersistedThreadSession,
  type PersistedUserModelSettings,
} from "./bridge-store.js";
import {
  formatDiscordTables,
  type RenderedTableFile,
  type TablePngRenderer,
} from "./bridge-tables.js";
import { ThreadController } from "./bridge-threads.js";
import type {
  VoiceTranscribeStateEvent,
  VoiceTranscriptEvent,
} from "../voice/bridge-voice.js";
import type { VisionRelayManager } from "../voice/vision-relay.js";
import type { AcpImageAttachment } from "../acp/copilot-acp.js";
import {
  redactToken,
  type CopilotBridgeConfig,
  type UserRole,
} from "../config.js";
import { CopilotAcpClient } from "../acp/copilot-acp.js";
import {
  isThreadChannelType,
  MAX_MESSAGE_LENGTH,
  type MessageSummary,
} from "../discord/discord.js";
import { DockerSandbox } from "./docker-sandbox.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type {
  GatewayThreadInfo,
  GatewayVoiceStateChangeEvent,
} from "../discord/gateway.js";
import {
  AcpClientDetachedError,
  AcpDaemonClient,
  RemoteAcpClient,
} from "../acp/remote-acp-client.js";
import { VoiceCoordinator } from "../voice/voice-coordinator.js";
import {
  formatSchedulesListForDiscord,
  Scheduler,
  type ScheduleChannelResolution,
  type ScheduledTask,
} from "../scheduler/scheduler.js";

export {
  buildCopilotCliArgs,
  buildSanitizedChildEnv,
  extractConciseSentences,
  formatBridgePrompt,
  formatFairNukeTranscript,
  formatProgressMessage,
  isModelUnavailableError,
  isModelUnavailableReplyText,
  resolveCopilotCliInvocation,
  resolveRolePermissions,
  resolveSandboxMcpScriptPath,
  spawnCopilotCli,
  splitDiscordMessage,
  stripBotMention,
  type BridgeThreadGateway,
  type BridgeVoiceController,
  type BridgeVoiceGateway,
  type CopilotBridgeDiscordClient,
  type CopilotBridgeOptions,
  type CopilotBridgeStatus,
  type CopilotBridgeUserStatus,
  type CopilotCliRunner,
  type CopilotCliRunRequest,
  type CopilotCliRunResult,
  type NukeSnapshotMessage,
  type PersistedProgressEntry,
  type ProgressState,
  type RolePermissionProfile,
  type RoleSandboxConfig,
};

function isScheduleCreateRequest(argsText: string): { requestText: string } | null {
  const match = /^create(?:\s+([\s\S]*))?$/i.exec(argsText.trim());
  if (!match) {
    return null;
  }
  return { requestText: (match[1] ?? "").trim() };
}

export class CopilotBridge {
  private readonly config: CopilotBridgeConfig;
  private readonly client: CopilotBridgeDiscordClient;
  private readonly tokenProvider?: () => string | undefined;
  private readonly cliRunner: CopilotCliRunner;
  private readonly injectedAcpClient?: AcpClientLike;
  private readonly acpClientFactory?: (
    userId: string,
    permissions: RolePermissionProfile,
  ) => AcpClientLike;
  private readonly acpDaemonClient: AcpDaemonClient | null;
  private readonly reattachedTurnIds = new Set<string>();
  private reattachInFlight: Promise<number> | null = null;
  private daemonReattachSynced = false;
  private readonly typingIntervalMs: number;
  private readonly clearNoticeAutoDeleteMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly fetchFn: typeof fetch;
  private readonly tablePngRenderer?: TablePngRenderer;
  private readonly onLog?: (message: string) => void;

  private readonly channelIds: Set<string>;
  private readonly store: BridgeStore;
  private readonly activeProgressEntries = new Map<string, PersistedProgressEntry>();
  private readonly lastSideAnswers = new Map<string, string>();
  private readonly activeSideQuestionAborts = new Set<AbortController>();
  private readonly activeSideQuestionPromises = new Set<Promise<void>>();
  private progressIntroBag: string[] = [];
  private lastProgressIntroText: string | null = null;
  private readonly noticeTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly lastTextChannelByGuild = new Map<string, string>();
  private readonly userRuntimes = new Map<string, UserRuntime>();
  private readonly primaryUserId: string | null;
  private readonly threads: ThreadController;
  private readonly modelController: ModelController;
  private readonly voiceCoordinator: VoiceCoordinator;
  private readonly nukeController: NukeController;
  private scheduler: Scheduler | null = null;

  private acceptingNewEvents = true;
  private disposed = false;
  private bridgeError: string | null = null;
  private idleResolvers: Array<() => void> = [];

  constructor(options: CopilotBridgeOptions) {
    this.config = options.config;
    this.client = options.client;
    this.tokenProvider = options.tokenProvider;
    this.cliRunner = options.cliRunner ?? spawnCopilotCli;
    this.injectedAcpClient = options.acpClient;
    this.acpClientFactory = options.acpClientFactory;
    this.typingIntervalMs = options.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS;
    this.clearNoticeAutoDeleteMs = options.clearNoticeAutoDeleteMs ?? 5_000;
    const threadBannerOpeningWaitMs = Math.max(
      0,
      options.threadBannerOpeningWaitMs ?? DEFAULT_THREAD_BANNER_OPENING_WAIT_MS,
    );
    const threadAcpIdleTimeoutMs = Math.max(
      0,
      options.threadAcpIdleTimeoutMs ?? DEFAULT_THREAD_ACP_IDLE_TIMEOUT_MS,
    );
    this.baseEnv = options.baseEnv ?? process.env;
    this.fetchFn = options.fetchFn ?? fetch;
    this.acpDaemonClient =
      options.config.mode === "acp" && options.config.acpDaemonUrl?.trim()
        ? new AcpDaemonClient(options.config.acpDaemonUrl.trim(), this.fetchFn)
        : null;
    this.tablePngRenderer = options.tablePngRenderer;
    this.onLog = options.onLog;

    this.channelIds = new Set(options.config.channelIds);
    const sessionsFilePath =
      options.config.sessionsFilePath ??
      path.join(path.dirname(options.config.sessionIdFilePath), "copilot-sessions.json");
    const activeProgressFilePath =
      options.config.activeProgressFilePath ??
      path.join(path.dirname(options.config.sessionIdFilePath), "active-progress.json");
    const pendingNukesFilePath =
      options.config.pendingNukesFilePath ??
      path.join(path.dirname(options.config.sessionIdFilePath), "pending-nukes.json");
    this.store = new BridgeStore({
      legacySessionIdFilePath: options.config.sessionIdFilePath,
      explicitLegacySessionId: options.config.sessionId,
      sessionsFilePath,
      settingsFilePath: options.config.settingsFilePath,
      activeProgressFilePath,
      pendingNukesFilePath,
      onLog: (m) => this.log(m),
    });

    const resolvedRoles = this.resolveConfiguredUserRoles();
    const userEntries = Object.entries(resolvedRoles);
    const firstAdmin = userEntries.find(([, role]) => role === "admin")?.[0] ?? null;
    this.primaryUserId = firstAdmin ?? userEntries[0]?.[0] ?? null;

    this.threads = new ThreadController({
      config: this.config,
      client: this.client,
      store: this.store,
      channelIds: this.channelIds,
      userRuntimes: this.userRuntimes,
      threadAcpIdleTimeoutMs,
      initialThreadGateway: options.threadGateway,
      hasActiveScheduleForThread: (tid) => this.scheduler?.hasActiveScheduleForThread(tid) ?? false,
      onThreadDeleted: (tid) => {
        this.scheduler?.handleThreadDeleted(tid);
      },
      isDisposed: () => this.disposed,
      isCarryingOverParent: (parentId) => this.nukeController.isCarryingOverParent(parentId),
      maybeStartThreadBannerInit: (entry) => this.nukeController.maybeStartThreadBannerInit(entry),
      createAcpClientForThread: (rt, threadId) => this.createAcpClientForThread(rt, threadId),
      interruptActiveTurn: (lane) => this.interruptActiveTurn(lane),
      safeSendReply: async (channelId, content, replyToMessageId) => {
        await this.safeSendReply(channelId, content, replyToMessageId);
      },
      log: (m) => this.log(m),
    });

    this.modelController = new ModelController({
      config: this.config,
      tokenProvider: this.tokenProvider,
      clearCopilotCaches: () => {
        if (options.copilotCacheDir !== null) clearCopilotCliCaches(options.copilotCacheDir);
      },
      userRuntimes: this.userRuntimes,
      threadSessions: this.threads.sessions,
      threadRuntimes: this.threads.runtimes,
      isDisposed: () => this.disposed,
      persistAllSessions: () => this.persistAllSessions(),
      persistAllSettings: () => this.persistAllSettings(),
      persistThreadSessions: () => this.threads.persistSessions(),
      enqueueUser: (rt, item) => this.enqueue(rt, item),
      enqueueThread: (rt, tr, item) => this.enqueueThread(rt, tr, item),
      getOrCreateThreadRuntime: (rt, threadId) => this.threads.getOrCreateThreadRuntime(rt, threadId),
      postFinalChunks: (channelId, triggerMessageId, progressMessageId, chunks) =>
        this.postFinalChunks(channelId, triggerMessageId, progressMessageId, chunks),
      editMessage: async (channelId, messageId, content) => {
        try {
          await this.client.editMessage(channelId, messageId, content, { suppressEmbeds: true });
          return true;
        } catch (err) {
          this.log(`Failed to edit message ${messageId}: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      },
      safeSendReply: async (channelId, content, replyToMessageId) => {
        await this.safeSendReply(channelId, content, replyToMessageId);
      },
      log: (m) => this.log(m),
    });

    this.voiceCoordinator = new VoiceCoordinator({
      config: this.config,
      client: this.client,
      tokenProvider: this.tokenProvider,
      baseEnv: this.baseEnv,
      acpDaemonClient: this.acpDaemonClient,
      voiceAcpClientFactory: options.voiceAcpClientFactory,
      channelIds: this.channelIds,
      userRuntimes: this.userRuntimes,
      primaryUserId: this.primaryUserId,
      lastTextChannelByGuild: this.lastTextChannelByGuild,
      initialVoiceManager: options.voiceManager,
      initialVoiceGateway: options.voiceGateway,
      initialVisionRelay: options.visionRelay,
      isDisposed: () => this.disposed,
      isAcceptingNewEvents: () => this.acceptingNewEvents,
      ensureUserWorkingDir: (permissions) => this.ensureUserWorkingDir(permissions),
      enqueueUser: (rt, item) => this.enqueue(rt, item),
      getUserActiveThreads: (userId) =>
        this.threads
          .getThreadSessions()
          .filter((t) => t.owner_user_id === userId && (!t.archived || this.threads.isEffectivelyPinned(t)))
          .sort((a, b) => {
            const aPinned = this.threads.isEffectivelyPinned(a);
            const bPinned = this.threads.isEffectivelyPinned(b);
            if (aPinned !== bPinned) return aPinned ? -1 : 1;
            return b.last_used_at.localeCompare(a.last_used_at);
          }),
      enqueueThreadPrompt: (rt, threadId, item) => {
        const tr = this.threads.getOrCreateThreadRuntime(rt, threadId);
        if (tr.queue.length >= this.config.maxQueueSize) {
          return;
        }
        this.enqueueThread(rt, tr, item);
      },
      interruptTarget: (rt, targetThreadId) => {
        if (targetThreadId) {
          const tr = this.threads.runtimes.get(targetThreadId);
          if (!tr) return { hadActive: false, dropped: 0 };
          const hadActive = this.interruptActiveTurn(tr);
          const dropped = this.dropQueuedPrompts(tr);
          return { hadActive, dropped };
        }
        const hadActive = this.interruptActiveTurn(rt);
        const dropped = this.dropQueuedPrompts(rt);
        return { hadActive, dropped };
      },
      getBusyThreadIds: (rt) => {
        const busy: string[] = [];
        for (const [tid, tr] of this.threads.runtimes) {
          if (tr.userId === rt.userId && (tr.busy || tr.queue.length > 0)) {
            busy.push(tid);
          }
        }
        return busy;
      },
      getEffectiveModelName: (rt, threadEntry) =>
        this.modelController.getEffectiveModelSettings(rt, threadEntry).model,
      getUnavailableModel: (rt, threadEntry) =>
        this.modelController.getUnavailableModel(rt, threadEntry),
      safeSendReply: async (channelId, content, replyToMessageId) => {
        await this.safeSendReply(channelId, content, replyToMessageId);
      },
      log: (m) => this.log(m),
    });

    this.nukeController = new NukeController({
      config: this.config,
      client: this.client,
      store: this.store,
      cliRunner: this.cliRunner,
      tokenProvider: this.tokenProvider,
      baseEnv: this.baseEnv,
      fetchFn: this.fetchFn,
      threadBannerOpeningWaitMs,
      channelIds: this.channelIds,
      userRuntimes: this.userRuntimes,
      threadSessions: this.threads.sessions,
      threadRuntimes: this.threads.runtimes,
      activeProgressEntries: this.activeProgressEntries,
      hasActiveScheduleForThread: (tid) => this.scheduler?.hasActiveScheduleForThread(tid) ?? false,
      onChannelNuked: (oldChannelId, newChannelId) => {
        this.scheduler?.remapChannel(oldChannelId, newChannelId);
      },
      onThreadRemapped: (oldThreadId, newThreadId, newParentChannelId) => {
        this.scheduler?.remapThread(oldThreadId, newThreadId, newParentChannelId);
      },
      isDisposed: () => this.disposed,
      isAcceptingNewEvents: () => this.acceptingNewEvents,
      isChildThreadOf: (channelId, parentChannelId) =>
        this.threads.isChildThreadOf(channelId, parentChannelId),
      interruptActiveTurn: (lane) => this.interruptActiveTurn(lane),
      dropQueuedPrompts: (lane) => this.dropQueuedPrompts(lane),
      disposeThreadRuntime: (threadId, reason) => this.threads.disposeThreadRuntime(threadId, reason),
      persistThreadSessions: () => this.threads.persistSessions(),
      persistActiveProgressEntries: () => this.persistActiveProgressEntries(),
      scheduleNoticeAutoDelete: (channelId, messageId) =>
        this.scheduleNoticeAutoDelete(channelId, messageId),
      resolveIdleWaiters: () => this.resolveIdleWaiters(),
      proceedAfterChannelResolution: (event, rt, botUserId, botRoleIds, threadEntry) =>
        this.proceedAfterChannelResolution(event, rt, botUserId, botRoleIds, threadEntry),
      guardModelHealthBeforeAction: (rt, channelId, triggerMessageId, actionKind, progressId) =>
        this.modelController.guardModelHealthBeforeAction(
          rt,
          channelId,
          triggerMessageId,
          actionKind,
          progressId,
        ),
      reportModelUnavailable: (
        rt,
        channelId,
        triggerMessageId,
        favoredModel,
        reason,
        progressId,
        actionKind,
      ) =>
        this.modelController.reportModelUnavailable(
          { runtime: rt },
          channelId,
          triggerMessageId,
          favoredModel,
          reason,
          progressId,
          actionKind,
        ),
      safeSendReply: async (channelId, content, replyToMessageId) => {
        await this.safeSendReply(channelId, content, replyToMessageId);
      },
      log: (m) => this.log(m),
    });

    if (this.config.enabled) {
      const persistedSettings = this.store.loadSettingsMap();
      const persistedSessions = this.store.loadSessionsMap();
      const legacySessionId = this.store.loadLegacySessionId();
      let sessionsDirty = false;

      this.threads.loadPersistedSessions();

      for (const [userId, role] of userEntries) {
        const permissions = resolveRolePermissions(role, this.config, userId);
        let sessionId = persistedSessions[userId] ?? null;

        if (!sessionId && userId === this.primaryUserId && legacySessionId) {
          sessionId = legacySessionId;
          persistedSessions[userId] = sessionId;
          sessionsDirty = true;
        }

        if (this.config.mode === "cli" && !sessionId) {
          sessionId = randomUUID();
          persistedSessions[userId] = sessionId;
          sessionsDirty = true;
        }

        const userOverride =
          persistedSettings.users[userId] ??
          (userId === this.primaryUserId ? persistedSettings.legacy : undefined);

        const activeModel =
          userOverride && userOverride.model !== undefined
            ? userOverride.model
            : (this.config.model ?? null);
        const activeReasoningEffort =
          userOverride && userOverride.reasoning_effort !== undefined
            ? userOverride.reasoning_effort
            : (this.config.reasoningEffort ?? null);
        const activeContextTier =
          userOverride && userOverride.context_tier !== undefined
            ? userOverride.context_tier
            : (this.config.contextTier ?? null);

        const runtime: UserRuntime = {
          userId,
          role,
          permissions,
          sessionId,
          activeModel,
          activeReasoningEffort,
          activeContextTier,
          hasCustomSettings: Boolean(userOverride),
          acpClient: null,
          voiceAcpClient: null,
          voiceSessionId: null,
          voiceModel: this.config.voiceModel ?? "claude-haiku-5.5",
          voiceReasoningEffort: this.config.voiceReasoningEffort ?? "low",
          voicePromptSeeded: false,
          voiceTurnAbort: null,
          voiceFastBusy: false,
          voiceCoalesceTimer: null,
          voicePendingBatch: null,
          voiceActiveUntilMs: 0,
          queue: [],
          busy: false,
          draining: false,
          processedCount: 0,
          lastRunAt: null,
          lastError: null,
          activeTurn: null,
        };

        if (this.config.mode === "acp") {
          runtime.acpClient = this.createAcpClientForUser(runtime);
        }

        this.userRuntimes.set(userId, runtime);
      }

      if (sessionsDirty) {
        this.persistAllSessions();
      }

      if (this.userRuntimes.size === 0) {
        this.bridgeError =
          "COPILOT_BRIDGE_ENABLED=true but COPILOT_BRIDGE_ALLOWED_USER_IDS / COPILOT_BRIDGE_USER_ROLES is empty; ignoring all messages (fail closed).";
        this.log(this.bridgeError);
      } else {
        const roleSummary = Array.from(this.userRuntimes.values())
          .map((u) => `${u.userId}:${u.role}`)
          .join(", ");
        this.log(
          `Copilot CLI bridge enabled (mode=${this.config.mode}, users=[${roleSummary}], mentions_only=${this.config.mentionsOnly})`,
        );
      }
    }
  }

  /** Live check of main chat's model against its current Copilot model list. */
  private describeUnavailableModel(u: UserRuntime): CopilotBridgeUserStatus["model_outage"] {
    const model = this.modelController.getUnavailableModel(u);
    if (!model) return null;
    return {
      favored_model: model,
      reason: `Model \`${model}\` is missing from the Copilot model list.`,
      available_models: this.modelController.getAvailableModelCatalog(u),
    };
  }

  getStatus(): CopilotBridgeStatus {
    const users: CopilotBridgeUserStatus[] = Array.from(this.userRuntimes.values()).map((u) => {
      let threadBusy = false;
      let threadQueue = 0;
      for (const tr of this.threads.runtimes.values()) {
        if (tr.userId === u.userId) {
          if (tr.busy) threadBusy = true;
          threadQueue += tr.queue.length;
        }
      }
      return {
        user_id: u.userId,
        role: u.role,
        session_id: u.sessionId,
        model: u.activeModel,
        reasoning_effort: u.activeReasoningEffort,
        context_tier: u.activeContextTier,
        acp_connected: u.acpClient ? u.acpClient.connected : false,
        acp_pid: u.acpClient ? u.acpClient.pid : null,
        busy: u.busy || threadBusy,
        queue_length: u.queue.length + threadQueue,
        processed_count: u.processedCount,
        last_run_at: u.lastRunAt,
        last_error: u.lastError,
        model_outage: this.describeUnavailableModel(u),
      };
    });

    const primary = this.primaryUserId ? this.userRuntimes.get(this.primaryUserId) ?? null : null;
    const totalProcessed = users.reduce((acc, u) => acc + u.processed_count, 0);
    const totalQueue = users.reduce((acc, u) => acc + u.queue_length, 0);
    const anyBusy = users.some((u) => u.busy);

    let latestRunAt: string | null = null;
    for (const u of users) {
      if (u.last_run_at && (!latestRunAt || u.last_run_at > latestRunAt)) {
        latestRunAt = u.last_run_at;
      }
    }

    const latestError =
      this.bridgeError ??
      primary?.lastError ??
      users.find((u) => u.last_error)?.last_error ??
      null;

    return {
      enabled: this.config.enabled,
      mode: this.config.mode,
      acp_daemon: {
        enabled: Boolean(this.acpDaemonClient),
        url: this.acpDaemonClient?.baseUrl ?? null,
      },
      acp_connected: primary?.acpClient ? primary.acpClient.connected : false,
      acp_pid: primary?.acpClient ? primary.acpClient.pid : null,
      session_id: primary?.sessionId ?? null,
      model: primary ? primary.activeModel : (this.config.model ?? null),
      reasoning_effort: primary
        ? primary.activeReasoningEffort
        : (this.config.reasoningEffort ?? null),
      context_tier: primary ? primary.activeContextTier : (this.config.contextTier ?? null),
      allow_all: this.config.allowAll,
      available_models: primary ? this.modelController.getAvailableModelCatalog(primary) : [],
      busy: anyBusy,
      queue_length: totalQueue,
      processed_count: totalProcessed,
      last_run_at: latestRunAt,
      last_error: latestError,
      mentions_only: this.config.mentionsOnly,
      allowed_user_count: this.userRuntimes.size,
      users,
    };
  }

  async cleanupStrandedProgressMessages(): Promise<number> {
    if (!this.config.enabled || this.disposed) {
      return 0;
    }

    const persisted = this.readPersistedProgressEntries();
    if (persisted.length === 0) {
      return 0;
    }

    const stranded = persisted.filter((entry) => !this.activeProgressEntries.has(entry.message_id));
    if (stranded.length === 0) {
      return 0;
    }

    let cleaned = 0;
    for (const entry of stranded) {
      let resolved = false;
      if (this.client.deleteMessage) {
        try {
          await this.client.deleteMessage(entry.channel_id, entry.message_id);
          resolved = true;
        } catch (err) {
          this.log(
            `Failed to delete stranded progress message ${entry.message_id}; trying edit fallback: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (!resolved) {
        try {
          await this.client.editMessage(
            entry.channel_id,
            entry.message_id,
            "⚠️ Interrupted by server restart.",
          );
          resolved = true;
        } catch (err) {
          this.log(
            `Failed to edit stranded progress message ${entry.message_id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (resolved) {
        cleaned += 1;
      }
    }

    // Rewrite file keeping only currently active entries from this process
    this.persistActiveProgressEntries();
    if (cleaned > 0) {
      this.log(`Cleaned up ${cleaned} stranded progress message(s) from previous run`);
    }
    return cleaned;
  }

  /**
   * Reconciles any in-flight `!nuke` channel swaps interrupted by a power cut or hard crash
   * so duplicate channels are never left behind.
   */
  async recoverPendingNukes(): Promise<number> {
    return this.nukeController.recoverPendingNukes();
  }

  async warmUp(): Promise<void> {
    if (!this.config.enabled || this.disposed) {
      return;
    }

    await this.recoverPendingNukes().catch((err) => {
      this.log(
        `Pending !nuke recovery error: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    // When backed by the persistent ACP daemon, reattach active/pending turns BEFORE
    // sweeping stranded progress messages so running daemon turns never have their
    // active progress message deleted (avoiding 404 Unknown Message on restart).
    if (this.acpDaemonClient) {
      await this.reattachPendingTurns().catch((err) => {
        this.log(
          `ACP daemon turn reattach error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    if (!this.acpDaemonClient || this.daemonReattachSynced) {
      await this.cleanupStrandedProgressMessages().catch((err) => {
        this.log(
          `Stranded progress cleanup error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    if (this.userRuntimes.size === 0 || this.config.mode !== "acp") {
      return;
    }

    // Pre-warm admin runtimes (or the sole configured user) so primary turns have zero cold start.
    // Non-admin users lazily warm their own isolated ACP process on their first message.
    const targets = Array.from(this.userRuntimes.values()).filter(
      (u) => u.role === "admin" || this.userRuntimes.size === 1,
    );

    // Also pre-warm the primary user's fast voice ACP worker in the background so the first VC turn has no cold spawn
    this.voiceCoordinator.warmUpPrimaryVoiceAgent();

    for (const runtime of targets) {
      if (!runtime.acpClient || this.disposed) {
        continue;
      }
      if (runtime.busy && runtime.acpClient.connected) {
        continue;
      }
      try {
        const sid = await runtime.acpClient.ensureReady(runtime.sessionId);
        if (sid && sid !== runtime.sessionId) {
          runtime.sessionId = sid;
          this.persistAllSessions();
        }
        runtime.lastError = null;
      } catch (err) {
        const safe = redactToken(
          err instanceof Error ? err.message : String(err),
          this.tokenProvider?.(),
        );
        runtime.lastError = `Failed to pre-warm Copilot ACP: ${safe}`;
        this.log(`[user:${runtime.userId}] ${runtime.lastError}`);
      }
    }
  }

  waitForIdle(): Promise<void> {
    if (this.isAllIdle()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  attachThreads(threadGateway: BridgeThreadGateway): void {
    this.threads.attachGateway(threadGateway);
  }

  getThreadSessions(): PersistedThreadSession[] {
    return this.threads.getThreadSessions();
  }

  handleThreadCreate(thread: GatewayThreadInfo): void {
    this.threads.handleThreadCreate(thread);
  }

  handleThreadUpdate(thread: GatewayThreadInfo): void {
    this.threads.handleThreadUpdate(thread);
  }

  async reconcilePinnedThreads(): Promise<void> {
    return this.threads.reconcilePinnedThreads();
  }

  handleThreadDelete(thread: { id: string; guildId: string; parentId: string | null }): void {
    this.threads.handleThreadDelete(thread);
  }

  getThreadRuntimeStatus(threadId: string): {
    connected: boolean;
    pid: number | null;
    busy: boolean;
    queue_length: number;
  } | null {
    return this.threads.getThreadRuntimeStatus(threadId);
  }

  handleEvent(
    event: DiscordEventRecord,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
  ): void {
    if (!this.config.enabled || this.disposed || !this.acceptingNewEvents) {
      return;
    }

    // Fail closed if no allowlisted users are configured
    if (this.userRuntimes.size === 0) {
      return;
    }

    // Never trigger on bot messages
    if (event.author.bot) {
      return;
    }

    if (this.nukeController.capturePendingThreadInitEvent(event, botUserId, botRoleIds)) {
      return;
    }

    const runtime = this.userRuntimes.get(event.author.id);
    if (!runtime) {
      return;
    }

    if (this.config.mentionsOnly && !event.mentions_bot) {
      return;
    }

    // Allow !help / !mute / !unmute / !say inside the active voice channel's built-in text chat
    if (this.voiceCoordinator.isActiveVoiceTextChannel(event.guild_id, event.channel_id)) {
      const vcCleaned = stripBotMention(event.content, botUserId, botRoleIds);
      const vcLower = vcCleaned.toLowerCase();
      if (vcLower === "!help" || vcLower === "!commands") {
        void this.safeSendReply(event.channel_id, this.buildHelpMessage(), event.id);
        return;
      }
      if (
        vcLower === "!mute" ||
        vcLower === "!unmute" ||
        vcLower === "!say" ||
        vcLower.startsWith("!say ") ||
        vcLower === "!camera" ||
        vcLower.startsWith("!camera ") ||
        vcLower === "!vision" ||
        vcLower.startsWith("!vision ")
      ) {
        void this.voiceCoordinator.handleVoiceCommand(event, vcCleaned);
        return;
      }
      if (this.channelIds.size > 0 && !this.channelIds.has(event.channel_id)) {
        return;
      }
    }

    const known = this.threads.getKnownThreadInfoSync(event.channel_id);
    if (!known.isThread) {
      const shouldProbeChannel =
        Boolean(this.client.getChannel) && !this.threads.isKnownNonThreadChannel(event.channel_id);
      if (shouldProbeChannel) {
        void this.resolveChannelAndDispatch(event, runtime, botUserId, botRoleIds);
        return;
      }
      if (this.channelIds.size > 0 && !this.channelIds.has(event.channel_id)) {
        return;
      }
      this.lastTextChannelByGuild.set(event.guild_id, event.channel_id);
      this.proceedAfterChannelResolution(event, runtime, botUserId, botRoleIds, null);
      return;
    }

    // Known thread fast path
    const parentId = known.entry?.parent_channel_id ?? known.gatewayInfo?.parentId ?? null;
    if (!this.threads.isAllowedParentOrChannel(event.channel_id, parentId)) {
      return;
    }
    const ownerId = known.entry?.owner_user_id ?? known.gatewayInfo?.ownerId ?? null;
    if (ownerId && ownerId !== event.author.id) {
      void this.safeSendReply(
        event.channel_id,
        `⛔ Only the thread creator (<@${ownerId}>) can access this thread's Copilot session.`,
        event.id,
      );
      return;
    }
    const threadEntry =
      known.entry ??
      this.threads.ensureThreadSession(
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
    this.proceedAfterChannelResolution(event, runtime, botUserId, botRoleIds, threadEntry);
  }

  private async resolveChannelAndDispatch(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
  ): Promise<void> {
    let threadEntry: PersistedThreadSession | null = null;
    if (this.client.getChannel) {
      try {
        const ch = await this.client.getChannel(event.channel_id);
        if (this.disposed || !this.acceptingNewEvents) return;
        if (isThreadChannelType(ch.type)) {
          const parentId = ch.parent_id ?? null;
          if (!this.threads.isAllowedParentOrChannel(event.channel_id, parentId)) {
            return;
          }
          const ownerId = ch.owner_id ?? null;
          if (ownerId && ownerId !== event.author.id) {
            await this.safeSendReply(
              event.channel_id,
              `⛔ Only the thread creator (<@${ownerId}>) can access this thread's Copilot session.`,
              event.id,
            );
            return;
          }
          threadEntry = this.threads.ensureThreadSession(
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
          this.threads.markNonThreadChannel(event.channel_id);
          if (this.channelIds.size > 0 && !this.channelIds.has(event.channel_id)) {
            return;
          }
          this.lastTextChannelByGuild.set(event.guild_id, event.channel_id);
        }
      } catch (err) {
        this.log(
          `Channel lookup for ${event.channel_id} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        if (this.channelIds.size > 0 && !this.channelIds.has(event.channel_id)) {
          return;
        }
      }
    }
    if (this.disposed || !this.acceptingNewEvents) return;
    this.proceedAfterChannelResolution(event, runtime, botUserId, botRoleIds, threadEntry);
  }

  private proceedAfterChannelResolution(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    botUserId: string | null | undefined,
    botRoleIds: readonly string[] | undefined,
    threadEntry: PersistedThreadSession | null,
  ): void {
    const initialCleanedText = stripBotMention(event.content, botUserId, botRoleIds);
    const initialLowerCmd = initialCleanedText.toLowerCase();
    const isScheduleCmd =
      initialLowerCmd === "!schedule" ||
      initialLowerCmd.startsWith("!schedule ") ||
      initialLowerCmd === "!schedules" ||
      initialLowerCmd.startsWith("!schedules ");
    const isDirectScheduleCmd =
      isScheduleCmd &&
      isScheduleCreateRequest(initialCleanedText.replace(/^!schedules?\b/i, "").trim()) === null;
    const isExplicitControlCmd =
      initialLowerCmd === "!help" ||
      initialLowerCmd === "!commands" ||
      initialLowerCmd === "!model" ||
      initialLowerCmd.startsWith("!model ") ||
      initialLowerCmd === "!models" ||
      initialLowerCmd.startsWith("!models ") ||
      initialLowerCmd === "!reset" ||
      initialLowerCmd.startsWith("!reset ") ||
      initialLowerCmd === "!stop" ||
      initialLowerCmd === "!cancel" ||
      initialLowerCmd === "!mute" ||
      initialLowerCmd === "!unmute" ||
      initialLowerCmd === "!say" ||
      initialLowerCmd.startsWith("!say ") ||
      initialLowerCmd === "!camera" ||
      initialLowerCmd.startsWith("!camera ") ||
      initialLowerCmd === "!vision" ||
      initialLowerCmd.startsWith("!vision ") ||
      initialLowerCmd === "!nuke" ||
      initialLowerCmd.startsWith("!nuke ") ||
      isDirectScheduleCmd ||
      initialLowerCmd === "!sandbox reset" ||
      initialLowerCmd === "!reset sandbox";

    // If replying to a message and Gateway didn't embed referenced_message, fetch it before dispatching
    if (
      event.reply_to_message_id &&
      !event.referenced_message &&
      !isExplicitControlCmd &&
      this.client.getMessages
    ) {
      void this.resolveReferencedMessageAndDispatch(
        event,
        runtime,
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
      event.attachments.length === 0 &&
      this.client.getMessages
    ) {
      void this.collectPrecedingMessagesAndDispatch(event, runtime, botUserId, botRoleIds, threadEntry);
      return;
    }

    this.dispatchResolvedEvent(event, runtime, botUserId, botRoleIds, threadEntry);
  }

  private async collectPrecedingMessagesAndDispatch(
    event: DiscordEventRecord,
    runtime: UserRuntime,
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
      while (!this.disposed) {
        const page = await this.client.getMessages!(event.channel_id, { before, limit: 100 });
        history.push(...page.messages);
        collected = collectPrecedingUserMessages(history, anchor, botUserId, botRoleIds);
        if (collected.complete || page.messages.length < 100) break;
        before = page.messages[page.messages.length - 1].id;
      }
      const picked = collected.messages;
      if (picked.length > 0) {
        enrichedEvent = {
          ...event,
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
        this.log(`[user:${runtime.userId}] Bare mention picked up ${picked.length} preceding message(s)`);
      }
    } catch (err) {
      this.log(
        `Failed to fetch messages before bare mention ${event.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (this.disposed || !this.acceptingNewEvents) {
      return;
    }
    this.dispatchResolvedEvent(enrichedEvent, runtime, botUserId, botRoleIds, threadEntry);
  }

  private async resolveReferencedMessageAndDispatch(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
    threadEntry: PersistedThreadSession | null = null,
  ): Promise<void> {
    let enrichedEvent = event;
    const replyId = event.reply_to_message_id;
    if (replyId && this.client.getMessages) {
      try {
        const page = await this.client.getMessages(event.channel_id, {
          around: replyId,
          limit: 3,
        });
        const match = page.messages.find((m) => m.id === replyId);
        if (match) {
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
              attachments: (match.attachments ?? []).map((att) => ({
                id: att.id,
                filename: att.filename,
                url: att.url,
                content_type: att.content_type ?? null,
                size: att.size,
              })),
            },
          };
        }
      } catch (err) {
        this.log(
          `Failed to fetch referenced message ${replyId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (this.disposed || !this.acceptingNewEvents) {
      return;
    }
    this.dispatchResolvedEvent(enrichedEvent, runtime, botUserId, botRoleIds, threadEntry);
  }

  private dispatchResolvedEvent(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
    threadEntry: PersistedThreadSession | null = null,
  ): void {
    let effectiveEvent = event;
    let cleanedText = stripBotMention(event.content, botUserId, botRoleIds);

    // A reply with no text/attachments other than mentioning the bot is treated as if the message
    // directly contained the quoted message's text and attachments.
    if (!cleanedText && event.attachments.length === 0 && event.referenced_message) {
      const quoted = event.referenced_message;
      const quotedText = stripBotMention(quoted.content, botUserId, botRoleIds);
      if (quotedText || quoted.attachments.length > 0) {
        cleanedText = quotedText;
        effectiveEvent = {
          ...event,
          content: quoted.content,
          attachments: quoted.attachments.map((att) => ({ ...att })),
          referenced_message: null,
        };
      }
    }

    const lowerCmd = cleanedText.toLowerCase();

    if (lowerCmd === "!help" || lowerCmd === "!commands") {
      void this.safeSendReply(effectiveEvent.channel_id, this.buildHelpMessage(), effectiveEvent.id);
      return;
    }

    if (
      lowerCmd === "!model" ||
      lowerCmd.startsWith("!model ") ||
      lowerCmd === "!models" ||
      lowerCmd.startsWith("!models ")
    ) {
      this.modelController.handleModelCommand(effectiveEvent, runtime, cleanedText, threadEntry);
      return;
    }

    if (lowerCmd === "!sandbox reset" || lowerCmd === "!reset sandbox") {
      this.enqueue(runtime, { kind: "reset_sandbox", event: effectiveEvent });
      return;
    }

    if (lowerCmd === "!reset" || lowerCmd.startsWith("!reset ")) {
      if (threadEntry) {
        const tr = this.threads.getOrCreateThreadRuntime(runtime, threadEntry.thread_id);
        this.interruptActiveTurn(tr);
        this.dropQueuedPrompts(tr);
        this.enqueueThread(runtime, tr, {
          kind: "reset",
          event: effectiveEvent,
          threadId: threadEntry.thread_id,
        });
      } else {
        this.interruptActiveTurn(runtime);
        this.dropQueuedPrompts(runtime);
        this.enqueue(runtime, {
          kind: "reset",
          event: effectiveEvent,
        });
      }
      return;
    }

    if (lowerCmd === "!stop" || lowerCmd === "!cancel") {
      if (threadEntry) {
        const tr = this.threads.runtimes.get(threadEntry.thread_id);
        const hadActive = tr ? this.interruptActiveTurn(tr) : false;
        const dropped = tr ? this.dropQueuedPrompts(tr) : 0;
        const replyText =
          hadActive || dropped > 0 ? "⏹ Stopped." : "Nothing is currently running in this thread.";
        void this.safeSendReply(effectiveEvent.channel_id, replyText, effectiveEvent.id);
      } else {
        this.voiceCoordinator.stopSpeaking(effectiveEvent.guild_id);
        const hadActive = this.interruptActiveTurn(runtime);
        const dropped = this.dropQueuedPrompts(runtime);
        const replyText =
          hadActive || dropped > 0 ? "⏹ Stopped." : "Nothing is currently running.";
        void this.safeSendReply(effectiveEvent.channel_id, replyText, effectiveEvent.id);
      }
      return;
    }

    if (
      lowerCmd === "!mute" ||
      lowerCmd === "!unmute" ||
      lowerCmd === "!say" ||
      lowerCmd.startsWith("!say ") ||
      lowerCmd === "!camera" ||
      lowerCmd.startsWith("!camera ") ||
      lowerCmd === "!vision" ||
      lowerCmd.startsWith("!vision ")
    ) {
      void this.voiceCoordinator.handleVoiceCommand(effectiveEvent, cleanedText);
      return;
    }

    if (lowerCmd === "!pin" || lowerCmd === "!unpin") {
      void this.threads.handlePinThreadCommand(effectiveEvent, threadEntry, lowerCmd === "!pin");
      return;
    }

    if (
      lowerCmd === "!ask" ||
      lowerCmd.startsWith("!ask ") ||
      lowerCmd === "!btw" ||
      lowerCmd.startsWith("!btw ")
    ) {
      const question = cleanedText.replace(/^!(?:ask|btw)\b/i, "").trim();
      const task = this.handleSideQuestionCommand(effectiveEvent, runtime, threadEntry, question);
      this.activeSideQuestionPromises.add(task);
      void task.finally(() => {
        this.activeSideQuestionPromises.delete(task);
        this.resolveIdleWaiters();
      });
      return;
    }

    let promptText = cleanedText;
    let forceQueue = false;

    if (
      lowerCmd === "!schedule" ||
      lowerCmd.startsWith("!schedule ") ||
      lowerCmd === "!schedules" ||
      lowerCmd.startsWith("!schedules ")
    ) {
      const rest = cleanedText.replace(/^!schedules?\b/i, "").trim();
      const createReq = isScheduleCreateRequest(rest);
      if (!createReq) {
        void this.handleScheduleCommand(effectiveEvent, runtime, rest);
        return;
      }
      if (!this.scheduler) {
        void this.safeSendReply(
          effectiveEvent.channel_id,
          "⚠️ Scheduler is not enabled on this MagicMaid instance.",
          effectiveEvent.id,
        );
        return;
      }
      if (!createReq.requestText) {
        void this.safeSendReply(
          effectiveEvent.channel_id,
          "Usage: `!schedule create <request>` (e.g. `!schedule create ping me in 1 minute`).",
          effectiveEvent.id,
        );
        return;
      }
      promptText =
        `[Explicit !schedule create request — create the requested scheduled task for channel ${effectiveEvent.channel_id}` +
        `${effectiveEvent.guild_id ? ` (guild ${effectiveEvent.guild_id})` : ""} using the schedule_create tool` +
        ` (use action_kind="message" for simple reminders/pings, or action_kind="prompt" for tasks requiring Copilot to check/run something),` +
        ` then confirm concisely with the schedule ID and next run time.]\n${createReq.requestText}`;
    } else if (lowerCmd === "!nuke" || lowerCmd.startsWith("!nuke ")) {
      const keepInstructions = cleanedText.slice("!nuke".length).trim();
      void this.nukeController.handleNukeCommand(
        effectiveEvent,
        runtime,
        botUserId,
        keepInstructions || undefined,
        threadEntry,
      );
      return;
    } else if (lowerCmd === "!queue" || lowerCmd.startsWith("!queue ")) {
      forceQueue = true;
      promptText = cleanedText.slice("!queue".length).trim();
      if (!promptText && effectiveEvent.attachments.length === 0) {
        void this.safeSendReply(
          effectiveEvent.channel_id,
          "Usage: `!queue <message>` to queue a turn behind the current one without interrupting.",
          effectiveEvent.id,
        );
        return;
      }
    }

    if (!promptText && effectiveEvent.attachments.length === 0) {
      void this.safeSendReply(
        effectiveEvent.channel_id,
        "Mention me with a message (or create a Discord thread for a separate session), or run `!help` for the full command list.",
        effectiveEvent.id,
      );
      return;
    }

    const interruptByDefault = this.config.interruptOnNewMessage !== false;

    if (threadEntry) {
      const tr = this.threads.getOrCreateThreadRuntime(runtime, threadEntry.thread_id);
      if (!forceQueue && interruptByDefault) {
        const hadActive = this.interruptActiveTurn(tr);
        const dropped = this.dropQueuedPrompts(tr);
        if (hadActive || dropped > 0) {
          this.log(
            `[user:${runtime.userId}/thread:${threadEntry.thread_id}] Interrupted in-flight thread turn (dropped=${dropped}) with new message ${effectiveEvent.id}`,
          );
        }
      }

      if (tr.queue.length >= this.config.maxQueueSize) {
        void this.safeSendReply(
          effectiveEvent.channel_id,
          `Thread queue is full (${this.config.maxQueueSize} pending). Please wait for current tasks in this thread to finish.`,
          effectiveEvent.id,
        );
        return;
      }

      this.enqueueThread(runtime, tr, {
        kind: "prompt",
        event: effectiveEvent,
        cleanedText: promptText,
        threadId: threadEntry.thread_id,
      });
      return;
    }

    if (!forceQueue && interruptByDefault) {
      const hadActive = this.interruptActiveTurn(runtime);
      const dropped = this.dropQueuedPrompts(runtime);
      if (hadActive || dropped > 0) {
        this.log(
          `[user:${runtime.userId}] Interrupted in-flight turn (dropped=${dropped}) with new message ${effectiveEvent.id}`,
        );
      }
    }

    if (runtime.queue.length >= this.config.maxQueueSize) {
      void this.safeSendReply(
        effectiveEvent.channel_id,
        `Bridge queue is full (${this.config.maxQueueSize} pending). Please wait for current tasks to finish.`,
        effectiveEvent.id,
      );
      return;
    }

    this.enqueue(runtime, {
      kind: "prompt",
      event: effectiveEvent,
      cleanedText: promptText,
    });
  }

  attachVoice(voiceManager: BridgeVoiceController, voiceGateway: BridgeVoiceGateway): void {
    this.voiceCoordinator.attachVoice(voiceManager, voiceGateway);
  }

  attachVision(visionRelay: VisionRelayManager): void {
    this.voiceCoordinator.attachVision(visionRelay);
  }

  attachScheduler(scheduler: Scheduler): void {
    this.scheduler = scheduler;
  }

  getUserRole(userId: string): UserRole | null {
    return this.userRuntimes.get(userId)?.role ?? null;
  }

  getPrimaryAdminUserId(): string | null {
    return this.primaryUserId;
  }

  isChannelAllowed(channelId: string, parentChannelId?: string | null): boolean {
    return this.threads.isAllowedParentOrChannel(channelId, parentChannelId);
  }

  async resolveScheduleChannelInfo(channelId: string): Promise<ScheduleChannelResolution | null> {
    const known = this.threads.getKnownThreadInfoSync(channelId);
    if (known.isThread) {
      const parentId = known.entry?.parent_channel_id ?? known.gatewayInfo?.parentId ?? null;
      const guildId = known.entry?.guild_id ?? known.gatewayInfo?.guildId ?? null;
      const ownerId = known.entry?.owner_user_id ?? known.gatewayInfo?.ownerId ?? null;
      if (!known.entry && guildId && parentId && ownerId && this.userRuntimes.has(ownerId)) {
        this.threads.ensureThreadSession(channelId, guildId, parentId, ownerId, {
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

    if (this.client.getChannel) {
      try {
        const ch = await this.client.getChannel(channelId);
        const isThread = isThreadChannelType(ch.type);
        if (isThread) {
          const parentId = ch.parent_id ?? null;
          const guildId = ch.guild_id ?? null;
          const ownerId = ch.owner_id ?? null;
          if (guildId && parentId && ownerId && this.userRuntimes.has(ownerId)) {
            this.threads.ensureThreadSession(channelId, guildId, parentId, ownerId, {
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
        this.log(
          `Schedule channel resolution for ${channelId} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return null;
  }

  async syncThreadPinState(threadId: string): Promise<void> {
    await this.threads.syncThreadPinState(threadId);
  }

  async executeScheduledMessage(task: ScheduledTask): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (task.thread_id && this.client.updateThread) {
      const entry = this.threads.sessions.get(task.thread_id);
      if (entry?.archived) {
        await this.client.updateThread(task.thread_id, { archived: false }).catch(() => {});
        entry.archived = false;
        this.threads.persistSessions();
      }
    }
    const sent = await this.client.sendMessage(task.channel_id, task.payload);
    if (task.dm_owner !== false) {
      await this.sendScheduledDmNotification({
        ownerUserId: task.owner_user_id,
        taskName: task.name,
        guildId: task.guild_id,
        channelId: task.channel_id,
        messageId: sent.id,
        excerpt: task.payload,
      });
    }
  }

  async executeScheduledPrompt(task: ScheduledTask): Promise<{ queuedMessageId: string }> {
    if (this.disposed) throw new Error("CopilotBridge is stopped.");
    try {
      return await this.queueScheduledPrompt(task);
    } catch (err) {
      const reason = redactToken(err instanceof Error ? err.message : String(err), this.tokenProvider?.()).slice(0, 300);
      await this.reportScheduledFailure({
        taskId: task.id,
        taskName: task.name,
        ownerUserId: task.owner_user_id,
        guildId: task.guild_id,
        dmOwner: task.dm_owner !== false,
      }, task.channel_id, undefined, null, reason);
      throw new Error(reason);
    }
  }

  private async queueScheduledPrompt(task: ScheduledTask): Promise<{ queuedMessageId: string }> {
    const runtime = this.userRuntimes.get(task.owner_user_id);
    if (!runtime) {
      throw new Error(`Owner ${task.owner_user_id} is not configured in CopilotBridge.`);
    }

    let targetChannelId = task.channel_id;
    let targetThreadId: string | null = task.thread_id;

    if (task.session_mode === "fresh_thread" && this.client.createThread) {
      const parentForThread = task.parent_channel_id ?? task.channel_id;
      const threadName = `⏰ ${task.name}`.slice(0, 100);
      const created = await this.client.createThread(parentForThread, {
        name: threadName,
        type: 11,
        autoArchiveDuration: 1440,
      });
      targetChannelId = created.id;
      targetThreadId = created.id;
      this.threads.ensureThreadSession(
        created.id,
        task.guild_id ?? "",
        parentForThread,
        task.owner_user_id,
        {
          name: created.name || threadName,
          type: 11,
          autoArchiveDuration: 1440,
          archived: false,
        },
      );
      if (this.client.addThreadMember) {
        await this.client.addThreadMember(created.id, task.owner_user_id).catch(() => {});
      }
    } else if (targetThreadId) {
      const entry = this.threads.sessions.get(targetThreadId);
      if (entry?.archived && this.client.updateThread) {
        await this.client.updateThread(targetThreadId, { archived: false }).catch(() => {});
        entry.archived = false;
        this.threads.persistSessions();
      } else if (!entry) {
        this.threads.ensureThreadSession(
          targetThreadId,
          task.guild_id ?? "",
          task.parent_channel_id ?? targetThreadId,
          task.owner_user_id,
          { name: task.name, type: 11, archived: false },
        );
      }
    }

    // Post a real silent Discord anchor message so TurnProgressTracker, replies, and daemon reattach use a valid snowflake
    const anchor = await this.client.sendMessage(
      targetChannelId,
      `⏰ *Scheduled task* **${task.name}** (\`${task.id}\`) triggered for <@${task.owner_user_id}>`,
      { silent: true },
    );

    const syntheticEvent: DiscordEventRecord = {
      id: anchor.id,
      guild_id: task.guild_id ?? "",
      channel_id: targetChannelId,
      author: {
        id: task.owner_user_id,
        username: `user_${task.owner_user_id}`,
        global_name: null,
        bot: false,
      },
      content: task.payload,
      timestamp: new Date().toISOString(),
      reply_to_message_id: null,
      mentions_bot: true,
      attachments: [],
      embed_count: 0,
    };

    const scheduledPromptText = `[Scheduled task "${task.name}" (${task.id})]\n${task.payload}`;
    const scheduledContext: PromptScheduledContext = {
      taskId: task.id,
      taskName: task.name,
      ownerUserId: task.owner_user_id,
      guildId: task.guild_id,
      dmOwner: task.dm_owner !== false,
    };

    if (targetThreadId) {
      const tr = this.threads.getOrCreateThreadRuntime(runtime, targetThreadId);
      if (tr.queue.length >= this.config.maxQueueSize) {
        throw new Error(`Thread queue is full (${this.config.maxQueueSize} pending).`);
      }
      // Queue without interrupting any active user turn
      this.enqueueThread(runtime, tr, {
        kind: "prompt",
        event: syntheticEvent,
        cleanedText: scheduledPromptText,
        threadId: targetThreadId,
        scheduledContext,
      });
      return { queuedMessageId: anchor.id };
    }

    if (runtime.queue.length >= this.config.maxQueueSize) {
      throw new Error(`User queue is full (${this.config.maxQueueSize} pending).`);
    }
    // Queue without interrupting any active user turn
    this.enqueue(runtime, {
      kind: "prompt",
      event: syntheticEvent,
      cleanedText: scheduledPromptText,
      scheduledContext,
    });
    return { queuedMessageId: anchor.id };
  }

  async handoffToThread(params: {
    ownerUserId: string;
    threadId: string;
    prompt: string;
    sourceLabel?: string;
    summary?: string;
  }): Promise<{ thread_id: string; anchor_message_id: string; queued: true }> {
    if (this.disposed) {
      throw new Error("CopilotBridge is disposed.");
    }
    const runtime = this.userRuntimes.get(params.ownerUserId);
    if (!runtime) {
      throw new Error(`Owner ${params.ownerUserId} is not configured in CopilotBridge.`);
    }
    const entry = this.threads.sessions.get(params.threadId);
    if (!entry) {
      throw new Error(`Unknown thread session: ${params.threadId}`);
    }
    if (entry.owner_user_id !== params.ownerUserId && runtime.role !== "admin") {
      throw new Error(`User ${params.ownerUserId} cannot hand off to thread ${params.threadId}.`);
    }
    if (entry.archived && this.client.updateThread) {
      await this.client.updateThread(params.threadId, { archived: false }).catch(() => {});
      entry.archived = false;
      this.threads.persistSessions();
    }

    const tr = this.threads.getOrCreateThreadRuntime(runtime, params.threadId);
    if (tr.queue.length >= this.config.maxQueueSize) {
      throw new Error(`Thread queue is full (${this.config.maxQueueSize} pending).`);
    }

    const sourceLabel = (params.sourceLabel ?? "main").trim() || "main";
    const previewSource = (params.summary ?? params.prompt).trim().replace(/\s+/g, " ");
    const preview =
      previewSource.length > 300 ? `${previewSource.slice(0, 299)}…` : previewSource;
    const anchor = await this.client.sendMessage(
      params.threadId,
      `↗️ *Handed off from ${sourceLabel}* for <@${params.ownerUserId}>\n> ${preview}`,
      { silent: true },
    );

    const syntheticEvent: DiscordEventRecord = {
      id: anchor.id,
      guild_id: entry.guild_id ?? "",
      channel_id: params.threadId,
      author: {
        id: params.ownerUserId,
        username: `user_${params.ownerUserId}`,
        global_name: null,
        bot: false,
      },
      content: params.prompt,
      timestamp: new Date().toISOString(),
      reply_to_message_id: null,
      mentions_bot: true,
      attachments: [],
      embed_count: 0,
    };

    const handoffPromptText = `[Handed off from ${sourceLabel} by user ${params.ownerUserId}]\n${params.prompt}`;
    this.enqueueThread(runtime, tr, {
      kind: "prompt",
      event: syntheticEvent,
      cleanedText: handoffPromptText,
      threadId: params.threadId,
    });

    return {
      thread_id: params.threadId,
      anchor_message_id: anchor.id,
      queued: true,
    };
  }

  private async handleSideQuestionCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    threadEntry: PersistedThreadSession | null,
    question: string,
  ): Promise<void> {
    const cacheKey = `${runtime.userId}:${event.channel_id}`;
    if (!question) {
      const previous = this.lastSideAnswers.get(cacheKey);
      if (previous) {
        const chunks = splitDiscordMessage(
          `-# 💬 Last side question (\`!ask\`)\n\n${previous}`,
          MAX_MESSAGE_LENGTH,
        );
        await this.postFinalChunks(event.channel_id, event.id, null, chunks);
        return;
      }
      await this.safeSendReply(
        event.channel_id,
        "Usage: `!ask <question>` *(alias: `!btw`)* — Ask a quick tool-free side question using this chat's context without interrupting or modifying the session.",
        event.id,
      );
      return;
    }

    const effective = this.modelController.getEffectiveModelSettings(
      runtime,
      threadEntry ?? undefined,
    );
    const modelLabel = effective.model ?? "default";
    const emoji = this.config.progressEmoji?.trim() || "⏳";
    let progressMessageId: string | null = null;
    try {
      const sent = await this.client.sendMessage(
        event.channel_id,
        `${emoji} **Side question…** (\`!ask\` · \`${modelLabel}\`)`,
        { replyToMessageId: event.id, silent: true },
      );
      progressMessageId = sent.id;
    } catch {
      // Non-fatal if progress indicator fails to post
    }

    const sessionId = threadEntry ? threadEntry.session_id : runtime.sessionId;
    const sessionContext = extractRecentSessionContext(sessionId);
    const quotedContext = event.referenced_message
      ? `[Replying to ${
          event.referenced_message.author.global_name ?? event.referenced_message.author.username
        }: ${event.referenced_message.content.slice(0, 1_500)}]`
      : null;

    const prompt = buildSideQuestionPrompt(question, sessionContext, quotedContext);
    const invocation = resolveCopilotCliInvocation(
      this.config.cliPath,
      process.platform,
      this.baseEnv,
    );
    const cwd = this.ensureUserWorkingDir(runtime.permissions);
    const disableMcpServers = resolveSideQuestionDisabledMcpServers(this.config);
    const cliArgs = [
      ...invocation.prefixArgs,
      ...buildSideQuestionCliArgs({
        prompt,
        model: effective.model,
        reasoningEffort: effective.reasoningEffort,
        disableMcpServers,
        denyTools: this.config.userDenyTools,
      }),
    ];
    const childEnv = buildSanitizedChildEnv(this.baseEnv, {
      copilotGithubToken: this.config.copilotGithubToken,
    });

    const abortController = new AbortController();
    this.activeSideQuestionAborts.add(abortController);
    try {
      const result = await this.cliRunner({
        command: invocation.command,
        args: cliArgs,
        cwd,
        env: childEnv,
        timeoutMs: Math.min(Math.max(15_000, this.config.timeoutMs), 120_000),
        signal: abortController.signal,
        preferStdin: true,
      });

      if (this.disposed || abortController.signal.aborted) {
        if (progressMessageId && this.client.deleteMessage) {
          await this.client.deleteMessage(event.channel_id, progressMessageId).catch(() => {});
        }
        return;
      }

      if (result.timedOut) {
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [
          "⚠️ Side question timed out.",
        ]);
        return;
      }

      if (result.exitCode !== 0 && !result.stdout.trim()) {
        const errSnippet = redactToken(result.stderr.trim(), this.tokenProvider?.()).slice(0, 400);
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [
          `⚠️ Side question failed (exit ${result.exitCode})${errSnippet ? `: ${errSnippet}` : "."}`,
        ]);
        return;
      }

      const answer = redactToken(result.stdout.trim(), this.tokenProvider?.());
      if (!answer) {
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [
          "*(No text output for side question.)*",
        ]);
        return;
      }

      this.lastSideAnswers.set(cacheKey, answer);
      const formatted = `-# 💬 Side question (\`!ask\` · not added to session)\n\n${answer}`;
      const chunks = splitDiscordMessage(formatted, MAX_MESSAGE_LENGTH);
      await this.postFinalChunks(event.channel_id, event.id, progressMessageId, chunks);
    } catch (err) {
      const msg = redactToken(
        err instanceof Error ? err.message : String(err),
        this.tokenProvider?.(),
      ).slice(0, 300);
      await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [
        `⚠️ Side question failed: ${msg}`,
      ]);
    } finally {
      this.activeSideQuestionAborts.delete(abortController);
    }
  }

  private async handleScheduleCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    argsText: string,
  ): Promise<void> {
    if (!this.scheduler) {
      await this.safeSendReply(
        event.channel_id,
        "⚠️ Scheduler is not enabled on this MagicMaid instance.",
        event.id,
      );
      return;
    }

    const actor = { userId: runtime.userId, role: runtime.role };
    const tokens = argsText.trim().split(/\s+/).filter(Boolean);
    const sub = (tokens[0] ?? "list").toLowerCase();

    try {
      if (sub === "help") {
        await this.safeSendReply(
          event.channel_id,
          [
            "**⏰ Schedule Commands**",
            "• `!schedule` *(or `!schedule list`)* — List your active schedules (`!schedule list here` for this channel/thread, `!schedule list all` for admins)",
            "• `!schedule create <request>` — Create a schedule in natural language (e.g. `!schedule create ping me in 1 minute`, `!schedule create every weekday at 8am check server status`)",
            "• `!schedule delete <id>` *(aliases: `cancel`, `rm`)* — Delete a schedule (auto-unpins thread when last schedule is removed)",
            "• `!schedule run <id>` — Trigger a schedule immediately",
          ].join("\n"),
          event.id,
        );
        return;
      }

      if (sub === "list") {
        const scope = (tokens[1] ?? "").toLowerCase();
        const showAll = scope === "all" && runtime.role === "admin";
        const hereOnly = scope === "here";
        const tasks = this.scheduler.listTasks(actor, {
          owner_user_id: showAll ? undefined : runtime.userId,
          channel_id: hereOnly ? event.channel_id : undefined,
        });
        const heading = showAll
          ? "**⏰ All Active Schedules**"
          : hereOnly
            ? `**⏰ Active Schedules in <#${event.channel_id}>**`
            : "**⏰ Your Active Schedules**";
        const formatted = formatSchedulesListForDiscord(tasks, {
          heading,
          includeOwner: showAll,
        });
        for (const chunk of splitDiscordMessage(formatted, MAX_MESSAGE_LENGTH)) {
          await this.safeSendReply(event.channel_id, chunk, event.id);
        }
        return;
      }

      if (sub === "delete" || sub === "cancel" || sub === "remove" || sub === "rm") {
        const id = tokens[1];
        if (!id) {
          await this.safeSendReply(
            event.channel_id,
            "Usage: `!schedule delete <schedule_id>` (run `!schedule list` to see IDs).",
            event.id,
          );
          return;
        }
        const removed = this.scheduler.deleteTask(id, actor);
        await this.safeSendReply(
          event.channel_id,
          `🗑️ Deleted schedule **${removed.name}** (\`${removed.id}\`).`,
          event.id,
        );
        return;
      }

      if (sub === "run") {
        const id = tokens[1];
        if (!id) {
          await this.safeSendReply(
            event.channel_id,
            "Usage: `!schedule run <schedule_id>` (run `!schedule list` to see IDs).",
            event.id,
          );
          return;
        }
        const task = await this.scheduler.runTaskNow(id, actor);
        await this.safeSendReply(
          event.channel_id,
          `▶️ Triggered schedule **${task.name}** (\`${task.id}\`).`,
          event.id,
        );
        return;
      }

      await this.safeSendReply(
        event.channel_id,
        `Unknown \`!schedule\` subcommand \`${sub}\`. Use \`!schedule list\`, \`!schedule create <request>\`, \`!schedule delete <id>\`, or \`!schedule run <id>\`.`,
        event.id,
      );
    } catch (err) {
      await this.safeSendReply(
        event.channel_id,
        `⚠️ ${err instanceof Error ? err.message : String(err)}`,
        event.id,
      );
    }
  }

  handleGuildVoiceStatesLoaded(
    guildId: string,
    voiceStates: ReadonlyArray<{ userId: string; channelId: string }>,
  ): void {
    this.voiceCoordinator.handleGuildVoiceStatesLoaded(guildId, voiceStates);
  }

  handleVoiceStateChange(change: GatewayVoiceStateChangeEvent): void {
    this.voiceCoordinator.handleVoiceStateChange(change);
  }

  handleVoiceTranscribeState(event: VoiceTranscribeStateEvent): void {
    this.voiceCoordinator.handleVoiceTranscribeState(event);
  }

  isVoiceFollowupActive(userId: string): boolean {
    return this.voiceCoordinator.isVoiceFollowupActive(userId);
  }

  async handleVoiceTranscript(transcript: VoiceTranscriptEvent): Promise<void> {
    return this.voiceCoordinator.handleVoiceTranscript(transcript);
  }

  async gracefulStop(options: { drainTimeoutMs?: number } = {}): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.acceptingNewEvents = false;

    // When backed by the persistent ACP daemon, detach cleanly WITHOUT cancelling
    // in-flight turns or deleting their progress messages — the daemon finishes them
    // and the restarted http.js reattaches and delivers their replies seamlessly!
    if (this.acpDaemonClient) {
      this.stop();
      return;
    }

    const drainTimeoutMs = Math.max(0, options.drainTimeoutMs ?? 0);

    if (drainTimeoutMs > 0 && !this.isAllIdle()) {
      this.log(`Draining active Copilot bridge turns (up to ${Math.round(drainTimeoutMs / 1000)}s)...`);
      await Promise.race([
        this.waitForIdle(),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, drainTimeoutMs);
          t.unref();
        }),
      ]);
    }

    const cleanups: Promise<void>[] = [];
    for (const runtime of this.userRuntimes.values()) {
      runtime.queue.length = 0;
      if (runtime.activeTurn) {
        this.interruptActiveTurn(runtime);
        if (runtime.activeTurn.cleanupPromise) {
          cleanups.push(runtime.activeTurn.cleanupPromise);
        }
      }
    }
    for (const tr of this.threads.runtimes.values()) {
      tr.queue.length = 0;
      if (tr.activeTurn) {
        this.interruptActiveTurn(tr);
        if (tr.activeTurn.cleanupPromise) {
          cleanups.push(tr.activeTurn.cleanupPromise);
        }
      }
    }

    if (cleanups.length > 0) {
      await Promise.race([
        Promise.allSettled(cleanups),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 5_000);
          t.unref();
        }),
      ]);
    }

    this.stop();
  }

  stop(): void {
    this.acceptingNewEvents = false;
    this.disposed = true;
    const detachOnly = Boolean(this.acpDaemonClient);
    this.voiceCoordinator.dispose();
    for (const timer of this.noticeTimers) {
      clearTimeout(timer);
    }
    this.noticeTimers.clear();
    this.nukeController.dispose();
    for (const abort of this.activeSideQuestionAborts) {
      abort.abort();
    }
    this.activeSideQuestionAborts.clear();
    this.threads.stopAllRuntimes(detachOnly);
    for (const runtime of this.userRuntimes.values()) {
      runtime.queue.length = 0;
      runtime.acpClient?.stop();
      if (runtime.activeTurn) {
        runtime.activeTurn.progress.stopTimer();
        if (!detachOnly) {
          runtime.activeTurn.interrupted = true;
          runtime.activeTurn.abortController.abort();
        }
        runtime.activeTurn = null;
      }
    }
    this.resolveIdleWaiters();
  }

  private dropQueuedPrompts(lane: ExecutionLane): number {
    let dropped = 0;
    for (let i = lane.queue.length - 1; i >= 0; i--) {
      const item = lane.queue[i];
      if (item.kind === "prompt") {
        lane.queue.splice(i, 1);
        if (item.scheduledContext) {
          void this.reportScheduledFailure(
            item.scheduledContext, item.event.channel_id, item.event.id, null, "Cancelled while queued.",
          );
        }
        dropped += 1;
      }
    }
    return dropped;
  }

  private interruptActiveTurn(lane: ExecutionLane): boolean {
    const turn = lane.activeTurn;
    if (!turn || turn.interrupted) {
      return false;
    }
    turn.interrupted = true;
    turn.abortController.abort();
    if (!turn.cleanupPromise) {
      turn.cleanupPromise = this.deleteInterruptedProgress(turn);
    }
    return true;
  }

  private async deleteInterruptedProgress(turn: ActivePromptTurn): Promise<void> {
    const progressMessageId = await turn.progress.dismiss();
    if (!progressMessageId) {
      return;
    }
    let cleaned = false;
    if (this.client.deleteMessage) {
      try {
        await this.client.deleteMessage(turn.channelId, progressMessageId);
        cleaned = true;
      } catch (err) {
        this.log(
          `Failed to delete interrupted progress message ${progressMessageId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!cleaned) {
      try {
        await this.client.editMessage(
          turn.channelId,
          progressMessageId,
          "⚠️ Interrupted.",
        );
      } catch {
        // Ignore edit fallback errors
      }
    }
    this.unregisterActiveProgress(progressMessageId);
  }

  private registerActiveProgress(
    channelId: string,
    messageId: string,
    userId: string,
    persist = true,
  ): void {
    this.activeProgressEntries.set(messageId, {
      channel_id: channelId,
      message_id: messageId,
      user_id: userId,
      started_at: new Date().toISOString(),
    });
    if (persist) {
      this.persistActiveProgressEntries();
    }
  }

  private unregisterActiveProgress(messageId: string): void {
    if (this.activeProgressEntries.delete(messageId)) {
      this.persistActiveProgressEntries();
    }
  }

  private readPersistedProgressEntries(): PersistedProgressEntry[] {
    return this.store.readActiveProgress();
  }

  private persistActiveProgressEntries(): void {
    this.store.persistActiveProgress(Array.from(this.activeProgressEntries.values()));
  }

  private resolveConfiguredUserRoles(): Record<string, UserRole> {
    if (this.config.userRoles && Object.keys(this.config.userRoles).length > 0) {
      const merged: Record<string, UserRole> = { ...this.config.userRoles };
      for (const userId of this.config.allowedUserIds) {
        if (!(userId in merged)) {
          merged[userId] = "user";
        }
      }
      return merged;
    }

    const legacy: Record<string, UserRole> = {};
    for (const userId of this.config.allowedUserIds) {
      legacy[userId] = "admin";
    }
    return legacy;
  }

  private ensureUserWorkingDir(permissions: RolePermissionProfile): string {
    if (permissions.restricted) {
      try {
        mkdirSync(permissions.cwd, { recursive: true });
        if (
          permissions.sandbox?.workspaceDir &&
          permissions.sandbox.workspaceMode !== "volume"
        ) {
          mkdirSync(permissions.sandbox.workspaceDir, { recursive: true });
        }
      } catch (err) {
        this.log(
          `Failed to create sandbox directory ${permissions.cwd}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return permissions.cwd;
  }

  private buildWorkerSpecForUser(
    runtime: UserRuntime,
    logLabel: string,
    threadEntry?: PersistedThreadSession,
  ): AcpWorkerSpec {
    const invocation = resolveCopilotCliInvocation(
      this.config.cliPath,
      process.platform,
      this.baseEnv,
    );
    const cwd = this.ensureUserWorkingDir(runtime.permissions);
    const sanitizedEnv = buildSanitizedChildEnv(this.baseEnv, {
      copilotGithubToken: this.config.copilotGithubToken,
    });
    const envRecord: Record<string, string> = {};
    for (const [k, v] of Object.entries(sanitizedEnv)) {
      if (typeof v === "string") {
        envRecord[k] = v;
      }
    }
    const effectiveSettings = this.modelController.getEffectiveModelSettings(runtime, threadEntry);
    return {
      command: invocation.command,
      prefixArgs: invocation.prefixArgs,
      cwd,
      env: envRecord,
      allowAll: runtime.permissions.allowAll,
      allowAllTools: runtime.permissions.allowAllTools,
      autoApprovePermissions: runtime.permissions.autoApprovePermissions,
      mcpServers: runtime.permissions.mcpServers ? [...runtime.permissions.mcpServers] : undefined,
      restricted: runtime.permissions.restricted,
      disallowTempDir: runtime.permissions.disallowTempDir,
      noCustomInstructions: runtime.permissions.noCustomInstructions,
      disableBuiltinMcps: runtime.permissions.disableBuiltinMcps,
      disableMcpServers: runtime.permissions.disableMcpServers
        ? [...runtime.permissions.disableMcpServers]
        : undefined,
      availableTools: runtime.permissions.availableTools
        ? [...runtime.permissions.availableTools]
        : undefined,
      allowTools: runtime.permissions.allowTools ? [...runtime.permissions.allowTools] : undefined,
      denyTools: runtime.permissions.denyTools ? [...runtime.permissions.denyTools] : undefined,
      initialModel: effectiveSettings.model,
      initialReasoningEffort: effectiveSettings.reasoningEffort,
      initialContextTier: effectiveSettings.contextTier,
      logLabel,
    };
  }

  private createAcpClientForUser(runtime: UserRuntime): AcpClientLike {
    if (this.injectedAcpClient && runtime.userId === this.primaryUserId) {
      return this.injectedAcpClient;
    }
    if (this.acpClientFactory) {
      return this.acpClientFactory(runtime.userId, runtime.permissions);
    }

    const logLabel = `user:${runtime.userId}/${runtime.role}`;
    if (this.acpDaemonClient) {
      return new RemoteAcpClient({
        daemon: this.acpDaemonClient,
        workerKey: `main:${runtime.userId}`,
        spec: this.buildWorkerSpecForUser(runtime, logLabel),
        onSessionIdChanged: (newSessionId) => {
          runtime.sessionId = newSessionId;
          this.persistAllSessions();
        },
        onLog: (msg) => this.log(`[${logLabel}] ${msg}`),
      });
    }

    const invocation = resolveCopilotCliInvocation(
      this.config.cliPath,
      process.platform,
      this.baseEnv,
    );
    const cwd = this.ensureUserWorkingDir(runtime.permissions);

    return new CopilotAcpClient({
      command: invocation.command,
      prefixArgs: invocation.prefixArgs,
      cwd,
      env: buildSanitizedChildEnv(this.baseEnv, {
        copilotGithubToken: this.config.copilotGithubToken,
      }),
      allowAll: runtime.permissions.allowAll,
      allowAllTools: runtime.permissions.allowAllTools,
      autoApprovePermissions: runtime.permissions.autoApprovePermissions,
      mcpServers: runtime.permissions.mcpServers,
      restricted: runtime.permissions.restricted,
      disallowTempDir: runtime.permissions.disallowTempDir,
      noCustomInstructions: runtime.permissions.noCustomInstructions,
      disableBuiltinMcps: runtime.permissions.disableBuiltinMcps,
      disableMcpServers: runtime.permissions.disableMcpServers,
      availableTools: runtime.permissions.availableTools,
      allowTools: runtime.permissions.allowTools,
      denyTools: runtime.permissions.denyTools,
      initialModel: runtime.activeModel,
      initialReasoningEffort: runtime.activeReasoningEffort,
      initialContextTier: runtime.activeContextTier,
      tokenProvider: this.tokenProvider,
      onSessionIdChanged: (newSessionId) => {
        runtime.sessionId = newSessionId;
        this.persistAllSessions();
      },
      onLog: (msg) => this.log(`[${logLabel}] ${msg}`),
    });
  }

  private createAcpClientForThread(runtime: UserRuntime, threadId: string): AcpClientLike {
    if (this.acpClientFactory) {
      return this.acpClientFactory(runtime.userId, runtime.permissions);
    }

    const threadEntry = this.threads.sessions.get(threadId);
    const effectiveSettings = this.modelController.getEffectiveModelSettings(runtime, threadEntry);
    const logLabel = `user:${runtime.userId}/thread:${threadId}`;
    if (this.acpDaemonClient) {
      return new RemoteAcpClient({
        daemon: this.acpDaemonClient,
        workerKey: `thread:${threadId}`,
        spec: this.buildWorkerSpecForUser(runtime, logLabel, threadEntry),
        onSessionIdChanged: (newSessionId) => {
          const entry = this.threads.sessions.get(threadId);
          if (entry && entry.session_id !== newSessionId) {
            entry.session_id = newSessionId;
            this.threads.persistSessions();
          }
        },
        onLog: (msg) => this.log(`[${logLabel}] ${msg}`),
      });
    }

    const invocation = resolveCopilotCliInvocation(
      this.config.cliPath,
      process.platform,
      this.baseEnv,
    );
    const cwd = this.ensureUserWorkingDir(runtime.permissions);

    return new CopilotAcpClient({
      command: invocation.command,
      prefixArgs: invocation.prefixArgs,
      cwd,
      env: buildSanitizedChildEnv(this.baseEnv, {
        copilotGithubToken: this.config.copilotGithubToken,
      }),
      allowAll: runtime.permissions.allowAll,
      allowAllTools: runtime.permissions.allowAllTools,
      autoApprovePermissions: runtime.permissions.autoApprovePermissions,
      mcpServers: runtime.permissions.mcpServers,
      restricted: runtime.permissions.restricted,
      disallowTempDir: runtime.permissions.disallowTempDir,
      noCustomInstructions: runtime.permissions.noCustomInstructions,
      disableBuiltinMcps: runtime.permissions.disableBuiltinMcps,
      disableMcpServers: runtime.permissions.disableMcpServers,
      availableTools: runtime.permissions.availableTools,
      allowTools: runtime.permissions.allowTools,
      denyTools: runtime.permissions.denyTools,
      initialModel: effectiveSettings.model,
      initialReasoningEffort: effectiveSettings.reasoningEffort,
      initialContextTier: effectiveSettings.contextTier,
      tokenProvider: this.tokenProvider,
      onSessionIdChanged: (newSessionId) => {
        const entry = this.threads.sessions.get(threadId);
        if (entry && entry.session_id !== newSessionId) {
          entry.session_id = newSessionId;
          this.threads.persistSessions();
        }
      },
      onLog: (msg) => this.log(`[${logLabel}] ${msg}`),
    });
  }

  private isAllIdle(): boolean {
    if (this.nukeController.hasPendingThreadInits() || this.activeSideQuestionPromises.size > 0) {
      return false;
    }
    for (const runtime of this.userRuntimes.values()) {
      if (runtime.draining || runtime.busy || runtime.queue.length > 0) {
        return false;
      }
    }
    return !this.threads.hasBusyRuntimes();
  }

  private log(message: string): void {
    this.onLog?.(redactToken(message, this.tokenProvider?.()));
  }

  private persistAllSessions(): void {
    const payload: Record<string, string> = {};
    for (const [userId, runtime] of this.userRuntimes.entries()) {
      if (runtime.sessionId) {
        payload[userId] = runtime.sessionId;
      }
    }
    const primary = this.primaryUserId ? this.userRuntimes.get(this.primaryUserId) : null;
    this.store.persistSessions(payload, primary?.sessionId ?? null);
  }

  private persistAllSettings(): void {
    const usersPayload: Record<string, PersistedUserModelSettings> = {};
    for (const [userId, runtime] of this.userRuntimes.entries()) {
      if (runtime.hasCustomSettings) {
        usersPayload[userId] = {
          model: runtime.activeModel,
          reasoning_effort: runtime.activeReasoningEffort,
          context_tier: runtime.activeContextTier,
        };
      }
    }
    this.store.persistSettings(usersPayload);
  }

  private buildHelpMessage(): string {
    return [
      "**✦ MagicMaid Commands** *(mention me with any command or message)*",
      "",
      "**Chat & Sessions**",
      "• `!model [name] [effort] [tier]` — View or switch model **for this chat** (main chat = default for new threads)",
      "  *Examples:* `!model neon high default` · `!model opus` · `!model reset` · `!model refresh` *(re-fetch available models)*",
      "• `!stop` *(or `!cancel`)* — Cancel the current in-flight turn in this chat",
      "• `!queue <msg>` — Queue a message behind the active turn without interrupting",
      "• `!ask <question>` *(alias: `!btw`)* — Ask a quick tool-free side question using this chat's context without interrupting or adding to session history",
      "• `!reset` — Start a fresh Copilot session in this chat",
      "• `!sandbox reset` — Reset your Docker sandbox workspace *(sandboxed users)*",
      "",
      "**Threads & Cleanup**",
      "• Create a **Discord thread** for an isolated session *(strictly creator-only)*",
      "• `!pin` / `!unpin` — Pin or unpin a thread (`⚲` prefix, auto-unarchives, survives `!nuke`; scheduled threads auto-pin until done)",
      "• `!schedule list | create <request> | delete <id> | run <id>` — Manage or schedule reminders & recurring tasks in natural language",
      "  *Examples:* `!schedule create ping me in 1 minute` · `!schedule list` · `!schedule delete sch_1234` · `!schedule run sch_1234`",
      "• `!nuke [instructions]` — Recreate & clear this channel or thread with a Maid's Report summary",
      "  *Example:* `!nuke keep the final config screenshot`",
      "",
      "**Voice** *(auto-joins & auto-leaves VC)*",
      "• `!mute` / `!unmute` — Silence or re-enable spoken TTS replies in VC (still listens)",
      "• `!say <text>` *(VC chat only)* — Speak text verbatim in VC without calling the LLM",
      "  *Example:* `!say Testing one two`",
      "• `!camera` / `!camera stop` — Show `teto.example.com` pairing link or disconnect camera",
    ].join("\n");
  }

  private enqueue(runtime: UserRuntime, item: QueueItem): void {
    runtime.queue.push(item);
    if (!runtime.draining) {
      void this.drainUserQueue(runtime);
    }
  }

  private enqueueThread(runtime: UserRuntime, tr: ThreadRuntime, item: QueueItem): void {
    if (tr.idleTimer) {
      clearTimeout(tr.idleTimer);
      tr.idleTimer = null;
    }
    tr.queue.push(item);
    if (!tr.draining) {
      void this.drainThreadQueue(runtime, tr);
    }
  }

  private async drainUserQueue(runtime: UserRuntime): Promise<void> {
    if (runtime.draining) {
      return;
    }
    runtime.draining = true;

    try {
      while (!this.disposed && runtime.queue.length > 0) {
        const item = runtime.queue.shift()!;
        runtime.busy = true;
        try {
          if (item.kind === "reset") {
            await this.executeReset(runtime, item.event);
          } else if (item.kind === "reset_sandbox") {
            await this.executeResetSandbox(runtime, item.event);
          } else if (item.kind === "apply_settings") {
            await this.modelController.executeApplySettings(runtime, runtime.acpClient);
          } else if (item.kind === "refresh_models") {
            await this.modelController.executeRefreshModels(runtime, item.event);
          } else {
            await this.executePrompt(
              runtime,
              item.event,
              item.cleanedText,
              item.voiceContext,
              undefined,
              item.scheduledContext,
              item.images,
            );
          }
        } catch (err) {
          const safe = redactToken(
            err instanceof Error ? err.message : String(err),
            this.tokenProvider?.(),
          );
          runtime.lastError = safe;
          this.log(`[user:${runtime.userId}] Unexpected bridge turn error: ${safe}`);
          if (item.kind === "prompt" && item.scheduledContext) {
            await this.reportScheduledFailure(item.scheduledContext, item.event.channel_id, item.event.id, null, safe);
          }
        } finally {
          runtime.busy = false;
        }
      }
    } finally {
      runtime.draining = false;
      runtime.busy = false;
      this.resolveIdleWaiters();
    }
  }

  private async drainThreadQueue(runtime: UserRuntime, tr: ThreadRuntime): Promise<void> {
    if (tr.draining) {
      return;
    }
    tr.draining = true;

    try {
      while (!this.disposed && tr.queue.length > 0) {
        const item = tr.queue.shift()!;
        tr.busy = true;
        try {
          if (item.kind === "reset") {
            await this.executeReset(runtime, item.event, tr);
          } else if (item.kind === "apply_settings") {
            await this.modelController.executeApplySettings(
              runtime,
              tr.acpClient,
              this.threads.sessions.get(tr.threadId),
            );
          } else if (item.kind === "refresh_models") {
            await this.modelController.executeRefreshModels(runtime, item.event, tr);
          } else if (item.kind === "prompt") {
            await this.executePrompt(
              runtime,
              item.event,
              item.cleanedText,
              item.voiceContext,
              tr,
              item.scheduledContext,
              item.images,
            );
          }
        } catch (err) {
          const safe = redactToken(
            err instanceof Error ? err.message : String(err),
            this.tokenProvider?.(),
          );
          tr.lastError = safe;
          this.log(`[user:${runtime.userId}/thread:${tr.threadId}] Unexpected thread turn error: ${safe}`);
          if (item.kind === "prompt" && item.scheduledContext) {
            await this.reportScheduledFailure(item.scheduledContext, item.event.channel_id, item.event.id, null, safe);
          }
        } finally {
          tr.busy = false;
        }
      }
    } finally {
      tr.draining = false;
      tr.busy = false;
      if (this.threads.runtimes.get(tr.threadId) === tr && tr.queue.length === 0) {
        this.threads.scheduleThreadIdleReap(tr);
      }
      this.resolveIdleWaiters();
    }
  }

  private resolveIdleWaiters(): void {
    if (this.isAllIdle()) {
      const resolvers = this.idleResolvers.splice(0, this.idleResolvers.length);
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  private async executeReset(
    runtime: UserRuntime,
    event: DiscordEventRecord,
    threadRuntime?: ThreadRuntime,
  ): Promise<void> {
    const threadEntry = threadRuntime ? this.threads.sessions.get(threadRuntime.threadId) : undefined;

    if (threadRuntime && threadEntry) {
      let newSessionId: string;
      if (this.config.mode === "acp" && threadRuntime.acpClient) {
        newSessionId = await threadRuntime.acpClient.resetSession();
      } else {
        newSessionId = randomUUID();
      }
      threadEntry.session_id = newSessionId;
      threadEntry.last_used_at = new Date().toISOString();
      this.threads.persistSessions();
      threadRuntime.lastError = null;
      this.log(
        `[user:${runtime.userId}/thread:${threadEntry.thread_id}] Reset Copilot thread session for "${threadEntry.name}" -> ${newSessionId}`,
      );
      await this.safeSendReply(
        event.channel_id,
        `Started fresh Copilot session for thread **${threadEntry.name}** (\`${newSessionId}\`).`,
        event.id,
      );
      return;
    }

    let newSessionId: string;
    if (this.config.mode === "acp" && runtime.acpClient) {
      newSessionId = await runtime.acpClient.resetSession();
      runtime.sessionId = newSessionId;
    } else {
      newSessionId = randomUUID();
      runtime.sessionId = newSessionId;
    }
    this.persistAllSessions();
    runtime.lastError = null;
    this.log(`[user:${runtime.userId}] Started new main Copilot bridge session ${newSessionId}`);
    await this.safeSendReply(
      event.channel_id,
      `Started fresh main Copilot session (\`${newSessionId}\`).`,
      event.id,
    );
  }

  private async executeResetSandbox(runtime: UserRuntime, event: DiscordEventRecord): Promise<void> {
    if (runtime.permissions.sandboxMode !== "docker" || !runtime.permissions.sandbox) {
      await this.safeSendReply(
        event.channel_id,
        "Your role does not use a Docker sandbox container.",
        event.id,
      );
      return;
    }

    const sb = new DockerSandbox({
      userId: runtime.userId,
      workspaceDir: runtime.permissions.sandbox.workspaceDir,
      workspaceMode: runtime.permissions.sandbox.workspaceMode,
      image: runtime.permissions.sandbox.image,
      network: runtime.permissions.sandbox.network,
      dns: runtime.permissions.sandbox.dns,
      extraMounts: runtime.permissions.sandbox.extraMounts,
      memory: runtime.permissions.sandbox.memory,
      cpus: runtime.permissions.sandbox.cpus,
      pidsLimit: runtime.permissions.sandbox.pidsLimit,
      diskLimitMb: runtime.permissions.sandbox.diskLimitMb,
      dockerBackend: runtime.permissions.sandbox.dockerBackend,
      wslDistro: runtime.permissions.sandbox.wslDistro,
      dockerHost: runtime.permissions.sandbox.dockerHost,
    });
    await sb.resetContainer();
    this.log(`[user:${runtime.userId}] Recreated Docker sandbox container ${sb.containerName}`);
    await this.safeSendReply(
      event.channel_id,
      `Recreated a fresh Docker sandbox container \`${sb.containerName}\` (\`/workspace\` files preserved).`,
      event.id,
    );
  }

  private scheduleNoticeAutoDelete(channelId: string, messageId: string): void {
    if (this.clearNoticeAutoDeleteMs <= 0 || !this.client.deleteMessage || this.disposed) {
      return;
    }
    const deleteFn = this.client.deleteMessage.bind(this.client);
    const timer = setTimeout(() => {
      this.noticeTimers.delete(timer);
      void deleteFn(channelId, messageId).catch(() => {});
    }, this.clearNoticeAutoDeleteMs);
    timer.unref();
    this.noticeTimers.add(timer);
  }

  private async executePrompt(
    runtime: UserRuntime,
    event: DiscordEventRecord,
    cleanedText: string,
    voiceContext?: PromptVoiceContext,
    threadRuntime?: ThreadRuntime,
    scheduledContext?: PromptScheduledContext,
    extraImages?: readonly AcpImageAttachment[],
  ): Promise<void> {
    const threadEntry = threadRuntime ? this.threads.sessions.get(threadRuntime.threadId) : undefined;
    const lane: ExecutionLane = threadRuntime ?? runtime;
    // Each chat (main or thread) answers from its own saved outage; scheduled runs have their own fallback.
    if (!scheduledContext) {
      const gate = await this.modelController.guardModelHealthBeforeAction(
        runtime, event.channel_id, event.id, "chat", null, threadRuntime,
      );
      if (!gate.ok) return;
    }

    const useAcp = this.config.mode === "acp" && Boolean(lane.acpClient);
    const backendLabel = useAcp ? "Copilot ACP" : "Copilot CLI";

    if (!useAcp) {
      if (threadEntry) {
        if (!threadEntry.session_id) {
          threadEntry.session_id = randomUUID();
          this.threads.persistSessions();
        }
      } else if (!runtime.sessionId) {
        runtime.sessionId = randomUUID();
        this.persistAllSessions();
      }
    }

    const triggerTypingSafe = () => {
      void this.client.triggerTyping(event.channel_id).catch(() => {});
    };
    triggerTypingSafe();
    const typingTimer = setInterval(triggerTypingSafe, this.typingIntervalMs);

    const abortController = new AbortController();
    let daemonTurnId: string | null = null;
    let createdProgressMsgId: string | null = null;
    const syncDaemonProgressId = (tid: string | null, msgId: string | null) => {
      if (!tid || !msgId || !this.acpDaemonClient) return;
      void this.acpDaemonClient.updateTurnMetadata(tid, { progressMessageId: msgId }).catch(() => {});
    };

    const progress = new TurnProgressTracker({
      client: this.client,
      channelId: event.channel_id,
      triggerMessageId: event.id,
      intervalMs: this.config.progressIntervalMs,
      emoji: this.config.progressEmoji,
      introEmoji: this.config.progressIntroEmoji,
      introDurationMs: this.config.progressIntroDurationMs,
      introTexts: (() => {
        const picked = this.nextProgressIntroText();
        return picked ? [picked] : undefined;
      })(),
      tokenProvider: this.tokenProvider,
      onMessageCreated: (msgId) => {
        createdProgressMsgId = msgId;
        this.registerActiveProgress(event.channel_id, msgId, runtime.userId);
        syncDaemonProgressId(daemonTurnId, msgId);
      },
      onLog: (m) =>
        this.log(
          threadRuntime
            ? `[user:${runtime.userId}/thread:${threadRuntime.threadId}] ${m}`
            : `[user:${runtime.userId}] ${m}`,
        ),
    });
    const activeTurn: ActivePromptTurn = {
      channelId: event.channel_id,
      abortController,
      progress,
      interrupted: false,
      cleanupPromise: null,
    };
    lane.activeTurn = activeTurn;
    const voiceOnlyTurn = Boolean(
      voiceContext && !voiceContext.delegatedToMain && this.config.voicePostToText !== true,
    );
    if (!voiceOnlyTurn) {
      progress.start();
    }

    const prompt = formatBridgePrompt(
      event,
      cleanedText,
      runtime.role,
      runtime.permissions.sandboxMode,
    );

    const turnMetadata: AcpTurnMetadata = {
      userId: runtime.userId,
      channelId: event.channel_id,
      triggerMessageId: event.id,
      threadId: threadRuntime?.threadId ?? null,
      progressMessageId: createdProgressMsgId,
      voiceOnly: voiceOnlyTurn,
      voiceContext: voiceContext ?? null,
      scheduledContext: scheduledContext ?? null,
    };

    let toolStarted = false;
    const settings = this.modelController.getEffectiveModelSettings(runtime, threadEntry);
    const runAttempt = async (model: string | null) => {
      abortController.signal.throwIfAborted();
      let timedOut = false;
      let cancelled = false;
      let errorMessage: string | null = null;
      let rawOutput = "";

      if (useAcp && lane.acpClient) {
        if (!scheduledContext) {
          const preferredSessionId = threadEntry ? threadEntry.session_id : runtime.sessionId;
          await this.modelController.ensureLaneModel(lane.acpClient, preferredSessionId, settings);
          abortController.signal.throwIfAborted();
        }
        const downloadedImages = await downloadDiscordImagesForAcp(
          event,
          this.fetchFn,
          (m) => this.log(m),
          abortController.signal,
        );
        const acpImages =
          extraImages && extraImages.length > 0
            ? [...extraImages, ...downloadedImages]
            : downloadedImages;
        const preferredSid = threadEntry ? threadEntry.session_id : runtime.sessionId;
        const result = await lane.acpClient.prompt(prompt, {
          preferredSessionId: preferredSid,
          timeoutMs: this.config.timeoutMs,
          signal: abortController.signal,
          images: acpImages.length > 0 ? acpImages : undefined,
          onProgress: (update) => {
            if (update.kind === "tool") toolStarted = true;
            progress.record(update);
          },
          turnMetadata,
          onTurnStarted: (tid) => {
            daemonTurnId = tid;
            syncDaemonProgressId(tid, createdProgressMsgId);
          },
        });
        if (threadEntry) {
          if (
            lane.acpClient.currentSessionId &&
            lane.acpClient.currentSessionId !== threadEntry.session_id
          ) {
            threadEntry.session_id = lane.acpClient.currentSessionId;
          }
          threadEntry.last_used_at = new Date().toISOString();
          this.threads.persistSessions();
        } else if (
          lane.acpClient.currentSessionId &&
          lane.acpClient.currentSessionId !== runtime.sessionId
        ) {
          runtime.sessionId = lane.acpClient.currentSessionId;
          this.persistAllSessions();
        }
        timedOut = result.timedOut;
        cancelled = Boolean(result.cancelled);
        rawOutput = result.text;
      } else {
        const activeCliSessionId = threadEntry ? threadEntry.session_id! : runtime.sessionId!;
        const invocation = resolveCopilotCliInvocation(
          this.config.cliPath,
          process.platform,
          this.baseEnv,
        );
        const cwd = this.ensureUserWorkingDir(runtime.permissions);
        const cliArgs = [
          ...invocation.prefixArgs,
          ...buildCopilotCliArgs({
            sessionId: activeCliSessionId,
            prompt,
            model,
            reasoningEffort: settings.reasoningEffort,
            contextTier: settings.contextTier,
            allowAll: runtime.permissions.allowAll,
            allowAllTools: runtime.permissions.allowAllTools,
            restricted: runtime.permissions.restricted,
            disallowTempDir: runtime.permissions.disallowTempDir,
            noCustomInstructions: runtime.permissions.noCustomInstructions,
            disableBuiltinMcps: runtime.permissions.disableBuiltinMcps,
            disableMcpServers: runtime.permissions.disableMcpServers,
            availableTools: runtime.permissions.availableTools,
            allowTools: runtime.permissions.allowTools,
            denyTools: runtime.permissions.denyTools,
          }),
        ];
        const childEnv = buildSanitizedChildEnv(this.baseEnv, {
          copilotGithubToken: this.config.copilotGithubToken,
        });
        const result = await this.cliRunner({
          command: invocation.command,
          args: cliArgs,
          cwd,
          env: childEnv,
          timeoutMs: this.config.timeoutMs,
          signal: abortController.signal,
        });
        timedOut = result.timedOut;
        rawOutput = result.stdout;
        if (!timedOut && result.exitCode !== 0) {
          const rawErr = (result.stderr || result.stdout || "").trim();
          const firstLine = rawErr.split(/\r?\n/)[0] ?? "";
          const sanitized = redactToken(firstLine, this.tokenProvider?.()).slice(0, 300);
          errorMessage = sanitized
            ? `Copilot CLI failed (exit ${result.exitCode ?? "unknown"}): ${sanitized}`
            : `Copilot CLI failed (exit ${result.exitCode ?? "unknown"}).`;
        }
        if (threadEntry) {
          threadEntry.last_used_at = new Date().toISOString();
          this.threads.persistSessions();
        }
      }

      return { timedOut, cancelled, errorMessage, rawOutput };
    };

    let detachedDuringShutdown = false;
    try {
      const { timedOut, cancelled, errorMessage, rawOutput } = scheduledContext
        ? await this.modelController.runScheduledPrompt({
            context: scheduledContext,
            settings,
            acp: useAcp ? lane.acpClient : null,
            sessionId: threadEntry ? threadEntry.session_id : runtime.sessionId,
            runAttempt,
            canRetry: () => !toolStarted && !activeTurn.interrupted && !this.disposed,
            beforeFallback: async () => {
              if (daemonTurnId && this.acpDaemonClient) {
                await this.acpDaemonClient.ackTurn(daemonTurnId);
                daemonTurnId = null;
              }
            },
          })
        : await runAttempt(settings.model);

      if (activeTurn.interrupted || cancelled) {
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        if (scheduledContext && !this.disposed) {
          await this.reportScheduledFailure(scheduledContext, event.channel_id, event.id, null, "Cancelled.");
        }
        if (daemonTurnId && this.acpDaemonClient) {
          void this.acpDaemonClient.ackTurn(daemonTurnId).catch(() => {});
        }
        return;
      }

      const progressMessageId = await progress.finish();
      await this.deliverPromptOutcome({
        runtime,
        threadRuntime,
        threadEntry,
        channelId: event.channel_id,
        triggerMessageId: event.id,
        progressMessageId,
        backendLabel,
        timedOut,
        errorMessage,
        rawOutput,
        voiceContext,
        voiceOnlyTurn,
        scheduledContext,
      });
      if (daemonTurnId && this.acpDaemonClient && !this.disposed) {
        void this.acpDaemonClient.ackTurn(daemonTurnId).catch(() => {});
      }
    } catch (err) {
      if (err instanceof AcpClientDetachedError) {
        // http.js is reloading while acp-daemon.js keeps the turn alive; do NOT delete
        // the progress message or ack the turn so the next http.js delivers the reply!
        detachedDuringShutdown = true;
        progress.stopTimer();
        return;
      }
      if (activeTurn.interrupted) {
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        if (scheduledContext && !this.disposed) {
          await this.reportScheduledFailure(scheduledContext, event.channel_id, event.id, null, "Cancelled.");
        }
        if (daemonTurnId && this.acpDaemonClient) {
          void this.acpDaemonClient.ackTurn(daemonTurnId).catch(() => {});
        }
        return;
      }
      const progressMessageId = await progress.finish();
      if (this.disposed) {
        return;
      }
      await this.deliverPromptError({
        runtime,
        threadRuntime,
        channelId: event.channel_id,
        triggerMessageId: event.id,
        progressMessageId,
        backendLabel,
        err,
        scheduledContext,
      });
      if (daemonTurnId && this.acpDaemonClient) {
        void this.acpDaemonClient.ackTurn(daemonTurnId).catch(() => {});
      }
    } finally {
      if (!detachedDuringShutdown) {
        await progress.finish();
      } else {
        progress.stopTimer();
      }
      clearInterval(typingTimer);
      if (lane.activeTurn === activeTurn) {
        lane.activeTurn = null;
      }
    }
  }

  private async handleModelUnavailable(params: {
    runtime: UserRuntime;
    threadRuntime?: ThreadRuntime;
    channelId: string;
    triggerMessageId: string;
    progressMessageId: string | null;
    reason: string;
  }): Promise<void> {
    const { runtime, threadRuntime, channelId, triggerMessageId, progressMessageId, reason } = params;
    const threadEntry = threadRuntime ? this.threads.sessions.get(threadRuntime.threadId) : undefined;
    const favoredModel =
      this.modelController.getEffectiveModelSettings(runtime, threadEntry).model ??
      "configured default";
    await this.modelController.reportModelUnavailable(
      { runtime, threadRuntime },
      channelId,
      triggerMessageId,
      favoredModel,
      reason,
      progressMessageId,
      "chat",
    );
  }

  private async reportScheduledFailure(
    context: PromptScheduledContext,
    channelId: string,
    triggerMessageId: string | undefined,
    progressMessageId: string | null,
    reason: string,
  ): Promise<void> {
    const detail = redactToken(reason, this.tokenProvider?.()).trim().slice(0, 350);
    const error = context.fallbackFrom
      ? `${context.fallbackFrom} unavailable; auto fallback failed: ${detail}`
      : detail;
    const task = this.scheduler?.getTask(context.taskId);
    const lines = [`❌ **Scheduled task failed — ${context.taskName}**`, `Reason: ${error}`];
    if (task && task.schedule_kind !== "once") {
      const next = Math.floor(Date.parse(task.next_run_at) / 1000);
      if (next > Date.now() / 1000) lines.push(`Next run: <t:${next}:f>`);
      lines.push(`Manual retry: \`!schedule run ${context.taskId}\``);
    }
    const text = lines.join("\n");
    this.log(`Schedule ${context.taskId} failed: ${error}`);
    if (triggerMessageId) {
      void this.client.addReaction(channelId, triggerMessageId, "❌").catch(() => {});
    }
    const firstId = await this.postFinalChunks(channelId, triggerMessageId, progressMessageId, [text]);
    if (triggerMessageId) this.scheduler?.finishPrompt(context.taskId, triggerMessageId, error);
    if (context.dmOwner) {
      await this.sendScheduledDmNotification({
        ...context, channelId, messageId: firstId ?? triggerMessageId, excerpt: text,
      });
    }
  }

  private async deliverPromptOutcome(params: {
    runtime: UserRuntime;
    threadRuntime?: ThreadRuntime;
    threadEntry?: PersistedThreadSession;
    channelId: string;
    triggerMessageId: string;
    progressMessageId: string | null;
    backendLabel: string;
    timedOut: boolean;
    errorMessage: string | null;
    rawOutput: string;
    voiceContext?: PromptVoiceContext;
    voiceOnlyTurn: boolean;
    scheduledContext?: PromptScheduledContext;
  }): Promise<void> {
    const {
      runtime,
      threadEntry,
      channelId,
      triggerMessageId,
      progressMessageId,
      backendLabel,
      timedOut,
      errorMessage,
      rawOutput,
      voiceContext,
      voiceOnlyTurn,
      scheduledContext,
    } = params;

    runtime.lastRunAt = new Date().toISOString();
    runtime.processedCount += 1;
    if (threadEntry) {
      threadEntry.last_used_at = new Date().toISOString();
      this.threads.persistSessions();
    } else if (runtime.sessionId) {
      this.persistAllSessions();
    }

    if (this.disposed) {
      return;
    }

    const sanitizedOut = redactToken(rawOutput.trim(), this.tokenProvider?.());
    const timeoutMessage = `${backendLabel} timed out after ${Math.round(this.config.timeoutMs / 1000)}s.`;
    if (scheduledContext) {
      const failedReply = isModelUnavailableReplyText(sanitizedOut) ||
        /^(?:⚠️\s*)?(?:Error:\s*)?Execution failed:/i.test(sanitizedOut);
      const failure = timedOut ? timeoutMessage : errorMessage ||
        (failedReply ? sanitizedOut : !sanitizedOut ? "Copilot returned no output." : null);
      if (failure) {
        await this.reportScheduledFailure(scheduledContext, channelId, triggerMessageId, progressMessageId, failure);
        return;
      }
    }
    if (timedOut) {
      const msg = timeoutMessage;
      (params.threadRuntime ?? runtime).lastError = msg;
      this.log(`[user:${runtime.userId}] ${msg}`);
      void this.client.addReaction(channelId, triggerMessageId, "❌").catch(() => {});
      await this.postFinalChunks(channelId, triggerMessageId, progressMessageId, [`⚠️ ${msg}`]);
      return;
    }

    if (errorMessage) {
      if (isModelUnavailableError(errorMessage)) {
        await this.handleModelUnavailable({
          runtime,
          threadRuntime: params.threadRuntime,
          channelId,
          triggerMessageId,
          progressMessageId,
          reason: errorMessage,
        });
        return;
      }
      (params.threadRuntime ?? runtime).lastError = errorMessage;
      this.log(`[user:${runtime.userId}] ${errorMessage}`);
      void this.client.addReaction(channelId, triggerMessageId, "❌").catch(() => {});
      await this.postFinalChunks(channelId, triggerMessageId, progressMessageId, [
        `⚠️ ${errorMessage}`,
      ]);
      return;
    }

    if (isModelUnavailableReplyText(sanitizedOut)) {
      await this.handleModelUnavailable({
        runtime,
        threadRuntime: params.threadRuntime,
        channelId,
        triggerMessageId,
        progressMessageId,
        reason: sanitizedOut,
      });
      return;
    }

    if (params.threadRuntime) params.threadRuntime.lastError = null;
    else runtime.lastError = null;
    if (!sanitizedOut) {
      const emptyMsg = "(Copilot completed with no text output.)";
      await this.postFinalChunks(channelId, triggerMessageId, progressMessageId, [
        emptyMsg,
      ]);
      return;
    }

    // Start TTS immediately and log audit output to VC's built-in text chat for voice turns
    if (voiceContext) {
      this.voiceCoordinator.speakMainReply(voiceContext, runtime, sanitizedOut);
    }

    const reply = scheduledContext?.fallbackFrom
      ? `-# Used \`auto\` for this run because \`${scheduledContext.fallbackFrom}\` was unavailable.\n${sanitizedOut}`
      : sanitizedOut;
    const formatted = await formatDiscordTables(reply, {
      renderPng: this.tablePngRenderer,
      onLog: (m) => this.log(`[user:${runtime.userId}] ${m}`),
    });

    // Voice stays in voice: skip posting text unless voicePostToText is enabled or the answer
    // contains visual/written content (code blocks, links, or rendered table attachments).
    const hasVisualContent =
      formatted.pngTableCount > 0 ||
      /```|https?:\/\//i.test(sanitizedOut);
    if (voiceOnlyTurn && !hasVisualContent) {
      if (progressMessageId) {
        if (this.client.deleteMessage) {
          await this.client.deleteMessage(channelId, progressMessageId).catch(() => {});
        }
        this.unregisterActiveProgress(progressMessageId);
      }
      return;
    }

    let firstId: string | null = null;
    for (const [index, { text, file }] of formatted.sections.entries()) {
      const id = await this.postFinalChunks(
        channelId,
        index === 0 && !voiceOnlyTurn ? triggerMessageId : undefined,
        index === 0 ? progressMessageId : null,
        text ? splitDiscordMessage(text, MAX_MESSAGE_LENGTH) : [""],
        file ? [file] : undefined,
      );
      if (scheduledContext && !id) {
        await this.reportScheduledFailure(scheduledContext, channelId, triggerMessageId, null,
          "Copilot finished, but Discord could not deliver the full reply. Check before retrying.");
        return;
      }
      if (index === 0) firstId = id;
    }
    if (scheduledContext) {
      this.scheduler?.finishPrompt(scheduledContext.taskId, triggerMessageId, null);
      if (scheduledContext.dmOwner) {
        await this.sendScheduledDmNotification({
          ...scheduledContext, channelId, messageId: firstId ?? triggerMessageId, excerpt: reply,
        });
      }
    }
  }

  private async deliverPromptError(params: {
    runtime: UserRuntime;
    threadRuntime?: ThreadRuntime;
    channelId: string;
    triggerMessageId: string;
    progressMessageId: string | null;
    backendLabel: string;
    err: unknown;
    scheduledContext?: PromptScheduledContext;
  }): Promise<void> {
    const {
      runtime,
      threadRuntime,
      channelId,
      triggerMessageId,
      progressMessageId,
      backendLabel,
      err,
      scheduledContext,
    } = params;

    runtime.lastRunAt = new Date().toISOString();
    runtime.processedCount += 1;
    const safeErr = redactToken(
      err instanceof Error ? err.message : String(err),
      this.tokenProvider?.(),
    ).slice(0, 300);
    if (scheduledContext) {
      await this.reportScheduledFailure(scheduledContext, channelId, triggerMessageId, progressMessageId, safeErr);
      return;
    }
    if (isModelUnavailableError(safeErr)) {
      await this.handleModelUnavailable({
        runtime,
        threadRuntime,
        channelId,
        triggerMessageId,
        progressMessageId,
        reason: safeErr,
      });
      return;
    }
    const msg = `Failed to run ${backendLabel}: ${safeErr}`;
    if (threadRuntime) {
      threadRuntime.lastError = msg;
    } else {
      runtime.lastError = msg;
    }
    this.log(
      threadRuntime
        ? `[user:${runtime.userId}/thread:${threadRuntime.threadId}] ${msg}`
        : `[user:${runtime.userId}] ${msg}`,
    );
    void this.client.addReaction(channelId, triggerMessageId, "❌").catch(() => {});
    await this.postFinalChunks(channelId, triggerMessageId, progressMessageId, [`⚠️ ${msg}`]);
  }

  /**
   * Re-hydrates warm ACP daemon worker states and seamlessly reattaches (or delivers)
   * any in-flight/completed turns that ran across an `http.js` restart.
   */
  async reattachPendingTurns(): Promise<number> {
    if (!this.config.enabled || !this.acpDaemonClient || this.disposed) {
      return 0;
    }
    if (this.reattachInFlight) {
      return this.reattachInFlight;
    }
    const run = this.performReattachPendingTurns().finally(() => {
      if (this.reattachInFlight === run) {
        this.reattachInFlight = null;
      }
    });
    this.reattachInFlight = run;
    return run;
  }

  private async performReattachPendingTurns(): Promise<number> {
    if (!this.config.enabled || !this.acpDaemonClient || this.disposed) {
      return 0;
    }

    try {
      const workers = await this.acpDaemonClient.listWorkers();
      for (const w of workers) {
        if (w.workerKey.startsWith("main:")) {
          const userId = w.workerKey.slice("main:".length);
          const rt = this.userRuntimes.get(userId);
          if (rt?.acpClient instanceof RemoteAcpClient) {
            rt.acpClient.syncFromWorkerState(w);
          }
        } else if (w.workerKey.startsWith("thread:")) {
          const threadId = w.workerKey.slice("thread:".length);
          const entry = this.threads.sessions.get(threadId);
          const rt = entry ? this.userRuntimes.get(entry.owner_user_id) : undefined;
          if (rt && entry && w.connected) {
            const tr = this.threads.getOrCreateThreadRuntime(rt, threadId);
            if (tr.acpClient instanceof RemoteAcpClient) {
              tr.acpClient.syncFromWorkerState(w);
            }
            if (!w.busy) {
              this.threads.scheduleThreadIdleReap(tr);
            }
          }
        } else if (w.workerKey.startsWith("voice:")) {
          const userId = w.workerKey.slice("voice:".length);
          const rt = this.userRuntimes.get(userId);
          if (rt && w.connected) {
            const vc = this.voiceCoordinator.ensureVoiceAcpClient(rt);
            if (vc instanceof RemoteAcpClient) {
              vc.syncFromWorkerState(w);
            }
          }
        }
      }
    } catch (err) {
      this.log(
        `ACP daemon worker sync skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 0;
    }

    let pending: AcpTurnSummary[] = [];
    try {
      pending = await this.acpDaemonClient.listPendingTurns();
    } catch (err) {
      this.log(
        `Failed to query pending ACP daemon turns: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 0;
    }

    let reattached = 0;
    for (const turn of pending) {
      if (this.disposed || this.reattachedTurnIds.has(turn.turnId)) {
        continue;
      }
      const meta = turn.metadata;
      if (!meta || !meta.userId || !meta.channelId || !meta.triggerMessageId) {
        // Non-Discord turn (e.g. internal/fast-voice) — ack if already finished
        if (turn.status !== "running") {
          void this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
        }
        continue;
      }

      const runtime = this.userRuntimes.get(meta.userId);
      if (!runtime) {
        continue;
      }

      this.reattachedTurnIds.add(turn.turnId);
      reattached += 1;

      if (meta.progressMessageId) {
        // Protect this turn's progress message from cleanupStrandedProgressMessages()
        // without overwriting genuinely stranded entries still waiting in active-progress.json.
        this.registerActiveProgress(meta.channelId, meta.progressMessageId, meta.userId, false);
      }

      const threadId = meta.threadId || null;
      const threadEntry = threadId ? this.threads.sessions.get(threadId) : undefined;
      const threadRuntime = threadId
        ? this.threads.getOrCreateThreadRuntime(runtime, threadId)
        : undefined;

      this.log(
        `Reattaching ACP daemon turn ${turn.turnId.slice(0, 8)} (${turn.status}) for user=${meta.userId} channel=${meta.channelId}`,
      );

      void this.resumeDaemonTurn(runtime, threadRuntime, threadEntry, turn).finally(() => {
        this.reattachedTurnIds.delete(turn.turnId);
      });
    }

    this.daemonReattachSynced = true;
    return reattached;
  }

  private async resumeDaemonTurn(
    runtime: UserRuntime,
    threadRuntime: ThreadRuntime | undefined,
    threadEntry: PersistedThreadSession | undefined,
    turn: AcpTurnSummary,
  ): Promise<void> {
    const meta = turn.metadata!;
    const lane: ExecutionLane = threadRuntime ?? runtime;
    const remoteClient = lane.acpClient instanceof RemoteAcpClient ? lane.acpClient : null;
    const voiceOnlyTurn = Boolean(meta.voiceOnly);
    const voiceContext = meta.voiceContext ?? undefined;
    const scheduledContext = meta.scheduledContext ?? undefined;
    if (scheduledContext) this.scheduler?.resumePrompt(scheduledContext.taskId, meta.triggerMessageId);
    const restoreFallback = async () => {
      if (scheduledContext?.fallbackFrom && remoteClient && !this.disposed) {
        await this.modelController.restoreScheduledModel(
          remoteClient, this.modelController.getEffectiveModelSettings(runtime, threadEntry), scheduledContext,
        );
      }
    };
    const reportCancellation = async () => {
      if (scheduledContext && !this.disposed) {
        await this.reportScheduledFailure(scheduledContext, meta.channelId, meta.triggerMessageId, null, "Cancelled.");
      }
    };

    // Fast path: turn already finished while http.js was restarting!
    if (turn.status !== "running") {
      await restoreFallback();
      if (turn.sessionId) {
        if (threadEntry) {
          threadEntry.session_id = turn.sessionId;
        } else {
          runtime.sessionId = turn.sessionId;
        }
      }
      const progressMsgId = meta.progressMessageId ?? null;
      if (turn.status === "cancelled") {
        await reportCancellation();
        if (progressMsgId) {
          if (this.client.deleteMessage) {
            await this.client.deleteMessage(meta.channelId, progressMsgId).catch(() => {});
          }
          this.unregisterActiveProgress(progressMsgId);
        }
      } else if (turn.status === "failed") {
        await this.deliverPromptError({
          runtime,
          threadRuntime,
          channelId: meta.channelId,
          triggerMessageId: meta.triggerMessageId,
          progressMessageId: progressMsgId,
          backendLabel: "Copilot ACP",
          err: new Error(turn.error ?? "Turn failed while bridge was restarting"),
          scheduledContext,
        });
      } else if (turn.result) {
        await this.deliverPromptOutcome({
          runtime,
          threadRuntime,
          threadEntry,
          channelId: meta.channelId,
          triggerMessageId: meta.triggerMessageId,
          progressMessageId: progressMsgId,
          backendLabel: "Copilot ACP",
          timedOut: turn.result.timedOut,
          errorMessage: null,
          rawOutput: turn.result.text,
          voiceContext,
          voiceOnlyTurn,
          scheduledContext,
        });
      }
      if (!this.disposed && this.acpDaemonClient) {
        await this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
      }
      return;
    }

    // Still-running turn: mark lane busy & draining so queued messages wait cleanly until it completes
    if (!remoteClient) {
      return;
    }
    lane.busy = true;
    lane.draining = true;
    const triggerTypingSafe = () => {
      void this.client.triggerTyping(meta.channelId).catch(() => {});
    };
    triggerTypingSafe();
    const typingTimer = setInterval(triggerTypingSafe, this.typingIntervalMs);
    const abortController = new AbortController();

    const progress = new TurnProgressTracker({
      client: this.client,
      channelId: meta.channelId,
      triggerMessageId: meta.triggerMessageId,
      intervalMs: this.config.progressIntervalMs,
      emoji: this.config.progressEmoji,
      introEmoji: this.config.progressIntroEmoji,
      introDurationMs: this.config.progressIntroDurationMs,
      existingMessageId: meta.progressMessageId ?? null,
      startedAtMs: turn.startedAtMs,
      tokenProvider: this.tokenProvider,
      onMessageCreated: (msgId) => {
        this.registerActiveProgress(meta.channelId, msgId, runtime.userId);
        if (this.acpDaemonClient) {
          void this.acpDaemonClient
            .updateTurnMetadata(turn.turnId, { progressMessageId: msgId })
            .catch(() => {});
        }
      },
      onLog: (m) =>
        this.log(
          threadRuntime
            ? `[user:${runtime.userId}/thread:${threadRuntime.threadId}] ${m}`
            : `[user:${runtime.userId}] ${m}`,
        ),
    });

    const activeTurn: ActivePromptTurn = {
      channelId: meta.channelId,
      abortController,
      progress,
      interrupted: false,
      cleanupPromise: null,
    };
    lane.activeTurn = activeTurn;
    if (!voiceOnlyTurn) {
      progress.start();
    }

    let detachedDuringShutdown = false;
    try {
      const result = await remoteClient.attachTurn(turn.turnId, {
        fromIndex: 0,
        signal: abortController.signal,
        onProgress: (update) => progress.record(update),
      });
      if (threadEntry && remoteClient.currentSessionId) {
        threadEntry.session_id = remoteClient.currentSessionId;
      } else if (!threadEntry && remoteClient.currentSessionId) {
        runtime.sessionId = remoteClient.currentSessionId;
      }
      if (activeTurn.interrupted || result.cancelled) {
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        await reportCancellation();
        if (this.acpDaemonClient) {
          void this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
        }
        return;
      }
      const progressMessageId = await progress.finish();
      await this.deliverPromptOutcome({
        runtime,
        threadRuntime,
        threadEntry,
        channelId: meta.channelId,
        triggerMessageId: meta.triggerMessageId,
        progressMessageId,
        backendLabel: "Copilot ACP",
        timedOut: result.timedOut,
        errorMessage: null,
        rawOutput: result.text,
        voiceContext,
        voiceOnlyTurn,
        scheduledContext,
      });
      if (!this.disposed && this.acpDaemonClient) {
        await this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
      }
    } catch (err) {
      if (err instanceof AcpClientDetachedError) {
        detachedDuringShutdown = true;
        progress.stopTimer();
        return;
      }
      if (activeTurn.interrupted) {
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        await reportCancellation();
        if (this.acpDaemonClient) {
          void this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
        }
        return;
      }
      const progressMessageId = await progress.finish();
      if (!this.disposed) {
        await this.deliverPromptError({
          runtime,
          threadRuntime,
          channelId: meta.channelId,
          triggerMessageId: meta.triggerMessageId,
          progressMessageId,
          backendLabel: "Copilot ACP",
          err,
          scheduledContext,
        });
        if (this.acpDaemonClient) {
          void this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
        }
      }
    } finally {
      if (!detachedDuringShutdown) {
        await restoreFallback();
        await progress.finish();
      } else {
        progress.stopTimer();
      }
      clearInterval(typingTimer);
      if (lane.activeTurn === activeTurn) {
        lane.activeTurn = null;
      }
      lane.busy = false;
      lane.draining = false;
      if (!this.disposed && lane.queue.length > 0) {
        if (threadRuntime) {
          void this.drainThreadQueue(runtime, threadRuntime);
        } else {
          void this.drainUserQueue(runtime);
        }
      } else if (threadRuntime && this.threads.runtimes.get(threadRuntime.threadId) === threadRuntime) {
        this.threads.scheduleThreadIdleReap(threadRuntime);
      }
      this.resolveIdleWaiters();
    }
  }

  private async resolveJumpTargetInfo(
    channelId: string,
    preferredGuildId?: string | null,
  ): Promise<{ guildId: string | null; channelName: string | null }> {
    const trimmedGuild = preferredGuildId?.trim();
    let guildId: string | null =
      trimmedGuild && /^\d{17,22}$/.test(trimmedGuild) ? trimmedGuild : null;

    const known = this.threads.getKnownThreadInfoSync(channelId);
    if (!guildId) {
      const fromThread = known.entry?.guild_id ?? known.gatewayInfo?.guildId ?? null;
      if (fromThread && /^\d{17,22}$/.test(fromThread)) {
        guildId = fromThread;
      }
    }
    const rawKnownName = known.entry?.name ?? known.gatewayInfo?.name ?? null;
    let channelName: string | null = rawKnownName ? stripThreadPinPrefix(rawKnownName) : null;

    if ((!guildId || !channelName) && this.client.getChannel) {
      try {
        const ch = await this.client.getChannel(channelId);
        if (!guildId && ch.guild_id && /^\d{17,22}$/.test(ch.guild_id)) {
          guildId = ch.guild_id;
        }
        if (!channelName && ch.name?.trim()) {
          channelName = stripThreadPinPrefix(ch.name);
        }
      } catch {
        // Fall back to whatever info we already have
      }
    }
    return { guildId, channelName };
  }

  private async sendScheduledDmNotification(options: {
    ownerUserId: string;
    taskName: string;
    guildId?: string | null;
    channelId: string;
    messageId?: string | null;
    excerpt?: string;
  }): Promise<void> {
    if (this.disposed || !this.client.openDm) {
      return;
    }
    try {
      const dm = await this.client.openDm(options.ownerUserId);
      const { guildId, channelName } = await this.resolveJumpTargetInfo(
        options.channelId,
        options.guildId,
      );
      const link = guildId
        ? options.messageId
          ? `https://discord.com/channels/${guildId}/${options.channelId}/${options.messageId}`
          : `https://discord.com/channels/${guildId}/${options.channelId}`
        : `<#${options.channelId}>`;

      const header = `⏰ **${options.taskName}**`;
      const footer = channelName ? `🔗 ${link} **${channelName}**` : `🔗 ${link}`;
      const body = (options.excerpt ?? "").trim();
      let content: string;
      if (body) {
        const maxBodyLen = Math.max(100, MAX_MESSAGE_LENGTH - header.length - footer.length - 8);
        const truncated =
          body.length > maxBodyLen ? `${body.slice(0, maxBodyLen - 1).trimEnd()}…` : body;
        content = `${header}\n${truncated}\n\n${footer}`;
      } else {
        content = `${header}\n${footer}`;
      }
      await this.client.sendMessage(dm.channel_id, content, { suppressEmbeds: true });
    } catch (err) {
      this.log(
        `[user:${options.ownerUserId}] Failed to send scheduled DM notification for "${options.taskName}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async postFinalChunks(
    channelId: string,
    triggerMessageId: string | undefined,
    progressMessageId: string | null,
    chunks: string[],
    files?: RenderedTableFile[],
  ): Promise<string | null> {
    if (chunks.length === 0) {
      return null;
    }

    const hasFiles = Array.isArray(files) && files.length > 0;
    const filesChunkIdx = chunks.length - 1;
    let firstMessageId: string | null = null;

    if (progressMessageId) {
      // Delete the silent temporary progress message and send a fresh reply so Discord pings
      // the user right when the final answer arrives (message edits never trigger notifications).
      let deleted = false;
      try {
        if (this.client.deleteMessage) {
          try {
            await this.client.deleteMessage(channelId, progressMessageId);
            deleted = true;
          } catch (err) {
            this.log(
              `Failed to delete progress message; falling back to in-place edit: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        if (!deleted) {
          try {
            await this.client.editMessage(channelId, progressMessageId, chunks[0], {
              suppressEmbeds: true,
              files: hasFiles && filesChunkIdx === 0 ? files : undefined,
              replaceAttachments: true,
            });
            firstMessageId = progressMessageId;
          } catch (err) {
            this.log(
              `Failed to edit progress message with final reply; falling back to new reply: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      } finally {
        this.unregisterActiveProgress(progressMessageId);
      }
    }

    let delivered = true;
    for (let i = firstMessageId ? 1 : 0; i < chunks.length; i++) {
      const id = await this.safeSendReply(
        channelId,
        chunks[i],
        i === 0 ? triggerMessageId : undefined,
        hasFiles && i === filesChunkIdx ? files : undefined,
      );
      if (!id) delivered = false;
      if (i === 0) firstMessageId = id;
    }
    return delivered ? firstMessageId : null;
  }

  private nextProgressIntroText(): string | undefined {
    const pool = this.config.progressIntroTexts;
    if (!pool || pool.length === 0) {
      return undefined;
    }
    if (pool.length === 1) {
      return pool[0];
    }
    if (this.progressIntroBag.length === 0) {
      const shuffled = [...pool];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      // Avoid immediate back-to-back repeat across reshuffle boundary
      if (this.lastProgressIntroText && shuffled[shuffled.length - 1] === this.lastProgressIntroText) {
        [shuffled[0], shuffled[shuffled.length - 1]] = [shuffled[shuffled.length - 1], shuffled[0]];
      }
      this.progressIntroBag = shuffled;
    }
    const picked = this.progressIntroBag.pop()!;
    this.lastProgressIntroText = picked;
    return picked;
  }

  private async safeSendReply(
    channelId: string,
    content: string,
    replyToMessageId?: string,
    files?: RenderedTableFile[],
  ): Promise<string | null> {
    try {
      const sent = await this.client.sendMessage(channelId, content, {
        replyToMessageId,
        suppressEmbeds: true,
        files: files && files.length > 0 ? files : undefined,
      });
      return sent.id;
    } catch (err) {
      this.log(
        `Failed to post Discord reply: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }
}
