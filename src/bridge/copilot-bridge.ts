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
  DEFAULT_MODEL_REFRESH_COOLDOWN_MS,
  DEFAULT_MODEL_RESTART_ATTEMPTS,
  DEFAULT_MODEL_RESTART_DELAY_MS,
  DEFAULT_THREAD_ACP_IDLE_TIMEOUT_MS,
  DEFAULT_THREAD_BANNER_OPENING_WAIT_MS,
  DEFAULT_TYPING_INTERVAL_MS,
  downloadDiscordImagesForAcp,
  formatFairNukeTranscript,
  spawnCopilotCli,
  stripThreadPinPrefix,
  THREAD_PIN_EMOJI,
  withThreadPinPrefix,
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
  type PromptVoiceContext,
  type QueueItem,
  type ThreadRuntime,
  type UserRuntime,
} from "./bridge-helpers.js";
import {
  buildModelDiagnosticPrompt,
  collectRecentCopilotLogDiagnostics,
  isModelUnavailableError,
  isModelUnavailableReplyText,
  pickBestAvailableModel,
  type ModelOutageState,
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
import type { VoiceTranscriptEvent } from "../voice/bridge-voice.js";
import {
  redactToken,
  type CopilotBridgeConfig,
  type UserRole,
} from "../config.js";
import { CopilotAcpClient } from "../acp/copilot-acp.js";
import {
  DiscordApiError,
  isThreadChannelType,
  MAX_MESSAGE_LENGTH,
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

export {
  buildCopilotCliArgs,
  buildModelDiagnosticPrompt,
  buildSanitizedChildEnv,
  collectRecentCopilotLogDiagnostics,
  extractConciseSentences,
  formatBridgePrompt,
  formatFairNukeTranscript,
  formatProgressMessage,
  isModelUnavailableError,
  isModelUnavailableReplyText,
  pickBestAvailableModel,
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
  type ModelOutageState,
  type NukeSnapshotMessage,
  type PersistedProgressEntry,
  type ProgressState,
  type RolePermissionProfile,
  type RoleSandboxConfig,
};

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
  private readonly typingIntervalMs: number;
  private readonly clearNoticeAutoDeleteMs: number;
  private readonly threadAcpIdleTimeoutMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly fetchFn: typeof fetch;
  private readonly tablePngRenderer?: TablePngRenderer;
  private threadGateway?: BridgeThreadGateway;
  private readonly onLog?: (message: string) => void;

  private readonly channelIds: Set<string>;
  private readonly store: BridgeStore;
  private readonly threadSessions = new Map<string, PersistedThreadSession>();
  private readonly threadRuntimes = new Map<string, ThreadRuntime>();
  private readonly nonThreadChannelIds = new Set<string>();
  private readonly activeProgressEntries = new Map<string, PersistedProgressEntry>();
  private progressIntroBag: string[] = [];
  private lastProgressIntroText: string | null = null;
  private readonly unarchivingThreads = new Set<string>();
  private readonly renamingThreads = new Set<string>();
  private readonly noticeTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly lastTextChannelByGuild = new Map<string, string>();
  private readonly userRuntimes = new Map<string, UserRuntime>();
  private readonly primaryUserId: string | null;
  private readonly modelController: ModelController;
  private readonly voiceCoordinator: VoiceCoordinator;
  private readonly nukeController: NukeController;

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
    this.threadAcpIdleTimeoutMs = Math.max(
      0,
      options.threadAcpIdleTimeoutMs ?? DEFAULT_THREAD_ACP_IDLE_TIMEOUT_MS,
    );
    const modelRefreshCooldownMs =
      options.modelRefreshCooldownMs ?? DEFAULT_MODEL_REFRESH_COOLDOWN_MS;
    const modelRestartAttempts = Math.max(
      1,
      options.modelRestartAttempts ?? DEFAULT_MODEL_RESTART_ATTEMPTS,
    );
    const modelRestartDelayMs = Math.max(
      0,
      options.modelRestartDelayMs ?? DEFAULT_MODEL_RESTART_DELAY_MS,
    );
    this.baseEnv = options.baseEnv ?? process.env;
    this.fetchFn = options.fetchFn ?? fetch;
    this.acpDaemonClient =
      options.config.mode === "acp" && options.config.acpDaemonUrl?.trim()
        ? new AcpDaemonClient(options.config.acpDaemonUrl.trim(), this.fetchFn)
        : null;
    this.tablePngRenderer = options.tablePngRenderer;
    this.threadGateway = options.threadGateway;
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

    this.modelController = new ModelController({
      config: this.config,
      cliRunner: this.cliRunner,
      tokenProvider: this.tokenProvider,
      baseEnv: this.baseEnv,
      copilotLogsDir: options.copilotLogsDir,
      modelRefreshCooldownMs,
      modelRestartAttempts,
      modelRestartDelayMs,
      userRuntimes: this.userRuntimes,
      threadSessions: this.threadSessions,
      threadRuntimes: this.threadRuntimes,
      isDisposed: () => this.disposed,
      persistAllSessions: () => this.persistAllSessions(),
      persistAllSettings: () => this.persistAllSettings(),
      persistThreadSessions: () => this.persistThreadSessions(),
      enqueueUser: (rt, item) => this.enqueue(rt, item),
      enqueueThread: (rt, tr, item) => this.enqueueThread(rt, tr, item),
      postFinalChunks: (channelId, triggerMessageId, progressMessageId, chunks) =>
        this.postFinalChunks(channelId, triggerMessageId, progressMessageId, chunks),
      safeSendReply: (channelId, content, replyToMessageId) =>
        this.safeSendReply(channelId, content, replyToMessageId),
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
      isDisposed: () => this.disposed,
      isAcceptingNewEvents: () => this.acceptingNewEvents,
      ensureUserWorkingDir: (permissions) => this.ensureUserWorkingDir(permissions),
      enqueueUser: (rt, item) => this.enqueue(rt, item),
      safeSendReply: (channelId, content, replyToMessageId) =>
        this.safeSendReply(channelId, content, replyToMessageId),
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
      threadSessions: this.threadSessions,
      threadRuntimes: this.threadRuntimes,
      activeProgressEntries: this.activeProgressEntries,
      isDisposed: () => this.disposed,
      isAcceptingNewEvents: () => this.acceptingNewEvents,
      isChildThreadOf: (channelId, parentChannelId) =>
        this.isChildThreadOf(channelId, parentChannelId),
      interruptActiveTurn: (lane) => this.interruptActiveTurn(lane),
      dropQueuedPrompts: (lane) => this.dropQueuedPrompts(lane),
      disposeThreadRuntime: (threadId, reason) => this.disposeThreadRuntime(threadId, reason),
      persistThreadSessions: () => this.persistThreadSessions(),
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
      handleModelOutage: (
        rt,
        channelId,
        triggerMessageId,
        favoredModel,
        reason,
        progressId,
        actionKind,
      ) =>
        this.modelController.handleModelOutage(
          rt,
          channelId,
          triggerMessageId,
          favoredModel,
          reason,
          progressId,
          actionKind,
        ),
      safeSendReply: (channelId, content, replyToMessageId) =>
        this.safeSendReply(channelId, content, replyToMessageId),
      log: (m) => this.log(m),
    });

    if (this.config.enabled) {
      const persistedSettings = this.store.loadSettingsMap();
      const persistedSessions = this.store.loadSessionsMap();
      const persistedThreads = this.store.loadThreadSessionsMap();
      const legacySessionId = this.store.loadLegacySessionId();
      let sessionsDirty = false;

      for (const [tid, entry] of Object.entries(persistedThreads)) {
        this.threadSessions.set(tid, entry);
      }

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
          voiceModel: this.config.voiceModel ?? "gemini-3.8-flash",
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
          modelOutage: null,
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

  getStatus(): CopilotBridgeStatus {
    const users: CopilotBridgeUserStatus[] = Array.from(this.userRuntimes.values()).map((u) => {
      let threadBusy = false;
      let threadQueue = 0;
      for (const tr of this.threadRuntimes.values()) {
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
        model_outage: u.modelOutage
          ? {
              favored_model: u.modelOutage.favoredModel,
              reason: u.modelOutage.reason,
              available_models: [...u.modelOutage.availableModels],
              diagnostic_model: u.modelOutage.diagnosticModel,
            }
          : null,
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

    await this.cleanupStrandedProgressMessages().catch((err) => {
      this.log(
        `Stranded progress cleanup error: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    if (this.userRuntimes.size === 0 || this.config.mode !== "acp") {
      return;
    }

    // Pre-warm admin runtimes (or the sole configured user) so primary turns have zero cold start.
    // Non-admin users lazily warm their own isolated ACP process on their first message.
    const targets = Array.from(this.userRuntimes.values()).filter(
      (u) => u.role === "admin" || this.userRuntimes.size === 1,
    );

    for (const runtime of targets) {
      if (!runtime.acpClient || this.disposed) {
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
    this.threadGateway = threadGateway;
  }

  getThreadSessions(): PersistedThreadSession[] {
    return Array.from(this.threadSessions.values());
  }

  private persistThreadSessions(): void {
    const payload: Record<string, PersistedThreadSession> = {};
    for (const [tid, entry] of this.threadSessions.entries()) {
      payload[tid] = entry;
    }
    this.store.persistThreadSessions(payload);
  }

  private isAllowedParentOrChannel(channelId: string, parentId?: string | null): boolean {
    if (this.channelIds.size === 0) {
      return true;
    }
    if (this.channelIds.has(channelId)) {
      return true;
    }
    return Boolean(parentId && this.channelIds.has(parentId));
  }

  handleThreadCreate(thread: GatewayThreadInfo): void {
    if (!this.config.enabled || this.disposed || !thread.parentId) {
      return;
    }
    if (this.nukeController.isCarryingOverParent(thread.parentId)) {
      return;
    }
    if (!this.isAllowedParentOrChannel(thread.id, thread.parentId)) {
      return;
    }

    const existing = this.threadSessions.get(thread.id);
    if (existing) {
      existing.name = thread.name || existing.name;
      existing.archived = thread.archived;
      existing.parent_channel_id = thread.parentId;
      if (thread.autoArchiveDuration) {
        existing.auto_archive_duration = thread.autoArchiveDuration;
      }
      this.persistThreadSessions();
      return;
    }

    if (!thread.ownerId || !this.userRuntimes.has(thread.ownerId)) {
      return;
    }

    const ownerRt = this.userRuntimes.get(thread.ownerId);
    const nowIso = new Date().toISOString();
    const entry: PersistedThreadSession = {
      thread_id: thread.id,
      guild_id: thread.guildId,
      parent_channel_id: thread.parentId,
      owner_user_id: thread.ownerId,
      session_id: this.config.mode === "cli" ? randomUUID() : null,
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
    this.threadSessions.set(thread.id, entry);
    this.persistThreadSessions();
    this.log(
      `[user:${thread.ownerId}] Registered Copilot thread session for "${entry.name}" (${thread.id}, parent=${thread.parentId})`,
    );

    if (thread.newlyCreated === true) {
      this.nukeController.maybeStartThreadBannerInit(entry);
    }
  }

  handleThreadUpdate(thread: GatewayThreadInfo): void {
    if (!this.config.enabled || this.disposed) {
      return;
    }
    const existing = this.threadSessions.get(thread.id);
    if (!existing) {
      if (
        thread.parentId &&
        thread.ownerId &&
        this.userRuntimes.has(thread.ownerId) &&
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
      this.persistThreadSessions();
    }
    if (existing.pinned) {
      if (thread.archived) {
        void this.keepPinnedThreadActive(existing, "THREAD_UPDATE");
      } else if (thread.name) {
        const desiredName = withThreadPinPrefix(thread.name);
        if (thread.name.trim() !== desiredName) {
          void this.ensurePinnedThreadPrefix(existing, desiredName, "THREAD_UPDATE");
        }
      }
    } else if (thread.archived) {
      const tr = this.threadRuntimes.get(thread.id);
      if (tr && !tr.busy && !tr.draining && tr.queue.length === 0 && !tr.activeTurn) {
        this.disposeThreadRuntime(thread.id, "thread archived");
      }
    }
  }

  private async ensurePinnedThreadPrefix(
    entry: PersistedThreadSession,
    desiredName: string,
    reason: string,
  ): Promise<boolean> {
    if (!entry.pinned || this.disposed || !this.client.updateThread) {
      return false;
    }
    if (this.renamingThreads.has(entry.thread_id)) {
      return false;
    }
    this.renamingThreads.add(entry.thread_id);
    try {
      await this.client.updateThread(entry.thread_id, { name: desiredName });
      entry.name = desiredName;
      this.persistThreadSessions();
      this.log(
        `[user:${entry.owner_user_id}] Re-applied ${THREAD_PIN_EMOJI} prefix to pinned thread "${desiredName}" (${entry.thread_id}) via ${reason}`,
      );
      return true;
    } catch (err) {
      this.log(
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
    if (!entry.pinned || this.disposed || !this.client.updateThread) {
      return false;
    }
    if (this.unarchivingThreads.has(entry.thread_id)) {
      return false;
    }
    this.unarchivingThreads.add(entry.thread_id);
    try {
      try {
        await this.client.updateThread(entry.thread_id, {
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
        await this.client.updateThread(entry.thread_id, { archived: false });
      }
      entry.archived = false;
      this.persistThreadSessions();
      this.log(
        `[user:${entry.owner_user_id}] Auto-unarchived pinned thread "${entry.name}" (${entry.thread_id}) via ${reason}`,
      );
      return true;
    } catch (err) {
      const isNotFound =
        (err instanceof DiscordApiError && err.status === 404) ||
        (typeof (err as { status?: unknown })?.status === "number" &&
          (err as { status: number }).status === 404);
      if (isNotFound) {
        this.threadSessions.delete(entry.thread_id);
        this.persistThreadSessions();
        this.log(
          `Pruned deleted pinned thread "${entry.name}" (${entry.thread_id}) during ${reason}`,
        );
        return false;
      }
      this.log(
        `Failed to auto-unarchive pinned thread "${entry.name}" (${entry.thread_id}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    } finally {
      this.unarchivingThreads.delete(entry.thread_id);
    }
  }

  async reconcilePinnedThreads(): Promise<void> {
    if (!this.config.enabled || this.disposed) {
      return;
    }
    const pinnedEntries = Array.from(this.threadSessions.values()).filter((t) => t.pinned);
    for (const entry of pinnedEntries) {
      if (this.disposed) return;
      if (this.client.getChannel) {
        try {
          const ch = await this.client.getChannel(entry.thread_id);
          const isArchived = Boolean(ch.thread_metadata?.archived);
          const currentName = ch.name?.trim() || entry.name;
          const desiredName = withThreadPinPrefix(currentName);
          if (isArchived) {
            await this.keepPinnedThreadActive(entry, "startup reconciliation");
          } else if (entry.archived) {
            entry.archived = false;
            this.persistThreadSessions();
          }
          if (this.client.updateThread && currentName !== desiredName) {
            try {
              await this.client.updateThread(entry.thread_id, { name: desiredName });
              entry.name = desiredName;
              this.persistThreadSessions();
            } catch (renameErr) {
              this.log(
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
            this.threadSessions.delete(entry.thread_id);
            this.persistThreadSessions();
            this.log(
              `Pruned deleted pinned thread "${entry.name}" (${entry.thread_id}) on startup reconciliation`,
            );
          } else {
            this.log(
              `Failed to check pinned thread "${entry.name}" (${entry.thread_id}) on startup: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      } else if (entry.archived) {
        await this.keepPinnedThreadActive(entry, "startup reconciliation");
      }
    }
  }

  private async handlePinThreadCommand(
    event: DiscordEventRecord,
    threadEntry: PersistedThreadSession | null,
    pin: boolean,
  ): Promise<void> {
    if (!threadEntry) {
      await this.safeSendReply(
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
      if (this.client.updateThread) {
        try {
          await this.client.updateThread(threadEntry.thread_id, {
            archived: false,
            autoArchiveDuration: 10080,
            ...(threadEntry.name !== desiredName ? { name: desiredName } : {}),
          });
          threadEntry.auto_archive_duration = 10080;
          threadEntry.name = desiredName;
          timerNote = " (7-day timer + silent auto-unarchive)";
        } catch (err) {
          this.log(
            `Failed to bump auto_archive_duration while pinning thread ${threadEntry.thread_id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          timerNote = " (silent auto-unarchive active)";
        }
      }
      this.persistThreadSessions();
      await this.safeSendReply(
        event.channel_id,
        `📌 Pinned **${stripThreadPinPrefix(threadEntry.name)}** — Teto will keep it unarchived${timerNote} and always carry it over across \`!nuke\`.`,
        event.id,
      );
      return;
    }

    const wasPinned = Boolean(threadEntry.pinned);
    delete threadEntry.pinned;
    const unpinnedName = stripThreadPinPrefix(threadEntry.name);
    if (this.client.updateThread && unpinnedName !== threadEntry.name) {
      try {
        await this.client.updateThread(threadEntry.thread_id, { name: unpinnedName });
        threadEntry.name = unpinnedName;
      } catch (err) {
        this.log(
          `Failed to strip pin prefix on thread ${threadEntry.thread_id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    this.persistThreadSessions();
    await this.safeSendReply(
      event.channel_id,
      wasPinned
        ? `Unpinned thread **${threadEntry.name}** — it will archive normally when inactive.`
        : `Thread **${threadEntry.name}** is not pinned.`,
      event.id,
    );
  }

  handleThreadDelete(thread: { id: string; guildId: string; parentId: string | null }): void {
    this.disposeThreadRuntime(thread.id, "thread deleted");
    if (this.threadSessions.delete(thread.id)) {
      this.persistThreadSessions();
      this.log(`Removed deleted thread session mapping for ${thread.id}`);
    }
  }

  getThreadRuntimeStatus(threadId: string): {
    connected: boolean;
    pid: number | null;
    busy: boolean;
    queue_length: number;
  } | null {
    const tr = this.threadRuntimes.get(threadId);
    if (!tr) return null;
    return {
      connected: tr.acpClient ? tr.acpClient.connected : false,
      pid: tr.acpClient ? tr.acpClient.pid : null,
      busy: tr.busy,
      queue_length: tr.queue.length,
    };
  }

  private getKnownThreadInfoSync(channelId: string): {
    isThread: boolean;
    entry?: PersistedThreadSession;
    gatewayInfo?: GatewayThreadInfo;
  } {
    const entry = this.threadSessions.get(channelId);
    const gatewayInfo = this.threadGateway?.getThreadInfo(channelId) ?? undefined;
    if (entry || gatewayInfo) {
      return { isThread: true, entry, gatewayInfo };
    }
    return { isThread: false };
  }

  private ensureThreadSessionRecord(
    threadId: string,
    guildId: string,
    parentChannelId: string,
    ownerUserId: string,
    meta: { name?: string; type?: number; autoArchiveDuration?: number | null; archived?: boolean },
  ): PersistedThreadSession {
    const existing = this.threadSessions.get(threadId);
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
        this.persistThreadSessions();
      }
      return existing;
    }

    const ownerRt = this.userRuntimes.get(ownerUserId);
    const nowIso = new Date().toISOString();
    const created: PersistedThreadSession = {
      thread_id: threadId,
      guild_id: guildId,
      parent_channel_id: parentChannelId,
      owner_user_id: ownerUserId,
      session_id: this.config.mode === "cli" ? randomUUID() : null,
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
    this.threadSessions.set(threadId, created);
    this.persistThreadSessions();
    return created;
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

    const known = this.getKnownThreadInfoSync(event.channel_id);
    if (!known.isThread) {
      const shouldProbeChannel =
        Boolean(this.client.getChannel) && !this.nonThreadChannelIds.has(event.channel_id);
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
    if (!this.isAllowedParentOrChannel(event.channel_id, parentId)) {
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
      this.ensureThreadSessionRecord(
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
          if (!this.isAllowedParentOrChannel(event.channel_id, parentId)) {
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
          threadEntry = this.ensureThreadSessionRecord(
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
          this.nonThreadChannelIds.add(event.channel_id);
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
    const isExplicitControlCmd =
      initialLowerCmd === "!status" ||
      initialLowerCmd === "!model" ||
      initialLowerCmd.startsWith("!model ") ||
      initialLowerCmd === "!reset" ||
      initialLowerCmd.startsWith("!reset ") ||
      initialLowerCmd === "!stop" ||
      initialLowerCmd === "!cancel" ||
      initialLowerCmd === "!join" ||
      initialLowerCmd.startsWith("!join ") ||
      initialLowerCmd === "!leave" ||
      initialLowerCmd === "!dc" ||
      initialLowerCmd === "!disconnect" ||
      initialLowerCmd === "!voice" ||
      initialLowerCmd.startsWith("!voice ") ||
      initialLowerCmd === "!vc" ||
      initialLowerCmd.startsWith("!vc ") ||
      initialLowerCmd === "!say" ||
      initialLowerCmd.startsWith("!say ") ||
      initialLowerCmd === "!nuke" ||
      initialLowerCmd.startsWith("!nuke ") ||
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

    this.dispatchResolvedEvent(event, runtime, botUserId, botRoleIds, threadEntry);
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

    if (lowerCmd === "!status") {
      void this.replyStatus(effectiveEvent, runtime, threadEntry);
      return;
    }

    if (lowerCmd === "!model" || lowerCmd.startsWith("!model ")) {
      this.modelController.handleModelCommand(effectiveEvent, runtime, cleanedText, threadEntry);
      return;
    }

    if (lowerCmd === "!sandbox reset" || lowerCmd === "!reset sandbox") {
      this.enqueue(runtime, { kind: "reset_sandbox", event: effectiveEvent });
      return;
    }

    if (lowerCmd === "!reset" || lowerCmd.startsWith("!reset ")) {
      if (threadEntry) {
        const tr = this.getOrCreateThreadRuntime(runtime, threadEntry.thread_id);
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
        const tr = this.threadRuntimes.get(threadEntry.thread_id);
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
      lowerCmd === "!join" ||
      lowerCmd.startsWith("!join ") ||
      lowerCmd === "!leave" ||
      lowerCmd === "!dc" ||
      lowerCmd === "!disconnect" ||
      lowerCmd === "!voice" ||
      lowerCmd.startsWith("!voice ") ||
      lowerCmd === "!vc" ||
      lowerCmd.startsWith("!vc ") ||
      lowerCmd === "!say" ||
      lowerCmd.startsWith("!say ")
    ) {
      void this.voiceCoordinator.handleVoiceCommand(effectiveEvent, runtime, cleanedText);
      return;
    }

    if (lowerCmd === "!pin" || lowerCmd === "!unpin") {
      void this.handlePinThreadCommand(effectiveEvent, threadEntry, lowerCmd === "!pin");
      return;
    }

    if (lowerCmd === "!nuke" || lowerCmd.startsWith("!nuke ")) {
      const keepInstructions = cleanedText.slice("!nuke".length).trim();
      void this.nukeController.handleNukeCommand(
        effectiveEvent,
        runtime,
        botUserId,
        keepInstructions || undefined,
        threadEntry,
      );
      return;
    }

    let promptText = cleanedText;
    let forceQueue = false;
    if (lowerCmd === "!queue" || lowerCmd.startsWith("!queue ")) {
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
        "Mention me with a message (or create a Discord thread for a separate session), or use `!status`, `!pin`, `!unpin`, `!join`, `!leave`, `!voice`, `!say <text>`, `!model`, `!stop`, `!queue <msg>`, `!nuke`, or `!reset`.",
        effectiveEvent.id,
      );
      return;
    }

    const interruptByDefault = this.config.interruptOnNewMessage !== false;

    if (threadEntry) {
      const tr = this.getOrCreateThreadRuntime(runtime, threadEntry.thread_id);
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

  handleGuildVoiceStatesLoaded(
    guildId: string,
    voiceStates: ReadonlyArray<{ userId: string; channelId: string }>,
  ): void {
    this.voiceCoordinator.handleGuildVoiceStatesLoaded(guildId, voiceStates);
  }

  handleVoiceStateChange(change: GatewayVoiceStateChangeEvent): void {
    this.voiceCoordinator.handleVoiceStateChange(change);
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
    for (const tr of this.threadRuntimes.values()) {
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
    for (const tr of this.threadRuntimes.values()) {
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
    this.threadRuntimes.clear();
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
      if (lane.queue[i].kind === "prompt") {
        lane.queue.splice(i, 1);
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

  private registerActiveProgress(channelId: string, messageId: string, userId: string): void {
    this.activeProgressEntries.set(messageId, {
      channel_id: channelId,
      message_id: messageId,
      user_id: userId,
      started_at: new Date().toISOString(),
    });
    this.persistActiveProgressEntries();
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

    const threadEntry = this.threadSessions.get(threadId);
    const effectiveSettings = this.modelController.getEffectiveModelSettings(runtime, threadEntry);
    const logLabel = `user:${runtime.userId}/thread:${threadId}`;
    if (this.acpDaemonClient) {
      return new RemoteAcpClient({
        daemon: this.acpDaemonClient,
        workerKey: `thread:${threadId}`,
        spec: this.buildWorkerSpecForUser(runtime, logLabel, threadEntry),
        onSessionIdChanged: (newSessionId) => {
          const entry = this.threadSessions.get(threadId);
          if (entry && entry.session_id !== newSessionId) {
            entry.session_id = newSessionId;
            this.persistThreadSessions();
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
        const entry = this.threadSessions.get(threadId);
        if (entry && entry.session_id !== newSessionId) {
          entry.session_id = newSessionId;
          this.persistThreadSessions();
        }
      },
      onLog: (msg) => this.log(`[${logLabel}] ${msg}`),
    });
  }

  private getOrCreateThreadRuntime(runtime: UserRuntime, threadId: string): ThreadRuntime {
    let tr = this.threadRuntimes.get(threadId);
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
      this.threadRuntimes.set(threadId, tr);
    }
    if (tr.idleTimer) {
      clearTimeout(tr.idleTimer);
      tr.idleTimer = null;
    }
    if (this.config.mode === "acp" && !tr.acpClient) {
      tr.acpClient = this.createAcpClientForThread(runtime, threadId);
    }
    return tr;
  }

  private scheduleThreadIdleReap(tr: ThreadRuntime): void {
    if (tr.idleTimer) {
      clearTimeout(tr.idleTimer);
      tr.idleTimer = null;
    }
    if (this.disposed || this.threadAcpIdleTimeoutMs <= 0) {
      return;
    }
    tr.idleTimer = setTimeout(() => {
      tr.idleTimer = null;
      if (this.disposed || tr.busy || tr.draining || tr.queue.length > 0 || tr.activeTurn) {
        return;
      }
      this.disposeThreadRuntime(tr.threadId, "idle timeout");
    }, this.threadAcpIdleTimeoutMs);
    tr.idleTimer.unref();
  }

  private disposeThreadRuntime(threadId: string, reason: string): void {
    const tr = this.threadRuntimes.get(threadId);
    if (!tr) {
      return;
    }
    if (tr.idleTimer) {
      clearTimeout(tr.idleTimer);
      tr.idleTimer = null;
    }
    tr.queue.length = 0;
    if (tr.activeTurn) {
      this.interruptActiveTurn(tr);
      tr.activeTurn = null;
    }
    const hadAcp = Boolean(tr.acpClient);
    if (tr.acpClient?.destroy) {
      tr.acpClient.destroy();
    } else {
      tr.acpClient?.stop();
    }
    tr.acpClient = null;
    this.threadRuntimes.delete(threadId);
    if (hadAcp) {
      this.log(`[user:${tr.userId}/thread:${threadId}] Stopped thread ACP process (${reason})`);
    }
  }

  private isAllIdle(): boolean {
    if (this.nukeController.hasPendingThreadInits()) {
      return false;
    }
    for (const runtime of this.userRuntimes.values()) {
      if (runtime.draining || runtime.busy || runtime.queue.length > 0) {
        return false;
      }
    }
    for (const tr of this.threadRuntimes.values()) {
      if (tr.draining || tr.busy || tr.queue.length > 0) {
        return false;
      }
    }
    return true;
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
          } else {
            await this.executePrompt(
              runtime,
              item.event,
              item.cleanedText,
              item.voiceContext,
            );
          }
        } catch (err) {
          const safe = redactToken(
            err instanceof Error ? err.message : String(err),
            this.tokenProvider?.(),
          );
          runtime.lastError = safe;
          this.log(`[user:${runtime.userId}] Unexpected bridge turn error: ${safe}`);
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
              this.threadSessions.get(tr.threadId),
            );
          } else if (item.kind === "prompt") {
            await this.executePrompt(
              runtime,
              item.event,
              item.cleanedText,
              item.voiceContext,
              tr,
            );
          }
        } catch (err) {
          const safe = redactToken(
            err instanceof Error ? err.message : String(err),
            this.tokenProvider?.(),
          );
          tr.lastError = safe;
          runtime.lastError = safe;
          this.log(`[user:${runtime.userId}/thread:${tr.threadId}] Unexpected thread turn error: ${safe}`);
        } finally {
          tr.busy = false;
        }
      }
    } finally {
      tr.draining = false;
      tr.busy = false;
      if (this.threadRuntimes.get(tr.threadId) === tr && tr.queue.length === 0) {
        this.scheduleThreadIdleReap(tr);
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

  private isChildThreadOf(channelId: string, parentChannelId: string): boolean {
    const mapped = this.threadSessions.get(channelId);
    if (mapped) {
      return mapped.parent_channel_id === parentChannelId;
    }
    const gw = this.threadGateway?.getThreadInfo(channelId);
    if (gw) {
      return gw.parentId === parentChannelId;
    }
    return false;
  }

  private async replyStatus(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    threadEntry?: PersistedThreadSession | null,
  ): Promise<void> {
    const tr = threadEntry ? this.threadRuntimes.get(threadEntry.thread_id) : undefined;
    const lane: ExecutionLane = threadEntry ? (tr ?? { acpClient: null, queue: [], busy: false, draining: false, activeTurn: null }) : runtime;
    const connected = lane.acpClient ? lane.acpClient.connected : false;
    const pid = lane.acpClient ? lane.acpClient.pid : null;
    const accessSummary =
      runtime.role === "admin"
        ? runtime.permissions.allowAll
          ? "full PC access (`--allow-all`)"
          : runtime.permissions.allowAllTools
            ? "admin (`--allow-all-tools`)"
            : "admin"
        : runtime.permissions.sandboxMode === "docker" && runtime.permissions.sandbox
          ? `docker sandbox (${runtime.permissions.sandbox.dockerBackend === "wsl" ? `wsl:${runtime.permissions.sandbox.wslDistro}` : "desktop"}, \`${runtime.permissions.sandbox.containerName}\`, network: \`${runtime.permissions.sandbox.network}\`, ${runtime.permissions.sandbox.cpus} CPU / ${runtime.permissions.sandbox.memory} RAM / ${runtime.permissions.sandbox.diskLimitMb} MB disk)`
          : "restricted (no local shell/files/host MCP)";

    const userActiveThreads = Array.from(this.threadSessions.values()).filter(
      (t) => t.owner_user_id === runtime.userId && (!t.archived || t.pinned),
    ).length;
    const userPinnedThreads = Array.from(this.threadSessions.values()).filter(
      (t) => t.owner_user_id === runtime.userId && t.pinned,
    ).length;
    const userWarmThreadWorkers = Array.from(this.threadRuntimes.values()).filter(
      (t) => t.userId === runtime.userId && Boolean(t.acpClient?.connected),
    ).length;

    const sessionLine = threadEntry
      ? `- Thread session: **${stripThreadPinPrefix(threadEntry.name)}**${threadEntry.pinned ? " (📌 pinned)" : ""} (\`${threadEntry.session_id ?? "new on first message"}\`) · owner: <@${threadEntry.owner_user_id}>`
      : `- Main session ID: \`${runtime.sessionId ?? "none"}\` · active threads: \`${userActiveThreads}\`${userPinnedThreads > 0 ? ` (📌 \`${userPinnedThreads}\` pinned)` : ""}${userWarmThreadWorkers > 0 ? ` · warm thread ACPs: \`${userWarmThreadWorkers}\`` : ""}`;

    const modeSuffix =
      this.config.mode === "acp"
        ? threadEntry && !tr?.acpClient
          ? " (dedicated thread ACP: `idle/lazy`)"
          : ` (connected: \`${connected}\`, pid: \`${pid ?? "none"}\`)`
        : "";

    const effectiveSettings = this.modelController.getEffectiveModelSettings(runtime, threadEntry);
    const lines = [
      `**Copilot Bridge Status**`,
      `- Role: \`${runtime.role}\` — ${accessSummary}`,
      `- Mode: \`${this.config.mode}\`${modeSuffix}`,
      sessionLine,
      `- Model: \`${effectiveSettings.model ?? "CLI default"}\``,
      `- Reasoning effort: \`${effectiveSettings.reasoningEffort ?? "CLI default"}\``,
      `- Context tier: \`${effectiveSettings.contextTier ?? "CLI default"}\``,
      `- Allow all: \`${runtime.permissions.allowAll}\``,
      `- Busy: \`${lane.busy}\``,
      `- Queue length: \`${lane.queue.length}\``,
      `- Processed turns: \`${runtime.processedCount}\``,
    ];
    if (runtime.modelOutage) {
      lines.push(
        `- ⚠️ Model outage (paused): \`${runtime.modelOutage.favoredModel}\` unavailable — ${runtime.modelOutage.reason.slice(0, 140)}`,
      );
    }
    const lastError = (threadEntry ? tr?.lastError : null) ?? runtime.lastError;
    if (lastError) {
      lines.push(`- Last error: ${lastError.slice(0, 200)}`);
    }
    if (runtime.permissions.canViewAllUsers && this.userRuntimes.size > 1) {
      const userList = Array.from(this.userRuntimes.values())
        .map((u) => `\`${u.userId}\` (${u.role}, session: \`${u.sessionId ?? "pending"}\`)`)
        .join(", ");
      lines.push(`- Users (${this.userRuntimes.size}): ${userList}`);
    }
    await this.safeSendReply(event.channel_id, lines.join("\n"), event.id);
  }

  private async executeReset(
    runtime: UserRuntime,
    event: DiscordEventRecord,
    threadRuntime?: ThreadRuntime,
  ): Promise<void> {
    const threadEntry = threadRuntime ? this.threadSessions.get(threadRuntime.threadId) : undefined;

    if (threadRuntime && threadEntry) {
      let newSessionId: string;
      if (this.config.mode === "acp" && threadRuntime.acpClient) {
        newSessionId = await threadRuntime.acpClient.resetSession();
      } else {
        newSessionId = randomUUID();
      }
      threadEntry.session_id = newSessionId;
      threadEntry.last_used_at = new Date().toISOString();
      this.persistThreadSessions();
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
  ): Promise<void> {
    const threadEntry = threadRuntime ? this.threadSessions.get(threadRuntime.threadId) : undefined;
    const lane: ExecutionLane = threadRuntime ?? runtime;
    // Check model health BEFORE showing progress or sending any user chat to a broken model
    const gate = await this.modelController.guardModelHealthBeforeAction(
      runtime,
      event.channel_id,
      event.id,
      "chat",
      null,
    );
    if (!gate.ok) {
      return;
    }

    const useAcp = this.config.mode === "acp" && Boolean(lane.acpClient);
    const backendLabel = useAcp ? "Copilot ACP" : "Copilot CLI";

    if (!useAcp) {
      if (threadEntry) {
        if (!threadEntry.session_id) {
          threadEntry.session_id = randomUUID();
          this.persistThreadSessions();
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
    const voiceOnlyTurn = Boolean(voiceContext && this.config.voicePostToText !== true);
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
    };

    let detachedDuringShutdown = false;

    try {
      let timedOut = false;
      let cancelled = false;
      let errorMessage: string | null = null;
      let rawOutput = "";

      if (useAcp && lane.acpClient) {
        const acpImages = await downloadDiscordImagesForAcp(
          event,
          this.fetchFn,
          (m) => this.log(m),
          abortController.signal,
        );
        const preferredSid = threadEntry ? threadEntry.session_id : runtime.sessionId;
        const result = await lane.acpClient.prompt(prompt, {
          preferredSessionId: preferredSid,
          timeoutMs: this.config.timeoutMs,
          signal: abortController.signal,
          images: acpImages.length > 0 ? acpImages : undefined,
          onProgress: (update) => progress.record(update),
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
          this.persistThreadSessions();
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
        const effectiveCliSettings = this.modelController.getEffectiveModelSettings(
          runtime,
          threadEntry,
        );
        const cliArgs = [
          ...invocation.prefixArgs,
          ...buildCopilotCliArgs({
            sessionId: activeCliSessionId,
            prompt,
            model: effectiveCliSettings.model,
            reasoningEffort: effectiveCliSettings.reasoningEffort,
            contextTier: effectiveCliSettings.contextTier,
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
          this.persistThreadSessions();
        }
      }

      if (activeTurn.interrupted || cancelled) {
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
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
    } = params;

    runtime.lastRunAt = new Date().toISOString();
    runtime.processedCount += 1;
    if (threadEntry) {
      threadEntry.last_used_at = new Date().toISOString();
      this.persistThreadSessions();
    } else if (runtime.sessionId) {
      this.persistAllSessions();
    }

    if (this.disposed) {
      return;
    }

    if (timedOut) {
      const timeoutSeconds = Math.round(this.config.timeoutMs / 1000);
      const msg = `${backendLabel} timed out after ${timeoutSeconds}s.`;
      runtime.lastError = msg;
      this.log(`[user:${runtime.userId}] ${msg}`);
      void this.client.addReaction(channelId, triggerMessageId, "❌").catch(() => {});
      await this.postFinalChunks(channelId, triggerMessageId, progressMessageId, [`⚠️ ${msg}`]);
      return;
    }

    if (errorMessage) {
      if (isModelUnavailableError(errorMessage)) {
        await this.modelController.handleModelOutage(
          runtime,
          channelId,
          triggerMessageId,
          runtime.activeModel ?? "configured default",
          errorMessage,
          progressMessageId,
          "chat",
        );
        return;
      }
      runtime.lastError = errorMessage;
      this.log(`[user:${runtime.userId}] ${errorMessage}`);
      void this.client.addReaction(channelId, triggerMessageId, "❌").catch(() => {});
      await this.postFinalChunks(channelId, triggerMessageId, progressMessageId, [
        `⚠️ ${errorMessage}`,
      ]);
      return;
    }

    const sanitizedOut = redactToken(rawOutput.trim(), this.tokenProvider?.());
    if (isModelUnavailableReplyText(sanitizedOut)) {
      await this.modelController.handleModelOutage(
        runtime,
        channelId,
        triggerMessageId,
        runtime.activeModel ?? "configured default",
        sanitizedOut,
        progressMessageId,
        "chat",
      );
      return;
    }

    runtime.lastError = null;
    if (!sanitizedOut) {
      await this.postFinalChunks(channelId, triggerMessageId, progressMessageId, [
        "(Copilot completed with no text output.)",
      ]);
      return;
    }

    // Start TTS immediately and log audit output to VC's built-in text chat for voice turns
    if (voiceContext) {
      this.voiceCoordinator.speakMainReply(voiceContext, runtime, sanitizedOut);
    }

    const formatted = await formatDiscordTables(sanitizedOut, {
      renderPng: this.tablePngRenderer,
      onLog: (m) => this.log(`[user:${runtime.userId}] ${m}`),
    });

    // Voice stays in voice: skip posting text unless voicePostToText is enabled or the answer
    // contains visual/written content (code blocks, links, or rendered table attachments).
    const hasVisualContent =
      formatted.files.length > 0 ||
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

    const chunks = formatted.text
      ? splitDiscordMessage(formatted.text, MAX_MESSAGE_LENGTH)
      : formatted.files.length > 0
        ? [""]
        : [];
    await this.postFinalChunks(
      channelId,
      voiceOnlyTurn ? undefined : triggerMessageId,
      progressMessageId,
      chunks,
      formatted.files.length > 0 ? formatted.files : undefined,
    );
  }

  private async deliverPromptError(params: {
    runtime: UserRuntime;
    threadRuntime?: ThreadRuntime;
    channelId: string;
    triggerMessageId: string;
    progressMessageId: string | null;
    backendLabel: string;
    err: unknown;
  }): Promise<void> {
    const {
      runtime,
      threadRuntime,
      channelId,
      triggerMessageId,
      progressMessageId,
      backendLabel,
      err,
    } = params;

    runtime.lastRunAt = new Date().toISOString();
    runtime.processedCount += 1;
    const safeErr = redactToken(
      err instanceof Error ? err.message : String(err),
      this.tokenProvider?.(),
    ).slice(0, 300);
    if (isModelUnavailableError(safeErr)) {
      await this.modelController.handleModelOutage(
        runtime,
        channelId,
        triggerMessageId,
        runtime.activeModel ?? "configured default",
        safeErr,
        progressMessageId,
        "chat",
      );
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
          const entry = this.threadSessions.get(threadId);
          const rt = entry ? this.userRuntimes.get(entry.owner_user_id) : undefined;
          if (rt && entry && w.connected) {
            const tr = this.getOrCreateThreadRuntime(rt, threadId);
            if (tr.acpClient instanceof RemoteAcpClient) {
              tr.acpClient.syncFromWorkerState(w);
            }
            if (!w.busy) {
              this.scheduleThreadIdleReap(tr);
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
        this.registerActiveProgress(meta.channelId, meta.progressMessageId, meta.userId);
      }

      const threadId = meta.threadId || null;
      const threadEntry = threadId ? this.threadSessions.get(threadId) : undefined;
      const threadRuntime = threadId ? this.getOrCreateThreadRuntime(runtime, threadId) : undefined;

      this.log(
        `Reattaching ACP daemon turn ${turn.turnId.slice(0, 8)} (${turn.status}) for user=${meta.userId} channel=${meta.channelId}`,
      );

      void this.resumeDaemonTurn(runtime, threadRuntime, threadEntry, turn).finally(() => {
        this.reattachedTurnIds.delete(turn.turnId);
      });
    }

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

    // Fast path: turn already finished while http.js was restarting!
    if (turn.status !== "running") {
      if (turn.sessionId) {
        if (threadEntry) {
          threadEntry.session_id = turn.sessionId;
        } else {
          runtime.sessionId = turn.sessionId;
        }
      }
      const progressMsgId = meta.progressMessageId ?? null;
      if (turn.status === "cancelled") {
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
        });
      }
      if (!this.disposed && this.acpDaemonClient) {
        await this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
      }
      return;
    }

    // Still-running turn: mark lane busy, resume progress tracker & stream until completion
    if (!remoteClient) {
      return;
    }
    lane.busy = true;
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
        });
        if (this.acpDaemonClient) {
          void this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
        }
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
      lane.busy = false;
      if (threadRuntime && this.threadRuntimes.get(threadRuntime.threadId) === threadRuntime) {
        this.scheduleThreadIdleReap(threadRuntime);
      }
      this.resolveIdleWaiters();
    }
  }

  private async postFinalChunks(
    channelId: string,
    triggerMessageId: string | undefined,
    progressMessageId: string | null,
    chunks: string[],
    files?: RenderedTableFile[],
  ): Promise<void> {
    if (chunks.length === 0) {
      return;
    }

    const hasFiles = Array.isArray(files) && files.length > 0;
    const filesChunkIdx = chunks.length - 1;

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

        if (deleted) {
          for (let i = 0; i < chunks.length; i++) {
            await this.safeSendReply(
              channelId,
              chunks[i],
              i === 0 ? triggerMessageId : undefined,
              hasFiles && i === filesChunkIdx ? files : undefined,
            );
          }
          return;
        }

        let edited = false;
        try {
          await this.client.editMessage(
            channelId,
            progressMessageId,
            chunks[0],
            hasFiles && filesChunkIdx === 0 ? { files, replaceAttachments: true } : undefined,
          );
          edited = true;
        } catch (err) {
          this.log(
            `Failed to edit progress message with final reply; falling back to new reply: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!edited) {
          await this.safeSendReply(
            channelId,
            chunks[0],
            triggerMessageId,
            hasFiles && filesChunkIdx === 0 ? files : undefined,
          );
        }
        for (let i = 1; i < chunks.length; i++) {
          await this.safeSendReply(
            channelId,
            chunks[i],
            undefined,
            hasFiles && i === filesChunkIdx ? files : undefined,
          );
        }
      } finally {
        this.unregisterActiveProgress(progressMessageId);
      }
      return;
    }

    for (let i = 0; i < chunks.length; i++) {
      await this.safeSendReply(
        channelId,
        chunks[i],
        i === 0 ? triggerMessageId : undefined,
        hasFiles && i === filesChunkIdx ? files : undefined,
      );
    }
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
  ): Promise<void> {
    try {
      await this.client.sendMessage(channelId, content, {
        replyToMessageId,
        files: files && files.length > 0 ? files : undefined,
      });
    } catch (err) {
      this.log(
        `Failed to post Discord reply: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
