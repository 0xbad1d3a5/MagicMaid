import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type {
  AcpClientLike,
  AcpTurnMetadata,
  AcpTurnSummary,
  AcpWorkerSpec,
  AcpWorkerState,
} from "../acp/acp-daemon-protocol.js";
import {
  buildSideQuestionCliArgs,
  buildSideQuestionPrompt,
  buildSideQuestionWorkerSpec,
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
  type HeldQueues,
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
import { ModelController, type ModelDisplay } from "./bridge-models.js";
import { ModelOptionsStore, readModelOptions } from "./model-options.js";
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
import type { AcpImageAttachment, AcpPromptResult } from "../acp/copilot-acp.js";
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
import { readTurnCredits, resolveSessionStoreDbPath } from "../dashboard/copilot-usage.js";
import {
  describeAutomation, formatMetric, parseReview, PLAN_MARKER,
  SCHEDULE_NO_REPLY, type RunMetric,
} from "../scheduler/automation.js";
import { prepareRun, validateReview } from "../scheduler/collectors.js";
import {
  formatSchedulesListForDiscord,
  Scheduler,
  type PromptDispatch,
  type ScheduleChannelResolution,
  type ScheduledTask,
} from "../scheduler/scheduler.js";
import { JobApiError, JobManager } from "../jobs/job-manager.js";
import { laneKeyForMain, laneKeyForThread, type JobRequestRecord } from "../jobs/job-types.js";
import {
  JOBS_ADMIN_RUN_TOOL_NAME,
  JOBS_MCP_TOOL_NAMES,
  TETO_MCP_SERVER_NAME,
} from "../jobs/job-tools.js";
import { DISCORD_MCP_SERVER_NAME } from "../mcp/server.js";
import { ensureGitBoundary, InstructionsController, InstructionStore } from "./bridge-instructions.js";
import { resolveDistEntrypoint } from "../paths.js";
import { AccessDeniedError, can, execute, ItemNotFoundError, type Actor } from "../access/policy.js";
import { ChatTokens } from "../access/chat-tokens.js";
import type { RestartNews, TetoLifecycle } from "../lifecycle.js";
import { CommandRegistry, createCommands, type CommandCall, type CommandHost, type CommandMatch } from "../commands/commands.js";
import type { AcpHttpMcpServerSpec, AcpMcpServerSpec } from "../acp/copilot-acp.js";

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

const QUIET_SCHEDULE_POST = { silent: true, repliedUser: false, suppressEmbeds: true } as const;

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
  private queuesPaused = false;
  /** A full restart is waiting for running replies, so `!queue` messages and automatic work wait until after it. */
  private holding = false;
  private readonly createdAtMs = Date.now();
  private heldQueues: HeldQueues = [];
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
  /** `!ask` questions the Copilot manager hasn't received yet. */
  private readonly startingSideQuestions = new Set<string>();
  private readonly sideQuestionClients = new Set<RemoteAcpClient>();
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
  private readonly jobs: JobManager | null;
  private readonly chatTokens: ChatTokens | null;
  private lifecycle: TetoLifecycle | null = null;
  private modelDisplay: (() => ModelDisplay) | null = null;
  private modelOptions: ModelOptionsStore | null = null;
  private readonly commands: CommandRegistry;
  private readonly instructionStore: InstructionStore | null;
  private readonly instructions: InstructionsController | null;
  /** Restarts that never confirmed what they loaded, so such a worker isn't restarted every turn. */
  private readonly unconfirmedInstructions = new Map<string, string>();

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
        ? new AcpDaemonClient(options.config.acpDaemonUrl.trim(), this.fetchFn, options.config.acpDaemonToken)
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
        // A nuked thread's delete event can arrive before its data moves to the replacement thread.
        if (this.nukeController.isNuking(tid)) return;
        this.scheduler?.handleThreadDeleted(tid);
        this.jobs?.cancelLane(laneKeyForThread(tid), "The thread was deleted.");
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

    // Delivered through a per-chat MCP server, which only ACP workers get.
    this.instructionStore =
      this.config.enabled && this.config.mode === "acp" && this.config.instructionsDir
        ? new InstructionStore(this.config.instructionsDir)
        : null;
    this.instructions = this.instructionStore
      ? new InstructionsController({
          store: this.instructionStore,
          fetchFn: this.fetchFn,
          log: (m) => this.log(m),
        })
      : null;

    this.modelController = new ModelController({
      config: this.config,
      modelDisplay: () => this.modelDisplay?.(),
      modelOptions: () => this.modelOptions ?? undefined,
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
      rememberSession: (userId, sessionId) => this.store.rememberSessions([[userId, sessionId]]),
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
          if (item.kind === "prompt") {
            void this.safeSendReply(threadId, "Thread queue is full. Voice task not queued.", item.event.id);
          }
          return;
        }
        this.enqueueThread(rt, tr, item);
      },
      interruptTarget: (rt, targetThreadId) => {
        const lane = targetThreadId ? this.threads.runtimes.get(targetThreadId) : rt;
        return lane ? this.interruptActiveTurn(lane) : false;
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
      runOneOff: (userId, request) => this.runOneOff(userId, request),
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
        this.jobs?.remapChannel(oldChannelId, newChannelId);
      },
      onThreadRemapped: (oldThreadId, newThreadId, newParentChannelId) => {
        this.scheduler?.remapThread(oldThreadId, newThreadId, newParentChannelId);
        this.jobs?.remapThread(oldThreadId, newThreadId);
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

    const jobsDataDir = path.dirname(this.config.jobsFilePath ?? this.config.sessionIdFilePath);
    this.chatTokens = this.config.enabled ? (options.tokens ?? new ChatTokens()) : null;
    this.commands = new CommandRegistry(createCommands(this.createCommandHost()));
    this.jobs =
      this.chatTokens && this.config.jobsEnabled === true
        ? new JobManager({
            dataDir: jobsDataDir,
            tokens: this.chatTokens,
            storeFilePath:
              this.config.jobsFilePath ?? path.join(path.dirname(this.config.sessionIdFilePath), "jobs.json"),
            client: {
              sendMessage: (channelId, content, opts) => this.client.sendMessage(channelId, content, opts),
              editMessage: (channelId, messageId, content, opts) =>
                this.client.editMessage(channelId, messageId, content, opts),
              deleteMessage: this.client.deleteMessage
                ? (channelId, messageId) => this.client.deleteMessage!(channelId, messageId)
                : undefined,
            },
            waitingEmoji: this.config.progressEmoji,
            tokenProvider: this.tokenProvider,
            getOwner: (userId) => {
              const rt = this.userRuntimes.get(userId);
              return rt ? { role: rt.role, permissions: rt.permissions } : null;
            },
            laneBelongsTo: (laneKey, ownerUserId) => this.laneBelongsTo(laneKey, ownerUserId),
            enqueueContinuation: (request) => this.enqueueJobContinuation(request),
            onRequestClosed: (laneKey) => this.releaseDeferredPrompts(laneKey),
            isLaneBusy: (laneKey) => Boolean(this.laneForKey(laneKey)?.lane.activeTurn),
            laneQueuedCount: (laneKey) => {
              const lane = this.laneForKey(laneKey)?.lane;
              if (!lane) return 0;
              const queued = lane.queue.filter((i) => i.kind === "prompt" && i.queueMode === "queued").length;
              return queued + (lane.deferred?.length ?? 0);
            },
            powershellPath: this.config.jobsPowershellPath,
            executorFactory: options.jobExecutorFactory,
            tickIntervalMs: options.jobTickIntervalMs,
            log: (m) => this.log(m),
          })
        : null;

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
      ...(this.jobs ? { background_jobs: this.jobs.getStats() } : {}),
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

    this.restoreHeldQueues();

    // After daemon turns are rebound to their requests, resume background job supervision.
    this.startJobs();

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

  /** Runs Copilot outside any chat (`!ask`, `!nuke` reports), with the credits counted for whoever asked. */
  private runOneOff(userId: string, request: CopilotCliRunRequest): Promise<CopilotCliRunResult> {
    const sessionId = randomUUID();
    this.store.rememberSessions([[userId, sessionId]]);
    return this.cliRunner({ ...request, args: [...request.args, "--session-id", sessionId] });
  }

  /** Every Copilot session each person has used through Teto, including reset and deleted chats. */
  getSessionsByUser(): Record<string, string[]> {
    return this.store.sessionsByUser();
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

  async reconcileThreads(): Promise<void> {
    // An unfinished !nuke still needs the old thread's data, although the thread itself is gone.
    await this.recoverPendingNukes();
    if (this.store.readPendingNukes().length > 0) {
      this.log("Skipped the thread check: a !nuke is still being recovered");
      return;
    }
    await this.threads.reconcileThreads();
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

    // Some commands also work in the active voice channel's built-in text chat
    if (this.voiceCoordinator.isActiveVoiceTextChannel(event.guild_id, event.channel_id)) {
      const match = this.commands.match(stripBotMention(event.content, botUserId, botRoleIds), false);
      if (match?.command.inVoiceChat) {
        this.runCommand(match, event, runtime, null, botUserId);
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
    if (ownerId && !can(this.actorOf(runtime), "thread.use", ownerId)) {
      this.handleForeignThread(event, runtime, ownerId, botUserId, botRoleIds);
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

  /** In someone else's thread, admins can use commands that name a person; everything else is refused. */
  private handleForeignThread(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    ownerId: string,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
  ): void {
    const canManage = can(this.actorOf(runtime), "thread.manage");
    const match = canManage ? this.commands.match(stripBotMention(event.content, botUserId, botRoleIds), true) : null;
    if (match?.targetUserId) {
      this.runCommand(match, event, runtime, null, botUserId);
      return;
    }
    void this.safeSendReply(
      event.channel_id,
      `⛔ Only the thread creator (<@${ownerId}>) can access this thread's Copilot session.${
        canManage ? " Admin commands that mention someone do work here, e.g. `!queue @name`." : ""
      }`,
      event.id,
      undefined,
      false,
    );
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
          if (ownerId && !can(this.actorOf(runtime), "thread.use", ownerId)) {
            this.handleForeignThread(event, runtime, ownerId, botUserId, botRoleIds);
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
    const initialMatch = this.commands.match(initialCleanedText, Boolean(threadEntry));
    const usesQuotedMessage = !initialMatch || initialMatch.route?.usesQuotedMessage === true;

    // If replying to a message and Gateway didn't embed referenced_message, fetch it before dispatching
    if (
      event.reply_to_message_id &&
      !event.referenced_message &&
      usesQuotedMessage &&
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

  private async reportMessageLookupFailure(event: DiscordEventRecord, error: unknown): Promise<void> {
    const detail = redactToken(error instanceof Error ? error.message : String(error), this.tokenProvider?.());
    const replyId = event.reply_to_message_id;
    this.log(replyId
      ? `Failed to fetch referenced message ${replyId}: ${detail}`
      : `Failed to fetch messages before bare mention ${event.id}: ${detail}`);
    if (this.disposed || !this.acceptingNewEvents) return;
    const source = replyId ? "the message you replied to" : "the messages before your mention";
    await this.safeSendReply(
      event.channel_id,
      `⚠️ I couldn't load ${source} from Discord. Nothing ran. Please resend your request and mention me in the same message.`,
      event.id,
    );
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
      return this.reportMessageLookupFailure(event, err);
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

    const match = this.commands.match(cleanedText, Boolean(threadEntry));
    if (match) {
      this.runCommand(match, effectiveEvent, runtime, threadEntry, botUserId);
      return;
    }

    if (!cleanedText && effectiveEvent.attachments.length === 0) {
      void this.safeSendReply(
        effectiveEvent.channel_id,
        "Mention me with a message (or create a Discord thread for a separate session), or run `!help` for the full command list.",
        effectiveEvent.id,
      );
      return;
    }
    if (!can(this.actorOf(runtime), "chat.send", threadEntry?.owner_user_id ?? runtime.userId)) return;
    this.enqueueMessage(effectiveEvent, runtime, threadEntry, cleanedText, false);
  }

  private actorOf(runtime: UserRuntime): Actor {
    return { userId: runtime.userId, role: runtime.role };
  }

  private runCommand(
    match: CommandMatch,
    event: DiscordEventRecord,
    runtime: UserRuntime,
    threadEntry: PersistedThreadSession | null,
    botUserId?: string | null,
  ): void {
    const call: CommandCall = {
      botUserId,
      actor: this.actorOf(runtime),
      event,
      runtime,
      threadEntry,
      args: match.args,
      targetUserId: match.targetUserId ?? runtime.userId,
      targeted: match.targetUserId !== null,
    };
    const fail = (err: unknown) => {
      const known = err instanceof AccessDeniedError || err instanceof ItemNotFoundError;
      const detail = redactToken(err instanceof Error ? err.message : String(err), this.tokenProvider?.());
      this.log(`[user:${runtime.userId}] !${match.command.names[0]} ${known ? "refused" : "failed"}: ${detail}`);
      void this.safeSendReply(event.channel_id, known ? detail : `⚠️ ${detail.slice(0, 1_500)}`, event.id);
    };
    if (!match.route) {
      void this.safeSendReply(event.channel_id, match.usage ?? "", event.id);
      return;
    }
    try {
      const route = match.route;
      const result = execute(call.actor, { ...route, run: (c: CommandCall) => {
        if (c.targeted && !this.userRuntimes.has(c.targetUserId)) throw new Error("That user isn't set up in Teto.");
        return route.run(c);
      } }, call);
      if (result) void result.catch(fail);
    } catch (err) {
      fail(err);
    }
  }

  /** Command results that name other people don't ping them. */
  private async replyToCommand(call: CommandCall, text: string, files?: RenderedTableFile[]): Promise<void> {
    const chunks = splitDiscordMessage(text, MAX_MESSAGE_LENGTH);
    for (const [i, chunk] of chunks.entries()) {
      await this.safeSendReply(call.event.channel_id, chunk, call.event.id, i === chunks.length - 1 ? files : undefined, false);
    }
  }

  private createCommandHost(): CommandHost {
    const laneOf = (call: CommandCall) =>
      call.threadEntry ? this.threads.runtimes.get(call.threadEntry.thread_id) : call.runtime;
    const laneKeyFor = (call: CommandCall) =>
      call.threadEntry ? laneKeyForThread(call.threadEntry.thread_id) : laneKeyForMain(call.runtime.userId);
    /** The other person's chat that the command was sent in. */
    const targetLaneKeyFor = (call: CommandCall) =>
      this.threads.sessions.has(call.event.channel_id)
        ? laneKeyForThread(call.event.channel_id)
        : laneKeyForMain(call.targetUserId);
    const firstWord = (call: CommandCall) => call.args.split(/\s+/)[0];
    const requireScheduler = () => {
      if (!this.scheduler) throw new Error("Scheduler is not enabled on this MagicMaid instance.");
      return this.scheduler;
    };
    const requireJobs = () => {
      if (!this.jobs) throw new Error("Background jobs are disabled on this MagicMaid instance.");
      return this.jobs;
    };
    const jobFor = (call: CommandCall) => {
      const job = requireJobs().getJob(firstWord(call));
      if (!job) throw new ItemNotFoundError("background job");
      return job;
    };

    return {
      jobOwner: (id) => this.jobs?.getJob(id)?.ownerUserId ?? null,
      scheduleOwner: (id) => this.scheduler?.getTask(id)?.owner_user_id ?? null,
      cameraOwner: (guildId) => this.voiceCoordinator.cameraOwner(guildId),

      help: (call) => void this.safeSendReply(call.event.channel_id, this.commands.help(call.actor), call.event.id),

      model: (call) => {
        const target = this.userRuntimes.get(call.targetUserId)!;
        const label = call.targeted ? `👤 <@${target.userId}>'s main chat\n` : "";
        this.modelController.handleModelCommand(
          call.event,
          target,
          `!model ${call.args}`,
          call.targeted ? null : call.threadEntry,
          (text) => void this.replyToCommand(call, `${label}${text}`),
        );
      },

      instructions: async (call, action) => {
        if (!this.instructions) throw new Error("Custom instructions aren't available on this MagicMaid instance.");
        await this.instructions.handle(call, action, (text, files) => this.replyToCommand(call, text, files));
      },

      stop: (call) => (call.targeted ? this.stopEverythingFor(call) : this.stopChat(call, laneOf(call), laneKeyFor(call))),

      reset: (call) => {
        const { event, runtime, threadEntry } = call;
        const stillRunning = this.jobs?.cancelLane(laneKeyFor(call), "The conversation was reset with !reset.") ?? [];
        if (stillRunning.length > 0) {
          void this.safeSendReply(
            event.channel_id,
            `-# ${this.config.progressEmoji?.trim() || "⏳"} Stopped waiting for ${stillRunning.length} background job${stillRunning.length === 1 ? "" : "s"} (${stillRunning.map((id) => `\`${id}\``).join(", ")}); they keep running. \`!jobs stop <id>\` ends one.`,
            event.id,
          );
        }
        const tr = threadEntry ? this.threads.getOrCreateThreadRuntime(runtime, threadEntry.thread_id) : null;
        this.interruptActiveTurn(tr ?? runtime);
        this.dropQueuedPrompts(tr ?? runtime);
        if (tr) this.enqueueThread(runtime, tr, { kind: "reset", event, threadId: tr.threadId });
        else this.enqueue(runtime, { kind: "reset", event });
      },

      resetSandbox: (call) => this.enqueue(call.runtime, { kind: "reset_sandbox", event: call.event }),

      ask: (call) => {
        const { event, runtime } = call;
        this.trackSideQuestion(
          this.handleSideQuestionCommand(event, runtime, call.threadEntry, call.args)
            .catch((err) => this.postSideFailure({ userId: runtime.userId, channelId: event.channel_id, triggerMessageId: event.id }, err))
            .finally(() => this.startingSideQuestions.delete(event.id)),
        );
      },

      queueMessage: (call) => {
        if (!call.args && call.event.attachments.length === 0) {
          void this.safeSendReply(
            call.event.channel_id,
            "Usage: `!queue <message>` to queue without interrupting, `!queue list` to view pending messages, or `!queue clear` to remove them.",
            call.event.id,
          );
          return;
        }
        this.enqueueMessage(call.event, call.runtime, call.threadEntry, call.args, true);
      },
      manageQueue: (call, clear) => this.manageQueuedMessages(call, call.targeted ? this.lanesOf(call.targetUserId) : [laneOf(call)], clear),

      listJobs: (call, scope) =>
        this.replyToCommand(
          call,
          requireJobs().describeJobs({
            currentLaneKey: call.targeted ? targetLaneKeyFor(call) : laneKeyFor(call),
            ownerUserId: scope === "all" ? null : call.targetUserId,
            onlyHere: scope === "here",
          }),
        ),
      jobLog: async (call) => this.replyToCommand(call, await requireJobs().describeLog(jobFor(call))),
      releaseJob: async (call) => {
        const job = jobFor(call);
        requireJobs().releaseJob(job);
        await this.replyToCommand(
          call,
          job.kind === "process" && job.state === "running"
            ? `Released \`${job.id}\`. Teto stopped waiting for it; the process keeps running.`
            : `Released \`${job.id}\`.`,
        );
      },
      stopJob: async (call) => {
        const job = jobFor(call);
        const outcome = await requireJobs().stopJob(job, "Stopped with !jobs stop.");
        await this.replyToCommand(call, `\`${job.id}\`: ${outcome}.`);
      },

      createSchedule: (call) => {
        requireScheduler();
        const { event } = call;
        if (!call.args) {
          void this.safeSendReply(
            event.channel_id,
            "Usage: `!schedule create <request>` (e.g. `!schedule create ping me in 1 minute`).",
            event.id,
          );
          return;
        }
        this.enqueueMessage(
          event,
          call.runtime,
          call.threadEntry,
          `[Explicit !schedule create request — create the requested scheduled task for channel ${event.channel_id}` +
            `${event.guild_id ? ` (guild ${event.guild_id})` : ""}${call.targeted ? ` owned by owner_user_id ${call.targetUserId}` : ""} using the schedule_create tool` +
            ` (use action_kind="message" for simple reminders/pings, or action_kind="prompt" for tasks requiring Copilot to check/run something),` +
            ` then confirm concisely with the schedule ID and next run time.]\n${call.args}`,
          false,
        );
      },
      listSchedules: async (call, scope) => {
        const tasks = requireScheduler().listTasks(call.actor, {
          owner_user_id: scope === "all" ? undefined : call.targetUserId,
          channel_id: scope === "here" ? call.event.channel_id : undefined,
        });
        const heading =
          scope === "all"
            ? "**⏰ All Active Schedules**"
            : call.targeted
              ? `**⏰ <@${call.targetUserId}>'s Active Schedules**`
              : scope === "here"
                ? `**⏰ Active Schedules in <#${call.event.channel_id}>**`
                : "**⏰ Your Active Schedules**";
        await this.replyToCommand(call, formatSchedulesListForDiscord(tasks, { heading, includeOwner: scope === "all" }));
      },
      inspectSchedule: async (call) => {
        const task = requireScheduler().getTask(firstWord(call));
        if (!task || (task.channel_id !== call.event.channel_id && task.thread_id !== call.event.channel_id)) {
          throw new Error("Use `!schedule inspect <id>` in the schedule's channel or thread.");
        }
        await this.replyToCommand(
          call,
          task.action_kind === "prompt" && task.schedule_kind !== "once"
            ? describeAutomation(task)
            : "This task does not use recurring prompt optimization.",
        );
      },
      runSchedule: async (call, optimize) => {
        const task = await requireScheduler().runTaskNow(firstWord(call), call.actor, optimize);
        await this.replyToCommand(call, `▶️ Triggered schedule **${task.name}** (\`${task.id}\`).`);
      },
      deleteSchedule: async (call) => {
        const removed = requireScheduler().deleteTask(firstWord(call), call.actor);
        await this.replyToCommand(call, `🗑️ Deleted schedule **${removed.name}** (\`${removed.id}\`).`);
      },

      pin: (call, pin) => this.threads.handlePinThreadCommand(call.event, call.threadEntry, pin),
      restart: async (call, mode) => {
        if (!this.lifecycle) throw new Error("This Teto wasn't started in a way that can restart itself.");
        const { message } = await this.lifecycle.restart(mode, { reason: call.args || undefined, channelId: call.event.channel_id });
        await this.replyToCommand(call, `🔄 ${message}`);
      },
      nuke: (call) =>
        this.nukeController.handleNukeCommand(call.event, call.runtime, call.botUserId, call.args || undefined, call.threadEntry),
      voice: (call, command) => this.voiceCoordinator.handleVoiceCommand(call.event, command),
    };
  }

  private stopChat(call: CommandCall, lane: ExecutionLane | undefined, laneKey: string): void {
    const { event, threadEntry } = call;
    if (!threadEntry) this.voiceCoordinator.stopSpeaking(event.guild_id);
    const activeRequestId = lane?.activeTurn?.jobRequestId ?? null;
    const runningNote = (ids: string[] | undefined) =>
      ids && ids.length > 0
        ? ` ${ids.length} background job${ids.length === 1 ? " is" : "s are"} still running (${ids.map((id) => `\`${id}\``).join(", ")}); \`!jobs stop <id>\` ends one.`
        : "";
    let reply: string;
    if (lane && this.interruptActiveTurn(lane)) {
      const cancelled = activeRequestId ? this.jobs?.cancelRequest(activeRequestId, "Stopped with !stop.") : null;
      reply = `⏹ Stopped.${runningNote(cancelled?.runningJobIds)}`;
    } else {
      const target = this.jobs?.findStopTarget(laneKey, event.reply_to_message_id);
      const cancelled = target ? this.jobs?.cancelRequest(target.id, "Stopped with !stop.") : null;
      reply = cancelled
        ? `⏹ Stopped waiting on that request.${runningNote(cancelled.runningJobIds)}`
        : threadEntry
          ? "Nothing is currently running in this thread."
          : "Nothing is currently running.";
    }
    void this.safeSendReply(event.channel_id, reply, event.id);
  }

  /** Someone's main chat and all their threads. */
  private lanesOf(userId: string): ExecutionLane[] {
    return [this.userRuntimes.get(userId)!, ...Array.from(this.threads.runtimes.values()).filter((tr) => tr.userId === userId)];
  }

  /** `!stop @name`: stops every reply in progress for that person, since admins can't enter their threads. */
  private stopEverythingFor(call: CommandCall): void {
    let stopped = 0;
    for (const lane of this.lanesOf(call.targetUserId)) {
      const requestId = lane.activeTurn?.jobRequestId;
      if (!this.interruptActiveTurn(lane)) continue;
      stopped += 1;
      if (requestId) this.jobs?.cancelRequest(requestId, "Stopped by an admin.");
    }
    void this.replyToCommand(
      call,
      stopped > 0
        ? `⏹ Stopped ${stopped} repl${stopped === 1 ? "y" : "ies"} in progress for <@${call.targetUserId}>. Background jobs keep running.`
        : `Nothing is currently running for <@${call.targetUserId}>.`,
    );
  }

  /** Sends a message to the chat's model, either interrupting the current turn or waiting behind it. */
  private enqueueMessage(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    threadEntry: PersistedThreadSession | null,
    promptText: string,
    queued: boolean,
  ): void {
    const tr = threadEntry ? this.threads.getOrCreateThreadRuntime(runtime, threadEntry.thread_id) : null;
    if ((tr ?? runtime).queue.length + ((tr ?? runtime).deferred?.length ?? 0) >= this.config.maxQueueSize) {
      void this.safeSendReply(
        event.channel_id,
        `${tr ? "Thread" : "Bridge"} queue is full (${this.config.maxQueueSize} pending). Wait for a slot or use \`!queue clear\`.`,
        event.id,
      );
      return;
    }

    const queueMode = queued || this.config.interruptOnNewMessage === false ? "queued" : "interrupt";
    const waitForRequests =
      queueMode === "queued" && this.jobs
        ? this.jobs.openRequestIds(this.laneKeyOf(runtime, tr))
        : [];
    const item: QueueItem = {
      kind: "prompt",
      event,
      cleanedText: promptText,
      threadId: threadEntry?.thread_id,
      queueMode,
      ...(waitForRequests.length > 0 ? { waitForRequests } : {}),
    };
    if (tr) this.enqueueThread(runtime, tr, item);
    else this.enqueue(runtime, item);
  }

  attachVoice(voiceManager: BridgeVoiceController, voiceGateway: BridgeVoiceGateway): void {
    this.voiceCoordinator.attachVoice(voiceManager, voiceGateway);
  }

  attachVision(visionRelay: VisionRelayManager): void {
    this.voiceCoordinator.attachVision(visionRelay);
  }

  /** Learns which options each model has, using a short-lived Copilot process without tools. */
  trackModelOptions(): void {
    const file = path.join(path.dirname(this.config.settingsFilePath), "model-options.json");
    this.modelOptions = new ModelOptionsStore(
      file,
      async () => {
        const client = new CopilotAcpClient({
          ...buildSideQuestionWorkerSpec({
            invocation: resolveCopilotCliInvocation(this.config.cliPath, process.platform, this.baseEnv),
            cwd: this.config.cwd,
            env: buildSanitizedChildEnv(this.baseEnv, { copilotGithubToken: this.config.copilotGithubToken }),
            disableMcpServers: resolveSideQuestionDisabledMcpServers(this.config),
            logLabel: "model-options",
          }),
        });
        try {
          return await readModelOptions(client);
        } finally {
          client.stop();
        }
      },
      (message) => this.log(message),
    );
  }

  async refreshModelOptions(): Promise<void> {
    const primary = this.primaryUserId ? this.userRuntimes.get(this.primaryUserId) : undefined;
    if (primary) await this.modelOptions?.refreshIfNeeded(this.modelController.getAvailableModelCatalog(primary));
  }

  attachModelDisplay(display: () => ModelDisplay): void {
    this.modelDisplay = display;
  }

  attachLifecycle(lifecycle: TetoLifecycle): void {
    this.lifecycle = lifecycle;
  }

  /** The channel most threads belong to. Unlike a setting, this stays right when `!nuke` replaces the channel. */
  private mainChannelId(): string | undefined {
    const counts = new Map<string, number>();
    for (const { parent_channel_id: id } of this.threads.sessions.values()) counts.set(id, (counts.get(id) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  }

  /** Posts in the main channel. Returns false if the message couldn't be sent. */
  async announceRestart(news: RestartNews): Promise<boolean> {
    const channelId = this.mainChannelId() ?? news.channelId;
    if (!channelId) return true;
    const everyone = [...this.userRuntimes.keys()].map((id) => `<@${id}>`).join(" ");
    const time = (ms: number, style: string) => `<t:${Math.floor(ms / 1000)}:${style}>`;
    let title: string;
    let details: string;
    if (news.kind === "back") {
      title = `🔌 **Teto is back online** · ${everyone}`;
      details = `Offline for about ${Math.round((Date.now() - news.since) / 3_600_000)} hours, since ${time(news.since, "f")}. If a message didn't get an answer, please send it again`;
    } else if (news.kind === "waiting") {
      title = `🔄 **Full restart waiting** · ${everyone}`;
      details = `Please hold off on new requests until it's done. Cancels at ${time(news.until, "t")} if chats are still busy`;
    } else if (news.kind === "cancelled") {
      title = "⚠️ **Full restart cancelled**";
      details = news.cause;
    } else {
      title = news.mode === "full" ? "✅ **Full restart done**" : "✅ **Teto quick restarted**";
      details = `Messages sent around ${time(Date.now(), "T")} may be lost`;
    }
    // The invisible space after "@" keeps a reason from pinging anyone.
    const reason = news.reason?.replace(/\s+/g, " ").trim().slice(0, 300).replace(/@/g, "@\u200b");
    const text = [title, ...(reason ? [`Reason: ${reason}`] : []), `-# ${details}`].join("\n");
    return (await this.safeSendReply(channelId, text)) !== null;
  }

  attachScheduler(scheduler: Scheduler): void {
    this.scheduler = scheduler;
  }

  /** Starts background job supervision (after daemon turns are reattached). Idempotent. */
  startJobs(): void {
    this.jobs?.start();
  }

  get jobsEnabled(): boolean {
    return Boolean(this.jobs);
  }

  /** Token the chat's `teto` and `sandbox` MCP servers identify themselves with. */
  chatTokenFor(laneKey: string, ownerUserId: string): string | null {
    return this.chatTokens?.issue(laneKey, ownerUserId) ?? null;
  }

  /** Which chat a token belongs to, or null if it's invalid, outdated or its owner was removed. */
  chatForToken(token: string | undefined): { actor: Actor; laneKey: string } | null {
    const identity = this.chatTokens?.verify(token);
    if (!identity || !this.laneBelongsTo(identity.laneKey, identity.ownerUserId)) return null;
    const actor = this.actorFor(identity.ownerUserId);
    return actor && { actor, laneKey: identity.laneKey };
  }

  /** The Discord channel or thread a chat is being answered in right now. */
  currentChannelOf(laneKey: string): string | null {
    return this.laneForKey(laneKey)?.lane.activeTurn?.channelId ?? null;
  }

  /** Null for anyone who isn't on the allowlist. */
  actorFor(userId: string): Actor | null {
    const runtime = this.userRuntimes.get(userId);
    return runtime ? this.actorOf(runtime) : null;
  }

  async settleJobIndicators(): Promise<void> {
    await this.jobs?.settleIndicators();
  }

  /** Token-authenticated tool API used by the `teto` and `sandbox` MCP servers. */
  async handleJobsApi(
    token: string | undefined,
    action: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    if (!this.jobs) return { status: 404, body: { error: "Background jobs are disabled." } };
    try {
      return { status: 200, body: await this.jobs.handleApi(token, action, body) };
    } catch (err) {
      const message = redactToken(err instanceof Error ? err.message : String(err), this.tokenProvider?.());
      return { status: err instanceof JobApiError ? err.status : 500, body: { error: message } };
    }
  }

  getUserRole(userId: string): UserRole | null {
    return this.userRuntimes.get(userId)?.role ?? null;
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

  private async prepareScheduledDelivery(channelId: string): Promise<void> {
    const entry = this.threads.sessions.get(channelId);
    if (!entry?.archived || !this.client.updateThread) return;
    try {
      await this.client.updateThread(channelId, { archived: false });
    } catch (err) {
      this.log(`Failed to unarchive scheduled thread ${channelId} before delivery: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    entry.archived = false;
    this.threads.persistSessions();
  }

  async executeScheduledMessage(task: ScheduledTask): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (task.thread_id) await this.prepareScheduledDelivery(task.thread_id);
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

  async executeScheduledPrompt(task: PromptDispatch): Promise<{ queuedPromptId: string }> {
    if (this.disposed) throw new Error("CopilotBridge is stopped.");
    try {
      return this.queueScheduledPrompt(task);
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

  private queueScheduledPrompt(task: PromptDispatch): { queuedPromptId: string } {
    const runtime = this.userRuntimes.get(task.owner_user_id);
    if (!runtime) {
      throw new Error(`Owner ${task.owner_user_id} is not configured in CopilotBridge.`);
    }

    const targetThreadId = task.thread_id;
    if (targetThreadId && !this.threads.sessions.has(targetThreadId)) {
      this.threads.ensureThreadSession(
        targetThreadId,
        task.guild_id ?? "",
        task.parent_channel_id ?? targetThreadId,
        task.owner_user_id,
        { name: task.name, type: 11, archived: false },
      );
    }

    // Correlate the queue, scheduler and daemon without creating a Discord message.
    const syntheticEvent: DiscordEventRecord = {
      id: randomUUID(),
      guild_id: task.guild_id ?? "",
      channel_id: task.channel_id,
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
      run: {
        started: Date.now(), scheduledAt: task.scheduledAt ?? Date.now(), mode: "model",
        review: Boolean(task.review), recurring: task.schedule_kind !== "once",
      },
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
      return { queuedPromptId: syntheticEvent.id };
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
    return { queuedPromptId: syntheticEvent.id };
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
    if (!can(this.actorOf(runtime), "thread.handoff", entry.owner_user_id)) {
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

  private trackSideQuestion(task: Promise<void>): void {
    this.activeSideQuestionPromises.add(task);
    void task
      .catch((err) => this.log(`!ask failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        this.activeSideQuestionPromises.delete(task);
        this.resolveIdleWaiters();
      });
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

    if (this.acpDaemonClient) this.startingSideQuestions.add(event.id);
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
    const childEnv = buildSanitizedChildEnv(this.baseEnv, {
      copilotGithubToken: this.config.copilotGithubToken,
    });
    // 0 means no limit for normal replies, but a side question should be quick.
    const timeoutMs = this.config.timeoutMs > 0 ? Math.min(Math.max(15_000, this.config.timeoutMs), 120_000) : 120_000;
    const target = { userId: runtime.userId, channelId: event.channel_id, triggerMessageId: event.id, progressMessageId };

    if (this.acpDaemonClient) {
      const client = this.createSideQuestionClient(
        runtime.userId,
        `ask:${event.id}`,
        buildSideQuestionWorkerSpec({
          invocation,
          cwd,
          env: childEnv,
          model: effective.model,
          reasoningEffort: effective.reasoningEffort,
          disableMcpServers,
          denyTools: this.config.userDenyTools,
          logLabel: `user:${runtime.userId}/ask`,
        }),
      );
      let turnId: string | null = null;
      await this.followSideQuestion(target, client, () => turnId, () =>
        client.prompt(prompt, {
          timeoutMs,
          turnMetadata: { ...target, sideQuestion: true },
          onTurnStarted: (id) => {
            turnId = id;
            this.startingSideQuestions.delete(event.id);
          },
        }),
      );
      return;
    }

    const abortController = new AbortController();
    this.activeSideQuestionAborts.add(abortController);
    try {
      const result = await this.runOneOff(runtime.userId, {
        command: invocation.command,
        args: [
          ...invocation.prefixArgs,
          ...buildSideQuestionCliArgs({
            prompt,
            model: effective.model,
            reasoningEffort: effective.reasoningEffort,
            disableMcpServers,
            denyTools: this.config.userDenyTools,
          }),
        ],
        cwd,
        env: childEnv,
        timeoutMs,
        signal: abortController.signal,
        preferStdin: true,
      });
      if (this.disposed || abortController.signal.aborted) {
        if (progressMessageId && this.client.deleteMessage) {
          await this.client.deleteMessage(event.channel_id, progressMessageId).catch(() => {});
        }
        return;
      }
      if (result.exitCode !== 0 && !result.timedOut && !result.stdout.trim()) {
        throw new Error(result.stderr.trim() || `exit ${result.exitCode}`);
      }
      await this.postSideAnswer(target, result.timedOut ? null : result.stdout);
    } catch (err) {
      await this.postSideFailure(target, err);
    } finally {
      this.activeSideQuestionAborts.delete(abortController);
    }
  }

  private createSideQuestionClient(userId: string, workerKey: string, spec: AcpWorkerSpec): RemoteAcpClient {
    return new RemoteAcpClient({
      daemon: this.acpDaemonClient!,
      workerKey,
      spec,
      onSessionIdChanged: (sessionId) => this.store.rememberSessions([[userId, sessionId]]),
      onLog: (msg) => this.log(`[user:${userId}/ask] ${msg}`),
    });
  }

  /** Posts the answer to an `!ask` running in the Copilot manager. If Teto restarts first, the next process does. */
  private async followSideQuestion(
    target: AcpTurnMetadata,
    client: RemoteAcpClient,
    turnId: () => string | null,
    run: () => Promise<AcpPromptResult>,
  ): Promise<void> {
    this.sideQuestionClients.add(client);
    try {
      const outcome = await run().then(
        (result) => ({ result }),
        (err: unknown) => ({ err }),
      );
      if (this.disposed) return;
      if ("err" in outcome) await this.postSideFailure(target, outcome.err);
      else await this.postSideAnswer(target, outcome.result.timedOut ? null : outcome.result.text);
      const id = turnId();
      if (id) await this.acpDaemonClient?.ackTurn(id).catch(() => {});
      client.destroy();
    } finally {
      this.sideQuestionClients.delete(client);
    }
  }

  /** `null` means it took too long. */
  private async postSideAnswer(target: AcpTurnMetadata, text: string | null): Promise<void> {
    const answer = text === null ? "" : redactToken(text.trim(), this.tokenProvider?.());
    if (answer) this.lastSideAnswers.set(`${target.userId}:${target.channelId}`, answer);
    const chunks =
      text === null
        ? ["⚠️ Side question timed out."]
        : answer
          ? splitDiscordMessage(`-# 💬 Side question (\`!ask\` · not added to session)\n\n${answer}`, MAX_MESSAGE_LENGTH)
          : ["*(No text output for side question.)*"];
    await this.postFinalChunks(target.channelId, target.triggerMessageId, target.progressMessageId ?? null, chunks);
  }

  private async postSideFailure(target: AcpTurnMetadata, err: unknown): Promise<void> {
    const reason = redactToken(err instanceof Error ? err.message : String(err), this.tokenProvider?.()).slice(0, 400);
    await this.postFinalChunks(target.channelId, target.triggerMessageId, target.progressMessageId ?? null, [
      `⚠️ Side question failed: ${reason}`,
    ]);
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

  /** While on, only messages people send directly still start. */
  setHolding(on: boolean): void {
    this.holding = on;
    if (on) return;
    for (const runtime of this.userRuntimes.values()) this.kickLane(runtime);
    for (const tr of this.threads.runtimes.values()) this.kickLane(this.userRuntimes.get(tr.userId)!, tr);
  }

  /**
   * Before a restart: starts nothing new, and waits until whatever was just starting either runs in the
   * Copilot manager, where it survives, or is done.
   */
  async pauseQueues(timeoutMs = 30_000): Promise<void> {
    this.queuesPaused = true;
    if (!this.acpDaemonClient) return;
    const deadline = Date.now() + timeoutMs;
    const lanes = () => [...this.userRuntimes.values(), ...this.threads.runtimes.values()];
    while ((lanes().some((lane) => lane.starting) || this.startingSideQuestions.size > 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private collectQueues(): HeldQueues {
    const held: HeldQueues = [];
    const add = (laneKey: string, lane: ExecutionLane) => {
      const starting = this.acpDaemonClient && lane.starting ? [lane.starting] : [];
      // Wake-ups for background work are kept by the job manager.
      const items = [...starting, ...(lane.deferred ?? []), ...lane.queue].filter((item) => item.kind !== "continuation");
      if (items.length > 0) held.push({ laneKey, items });
    };
    for (const runtime of this.userRuntimes.values()) add(laneKeyForMain(runtime.userId), runtime);
    for (const tr of this.threads.runtimes.values()) add(laneKeyForThread(tr.threadId), tr);
    return held;
  }

  /** After `gracefulStop`: what the next process has to carry on with. */
  takeHeldQueues(): HeldQueues {
    return this.heldQueues.splice(0);
  }

  /** Queues from the previous process. They start once its running turns are attached again. */
  holdQueues(held: HeldQueues): void {
    this.heldQueues = held;
  }

  private restoreHeldQueues(): void {
    if (this.disposed) return;
    for (const { laneKey, items } of this.takeHeldQueues()) {
      const target = this.laneForKey(laneKey, true);
      if (!target) {
        this.log(`[${laneKey}] Dropped ${items.length} queued message(s): the chat no longer exists.`);
        continue;
      }
      const { runtime, threadRuntime, lane } = target;
      for (const item of items) {
        if (item.kind === "prompt" && item.scheduledContext) {
          this.scheduler?.resumePrompt(item.scheduledContext.taskId, item.event.id);
        }
      }
      // Ahead of anything queued since the restart.
      const firstQueued = lane.queue.findIndex((p) => p.kind === "prompt" && p.queueMode === "queued");
      lane.queue.splice(firstQueued === -1 ? lane.queue.length : firstQueued, 0, ...items);
      this.log(`[${laneKey}] Restored ${items.length} queued message(s) after a restart`);
      this.kickLane(runtime, threadRuntime);
    }
  }

  async gracefulStop(options: { drainTimeoutMs?: number } = {}): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.acceptingNewEvents = false;
    this.heldQueues = this.collectQueues();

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
    this.jobs?.stop();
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
    for (const client of this.sideQuestionClients) client.stop();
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

  private async manageQueuedMessages(
    call: CommandCall,
    lanes: Array<ExecutionLane | undefined>,
    clear: boolean,
  ): Promise<void> {
    const { event, targeted } = call;
    const whose = targeted ? ` from <@${call.targetUserId}>` : "";
    const isPendingQueued = (item: QueueItem): item is Extract<QueueItem, { kind: "prompt" }> =>
      item.kind === "prompt" && item.queueMode === "queued" && (targeted || item.event.channel_id === event.channel_id);
    const pending = lanes.flatMap((lane) => [...(lane?.deferred ?? []), ...(lane?.queue ?? [])].filter(isPendingQueued));
    if (!pending.length) {
      await this.replyToCommand(call, targeted ? `No queued messages${whose}.` : "Your queue is empty in this chat.");
      return;
    }
    if (clear) {
      const remove = new Set<QueueItem>(pending);
      for (const lane of lanes) {
        if (!lane) continue;
        lane.queue = lane.queue.filter((item) => !remove.has(item));
        if (lane.deferred) lane.deferred = lane.deferred.filter((item) => !remove.has(item));
      }
      await this.replyToCommand(call, `Cleared ${pending.length} queued message${pending.length === 1 ? "" : "s"}${whose}.`);
      return;
    }
    const lines = pending.map((item, i) => {
      const text = item.cleanedText || item.event.attachments.map((a) => a.filename).join(", ");
      const preview = redactToken(text, this.tokenProvider?.()).replace(/\s+/g, " ").replace(/`/g, "'");
      const waiting = this.isPromptBlocked(item) ? " *(waits for the current request to finish)*" : "";
      const where = targeted ? ` in <#${item.event.channel_id}>` : "";
      return `${i + 1}. \`${preview.length > 100 ? preview.slice(0, 99) + "…" : preview}\`${where}${waiting}`;
    });
    await this.replyToCommand(call, `**Queued messages${whose} (${pending.length})**\n${lines.join("\n")}`);
  }

  private dropQueuedPrompts(lane: ExecutionLane): number {
    let dropped = lane.deferred?.length ?? 0;
    if (lane.deferred) lane.deferred = [];
    for (let i = lane.queue.length - 1; i >= 0; i--) {
      const item = lane.queue[i];
      if (item.kind === "prompt" || item.kind === "continuation") {
        lane.queue.splice(i, 1);
        if (item.kind === "prompt" && item.scheduledContext) {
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
        ensureGitBoundary(permissions.cwd);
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
      customInstructionsDir: runtime.permissions.customInstructionsDir,
    });
    const envRecord: Record<string, string> = {};
    for (const [k, v] of Object.entries(sanitizedEnv)) {
      if (typeof v === "string") {
        envRecord[k] = v;
      }
    }
    const effectiveSettings = this.modelController.getEffectiveModelSettings(runtime, threadEntry);
    const policy = this.lanePolicy(
      runtime,
      threadEntry ? laneKeyForThread(threadEntry.thread_id) : laneKeyForMain(runtime.userId),
    );
    return {
      command: invocation.command,
      prefixArgs: invocation.prefixArgs,
      cwd,
      env: envRecord,
      allowAll: runtime.permissions.allowAll,
      allowAllTools: runtime.permissions.allowAllTools,
      autoApprovePermissions: runtime.permissions.autoApprovePermissions,
      mcpServers: runtime.permissions.mcpServers ? policy.mcpServers : undefined,
      restricted: runtime.permissions.restricted,
      disallowTempDir: runtime.permissions.disallowTempDir,
      noCustomInstructions: runtime.permissions.noCustomInstructions,
      disableBuiltinMcps: runtime.permissions.disableBuiltinMcps,
      allowMcpInstructions: Boolean(this.instructionStore),
      disableMcpServers: runtime.permissions.disableMcpServers
        ? [...runtime.permissions.disableMcpServers]
        : undefined,
      availableTools: policy.availableTools,
      allowTools: policy.allowTools,
      denyTools: policy.denyTools,
      initialModel: effectiveSettings.model,
      initialReasoningEffort: effectiveSettings.reasoningEffort,
      initialContextTier: effectiveSettings.contextTier,
      logLabel,
    };
  }

  /**
   * Per-conversation MCP servers and tool policy. Workers get a `teto` server bound to their own
   * conversation: it carries the owner's `!instructions` and, with background jobs enabled, the job
   * tools (authenticated by token). Sandbox commands then become tracked too.
   */
  private lanePolicy(
    runtime: UserRuntime,
    laneKey: string,
  ): {
    mcpServers: Array<AcpMcpServerSpec | AcpHttpMcpServerSpec>;
    availableTools: string[] | undefined;
    allowTools: string[] | undefined;
    denyTools: string[] | undefined;
  } {
    const perms = runtime.permissions;
    const ownServers = (perms.mcpServers ?? []).map((s) => ({ ...s, args: [...s.args], env: [...s.env] }));
    const mcpServers: Array<AcpMcpServerSpec | AcpHttpMcpServerSpec> = [...ownServers];
    let availableTools = perms.availableTools ? [...perms.availableTools] : undefined;
    let allowTools = perms.allowTools ? [...perms.allowTools] : undefined;
    let denyTools = perms.denyTools ? [...perms.denyTools] : undefined;
    const tetoEnv: AcpMcpServerSpec["env"] = [];
    const addTetoServer = () => {
      if (tetoEnv.length === 0) return;
      mcpServers.push({
        name: TETO_MCP_SERVER_NAME,
        command: process.execPath,
        args: [resolveDistEntrypoint("teto-mcp.js")],
        env: tetoEnv,
      });
    };
    if (this.instructionStore) {
      tetoEnv.push(
        {
          name: "TETO_USER_INSTRUCTIONS_FILE",
          value: this.instructionStore.pathFor(runtime.userId),
        },
        { name: "TETO_INSTRUCTIONS_LOADED_FILE", value: this.instructionStore.loadedPathFor(laneKey) },
      );
    }
    const apiUrl = this.config.httpBaseUrl?.trim();
    if (!this.chatTokens || !apiUrl) {
      addTetoServer();
      return { mcpServers, availableTools, allowTools, denyTools };
    }
    const token = this.chatTokens.issue(laneKey, runtime.userId);
    for (const server of ownServers) {
      if (server.name === "sandbox") {
        server.env = server.env.filter((e) => e.name !== "MAGIC_MAID_API_URL");
        server.env.push({ name: "MAGIC_MAID_API_URL", value: apiUrl }, { name: "MAGIC_MAID_CHAT_TOKEN", value: token });
        if (this.jobs) server.env.push({ name: "MAGIC_MAID_JOBS_ENABLED", value: "true" });
      }
    }
    const isAdmin = runtime.role === "admin";
    if (can(this.actorOf(runtime), "teto.api")) {
      mcpServers.push({
        type: "http",
        name: DISCORD_MCP_SERVER_NAME,
        url: `${apiUrl.replace(/\/+$/, "")}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      });
    }
    const canRunJobs = this.jobs !== null && (isAdmin || (perms.sandboxMode === "docker" && Boolean(perms.sandbox)));
    if (canRunJobs) {
      tetoEnv.push(
        { name: "MAGIC_MAID_API_URL", value: apiUrl },
        { name: "MAGIC_MAID_CHAT_TOKEN", value: token },
        { name: "MAGIC_MAID_JOBS_ROLE", value: isAdmin ? "admin" : "user" },
      );
      if (availableTools && availableTools.length > 0) {
        availableTools = Array.from(
          new Set([...availableTools, ...JOBS_MCP_TOOL_NAMES, ...(isAdmin ? [JOBS_ADMIN_RUN_TOOL_NAME] : [])]),
        );
      }
      if (allowTools && (allowTools.length > 0 || perms.restricted)) {
        allowTools = Array.from(new Set([...allowTools, TETO_MCP_SERVER_NAME]));
      }
      if (isAdmin && this.config.jobsAdminShell === "replace") {
        denyTools = Array.from(new Set([...(denyTools ?? []), "shell"]));
      }
    }
    addTetoServer();
    return { mcpServers, availableTools, allowTools, denyTools };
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
    const policy = this.lanePolicy(runtime, laneKeyForMain(runtime.userId));
    const effectiveSettings = this.modelController.getEffectiveModelSettings(runtime);

    return new CopilotAcpClient({
      command: invocation.command,
      prefixArgs: invocation.prefixArgs,
      cwd,
      env: buildSanitizedChildEnv(this.baseEnv, {
        copilotGithubToken: this.config.copilotGithubToken,
        customInstructionsDir: runtime.permissions.customInstructionsDir,
      }),
      allowAll: runtime.permissions.allowAll,
      allowAllTools: runtime.permissions.allowAllTools,
      autoApprovePermissions: runtime.permissions.autoApprovePermissions,
      mcpServers: policy.mcpServers,
      restricted: runtime.permissions.restricted,
      disallowTempDir: runtime.permissions.disallowTempDir,
      noCustomInstructions: runtime.permissions.noCustomInstructions,
      disableBuiltinMcps: runtime.permissions.disableBuiltinMcps,
      allowMcpInstructions: Boolean(this.instructionStore),
      disableMcpServers: runtime.permissions.disableMcpServers,
      availableTools: policy.availableTools,
      allowTools: policy.allowTools,
      denyTools: policy.denyTools,
      initialModel: effectiveSettings.model,
      initialReasoningEffort: effectiveSettings.reasoningEffort,
      initialContextTier: effectiveSettings.contextTier,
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
    const policy = this.lanePolicy(runtime, laneKeyForThread(threadId));

    return new CopilotAcpClient({
      command: invocation.command,
      prefixArgs: invocation.prefixArgs,
      cwd,
      env: buildSanitizedChildEnv(this.baseEnv, {
        copilotGithubToken: this.config.copilotGithubToken,
        customInstructionsDir: runtime.permissions.customInstructionsDir,
      }),
      allowAll: runtime.permissions.allowAll,
      allowAllTools: runtime.permissions.allowAllTools,
      autoApprovePermissions: runtime.permissions.autoApprovePermissions,
      mcpServers: policy.mcpServers,
      restricted: runtime.permissions.restricted,
      disallowTempDir: runtime.permissions.disallowTempDir,
      noCustomInstructions: runtime.permissions.noCustomInstructions,
      disableBuiltinMcps: runtime.permissions.disableBuiltinMcps,
      allowMcpInstructions: Boolean(this.instructionStore),
      disableMcpServers: runtime.permissions.disableMcpServers,
      availableTools: policy.availableTools,
      allowTools: policy.allowTools,
      denyTools: policy.denyTools,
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

  /** True when stopping every Copilot process wouldn't cut anything off. Queued work is handed over. */
  canRestartFully(): boolean {
    const lanes: ExecutionLane[] = [...this.userRuntimes.values(), ...this.threads.runtimes.values()];
    return (
      !this.nukeController.hasPendingThreadInits() &&
      this.activeSideQuestionPromises.size === 0 &&
      lanes.every((lane) => !lane.busy && !lane.draining) &&
      Array.from(this.userRuntimes.values()).every((rt) => !rt.voiceFastBusy && !rt.voicePendingBatch)
    );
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

  private laneKeyOf(runtime: UserRuntime, threadRuntime?: ThreadRuntime | null): string {
    return threadRuntime ? laneKeyForThread(threadRuntime.threadId) : laneKeyForMain(runtime.userId);
  }

  /** Resolves a lane key to its runtime(s); creates the thread runtime if the thread session still exists. */
  private laneForKey(
    laneKey: string,
    create = false,
  ): { runtime: UserRuntime; threadRuntime?: ThreadRuntime; lane: ExecutionLane } | null {
    if (laneKey.startsWith("main:")) {
      const runtime = this.userRuntimes.get(laneKey.slice("main:".length));
      return runtime ? { runtime, lane: runtime } : null;
    }
    if (laneKey.startsWith("thread:")) {
      const threadId = laneKey.slice("thread:".length);
      const entry = this.threads.sessions.get(threadId);
      const runtime = entry ? this.userRuntimes.get(entry.owner_user_id) : undefined;
      if (!entry || !runtime) return null;
      const existing = this.threads.runtimes.get(threadId);
      if (existing) return { runtime, threadRuntime: existing, lane: existing };
      if (!create) return null;
      const tr = this.threads.getOrCreateThreadRuntime(runtime, threadId);
      return { runtime, threadRuntime: tr, lane: tr };
    }
    return null;
  }

  private laneBelongsTo(laneKey: string, ownerUserId: string): boolean {
    if (laneKey.startsWith("main:")) {
      return laneKey === laneKeyForMain(ownerUserId) && this.userRuntimes.has(ownerUserId);
    }
    if (laneKey.startsWith("thread:")) {
      const entry = this.threads.sessions.get(laneKey.slice("thread:".length));
      return Boolean(entry && entry.owner_user_id === ownerUserId && this.userRuntimes.has(ownerUserId));
    }
    return false;
  }

  /** Queues a non-interrupting continuation for a background request (idempotent per request). */
  private enqueueJobContinuation(request: JobRequestRecord): boolean {
    if (this.disposed) return false;
    const target = this.laneForKey(request.laneKey, true);
    if (!target) return false;
    const { runtime, threadRuntime, lane } = target;
    if (lane.queue.some((item) => item.kind === "continuation" && item.requestId === request.id)) {
      return true;
    }
    const item: QueueItem = { kind: "continuation", requestId: request.id, threadId: threadRuntime?.threadId };
    // Ahead of `!queue` items, behind user messages and other wake-ups; never interrupts the active turn.
    const firstQueued = lane.queue.findIndex((p) => p.kind === "prompt" && p.queueMode === "queued");
    if (firstQueued === -1) lane.queue.push(item);
    else lane.queue.splice(firstQueued, 0, item);
    this.kickLane(runtime, threadRuntime);
    return true;
  }

  private kickLane(runtime: UserRuntime, threadRuntime?: ThreadRuntime): void {
    if (threadRuntime) {
      if (threadRuntime.idleTimer) {
        clearTimeout(threadRuntime.idleTimer);
        threadRuntime.idleTimer = null;
      }
      if (!threadRuntime.draining) void this.drainThreadQueue(runtime, threadRuntime);
    } else if (!runtime.draining) {
      void this.drainUserQueue(runtime);
    }
  }

  /**
   * Copilot reads instructions only when a session starts or resumes, so a chat whose process started
   * with different ones is restarted on the same session. Comparing against what the process recorded
   * also covers changes made before an http.js reload or by editing the files directly.
   */
  private async ensureInstructionsCurrent(runtime: UserRuntime, threadRuntime?: ThreadRuntime): Promise<void> {
    const store = this.instructionStore;
    const acp = (threadRuntime ?? runtime).acpClient;
    if (!store || !acp) return;
    const laneKey = this.laneKeyOf(runtime, threadRuntime);
    const threadEntry = threadRuntime ? this.threads.sessions.get(threadRuntime.threadId) : undefined;
    const sessionId = threadEntry ? threadEntry.session_id : runtime.sessionId;
    try {
      const wanted = store.currentDigest(runtime.userId);
      const isCurrent = () => store.loadedDigest(laneKey) === wanted;
      // The MCP server records what it loaded as it starts, slightly after the session may be ready.
      const settles = async () => {
        for (let i = 0; i < 60 && !isCurrent(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
        return isCurrent();
      };
      if (isCurrent() || this.unconfirmedInstructions.get(laneKey) === wanted) return;
      if (!acp.connected) {
        await acp.ensureReady(sessionId);
        if (await settles()) return;
      }
      this.log(`[${laneKey}] Restarting the Copilot worker to load changed instructions`);
      await acp.restart(acp.currentSessionId ?? sessionId);
      if (await settles()) this.unconfirmedInstructions.delete(laneKey);
      else this.unconfirmedInstructions.set(laneKey, wanted);
      // The process starts with the model it was first created with; reapply this chat's current choice.
      await this.modelController.executeApplySettings(runtime, acp, threadEntry);
    } catch (err) {
      // The prompt that follows starts the worker again and reports a persistent failure itself.
      this.log(`[${laneKey}] Instruction restart failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private isPromptBlocked(item: QueueItem): boolean {
    return (
      item.kind === "prompt" &&
      Boolean(this.jobs) &&
      Boolean(item.waitForRequests?.some((id) => this.jobs!.isOpen(id)))
    );
  }

  /** Moves `!queue` items whose awaited requests are now answered back into the queue, in order. */
  private releaseDeferredPrompts(laneKey: string): void {
    const target = this.laneForKey(laneKey);
    if (!target) return;
    const { runtime, threadRuntime, lane } = target;
    if (!lane.deferred?.length) return;
    const ready = lane.deferred.filter((item) => !this.isPromptBlocked(item));
    if (ready.length === 0) return;
    lane.deferred = lane.deferred.filter((item) => !ready.includes(item));
    const firstQueued = lane.queue.findIndex((p) => p.kind === "prompt" && p.queueMode === "queued");
    if (firstQueued === -1) lane.queue.push(...ready);
    else lane.queue.splice(firstQueued, 0, ...ready);
    this.kickLane(runtime, threadRuntime);
    this.jobs?.refreshIndicator(laneKey);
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

  private insertQueueItem(lane: ExecutionLane, item: QueueItem): void {
    if (item.kind === "prompt" && item.queueMode === "interrupt") {
      if (this.interruptActiveTurn(lane)) {
        this.log(`[user:${item.event.author.id}] Interrupted turn in ${item.event.channel_id} with message ${item.event.id}`);
      }
      // Keep leading reset/model operations ahead of the replacement, but don't discard pending prompts.
      const firstPrompt = lane.queue.findIndex(
        (pending) => pending.kind === "prompt" || pending.kind === "continuation",
      );
      if (firstPrompt !== -1) {
        lane.queue.splice(firstPrompt, 0, item);
        return;
      }
    }
    lane.queue.push(item);
  }

  private enqueue(runtime: UserRuntime, item: QueueItem): void {
    this.insertQueueItem(runtime, item);
    if (!runtime.draining) {
      void this.drainUserQueue(runtime);
    }
  }

  private enqueueThread(runtime: UserRuntime, tr: ThreadRuntime, item: QueueItem): void {
    if (tr.idleTimer) {
      clearTimeout(tr.idleTimer);
      tr.idleTimer = null;
    }
    this.insertQueueItem(tr, item);
    if (!tr.draining) {
      void this.drainThreadQueue(runtime, tr);
    }
  }

  private takeNext(lane: ExecutionLane): QueueItem | undefined {
    if (this.disposed || this.queuesPaused) return undefined;
    if (!this.holding) return lane.queue.shift();
    const next = lane.queue.findIndex(
      (item) => item.kind !== "continuation" && !(item.kind === "prompt" && (item.queueMode === "queued" || item.scheduledContext)),
    );
    return next === -1 ? undefined : lane.queue.splice(next, 1)[0];
  }

  private async drainUserQueue(runtime: UserRuntime): Promise<void> {
    if (runtime.draining) {
      return;
    }
    runtime.draining = true;

    try {
      for (let item = this.takeNext(runtime); item; item = this.takeNext(runtime)) {
        if (this.isPromptBlocked(item)) {
          (runtime.deferred ??= []).push(item);
          this.jobs?.refreshIndicator(laneKeyForMain(runtime.userId));
          continue;
        }
        runtime.busy = true;
        runtime.starting = item;
        try {
          if (item.kind === "reset") {
            await this.executeReset(runtime, item.event);
          } else if (item.kind === "reset_sandbox") {
            await this.executeResetSandbox(runtime, item.event);
          } else if (item.kind === "apply_settings") {
            await this.modelController.executeApplySettings(runtime, runtime.acpClient);
          } else if (item.kind === "refresh_models") {
            await this.modelController.executeRefreshModels(runtime, item.event);
          } else if (item.kind === "continuation") {
            await this.executeContinuation(runtime, undefined, item.requestId);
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
          runtime.starting = null;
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
      for (let item = this.takeNext(tr); item; item = this.takeNext(tr)) {
        if (this.isPromptBlocked(item)) {
          (tr.deferred ??= []).push(item);
          this.jobs?.refreshIndicator(laneKeyForThread(tr.threadId));
          continue;
        }
        tr.busy = true;
        tr.starting = item;
        try {
          if (item.kind === "reset") {
            await this.executeReset(runtime, item.event, tr);
          } else if (item.kind === "continuation") {
            await this.executeContinuation(runtime, tr, item.requestId);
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
          tr.starting = null;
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

  private startTyping(channelId: string): ReturnType<typeof setInterval> {
    const trigger = () => {
      void this.client.triggerTyping(channelId).catch(() => {});
    };
    trigger();
    return setInterval(trigger, this.typingIntervalMs);
  }

  private async executePrompt(
    runtime: UserRuntime,
    event: DiscordEventRecord,
    cleanedText: string,
    voiceContext?: PromptVoiceContext,
    threadRuntime?: ThreadRuntime,
    scheduledContext?: PromptScheduledContext,
    extraImages?: readonly AcpImageAttachment[],
    continuationRequestId?: string,
  ): Promise<void> {
    const threadEntry = threadRuntime ? this.threads.sessions.get(threadRuntime.threadId) : undefined;
    const lane: ExecutionLane = threadRuntime ?? runtime;
    const startingItem = lane.starting;
    const laneKey = this.laneKeyOf(runtime, threadRuntime);
    // Each chat (main or thread) answers from its own saved outage; scheduled runs have their own fallback.
    // Wake-ups skip the gate so an outage can't re-post the same notice every time they retry.
    if (!scheduledContext && !continuationRequestId) {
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

    const typingTimer = scheduledContext ? undefined : this.startTyping(event.channel_id);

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
      footer: this.jobs ? () => this.jobs?.progressFooter(laneKey) ?? null : undefined,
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
    let jobRequestId: string | null = null;
    let jobTurnEnded = false;
    const endJobTurn = (outcome: { interrupted?: boolean; errored?: boolean }) => {
      if (jobTurnEnded) return;
      jobTurnEnded = true;
      this.jobs?.endTurn(jobRequestId, outcome);
    };
    if (this.jobs && !voiceOnlyTurn) {
      jobRequestId = this.jobs.beginTurn({
        laneKey,
        ownerUserId: runtime.userId,
        continuationRequestId,
        trigger: {
          messageId: event.id,
          channelId: event.channel_id,
          guildId: event.guild_id,
          authorId: event.author.id,
          authorUsername: event.author.username,
          authorGlobalName: event.author.global_name ?? null,
        },
        summary: cleanedText || event.content,
        scheduled: Boolean(scheduledContext),
      });
      activeTurn.jobRequestId = jobRequestId;
    }
    if (!voiceOnlyTurn && !scheduledContext) {
      progress.start();
    }

    let prompt: string;

    const turnMetadata: AcpTurnMetadata = {
      userId: runtime.userId,
      channelId: event.channel_id,
      triggerMessageId: event.id,
      threadId: threadRuntime?.threadId ?? null,
      progressMessageId: createdProgressMsgId,
      voiceOnly: voiceOnlyTurn,
      voiceContext: voiceContext ?? null,
      scheduledContext: scheduledContext ?? null,
      jobRequestId,
      jobSummary: jobRequestId ? (cleanedText || event.content).slice(0, 1_500) : null,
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
            lane.starting = null;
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
          customInstructionsDir: runtime.permissions.customInstructionsDir,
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
      let scriptReply: string | undefined;
      const run = scheduledContext?.run;
      if (scheduledContext && run) {
        run.started = Date.now();
        const task = this.scheduler?.getTask(scheduledContext.taskId);
        if (!task && run.recurring) return;
        if (task && task.schedule_kind !== "once") {
          if (task.owner_user_id !== runtime.userId || task.channel_id !== event.channel_id ||
              !this.isChannelAllowed(task.channel_id, task.parent_channel_id) ||
              (threadEntry && threadEntry.owner_user_id !== runtime.userId)) {
            throw new Error("Schedule owner or target changed before execution.");
          }
          const prepared = await prepareRun(task, run, {
            permissions: runtime.permissions, signal: abortController.signal,
            catalog: async () => {
              const catalog = await this.modelController.refreshLaneCatalog(runtime, threadRuntime);
              if (catalog.lastError) throw new Error(catalog.lastError);
              return catalog.availableModels;
            },
          });
          if (this.disposed || !this.scheduler?.getTask(task.id)) return;
          scriptReply = prepared.reply;
          if (prepared.instructions) cleanedText += `\n\n${redactToken(prepared.instructions, this.tokenProvider?.())}`;
          // Only the decision and state digest are needed to resume delivery after a restart.
          if (run.observation) delete run.observation.data;
        }
      }
      if (continuationRequestId && this.jobs) {
        prompt = await this.jobs.buildContinuationPrompt(continuationRequestId);
      } else {
        prompt = formatBridgePrompt(event, cleanedText, runtime.role, runtime.permissions.sandboxMode, Boolean(scheduledContext));
        if (this.jobs && !scheduledContext && this.jobs.outstandingContext(laneKey, jobRequestId)) {
          // A new message is often a status question: refresh pending checks briefly first.
          await this.jobs.refreshLaneChecks(laneKey, 4_000);
          const outstanding = this.jobs.outstandingContext(laneKey, jobRequestId);
          if (outstanding) prompt += `\n\n${outstanding}`;
        }
      }
      if (run?.review) {
        prompt += `\nThis is a review run: even for ${SCHEDULE_NO_REPLY}, append the required private ${PLAN_MARKER} line. Only the result before it is delivered.`;
      }
      if (useAcp && scriptReply === undefined && !activeTurn.interrupted) {
        await this.ensureInstructionsCurrent(runtime, threadRuntime);
      }
      const executeModel = () => scheduledContext
        ? this.modelController.runScheduledPrompt({
            context: scheduledContext,
            settings,
            acp: useAcp ? lane.acpClient : null,
            sessionId: threadEntry ? threadEntry.session_id : runtime.sessionId,
            runAttempt,
            canRetry: () => !toolStarted && !activeTurn.interrupted && !this.disposed,
            beforeFallback: async () => {
              lane.starting = startingItem;
              if (daemonTurnId && this.acpDaemonClient) {
                await this.acpDaemonClient.ackTurn(daemonTurnId);
                daemonTurnId = null;
              }
            },
          })
        : runAttempt(settings.model);
      const { timedOut, cancelled, errorMessage, rawOutput } = scriptReply !== undefined
        ? { timedOut: false, cancelled: false, errorMessage: null, rawOutput: scriptReply }
        : await executeModel();

      if (activeTurn.interrupted || cancelled) {
        endJobTurn({ interrupted: true });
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
      jobTurnEnded = true;
      await this.deliverTurnResult({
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
        jobRequestId,
        laneKey,
      });
      if (daemonTurnId && this.acpDaemonClient && !this.disposed) {
        void this.acpDaemonClient.ackTurn(daemonTurnId).catch(() => {});
      }
    } catch (err) {
      if (err instanceof AcpClientDetachedError) {
        // http.js is reloading while acp-daemon.js keeps the turn alive; do NOT delete
        // the progress message or ack the turn so the next http.js delivers the reply!
        detachedDuringShutdown = true;
        jobTurnEnded = true;
        progress.stopTimer();
        return;
      }
      if (activeTurn.interrupted) {
        endJobTurn({ interrupted: true });
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        if (scheduledContext && !this.disposed) {
          await this.reportScheduledFailure(scheduledContext, event.channel_id, event.id, null, "Cancelled.");
        }
        if (daemonTurnId && this.acpDaemonClient) {
          void this.acpDaemonClient.ackTurn(daemonTurnId).catch(() => {});
        }
        return;
      }
      endJobTurn({ errored: true });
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
      endJobTurn({ interrupted: true });
      if (lane.activeTurn === activeTurn) {
        lane.activeTurn = null;
      }
      if (!detachedDuringShutdown) this.jobs?.refreshIndicator(laneKey);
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

  private async finishScheduledRun(
    context: PromptScheduledContext, channelId: string, promptId: string | undefined,
    error: string | null, messageId: string | null, excerpt?: string,
  ): Promise<void> {
    const run = context.run;
    let metric: RunMetric | undefined;
    if (run) {
      const end = Date.now();
      const thread = this.threads.sessions.get(channelId);
      const sessionId = thread ? thread.session_id : this.userRuntimes.get(context.ownerUserId)?.sessionId;
      let credits: number | null = run.mode === "script" ? 0 : null;
      if (sessionId && run.mode !== "script") {
        try {
          credits = await readTurnCredits(sessionId, run.started, end, resolveSessionStoreDbPath(this.baseEnv));
        } catch (err) {
          this.log(`Could not meter schedule ${context.taskId}: ${String(err)}`);
        }
      }
      metric = {
        mode: run.mode, credits, durationMs: Math.max(0, end - run.started),
        outcome: error ? "failed" : excerpt ? "reported" : "silent",
      };
    }
    const notice = promptId && this.scheduler?.finishPrompt(context.taskId, promptId, error,
      run && metric ? { run, metric } : undefined);
    if (notice || (context.dmOwner && excerpt)) {
      const nextReview = this.scheduler?.getTask(context.taskId)?.automation?.reviewAt;
      const body = [
        notice,
        notice && nextReview ? `Next review: <t:${Math.floor(Date.parse(nextReview) / 1000)}:R>` : undefined,
        metric ? `Execution: ${formatMetric(metric)}` : undefined,
        context.dmOwner ? excerpt : undefined,
      ].filter(Boolean).join("\n");
      await this.sendScheduledDmNotification({ ...context, channelId, messageId, excerpt: body, silent: !excerpt });
    }
  }

  private async reportScheduledFailure(
    context: PromptScheduledContext,
    channelId: string,
    promptId: string | undefined,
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
    await this.prepareScheduledDelivery(channelId);
    const firstId = await this.postFinalChunks(channelId, undefined, progressMessageId, [text]);
    await this.finishScheduledRun(context, channelId, promptId, error, firstId, text);
  }

  /**
   * Delivers a finished turn. When its background-job request still has open work, the text is
   * posted as a labelled progress update and the request keeps waiting instead of being answered.
   */
  private async deliverTurnResult(params: {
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
    jobRequestId: string | null;
    laneKey: string;
  }): Promise<void> {
    const { jobRequestId, laneKey, ...outcome } = params;
    const decision =
      this.jobs && jobRequestId
        ? this.jobs.endTurn(jobRequestId, { errored: params.timedOut || Boolean(params.errorMessage) })
        : "final";
    if (decision === "suspend") {
      const text = params.rawOutput.trim();
      if (!text) {
        if (params.progressMessageId) {
          await this.client.deleteMessage?.(params.channelId, params.progressMessageId).catch(() => {});
          this.unregisterActiveProgress(params.progressMessageId);
        }
        params.runtime.processedCount += 1;
        params.runtime.lastRunAt = new Date().toISOString();
        return;
      }
      await this.deliverPromptOutcome({
        ...outcome,
        rawOutput: `-# ${this.config.progressEmoji?.trim() || "⏳"} Progress update · still working on this request\n${text}`,
        footer: null,
      });
      return;
    }
    await this.deliverPromptOutcome({
      ...outcome,
      footer: this.jobs?.finalFooter(laneKey, jobRequestId) ?? null,
    });
  }

  private async executeContinuation(
    runtime: UserRuntime,
    threadRuntime: ThreadRuntime | undefined,
    requestId: string,
  ): Promise<void> {
    const req = this.jobs?.getRequest(requestId);
    if (!req || req.state !== "wake_pending" || req.laneKey !== this.laneKeyOf(runtime, threadRuntime)) {
      return;
    }
    const event: DiscordEventRecord = {
      id: req.trigger.messageId,
      guild_id: req.guildId,
      channel_id: req.channelId,
      author: {
        id: req.trigger.authorId,
        username: req.trigger.authorUsername,
        global_name: req.trigger.authorGlobalName,
        bot: false,
      },
      content: req.summary,
      timestamp: new Date().toISOString(),
      reply_to_message_id: null,
      mentions_bot: true,
      attachments: [],
      embed_count: 0,
    };
    await this.executePrompt(runtime, event, req.summary, undefined, threadRuntime, undefined, undefined, requestId);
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
    /** Appended to a successful reply (e.g. other background jobs still running). */
    footer?: string | null;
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
      footer,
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

    let sanitizedOut = redactToken(rawOutput.trim(), this.tokenProvider?.());
    const timeoutMessage = `${backendLabel} timed out after ${Math.round(this.config.timeoutMs / 1000)}s.`;
    if (scheduledContext) {
      const run = scheduledContext.run;
      const task = this.scheduler?.getTask(scheduledContext.taskId);
      if (run && !timedOut && !errorMessage && (run.review || sanitizedOut.includes(PLAN_MARKER))) {
        try {
          const lane = params.threadRuntime ?? runtime;
          sanitizedOut = run.review && task
            ? await validateReview(task, run, sanitizedOut, {
              permissions: runtime.permissions,
              signal: lane.activeTurn?.abortController.signal ?? new AbortController().signal,
              catalog: async () => lane.acpClient?.getAvailableModels() ?? [],
            })
            : parseReview(sanitizedOut).reply;
        } catch (err) {
          await this.reportScheduledFailure(scheduledContext, channelId, triggerMessageId, progressMessageId,
            `${run.scriptError ? `${run.scriptError} ` : ""}Optimization failed: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }
      const failedReply = isModelUnavailableReplyText(sanitizedOut) ||
        sanitizedOut === "Error: No response was returned. Send your message again to retry." ||
        /^(?:⚠️\s*)?(?:Error:\s*)?Execution failed:/i.test(sanitizedOut);
      const failure = timedOut ? timeoutMessage : errorMessage || run?.scriptError ||
        (failedReply ? sanitizedOut : !sanitizedOut ? "Copilot returned no output." : null);
      if (failure) {
        await this.reportScheduledFailure(scheduledContext, channelId, triggerMessageId, progressMessageId, failure);
        return;
      }
      if (run?.review && run.decision !== "keep") {
        delete run.observation;
      }
      if (run?.observation?.action === "complete" || run?.observation?.action === "notify") {
        sanitizedOut = run.observation.message;
      }
      await this.prepareScheduledDelivery(channelId);
      if (sanitizedOut === SCHEDULE_NO_REPLY) {
        const ranAt = Math.floor((run?.started ?? Date.now()) / 1000);
        let receipt: MessageSummary;
        try {
          receipt = await this.client.sendMessage(
            channelId, `-# ✓ <t:${ranAt}:f> · ${scheduledContext.taskName} ran. Nothing to report.`, QUIET_SCHEDULE_POST,
          );
        } catch (err) {
          await this.reportScheduledFailure(scheduledContext, channelId, triggerMessageId, null,
            `Check ran, but the status message failed: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        await this.finishScheduledRun(scheduledContext, channelId, triggerMessageId, null, receipt.id);
        this.log(`Schedule ${scheduledContext.taskId} completed without notification (${triggerMessageId}).`);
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

    const baseReply = scheduledContext?.fallbackFrom
      ? `-# Used \`auto\` for this run because \`${scheduledContext.fallbackFrom}\` was unavailable.\n${sanitizedOut}`
      : sanitizedOut;
    const reply = footer ? `${baseReply}\n${footer}` : baseReply;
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
        index === 0 && !voiceOnlyTurn && !scheduledContext ? triggerMessageId : undefined,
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
      await this.finishScheduledRun(scheduledContext, channelId, triggerMessageId, null, firstId, reply);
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
      this.restoreHeldQueues();
    });
    this.reattachInFlight = run;
    return run;
  }

  private async performReattachPendingTurns(): Promise<number> {
    if (!this.config.enabled || !this.acpDaemonClient || this.disposed) {
      return 0;
    }

    let workers: AcpWorkerState[];
    try {
      workers = await this.acpDaemonClient.listWorkers();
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

    for (const { workerKey } of workers) {
      // An `!ask` that was answered right before the restart.
      if (workerKey.startsWith("ask:") && !pending.some((turn) => turn.workerKey === workerKey)) {
        void this.acpDaemonClient.deleteWorker(workerKey).catch(() => {});
      }
    }

    let reattached = 0;
    for (const turn of pending) {
      // Turns started since then belong to this process, which is already following them.
      if (this.disposed || this.reattachedTurnIds.has(turn.turnId) || turn.startedAtMs >= this.createdAtMs) {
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

      if (meta.sideQuestion) {
        // The worker already exists, so its spec isn't needed again.
        const client = this.createSideQuestionClient(meta.userId, turn.workerKey, {} as AcpWorkerSpec);
        this.trackSideQuestion(
          this.followSideQuestion(meta, client, () => turn.turnId, () => client.attachTurn(turn.turnId)).finally(() => {
            this.reattachedTurnIds.delete(turn.turnId);
          }),
        );
        continue;
      }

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
    const laneKey = this.laneKeyOf(runtime, threadRuntime);
    const scheduledForJobs = Boolean(meta.scheduledContext);
    const jobRequestId =
      this.jobs &&
      meta.jobRequestId &&
      this.jobs.rebindTurn(laneKey, meta.jobRequestId, {
        ownerUserId: runtime.userId,
        trigger: {
          messageId: meta.triggerMessageId,
          channelId: meta.channelId,
          guildId: threadEntry?.guild_id ?? "",
          authorId: runtime.userId,
          authorUsername: `user_${runtime.userId}`,
          authorGlobalName: null,
        },
        summary: meta.jobSummary || "(request text unavailable after a Teto restart)",
        scheduled: scheduledForJobs,
      })
        ? meta.jobRequestId
        : null;
    let jobTurnEnded = false;
    const endJobTurn = (outcome: { interrupted?: boolean; errored?: boolean }) => {
      if (jobTurnEnded) return;
      jobTurnEnded = true;
      this.jobs?.endTurn(jobRequestId, outcome);
    };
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
        endJobTurn({ interrupted: true });
        await reportCancellation();
        if (progressMsgId) {
          if (this.client.deleteMessage) {
            await this.client.deleteMessage(meta.channelId, progressMsgId).catch(() => {});
          }
          this.unregisterActiveProgress(progressMsgId);
        }
      } else if (turn.status === "failed") {
        endJobTurn({ errored: true });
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
        jobTurnEnded = true;
        await this.deliverTurnResult({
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
          jobRequestId,
          laneKey,
        });
      }
      endJobTurn({ interrupted: true });
      this.jobs?.refreshIndicator(laneKey);
      if (!this.disposed && this.acpDaemonClient) {
        await this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
      }
      return;
    }

    // Still-running turn: mark lane busy & draining so queued messages wait cleanly until it completes
    if (!remoteClient) {
      endJobTurn({ interrupted: true });
      return;
    }
    lane.busy = true;
    lane.draining = true;
    const typingTimer = scheduledContext ? undefined : this.startTyping(meta.channelId);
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
      footer: this.jobs ? () => this.jobs?.progressFooter(laneKey) ?? null : undefined,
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
      jobRequestId,
    };
    lane.activeTurn = activeTurn;
    if (!voiceOnlyTurn && !scheduledContext) {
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
        endJobTurn({ interrupted: true });
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        await reportCancellation();
        if (this.acpDaemonClient) {
          void this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
        }
        return;
      }
      const progressMessageId = await progress.finish();
      jobTurnEnded = true;
      await this.deliverTurnResult({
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
        jobRequestId,
        laneKey,
      });
      if (!this.disposed && this.acpDaemonClient) {
        await this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
      }
    } catch (err) {
      if (err instanceof AcpClientDetachedError) {
        detachedDuringShutdown = true;
        jobTurnEnded = true;
        progress.stopTimer();
        return;
      }
      if (activeTurn.interrupted) {
        endJobTurn({ interrupted: true });
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        await reportCancellation();
        if (this.acpDaemonClient) {
          void this.acpDaemonClient.ackTurn(turn.turnId).catch(() => {});
        }
        return;
      }
      endJobTurn({ errored: true });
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
      endJobTurn({ interrupted: true });
      if (lane.activeTurn === activeTurn) {
        lane.activeTurn = null;
      }
      if (!detachedDuringShutdown) this.jobs?.refreshIndicator(laneKey);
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
    silent?: boolean;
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
      await this.client.sendMessage(dm.channel_id, content, options.silent ? QUIET_SCHEDULE_POST : { suppressEmbeds: true });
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
    pingMentions = true,
  ): Promise<string | null> {
    try {
      const sent = await this.client.sendMessage(channelId, content, {
        replyToMessageId,
        ...(pingMentions ? {} : { repliedUser: false }),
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
