import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AcpDaemonClient } from "../acp/remote-acp-client.js";
import { forkSession } from "../acp/session-fork.js";
import { resolveCopilotSessionStateDir } from "../acp/session-prune.js";
import { ChatTokens } from "../access/chat-tokens.js";
import { can, type Actor } from "../access/policy.js";
import {
  buildSanitizedChildEnv,
  resolveCopilotCliInvocation,
  resolveRolePermissions,
  resolveSandboxMcpScriptPath,
  type RolePermissionProfile,
  type RoleSandboxConfig,
} from "../access/roles.js";
import { redactToken, type CopilotBridgeConfig, type UserRole } from "../core/config.js";
import { resolveSessionStoreDbPath } from "../dashboard/copilot-usage.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { GatewayThreadInfo, GatewayVoiceStateChangeEvent } from "../discord/gateway.js";
import { JobApiError, JobManager } from "../jobs/job-manager.js";
import { laneKeyForThread, type JobRequestRecord } from "../jobs/job-types.js";
import { NukeController } from "../nuke/nuke.js";
import { formatFairNukeTranscript, NukeReport, type NukeSnapshotMessage } from "../nuke/report.js";
import { ModelCatalog, type CopilotModel } from "../models/model-catalog.js";
import { ModelController, type ModelDisplay } from "../models/model-controller.js";
import { clearCopilotCliCaches, isModelUnavailableError, isModelUnavailableReplyText } from "../models/model-health.js";
import { ModelOptionsStore } from "../models/model-options.js";
import { Delivery } from "../replies/delivery.js";
import { DISCORD_DATA_NOTICE } from "../replies/discord-text.js";
import {
  extractConciseSentences,
  formatBridgePrompt,
  describeProgress,
  splitDiscordMessage,
  stripBotMention,
  type ProgressState,
} from "../replies/format.js";
import { Outbox } from "../replies/outbox.js";
import { StatusBoard, type Activity } from "../replies/status-board.js";
import { DockerSandbox } from "../sandbox/docker-sandbox.js";
import { ScheduledRuns } from "../scheduler/scheduled-runs.js";
import type { PromptDispatch, ScheduleChannelResolution, ScheduledTask, Scheduler } from "../scheduler/scheduler.js";
import type { RestartNews, TetoLifecycle } from "../service/lifecycle.js";
import { describeRestart } from "../service/restart-news.js";
import type { VisionRelayManager } from "../vision/vision-relay.js";
import { VoiceCoordinator } from "../voice/voice-coordinator.js";
import type { VoiceTranscribeStateEvent, VoiceTranscriptEvent } from "../voice/voice-manager.js";
import { Banners } from "./banners.js";
import { ChatCommands } from "./chat-commands.js";
import type { Chat, QueueItem } from "./chat.js";
import { actorOf, Chats } from "./chats.js";
import { FreshSessions } from "./fresh-sessions.js";
import {
  DEFAULT_THREAD_ACP_IDLE_TIMEOUT_MS,
  DEFAULT_THREAD_BANNER_OPENING_WAIT_MS,
  DEFAULT_TYPING_INTERVAL_MS,
  type BridgeThreadGateway,
  type BridgeVoiceController,
  type BridgeVoiceGateway,
  type CopilotBridgeDiscordClient,
  type CopilotBridgeOptions,
  type CopilotBridgeStatus,
  type CopilotBridgeUserStatus,
} from "./helpers.js";
import { InstructionsController, InstructionStore } from "./instructions.js";
import { Reattacher } from "./reattach.js";
import { Rewinder } from "./rewind.js";
import { MessageRouter } from "./router.js";
import { adminNote, postRequest } from "./relay.js";
import { SandboxThreads } from "./sandbox-threads.js";
import { SideQuestions } from "./side-questions.js";
import { BridgeStore, type PersistedThreadSession, type PersistedUserModelSettings } from "./store.js";
import { ThreadOpening } from "./thread-opening.js";
import { ThreadController } from "./threads.js";
import { TurnRunner } from "./turn-runner.js";
import { Workers } from "./workers.js";

export {
  buildSanitizedChildEnv,
  extractConciseSentences,
  formatBridgePrompt,
  formatFairNukeTranscript,
  describeProgress,
  isModelUnavailableError,
  isModelUnavailableReplyText,
  resolveCopilotCliInvocation,
  resolveRolePermissions,
  resolveSandboxMcpScriptPath,
  splitDiscordMessage,
  stripBotMention,
  type BridgeThreadGateway,
  type BridgeVoiceController,
  type BridgeVoiceGateway,
  type CopilotBridgeDiscordClient,
  type CopilotBridgeOptions,
  type CopilotBridgeStatus,
  type CopilotBridgeUserStatus,
  type NukeSnapshotMessage,
  type ProgressState,
  type RolePermissionProfile,
  type RoleSandboxConfig,
};

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const MANAGER_RETRY_MS = 2_000;

/** Connects Discord and Copilot. The parts below do the work; this sets them up and is what the rest of Teto talks to. */
export class CopilotBridge {
  private readonly config: CopilotBridgeConfig;
  private readonly client: CopilotBridgeDiscordClient;
  private readonly tokenProvider?: () => string | undefined;
  private readonly onLog?: (message: string) => void;
  private readonly daemon: AcpDaemonClient;
  private readonly primaryUserId: string | null;

  private readonly store: BridgeStore;
  private readonly outbox: Outbox;
  private readonly status: StatusBoard;
  private readonly threads: ThreadController;
  private readonly chats: Chats;
  private readonly models: ModelController;
  private readonly workers: Workers;
  private readonly voice: VoiceCoordinator;
  private readonly schedules: ScheduledRuns;
  private readonly turns: TurnRunner;
  private readonly questions: SideQuestions;
  private readonly rewinder: Rewinder;
  private readonly opening: ThreadOpening;
  private readonly nuke: NukeController;
  private readonly router: MessageRouter;
  private readonly reattacher: Reattacher;
  private readonly chatTokens: ChatTokens | null;
  private readonly jobs: JobManager | null;

  private scheduler: Scheduler | null = null;
  private lifecycle: TetoLifecycle | null = null;
  private readonly catalog: ModelCatalog;
  private modelDisplay: (() => ModelDisplay) | null = null;
  private modelOptions: ModelOptionsStore | null = null;

  private accepting = true;
  private stopped = false;
  private setupError: string | null = null;
  private idleResolvers: Array<() => void> = [];

  constructor(options: CopilotBridgeOptions) {
    const { config, client } = options;
    if (config.enabled && !config.acpDaemonUrl) throw new Error("Copilot can't run without the ACP daemon.");
    this.config = config;
    this.client = client;
    this.tokenProvider = options.tokenProvider;
    this.onLog = options.onLog;
    this.daemon = new AcpDaemonClient(config.acpDaemonUrl ?? "", fetch, config.acpDaemonToken);
    this.chatTokens = config.enabled ? (options.tokens ?? new ChatTokens()) : null;

    const baseEnv = options.baseEnv ?? process.env;
    const fetchFn = options.fetchFn ?? fetch;
    const channelIds = new Set(config.channelIds);
    const lastTextChannelByGuild = new Map<string, string>();
    const log = (message: string) => this.log(message);
    const redact = (text: string) => redactToken(text, this.tokenProvider?.());
    const isStopped = () => this.stopped;
    const isAccepting = () => this.accepting && !this.stopped;
    const jobs = () => this.jobs;
    const scheduler = () => this.scheduler;
    const rememberSession = (userId: string, sessionId: string) => this.store.rememberSessions([[userId, sessionId]]);
    const settled = () => this.resolveIdleWaiters();
    const mustWait = (item: QueueItem) =>
      item.kind === "prompt" && Boolean(item.waitForRequests?.some((id) => this.jobs?.isOpen(id)));

    const dataDir = path.dirname(config.sessionIdFilePath);
    this.store = new BridgeStore({
      legacySessionIdFilePath: config.sessionIdFilePath,
      explicitLegacySessionId: config.sessionId,
      sessionsFilePath: config.sessionsFilePath ?? path.join(dataDir, "copilot-sessions.json"),
      settingsFilePath: config.settingsFilePath,
      owedAnswersFilePath: config.owedAnswersFilePath ?? path.join(dataDir, "owed-answers.json"),
      pendingNukesFilePath: config.pendingNukesFilePath ?? path.join(dataDir, "pending-nukes.json"),
      onLog: log,
    });

    this.outbox = new Outbox({
      client,
      store: this.store,
      typingIntervalMs: options.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS,
      noticeLifetimeMs: options.clearNoticeAutoDeleteMs ?? 5_000,
      renderPng: options.tablePngRenderer,
      answerRetryDelaysMs: options.answerRetryDelaysMs,
      schedules: {
        pending: ({ context, prompt_id }) => prompt_id && this.schedules.resumed(context, prompt_id),
        record: (schedule, result) => this.schedules.record(schedule, result),
      },
      settled,
      log,
    });

    this.status = new StatusBoard({
      client,
      store: this.store,
      intervalMs: config.progressIntervalMs,
      moveDelayMs: options.statusMoveDelayMs,
      emoji: config.progressEmoji,
      activities: () => this.activities(),
      isThread: (id) => this.threads.sessions.has(id),
      log,
    });

    this.threads = new ThreadController({
      config,
      client,
      store: this.store,
      channelIds,
      outbox: this.outbox,
      chats: () => this.chats,
      initialThreadGateway: options.threadGateway,
      hasActiveScheduleForThread: (id) => this.scheduler?.hasActiveScheduleForThread(id) ?? false,
      onThreadDeleted: (id) => {
        // A nuked thread's delete event can arrive before its data moves to the replacement thread.
        if (this.nuke.isNuking(id)) return;
        this.scheduler?.handleThreadDeleted(id);
        this.jobs?.cancelLane(laneKeyForThread(id), "The thread was deleted.");
      },
      isDisposed: isStopped,
      isCarryingOverParent: (parentId) => this.nuke.isCarryingOverParent(parentId),
      isNuking: (channelId) => this.nuke.isNuking(channelId),
      onThreadOpened: (entry) => this.opening.start(entry),
      log,
    });

    this.chats = new Chats({
      threads: this.threads.sessions,
      store: this.store,
      accessFor: (role, userId) => resolveRolePermissions(role, config, userId),
      idleTimeoutMs: Math.max(0, options.threadAcpIdleTimeoutMs ?? DEFAULT_THREAD_ACP_IDLE_TIMEOUT_MS),
      host: {
        run: (chat, item) => this.runItem(chat, item),
        mustWait,
        statusChanged: () => this.status.refresh(),
        interrupted: ({ question, jobRequestId }) => {
          if (question) this.outbox.owed.forget(question.messageId);
          this.jobs?.interrupted(jobRequestId);
        },
        dropped: (items) => this.schedules.dropped(items),
        createWorker: (chat) => this.workers.forChat(chat),
        saveSession: (chat) => (chat.thread ? this.threads.persistSessions() : this.saveMainSessions()),
        settled,
        processEnded: (chat) => this.workers.subagentsEnded(chat),
        log,
      },
    });

    this.catalog = new ModelCatalog(options.fetchModels ?? null, log);
    this.models = new ModelController({
      config,
      catalog: this.catalog,
      chats: this.chats,
      threadSessions: this.threads.sessions,
      outbox: this.outbox,
      clearCopilotCaches: () => {
        if (options.copilotCacheDir !== null) clearCopilotCliCaches(options.copilotCacheDir);
      },
      saveSettings: () => this.saveSettings(),
      saveThreads: () => this.threads.persistSessions(),
      modelDisplay: () => this.modelDisplay?.(),
      modelOptions: () => this.modelOptions ?? undefined,
      redact,
      isStopped,
      log,
    });

    const instructionStore = config.enabled && config.instructionsDir ? new InstructionStore(config.instructionsDir) : null;
    this.workers = new Workers({
      config,
      baseEnv,
      daemon: this.daemon,
      tokens: this.chatTokens,
      instructions: instructionStore,
      models: () => this.models,
      jobsEnabled: () => this.jobs !== null,
      rememberSession,
      log,
    });

    const roles = this.configuredRoles();
    this.primaryUserId = Object.keys(roles).find((id) => roles[id] === "admin") ?? Object.keys(roles)[0] ?? null;

    this.voice = new VoiceCoordinator({
      config,
      client,
      tokenProvider: this.tokenProvider,
      baseEnv,
      acpDaemonClient: this.daemon,
      voiceAcpClientFactory: options.voiceAcpClientFactory,
      channelIds,
      chats: this.chats,
      models: this.models,
      outbox: this.outbox,
      primaryUserId: this.primaryUserId,
      rememberSession,
      lastTextChannelByGuild,
      initialVoiceManager: options.voiceManager,
      initialVoiceGateway: options.voiceGateway,
      initialVisionRelay: options.visionRelay,
      isDisposed: isStopped,
      isAcceptingNewEvents: () => this.accepting,
      ensureUserWorkingDir: (permissions) => this.workers.workingDir(permissions),
      getUserActiveThreads: (userId) => this.threads.activeThreadsOf(userId),
      log,
    });

    this.schedules = new ScheduledRuns({
      client,
      outbox: this.outbox,
      chats: this.chats,
      threads: this.threads,
      maxQueueSize: config.maxQueueSize,
      baseEnv,
      scheduler,
      refreshCatalog: (chat) => this.models.refreshCatalog(chat),
      redact,
      isStopped,
      log,
    });

    this.turns = new TurnRunner({
      config,
      daemon: this.daemon,
      fetchFn,
      outbox: this.outbox,
      delivery: new Delivery({
        outbox: this.outbox,
        schedules: this.schedules,
        timeoutMs: config.timeoutMs,
        renderPng: options.tablePngRenderer,
        speak: (voiceContext, chat, text) => this.voice.speakReply(voiceContext, chat, text),
        reportModelUnavailable: ({ chat, channelId, triggerMessageId }, reason) => {
          const model = this.models.settingsFor(chat).model ?? "configured default";
          return this.models.reportModelUnavailable(chat, channelId, triggerMessageId, model, reason, "chat");
        },
        redact,
        isStopped,
        log,
      }),
      status: this.status,
      schedules: this.schedules,
      models: this.models,
      workers: this.workers,
      freshSessions: new FreshSessions({
        store: this.store, sessionStorePath: options.sessionStorePath ?? resolveSessionStoreDbPath(), jobs, log,
      }),
      jobs,
      tokenProvider: this.tokenProvider,
      isStopped,
      log,
    });

    this.rewinder = new Rewinder({
      client,
      outbox: this.outbox,
      sessionStateDir: resolveCopilotSessionStateDir(baseEnv),
      jobs: () => this.jobs,
      fork:
        options.forkSession ??
        ((sessionId, toEventId) =>
          forkSession(
            {
              ...resolveCopilotCliInvocation(config.cliPath, process.platform, baseEnv),
              cwd: config.cwd,
              env: buildSanitizedChildEnv(baseEnv, { copilotGithubToken: config.copilotGithubToken }),
            },
            sessionId,
            toEventId,
          )),
      log,
    });

    this.questions = new SideQuestions({
      config,
      daemon: this.daemon,
      baseEnv,
      chats: this.chats,
      workers: this.workers,
      models: this.models,
      outbox: this.outbox,
      status: this.status,
      rememberSession,
      settled,
      redact,
      isStopped,
      log,
    });

    const banners = new Banners({ config, client, store: this.store, log });
    this.opening = new ThreadOpening({
      mentionsOnly: config.mentionsOnly,
      client,
      fetchFn,
      banners,
      chats: this.chats,
      outbox: this.outbox,
      openingWaitMs: Math.max(0, options.threadBannerOpeningWaitMs ?? DEFAULT_THREAD_BANNER_OPENING_WAIT_MS),
      isDisposed: isStopped,
      isAcceptingNewEvents: () => this.accepting,
      settled,
      receive: (event, person, botUserId, botRoleIds, entry) =>
        this.router.receive(event, person, botUserId, botRoleIds, entry),
      log,
    });

    this.nuke = new NukeController({
      config,
      client,
      store: this.store,
      channelIds,
      chats: this.chats,
      threads: this.threads,
      models: this.models,
      outbox: this.outbox,
      banners,
      opening: this.opening,
      report: new NukeReport({
        config,
        client,
        fetchFn,
        runOneOff: (userId, request) => this.workers.runOneOff(userId, request),
        redact,
        log,
      }),
      onChannelNuked: (oldId, newId) => {
        this.scheduler?.remapChannel(oldId, newId);
        this.jobs?.remapChannel(oldId, newId);
      },
      onThreadRemapped: (oldId, newId, newParentId) => {
        this.scheduler?.remapThread(oldId, newId, newParentId);
        this.jobs?.remapThread(oldId, newId);
      },
      redact,
      isDisposed: isStopped,
      log,
    });

    this.router = new MessageRouter({
      config,
      client,
      channelIds,
      lastTextChannelByGuild,
      chats: this.chats,
      threads: this.threads,
      commands: new ChatCommands({
        config,
        client,
        chats: this.chats,
        threads: this.threads,
        models: this.models,
        instructions: instructionStore && new InstructionsController({ store: instructionStore, fetchFn, log }),
        questions: this.questions,
        rewinder: this.rewinder,
        sandboxes: new SandboxThreads({ client, chats: this.chats, threads: this.threads, banners, outbox: this.outbox }),
        voice: this.voice,
        nuke: this.nuke,
        outbox: this.outbox,
        jobs,
        scheduler,
        lifecycle: () => this.lifecycle,
        mustWait,
        redact,
        log,
      }),
      voice: this.voice,
      opening: this.opening,
      outbox: this.outbox,
      redact,
      isAccepting,
      isStopped,
      log,
    });

    this.reattacher = new Reattacher({
      daemon: this.daemon,
      chats: this.chats,
      workers: this.workers,
      voice: this.voice,
      questions: this.questions,
      turns: this.turns,
      outbox: this.outbox,
      schedules: this.schedules,
      isStopped,
      log,
    });

    const jobsFilePath = config.jobsFilePath ?? path.join(dataDir, "jobs.json");
    this.jobs =
      this.chatTokens && config.jobsEnabled === true
        ? new JobManager({
            dataDir: path.dirname(jobsFilePath),
            tokens: this.chatTokens,
            storeFilePath: jobsFilePath,
            client,
            tokenProvider: this.tokenProvider,
            getOwner: (userId, sandboxed) => {
              if (!this.chats.people.has(userId)) return null;
              const permissions = sandboxed ? this.chats.sandboxAccess(userId) : this.chats.main(userId).access;
              return { role: permissions.role, permissions };
            },
            roleInLane: (key, userId) => this.chats.copilotActor(key, userId)?.role ?? null,
            enqueueContinuation: (request) => this.continueRequest(request),
            onRequestClosed: (key) => this.chats.byKey(key)?.releaseWaiting(),
            statusChanged: () => this.status.refresh(),
            queuedMessages: (key) => this.chats.byKey(key)?.queuedMessages().map((item) => item.event) ?? [],
            powershellPath: config.jobsPowershellPath,
            executorFactory: options.jobExecutorFactory,
            tickIntervalMs: options.jobTickIntervalMs,
            log,
          })
        : null;

    if (config.enabled) this.loadPeople(roles);
  }

  private loadPeople(roles: Record<string, UserRole>): void {
    const { config } = this;
    const settings = this.store.loadSettingsMap();
    const sessions = this.store.loadSessionsMap();
    const legacySessionId = this.store.loadLegacySessionId();
    this.threads.loadPersistedSessions();

    let usedLegacySession = false;
    for (const [userId, role] of Object.entries(roles)) {
      const isPrimary = userId === this.primaryUserId;
      const saved = settings.users[userId] ?? (isPrimary ? settings.legacy : undefined);
      const pick = <T>(own: T | null | undefined, fallback: T | null | undefined) => (own !== undefined ? own : (fallback ?? null));
      const legacy = isPrimary && !sessions[userId] ? legacySessionId : null;
      usedLegacySession ||= Boolean(legacy);
      this.chats.add(
        {
          userId,
          role,
          settings: {
            model: pick(saved?.model, config.model),
            reasoningEffort: pick(saved?.reasoning_effort, config.reasoningEffort),
            contextTier: pick(saved?.context_tier, config.contextTier),
          },
          hasCustomSettings: Boolean(saved),
          processedCount: 0,
          lastRunAt: null,
        },
        sessions[userId] ?? legacy ?? null,
      );
    }
    if (usedLegacySession) this.saveMainSessions();

    const { people } = this.chats;
    if (people.size === 0) {
      this.setupError =
        "COPILOT_BRIDGE_ENABLED=true but COPILOT_BRIDGE_ALLOWED_USER_IDS / COPILOT_BRIDGE_USER_ROLES is empty; ignoring all messages (fail closed).";
      this.log(this.setupError);
      return;
    }
    const summary = [...people.values()].map((p) => `${p.userId}:${p.role}`).join(", ");
    this.log(`Copilot bridge enabled (users=[${summary}], mentions_only=${config.mentionsOnly})`);
  }

  private configuredRoles(): Record<string, UserRole> {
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

  private log(message: string): void {
    this.onLog?.(redactToken(message, this.tokenProvider?.()));
  }

  private saveMainSessions(): void {
    const sessions: Record<string, string> = {};
    for (const userId of this.chats.people.keys()) {
      const { sessionId } = this.chats.main(userId);
      if (sessionId) sessions[userId] = sessionId;
    }
    this.store.persistSessions(sessions, (this.primaryUserId && sessions[this.primaryUserId]) || null);
  }

  private saveSettings(): void {
    const settings: Record<string, PersistedUserModelSettings> = {};
    for (const { userId, hasCustomSettings, settings: s } of this.chats.people.values()) {
      if (hasCustomSettings) {
        settings[userId] = { model: s.model, reasoning_effort: s.reasoningEffort, context_tier: s.contextTier };
      }
    }
    this.store.persistSettings(settings);
  }

  /** Runs one thing from a chat's queue. */
  private async runItem(chat: Chat, item: QueueItem): Promise<void> {
    try {
      switch (item.kind) {
        case "prompt":
          return await this.turns.run(chat, item);
        case "continuation":
          return await this.turns.continue(chat, item.requestId);
        case "reset":
          return await this.resetSession(chat, item.event);
        case "rewind":
          return await this.rewinder.run(chat, item.event);
        case "reset_sandbox":
          return await this.resetSandbox(chat, item.event);
        case "apply_settings":
          return await this.models.applySettings(chat);
        case "refresh_models":
          return await this.models.refreshModels(chat, item.event);
      }
    } catch (err) {
      const reason = redactToken(errorText(err), this.tokenProvider?.());
      chat.lastError = reason;
      this.log(`${chat.label} Unexpected error in ${item.kind}: ${reason}`);
      if (item.kind === "prompt" && item.scheduledContext) {
        await this.schedules.fail(item.scheduledContext, item.event.channel_id, item.event.id, reason);
      }
    }
  }

  private async resetSession(chat: Chat, event: DiscordEventRecord): Promise<void> {
    const sessionId = await chat.worker.resetSession();
    chat.useSession(sessionId);
    chat.touch();
    chat.lastError = null;
    this.log(`${chat.label} Started a new Copilot session ${sessionId}`);
    await this.outbox.send(
      event.channel_id,
      chat.thread
        ? `Started fresh Copilot session for thread **${chat.thread.name}** (\`${sessionId}\`).`
        : `Started fresh main Copilot session (\`${sessionId}\`).`,
      event.id,
    );
  }

  private async resetSandbox(chat: Chat, event: DiscordEventRecord): Promise<void> {
    const { userId } = chat.person;
    const permissions = this.chats.sandboxAccess(userId);
    if (permissions.sandboxMode !== "docker" || !permissions.sandbox) {
      await this.outbox.send(event.channel_id, "Sandboxes aren't set up on this Teto.", event.id);
      return;
    }
    const sandbox = new DockerSandbox({ ...permissions.sandbox, userId });
    await sandbox.resetContainer();
    this.log(`${chat.label} Recreated Docker sandbox container ${sandbox.containerName}`);
    await this.outbox.send(
      event.channel_id,
      `Recreated a fresh Docker sandbox container \`${sandbox.containerName}\` (\`/workspace\` files preserved).`,
      event.id,
    );
  }

  /** Queues the answer to a request whose background work is done. Returns false if its chat is gone. */
  private continueRequest(request: JobRequestRecord): boolean {
    const chat = this.stopped ? null : this.chats.byKey(request.laneKey, true);
    if (!chat) return false;
    if (!chat.has((item) => item.kind === "continuation" && item.requestId === request.id)) {
      chat.sendBeforeQueued([{ kind: "continuation", requestId: request.id }]);
    }
    return true;
  }

  // ---- Status

  getStatus(): CopilotBridgeStatus {
    const { config } = this;
    const users = [...this.chats.people.keys()].map((userId) => this.userStatus(userId));
    const primary = users.find((u) => u.user_id === this.primaryUserId);
    const latestRunAt = users.map((u) => u.last_run_at).filter((at) => at !== null).sort().at(-1) ?? null;
    return {
      enabled: config.enabled,
      acp_daemon: { url: this.daemon.baseUrl },
      acp_connected: primary?.acp_connected ?? false,
      acp_pid: primary?.acp_pid ?? null,
      session_id: primary?.session_id ?? null,
      model: primary ? primary.model : (config.model ?? null),
      reasoning_effort: primary ? primary.reasoning_effort : (config.reasoningEffort ?? null),
      context_tier: primary ? primary.context_tier : (config.contextTier ?? null),
      allow_all: config.allowAll,
      available_models: primary ? this.models.catalogFor(this.chats.main(primary.user_id)) : [],
      busy: users.some((u) => u.busy),
      queue_length: users.reduce((sum, u) => sum + u.queue_length, 0),
      processed_count: users.reduce((sum, u) => sum + u.processed_count, 0),
      last_run_at: latestRunAt,
      last_error: this.setupError ?? primary?.last_error ?? users.find((u) => u.last_error)?.last_error ?? null,
      mentions_only: config.mentionsOnly,
      allowed_user_count: users.length,
      users,
      ...(this.jobs ? { background_jobs: this.jobs.getStats() } : {}),
    };
  }

  private userStatus(userId: string): CopilotBridgeUserStatus {
    const main = this.chats.main(userId);
    const chats = this.chats.of(userId);
    const { person, worker } = main;
    const missingModel = this.models.getUnavailableModel(main);
    return {
      user_id: userId,
      role: person.role,
      session_id: main.sessionId,
      model: person.settings.model,
      reasoning_effort: person.settings.reasoningEffort,
      context_tier: person.settings.contextTier,
      acp_connected: worker.connected,
      acp_pid: worker.pid,
      busy: chats.some((chat) => chat.busy),
      queue_length: chats.reduce((sum, chat) => sum + chat.queueLength, 0),
      processed_count: person.processedCount,
      last_run_at: person.lastRunAt,
      last_error: main.lastError,
      model_outage: missingModel
        ? {
            favored_model: missingModel,
            reason: `Model \`${missingModel}\` is missing from the Copilot model list.`,
            available_models: this.models.catalogFor(main),
          }
        : null,
    };
  }

  getSandboxes(): DockerSandbox[] {
    return [...this.chats.people.keys()].flatMap((userId) => {
      const { sandbox } = this.chats.sandboxAccess(userId);
      return sandbox ? [new DockerSandbox({ ...sandbox, userId })] : [];
    });
  }

  /** Every Copilot session each person has used through Teto, including reset and deleted chats. */
  getSessionsByUser(): Record<string, string[]> {
    return this.store.sessionsByUser();
  }

  // ---- Starting, restarting and stopping

  /** Nothing new starts before `online`: right after the PC starts, there may be no network yet, and it would only fail. */
  async warmUp(online: Promise<void> = Promise.resolve()): Promise<void> {
    if (!this.config.enabled || this.stopped) return;
    void this.catalog.load();
    const attempt = (what: string, work: Promise<unknown>) =>
      work.catch((err) => this.log(`${what} failed: ${errorText(err)}`));

    await attempt("Recovering an unfinished !nuke", this.recoverPendingNukes());
    await attempt("Picking up running replies", this.reattachPendingTurns());
    await online;
    await attempt("Carrying on after the restart", this.carryOn());
    await attempt("Posting unfinished answers", this.postUnfinishedAnswers());
    if (this.stopped) return;

    this.voice.warmUpPrimaryVoiceAgent();
    // Admins (or the only user) don't wait for a cold start. Everyone else's Copilot starts with their first message.
    const people = [...this.chats.people.values()];
    for (const { userId } of people.filter((p) => p.role === "admin" || people.length === 1)) {
      if (this.stopped) return;
      const chat = this.chats.main(userId);
      if (chat.busy && chat.worker.connected) continue;
      try {
        chat.useSession(await chat.worker.ensureReady(chat.sessionId));
        chat.lastError = null;
      } catch (err) {
        chat.lastError = `Failed to pre-warm Copilot ACP: ${redactToken(errorText(err), this.tokenProvider?.())}`;
        this.log(`${chat.label} ${chat.lastError}`);
      }
    }
  }

  /** Carries on with replies the previous process left running. Returns how many. */
  async reattachPendingTurns(): Promise<number> {
    return this.config.enabled && !this.stopped ? this.reattacher.run() : 0;
  }

  /** Starts what was cut off, waiting or queued, once it's known which replies are still running. Those would look cut off. */
  async carryOn(): Promise<void> {
    if (!this.config.enabled) return;
    for (let i = 0; !this.stopped && !this.reattacher.synced; i++) {
      if (i > 0) await sleep(MANAGER_RETRY_MS, undefined, { ref: false });
      await this.reattachPendingTurns();
    }
    if (this.stopped) return;
    this.jobs?.startOver(this.chats.heldMessageIds());
    // Direct messages go first, then what was cut off or waiting, then `!queue` messages.
    this.chats.restoreQueued((items) => this.schedules.restored(items), () => this.startJobs());
  }

  /** Posts what the previous process still owed, and says which replies were cut off. */
  async postUnfinishedAnswers(): Promise<void> {
    if (!this.config.enabled || this.stopped) return;
    // Without the manager's list, running replies would look like interrupted ones.
    const isHandled = this.reattacher.synced ? (id: string) => this.chats.has(id) || Boolean(this.jobs?.isOngoing(id)) : null;
    this.status.start();
    await this.outbox.owed.resume(isHandled);
  }

  /** Everything Teto is doing right now that people can see. */
  private activities(): Activity[] {
    const working = this.chats.all().flatMap((chat) => {
      const activity = this.turns.activityIn(chat);
      return activity ? [{ key: chat.key, activity }] : [];
    });
    const isWorking = (key: string, channelId: string) =>
      working.some((w) => w.key === key && w.activity.channelId === channelId);
    return [...working.map((w) => w.activity), ...(this.jobs?.activities(isWorking) ?? []), ...this.questions.activities()];
  }

  /** Finishes or undoes a `!nuke` that a crash interrupted, so no duplicate channels are left. */
  async recoverPendingNukes(): Promise<number> {
    return this.nuke.recover();
  }

  /** Posts in the main channel. Returns false if the message couldn't be sent. */
  async announceRestart(news: RestartNews): Promise<boolean> {
    const channelId = this.threads.mainChannelId() ?? news.channelId;
    if (!channelId) return true;
    return (await this.outbox.send(channelId, describeRestart(news, [...this.chats.people.keys()]))) !== null;
  }

  /** While on, only messages people send directly still start. */
  setHolding(on: boolean): void {
    this.chats.setHolding(on);
  }

  /**
   * Before a restart: starts nothing new, and waits until whatever was just starting either runs in the
   * Copilot manager, where it survives, or is done.
   */
  async pauseQueues(timeoutMs = 30_000): Promise<void> {
    this.chats.pause();
    const deadline = Date.now() + timeoutMs;
    const starting = () => this.questions.starting || this.chats.all().some((chat) => chat.starting);
    while (starting() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  }

  /** True when stopping every Copilot process wouldn't cut anything off. Queued messages are saved. */
  canRestartFully(): boolean {
    return (
      this.opening.idle &&
      this.questions.idle &&
      this.voice.idle &&
      this.chats.all().every((chat) => !chat.working)
    );
  }

  private get idle(): boolean {
    return this.opening.idle && this.questions.idle && this.chats.idle && this.outbox.owed.idle;
  }

  async waitForIdle(): Promise<void> {
    if (!this.idle) await new Promise<void>((resolve) => this.idleResolvers.push(resolve));
    await this.status.settle();
  }

  private resolveIdleWaiters(): void {
    if (this.idle) for (const resolve of this.idleResolvers.splice(0)) resolve();
  }

  /**
   * Lets go without cancelling anything: the Copilot manager finishes running turns, and the next process posts
   * their answers and carries on with queued messages.
   */
  stop(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.accepting = false;
    this.stopped = true;
    this.jobs?.stop();
    this.voice.dispose();
    this.outbox.stop();
    const settled = this.status.stop();
    this.catalog.stop();
    this.opening.stop();
    this.questions.stop();
    this.chats.stop();
    for (const resolve of this.idleResolvers.splice(0)) resolve();
    return settled;
  }

  // ---- Discord events

  handleEvent(event: DiscordEventRecord, botUserId?: string | null, botRoleIds?: readonly string[]): void {
    this.status.noticed(event.channel_id, event.id);
    this.router.handleEvent(event, botUserId, botRoleIds);
  }

  handleMessageEdit(event: DiscordEventRecord, botUserId?: string | null, botRoleIds?: readonly string[]): void {
    this.router.handleEdit(event, botUserId, botRoleIds);
  }

  handleMessageDelete(messageIds: ReadonlySet<string>): void {
    this.router.handleDelete(messageIds);
  }

  attachThreads(threadGateway: BridgeThreadGateway): void {
    this.threads.attachGateway(threadGateway);
  }

  handleThreadCreate(thread: GatewayThreadInfo): void {
    this.threads.handleThreadCreate(thread);
  }

  handleThreadUpdate(thread: GatewayThreadInfo): void {
    this.threads.handleThreadUpdate(thread);
  }

  handleThreadDelete(thread: { id: string; guildId: string; parentId: string | null }): void {
    this.threads.handleThreadDelete(thread);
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

  getThreadSessions(): PersistedThreadSession[] {
    return this.threads.getThreadSessions();
  }

  getThreadRuntimeStatus(threadId: string): ReturnType<ThreadController["getThreadRuntimeStatus"]> {
    return this.threads.getThreadRuntimeStatus(threadId);
  }

  hasBackgroundJobs(chatKey: string): boolean {
    return this.jobs?.hasRunningJobs(chatKey) ?? false;
  }

  async syncThreadPinState(threadId: string): Promise<void> {
    await this.threads.syncThreadPinState(threadId);
  }

  // ---- Voice and camera

  attachVoice(voiceManager: BridgeVoiceController, voiceGateway: BridgeVoiceGateway): void {
    this.voice.attachVoice(voiceManager, voiceGateway);
  }

  attachVision(visionRelay: VisionRelayManager): void {
    this.voice.attachVision(visionRelay);
  }

  handleGuildVoiceStatesLoaded(
    guildId: string,
    voiceStates: ReadonlyArray<{ userId: string; channelId: string }>,
  ): void {
    this.voice.handleGuildVoiceStatesLoaded(guildId, voiceStates);
  }

  handleVoiceStateChange(change: GatewayVoiceStateChangeEvent): void {
    this.voice.handleVoiceStateChange(change);
  }

  handleVoiceTranscribeState(event: VoiceTranscribeStateEvent): void {
    this.voice.handleVoiceTranscribeState(event);
  }

  isVoiceFollowupActive(userId: string): boolean {
    return this.voice.isVoiceFollowupActive(userId);
  }

  async handleVoiceTranscript(transcript: VoiceTranscriptEvent): Promise<void> {
    return this.voice.handleVoiceTranscript(transcript);
  }

  // ---- Models

  /** Learns which options each model has, using a short-lived Copilot process without tools. */
  trackModelOptions(): void {
    const file = path.join(path.dirname(this.config.settingsFilePath), "model-options.json");
    this.modelOptions = new ModelOptionsStore(file, () => this.workers.readModelOptions(), (m) => this.log(m));
  }

  async refreshModelOptions(): Promise<void> {
    if (!this.primaryUserId || !this.chats.people.has(this.primaryUserId)) return;
    await this.catalog.load();
    await this.modelOptions?.refreshIfNeeded(this.models.catalogFor(this.chats.main(this.primaryUserId)));
  }

  /** Copilot's models, or null while they aren't known. */
  listModels(): Promise<CopilotModel[] | null> {
    return this.catalog.list();
  }

  attachModelDisplay(display: () => ModelDisplay): void {
    this.modelDisplay = display;
  }

  attachLifecycle(lifecycle: TetoLifecycle): void {
    this.lifecycle = lifecycle;
  }

  // ---- Schedules and background jobs

  attachScheduler(scheduler: Scheduler): void {
    this.scheduler = scheduler;
  }

  async executeScheduledMessage(task: ScheduledTask): Promise<void> {
    await this.schedules.sendMessage(task);
  }

  async executeScheduledPrompt(task: PromptDispatch): Promise<{ queuedPromptId: string }> {
    return this.schedules.start(task);
  }

  isChannelAllowed(channelId: string, parentChannelId?: string | null): boolean {
    return this.threads.isAllowedParentOrChannel(channelId, parentChannelId);
  }

  async resolveScheduleChannelInfo(channelId: string): Promise<ScheduleChannelResolution | null> {
    return this.threads.resolveChannel(channelId);
  }

  /** Starts background job supervision (after daemon turns are reattached). Idempotent. */
  startJobs(): void {
    this.jobs?.start();
  }

  get jobsEnabled(): boolean {
    return Boolean(this.jobs);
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
      const message = redactToken(errorText(err), this.tokenProvider?.());
      return { status: err instanceof JobApiError ? err.status : 500, body: { error: message } };
    }
  }

  // ---- Who may do what

  /** Null for anyone who isn't on the allowlist. */
  actorFor(userId: string): Actor | null {
    const person = this.chats.people.get(userId);
    return person ? actorOf(person) : null;
  }

  getUserRole(userId: string): UserRole | null {
    return this.chats.people.get(userId)?.role ?? null;
  }

  /** What Copilot has access to when it works for this person in this channel or thread. */
  roleIn(userId: string, channelId: string): UserRole | null {
    return this.chats.roleIn(userId, channelId);
  }

  /** Token the chat's `teto` and `sandbox` MCP servers identify themselves with. */
  chatTokenFor(laneKey: string, ownerUserId: string): string | null {
    return this.chatTokens?.issue(laneKey, ownerUserId) ?? null;
  }

  /** Which chat a token belongs to, or null if it's invalid, outdated or its owner was removed. */
  chatForToken(token: string | undefined): { actor: Actor; laneKey: string } | null {
    const identity = this.chatTokens?.verify(token);
    const actor = identity && this.chats.copilotActor(identity.laneKey, identity.ownerUserId);
    return actor ? { actor, laneKey: identity.laneKey } : null;
  }

  /** The Discord channel or thread a chat is being answered in right now. */
  currentChannelOf(laneKey: string): string | null {
    return this.chats.byKey(laneKey)?.activeTurn?.channelId ?? null;
  }

  /**
   * Messages for chats without Discord tools. Only from their own thread, or from where their owner wrote what they're
   * answering. An admin's `!say` can come from a channel the owner can't see.
   */
  async readOwnChannel(chatKey: string, options: { before?: string; around?: string; limit?: number }): Promise<unknown> {
    const chat = this.chats.byKey(chatKey);
    const turn = chat?.activeTurn;
    const channelId = chat?.threadId ?? (turn && turn.authorId === chat.person.userId ? turn.channelId : null);
    if (!channelId || !this.client.getMessages) throw new Error("There's no channel to read right now.");
    return { notice: DISCORD_DATA_NOTICE, ...(await this.client.getMessages(channelId, options)) };
  }

  async handoffToThread(params: {
    ownerUserId: string;
    threadId: string;
    prompt: string;
    sourceLabel?: string;
    summary?: string;
  }): Promise<{ thread_id: string; anchor_message_id: string; queued: true }> {
    if (this.stopped) {
      throw new Error("CopilotBridge is disposed.");
    }
    const person = this.chats.people.get(params.ownerUserId);
    if (!person) {
      throw new Error(`Owner ${params.ownerUserId} is not configured in CopilotBridge.`);
    }
    const entry = this.threads.sessions.get(params.threadId);
    if (!entry) {
      throw new Error(`Unknown thread session: ${params.threadId}`);
    }
    if (!can(actorOf(person), "thread.handoff", entry.owner_user_id)) {
      throw new Error(`User ${params.ownerUserId} cannot hand off to thread ${params.threadId}.`);
    }
    if (entry.archived && this.client.updateThread) {
      await this.client.updateThread(params.threadId, { archived: false }).catch(() => {});
      entry.archived = false;
      this.threads.persistSessions();
    }

    const chat = this.chats.thread(entry);
    if (!chat.hasRoom(this.config.maxQueueSize)) {
      throw new Error(`Thread queue is full (${this.config.maxQueueSize} pending).`);
    }

    const sourceLabel = (params.sourceLabel ?? "main").trim() || "main";
    const previewSource = (params.summary ?? params.prompt).trim().replace(/\s+/g, " ");
    const preview =
      previewSource.length > 300 ? `${previewSource.slice(0, 299)}…` : previewSource;
    const request: DiscordEventRecord = {
      id: "",
      guild_id: entry.guild_id,
      channel_id: params.threadId,
      author: { id: params.ownerUserId, ...this.voice.userLabel(params.ownerUserId), bot: false },
      content: params.prompt,
      timestamp: new Date().toISOString(),
      reply_to_message_id: null,
      mentions_bot: true,
      attachments: [],
      embed_count: 0,
    };

    const posted = await postRequest(
      this.client, entry, request, `↗️ *Handed off from ${sourceLabel}* for <@${params.ownerUserId}>`, preview,
    );

    chat.send({
      kind: "prompt",
      event: posted,
      cleanedText: params.prompt,
      ...adminNote(params.ownerUserId, entry.owner_user_id),
      labels: { handed_off_from: sourceLabel },
      threadId: params.threadId,
    });

    return {
      thread_id: params.threadId,
      anchor_message_id: posted.id,
      queued: true,
    };
  }
}
