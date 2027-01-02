#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest, isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { DiscordVoiceManager } from "./voice/voice-manager.js";
import { VisionRelayManager, type VisionFeedItem } from "./vision/vision-relay.js";
import { VisionSshTunnel } from "./vision/vision-tunnel.js";
import { loadConfig, redactToken, type DiscordMcpConfig } from "./core/config.js";
import { writeLog } from "./core/log.js";
import { getDependencyStatus } from "./service/dependencies.js";
import { watchDowntime } from "./service/downtime.js";
import { getProjectRoot } from "./core/paths.js";
import { Desktop } from "./desktop/desktop.js";
import { CopilotBridge } from "./bridge/copilot-bridge.js";
import { DiscordClient } from "./discord/rest-client.js";
import { EventRingBuffer } from "./discord/events.js";
import { DiscordGateway, type WebSocketFactory } from "./discord/gateway.js";
import { bearerToken } from "./access/chat-tokens.js";
import { isAdminCaller, refuseRoute, type ApiCaller } from "./access/local-api.js";
import { isLocalRequest } from "./access/local-request.js";
import { can, type Actor } from "./access/policy.js";
import { createDiscordMcpServer, SERVER_NAME, SERVER_VERSION } from "./mcp/server.js";
import { crash, listenWhenFree, runMain, type MainServices } from "./service/lifecycle.js";
import { LolTracker } from "./service/lol-tracker.js";
import { StatusDashboard } from "./dashboard/status-dashboard.js";
import { laneKeyForThread } from "./jobs/job-types.js";
import { fetchCopilotModels } from "./models/model-catalog.js";
import {
  Scheduler,
  SchedulerNotFoundError,
  SchedulerPermissionError,
  SchedulerValidationError,
  type CreateScheduleInput,
} from "./scheduler/scheduler.js";

const MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1 MiB

export interface StartHttpServerOptions {
  config?: DiscordMcpConfig;
  client?: DiscordClient;
  eventStore?: EventRingBuffer;
  gateway?: DiscordGateway;
  copilotBridge?: CopilotBridge;
  scheduler?: Scheduler;
  webSocketFactory?: WebSocketFactory;
  onLog?: (message: string) => void;
  /** Set when this is the real main Teto; without it there is no manager and no restarting. */
  services?: MainServices;
}

export interface RunningDiscordHttpServer {
  host: string;
  port: number;
  url: string;
  mcpUrl: string;
  healthUrl: string;
  httpServer: Server;
  gateway: DiscordGateway;
  eventStore: EventRingBuffer;
  copilotBridge: CopilotBridge;
  scheduler: Scheduler;
  getActiveSessionCount: () => number;
  close: () => Promise<void>;
}

function defaultLog(message: string): void {
  writeLog("magic-maid-http", message);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent) {
    return;
  }
  const serialized = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(serialized);
}

async function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      return { ok: false, status: 413, message: "Request body too large." };
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) {
    return { ok: true, value: undefined };
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return { ok: true, value: undefined };
  }

  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, message: "Invalid JSON request body." };
  }
}

export async function startDiscordHttpServer(
  options: StartHttpServerOptions = {},
): Promise<RunningDiscordHttpServer> {
  const settings = options.config ?? loadConfig();
  const { services } = options;
  const config: DiscordMcpConfig = services?.manager
    ? {
        ...settings,
        copilotBridge: {
          ...settings.copilotBridge,
          acpDaemonUrl: services.manager.url,
          acpDaemonToken: services.manager.token,
        },
      }
    : settings;
  const log = options.onLog ?? defaultLog;
  const startedAtMs = Date.now();

  const tokenProvider = () => (options.config ? options.config.botToken : loadConfig().botToken);

  const client =
    options.client ??
    new DiscordClient({
      tokenProvider,
      apiBaseUrl: config.apiBaseUrl,
      requestTimeoutMs: config.requestTimeoutMs,
      envFilePath: config.envFilePath,
    });

  const eventStore =
    options.eventStore ??
    new EventRingBuffer({
      capacity: config.eventBufferSize,
      storePath: config.eventStorePath,
      onError: (err) => log(`Event store error: ${err instanceof Error ? err.message : String(err)}`),
    });

  const copilotBridge =
    options.copilotBridge ??
    new CopilotBridge({
      config: config.copilotBridge,
      client,
      tokenProvider,
      tokens: services?.tokens,
      fetchModels: services ? () => fetchCopilotModels({ githubToken: config.copilotBridge.copilotGithubToken }) : undefined,
      onLog: log,
    });

  const schedulesFilePath =
    config.copilotBridge.schedulesFilePath ??
    path.join(
      path.dirname(config.copilotBridge.sessionsFilePath ?? config.copilotBridge.sessionIdFilePath),
      "schedules.json",
    );

  const scheduler =
    options.scheduler ??
    new Scheduler({
      storeFilePath: schedulesFilePath,
      getUserRole: (userId) => copilotBridge.getUserRole(userId),
      roleIn: (userId, channelId) => copilotBridge.roleIn(userId, channelId),
      isChannelAllowed: (channelId, parentChannelId) =>
        copilotBridge.isChannelAllowed(channelId, parentChannelId),
      resolveChannelInfo: (channelId) => copilotBridge.resolveScheduleChannelInfo(channelId),
      executeMessage: (task) => copilotBridge.executeScheduledMessage(task),
      executePrompt: (task) => copilotBridge.executeScheduledPrompt(task),
      onThreadScheduleCountChanged: (threadId) => copilotBridge.syncThreadPinState(threadId),
      onLog: log,
    });
  copilotBridge.attachScheduler(scheduler);
  if (services) copilotBridge.attachLifecycle(services.lifecycle);
  if (services?.holding) copilotBridge.setHolding(true);
  const desktop = services ? new Desktop() : undefined;
  const lolTracker =
    services && desktop
      ? new LolTracker(services.tokens, desktop, (channelId, text) => {
          void client.sendMessage(channelId, text).catch((err) => log(`Couldn't report the LoL tracker's end: ${err instanceof Error ? err.message : String(err)}`));
        })
      : undefined;

  let statusDashboard: StatusDashboard | null = null;
  let visionRelay: VisionRelayManager | null = null;

  const formatVcMessageForVisionFeed = (msg: {
    id: string;
    content: string;
    timestamp: string;
    author: { id: string; username: string; global_name: string | null; bot: boolean };
  }): VisionFeedItem | null => {
    const raw = (msg.content ?? "").trim();
    if (!raw) return null;
    // Skip transient working indicator messages (already surfaced in the top-right status pill)
    const strippedRaw = raw.replace(/<a?:[^:>]+:\d+>\s*/g, "").trim();
    if (
      msg.author.bot &&
      /^(?:⏳\s*)?(?:\*\*)?(?:Transcribing…|Thinking…|Generating voice…|Capturing camera frame…|Looking…|Speaking…)/i.test(
        strippedRaw,
      )
    ) {
      return null;
    }

    const cleaned = raw
      .replace(/<a?:[^:>]+:\d+>/g, "")
      .replace(/^-#\s*/gm, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\*([^*]+)\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/<@!?(\d+)>/g, (_m, uid: string) => {
        const known = gateway.getKnownUserLabel(uid);
        return known ? `@${known.global_name ?? known.username}` : "@user";
      })
      .replace(/<#\d+>/g, "#vc")
      .replace(/\s+\n/g, "\n")
      .trim();
    if (!cleaned) return null;

    if (!msg.author.bot) {
      const name = msg.author.global_name ?? msg.author.username;
      return {
        id: msg.id,
        kind: "user",
        text: `${name}: ${cleaned}`,
        timestamp: msg.timestamp,
      };
    }

    const kind: VisionFeedItem["kind"] = cleaned.startsWith("🎙️")
      ? "user"
      : cleaned.startsWith("🔊") || cleaned.startsWith("⚠️") || cleaned.startsWith("⏹️")
        ? "teto"
        : "system";
    return {
      id: msg.id,
      kind,
      text: cleaned,
      timestamp: msg.timestamp,
    };
  };

  let connected = () => {};
  const online = config.gatewayEnabled ? new Promise<void>((resolve) => (connected = resolve)) : Promise.resolve();

  const gateway =
    options.gateway ??
    new DiscordGateway({
      client,
      eventStore,
      tokenProvider,
      enabled: config.gatewayEnabled,
      gatewayUrl: config.gatewayUrl,
      webSocketFactory: options.webSocketFactory,
      onMessageCreate: (event) => {
        if (statusDashboard?.handleMessageCreate(event)) {
          return;
        }
        if (visionRelay) {
          const item = formatVcMessageForVisionFeed(event);
          if (item) {
            visionRelay.pushFeedEvent({ voiceChannelId: event.channel_id }, item);
          }
        }
        copilotBridge.handleEvent(
          event,
          gateway.getStatus().bot_user?.id,
          gateway.getBotRoleIds(event.guild_id),
        );
      },
      onMessageEdit: (event) => {
        copilotBridge.handleMessageEdit(event, gateway.getStatus().bot_user?.id, gateway.getBotRoleIds(event.guild_id));
      },
      onMessageDelete: (messageIds) => copilotBridge.handleMessageDelete(messageIds),
      onReactionAdd: (reaction) => {
        const actor = copilotBridge.actorFor(reaction.userId);
        if (actor && can(actor, "camera.pair")) visionRelay?.handleReactionConfirm(reaction);
      },
      onThreadCreate: (thread) => {
        if (statusDashboard?.handleThreadCreate(thread)) {
          return;
        }
        copilotBridge.handleThreadCreate(thread);
      },
      onThreadUpdate: (thread) => {
        copilotBridge.handleThreadUpdate(thread);
      },
      onThreadDelete: (thread) => {
        copilotBridge.handleThreadDelete(thread);
      },
      onVoiceStateChange: (change) => {
        copilotBridge.handleVoiceStateChange(change);
      },
      onGuildVoiceStatesLoaded: (guildId, voiceStates) => {
        copilotBridge.handleGuildVoiceStatesLoaded(guildId, voiceStates);
      },
      onReady: () => {
        connected();
        void (async () => {
          try {
            await copilotBridge.carryOn();
          } catch (err) {
            log(`Couldn't carry on after the restart: ${err instanceof Error ? err.message : String(err)}`);
          }
          // Afterwards, so runs that were still queued aren't started again.
          scheduler.start();
          try {
            await copilotBridge.postUnfinishedAnswers();
          } catch (err) {
            log(`Unfinished answers error: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
        void copilotBridge.recoverPendingNukes().catch((err) => {
          log(`Pending !nuke recovery error: ${err instanceof Error ? err.message : String(err)}`);
        });
        void copilotBridge.reconcileThreads().catch((err) => {
          log(`Thread reconciliation error: ${err instanceof Error ? err.message : String(err)}`);
        });
        if (statusDashboard) {
          void statusDashboard.start().catch((err) => {
            log(`Status dashboard startup error: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
      },
      onLog: log,
    });

  const voiceManager = new DiscordVoiceManager({
    enabled: config.copilotBridge.voiceEnabled ?? true,
    allowedUserIds: config.copilotBridge.allowedUserIds,
    asrUrl: config.copilotBridge.asrUrl,
    asrFallbackUrl: config.copilotBridge.asrFallbackUrl,
    asrModel: config.copilotBridge.asrModel,
    asrHotwords: config.copilotBridge.asrHotwords,
    asrTimeoutMs: config.copilotBridge.asrTimeoutMs,
    ttsProvider: config.copilotBridge.ttsProvider,
    elvenreaderUrl: config.copilotBridge.elvenreaderUrl,
    elvenreaderToken: config.copilotBridge.elvenreaderToken,
    elvenreaderVoice: config.copilotBridge.elvenreaderVoice,
    elvenreaderDelivery: config.copilotBridge.elvenreaderDelivery,
    ttsUrl: config.copilotBridge.ttsUrl,
    ttsModel: config.copilotBridge.ttsModel,
    ttsVoice: config.copilotBridge.ttsVoice,
    ttsInstructions: config.copilotBridge.ttsInstructions,
    ttsRefAudioPath: config.copilotBridge.ttsRefAudioPath,
    ttsRefText: config.copilotBridge.ttsRefText,
    ttsSpeed: config.copilotBridge.ttsSpeed,
    ttsTimeoutMs: config.copilotBridge.ttsTimeoutMs,
    silenceMs: config.copilotBridge.voiceSilenceMs,
    speakRepliesDefault: config.copilotBridge.voiceSpeakReplies ?? true,
    acousticWakeWordEnabled: config.copilotBridge.voiceWakeWordEnabled !== false,
    ttsCacheDir: config.copilotBridge.voiceTtsCacheDir,
    debugRecordDir: config.copilotBridge.voiceDebugRecordDir,
    onTranscribeState: (stateEvent) => {
      copilotBridge.handleVoiceTranscribeState(stateEvent);
    },
    isFollowupActive: (_guildId, userId) => copilotBridge.isVoiceFollowupActive(userId),
    onNoWakeAudio: (ev) => {
      if (config.copilotBridge.voiceAuditToVcChat === false) return;
      const label = gateway.getKnownUserLabel(ev.userId);
      const displayName = label?.global_name ?? label?.username ?? `<@${ev.userId}>`;
      const matchPct = Math.round(Math.max(0, Math.min(1, ev.peakScore)) * 100);
      void client
        .sendMessage(
          ev.voiceChannelId,
          `-# 🔇 **${displayName}** *(${ev.durationSeconds.toFixed(1)}s audio, trigger match: ${matchPct}%)*`,
          { silent: true, repliedUser: false },
        )
        .catch(() => {});
    },
    onTranscript: (transcript) => {
      void copilotBridge.handleVoiceTranscript(transcript).catch((err) => {
        log(`Voice transcript routing error: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
    onLeave: (guildId) => {
      if (!closed) {
        visionRelay?.revokeGuild(guildId, "Left voice channel");
      }
    },
    onLog: log,
  });

  const visionActive =
    config.copilotBridge.enabled &&
    config.copilotBridge.voiceEnabled !== false &&
    config.copilotBridge.visionEnabled !== false;

  const allowedVoiceUsers = new Set(config.copilotBridge.allowedUserIds);
  visionRelay = visionActive
    ? new VisionRelayManager({
        host: config.copilotBridge.visionHost ?? "127.0.0.1",
        port: config.copilotBridge.visionPort ?? 3849,
        publicUrl: config.copilotBridge.visionPublicUrl,
        hiddenIcePrefixes: config.copilotBridge.visionHiddenIcePrefixes,
        stateFilePath: path.join(path.dirname(config.copilotBridge.sessionIdFilePath), "vision-session.json"),
        getActiveVcTarget: () => {
          const activeVc = voiceManager.getStatus().sessions[0];
          if (!activeVc) return null;
          const members = gateway
            .getVoiceChannelMembers(activeVc.guild_id, activeVc.voice_channel_id)
            .filter((uid) => allowedVoiceUsers.has(uid));
          if (members.length === 0) return null;
          return {
            guildId: activeVc.guild_id,
            voiceChannelId: activeVc.voice_channel_id,
            allowedUserIds: members,
          };
        },
        loadChannelFeedHistory: async (voiceChannelId) => {
          const res = await client.getMessages(voiceChannelId, { limit: 35 });
          const items: VisionFeedItem[] = [];
          for (const msg of [...(res.messages ?? [])].reverse()) {
            const item = formatVcMessageForVisionFeed(msg);
            if (item) items.push(item);
          }
          return items;
        },
        onBrowserPairRequested: async (info) => {
          const sent = await client.sendMessage(
            info.voiceChannelId,
            `📷 **Camera Pairing Request** *(${info.deviceLabel})*\nCode: **\`${info.formattedCode}\`** — React ✅ to approve or ❌ to deny *(expires in ${info.ttlSeconds}s)*`,
            { silent: true, repliedUser: false },
          );
          if (sent?.id) {
            void client
              .addReaction(info.voiceChannelId, sent.id, "✅")
              .then(() => client.addReaction(info.voiceChannelId, sent.id, "❌"))
              .catch(() => {});
            return { messageId: sent.id };
          }
          return null;
        },
        onBrowserPairResolved: (info) => {
          if (!info.messageId) return;
          const updated =
            info.status === "approved"
              ? `✅ **Camera Pairing Approved** (\`${info.formattedCode}\`)${info.userId ? ` by <@${info.userId}>` : ""} — [Reopen Teto Vision](${visionRelay?.publicUrl}) in the same browser before the code expires.`
              : info.status === "denied"
                ? `❌ **Camera Pairing Denied** (\`${info.formattedCode}\`)${info.userId ? ` by <@${info.userId}>` : ""}`
                : `-# ⏱️ Camera pairing request (\`${info.formattedCode}\`) expired.`;
          void client.editMessage(info.voiceChannelId, info.messageId, updated, { suppressEmbeds: true }).catch(() => {});
        },
        onPaired: (info) => {
          if (config.copilotBridge.voiceAuditToVcChat !== false) {
            void client
              .sendMessage(
                info.voiceChannelId,
                `-# 📷 Camera connected for <@${info.userId}>. Ask Teto to look anytime. Say "disconnect my camera" or leave VC to stop.`,
                { silent: true, repliedUser: false },
              )
              .catch(() => {});
          }
        },
        onDisconnected: (info) => {
          if (config.copilotBridge.voiceAuditToVcChat !== false && info.reason !== "Server shutting down") {
            void client
              .sendMessage(
                info.voiceChannelId,
                `-# 📷 Camera disconnected (${info.reason}).`,
                { silent: true, repliedUser: false },
              )
              .catch(() => {});
          }
        },
        onAskFrame: (info) => {
          const vcSession = voiceManager.getSessionStatus(info.guildId);
          if (!vcSession) return;
          void copilotBridge
            .handleVoiceTranscript({
              guildId: info.guildId,
              voiceChannelId: info.voiceChannelId,
              textChannelId: vcSession.text_channel_id,
              userId: info.userId,
              text: "Tell me about this picture.",
              language: "English",
              durationSeconds: 0.5,
              wakeWordDetected: true,
            })
            .catch((err) => {
              log(`Vision Ask routing error: ${err instanceof Error ? err.message : String(err)}`);
            });
        },
        onLog: log,
      })
    : null;

  let visionTunnel: VisionSshTunnel | null = null;
  if (visionRelay) {
    copilotBridge.attachVision(visionRelay);
  }
  copilotBridge.attachVoice(voiceManager, gateway);
  copilotBridge.attachThreads(gateway);

  // Never answer "session not found": after 3 reconnects in a row that each last under about 90 seconds,
  // Copilot drops the server for good (measured with 1.0.125). Connections from before a restart carry on,
  // and are told to reload their tools in case the update changed them.
  const mcpSessions = new Set<string>();

  if (config.copilotBridge.statusChannelId) {
    const asrUrl = config.copilotBridge.asrUrl ?? "http://127.0.0.1:8765/v1/audio/transcriptions";
    let asrHealthUrl: string | null = null;
    try {
      asrHealthUrl = new URL("/health", asrUrl).toString();
    } catch {
      asrHealthUrl = null;
    }
    const elvenUrl = config.copilotBridge.elvenreaderUrl ?? "http://127.0.0.1:3950/api/tts";
    let elvenreaderPingUrl: string | null = null;
    try {
      elvenreaderPingUrl = new URL("/api/ping", elvenUrl).toString();
    } catch {
      elvenreaderPingUrl = null;
    }
    const bannerFilePaths =
      config.copilotBridge.nukeBannerFilePaths && config.copilotBridge.nukeBannerFilePaths.length > 0
        ? config.copilotBridge.nukeBannerFilePaths
        : config.copilotBridge.nukeBannerFilePath
          ? [config.copilotBridge.nukeBannerFilePath]
          : [];
    statusDashboard = new StatusDashboard({
      channelId: config.copilotBridge.statusChannelId,
      stateFilePath: config.copilotBridge.statusStateFilePath,
      refreshIntervalMs: config.copilotBridge.statusRefreshIntervalMs,
      client,
      providers: {
        getHttpUptimeSeconds: () => Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
        getActiveMcpSessions: () => mcpSessions.size,
        getGatewayStatus: () => gateway.getStatus(),
        getBridgeStatus: () => copilotBridge.getStatus(),
        getThreadSessions: () => copilotBridge.getThreadSessions(),
        getSessionsByUser: () => copilotBridge.getSessionsByUser(),
        getSandboxes: () => copilotBridge.getSandboxes(),
        getThreadRuntimeStatus: (tid) => copilotBridge.getThreadRuntimeStatus(tid),
        getThreadScheduleCount: (tid) => scheduler.countActiveSchedulesForThread(tid),
        hasBackgroundJobs: (tid) => copilotBridge.hasBackgroundJobs(laneKeyForThread(tid)),
        getVoiceStatus: () => voiceManager.getStatus(),
        getBotRoleIds: (gid) => gateway.getBotRoleIds(gid),
      },
      acpDaemonUrl: config.copilotBridge.acpDaemonUrl ?? null,
      acpDaemonToken: config.copilotBridge.acpDaemonToken ?? null,
      asrHealthUrl,
      elvenreaderPingUrl,
      gpuQueueStatusUrl: config.copilotBridge.gpuQueueStatusUrl ?? null,
      gpuLabel: config.copilotBridge.gpuLabel,
      bannerFilePaths,
      bannerTextFilePath: config.copilotBridge.nukeBannerTextFilePath ?? null,
      modelsProvider: () => copilotBridge.listModels(),
      onLog: log,
    });
    const dashboard = statusDashboard;
    copilotBridge.attachModelDisplay(() => dashboard.modelDisplay);
  }

  const handleMcpRequest = async (req: IncomingMessage, res: ServerResponse, actor: Actor, laneKey: string): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    // No GET stream: Teto has nothing to send outside an answer, and a restart would break it.
    if (method !== "POST" && method !== "DELETE") {
      res.setHeader("Allow", "POST, DELETE");
      sendJson(res, 405, {
        jsonrpc: "2.0",
        error: { code: -32000, message: `Method ${method} not allowed.` },
        id: null,
      });
      return;
    }

    let parsedBody: unknown;
    if (method === "POST") {
      const bodyResult = await readJsonBody(req);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, {
          jsonrpc: "2.0",
          error: { code: -32700, message: bodyResult.message },
          id: null,
        });
        return;
      }
      parsedBody = bodyResult.value;
    }

    const headerSessionId = req.headers["mcp-session-id"];
    let sessionId = Array.isArray(headerSessionId) ? headerSessionId[0] : headerSessionId;

    if (method === "POST" && isInitializeRequest(parsedBody)) {
      sessionId = randomUUID();
      mcpSessions.add(sessionId);
      res.setHeader("mcp-session-id", sessionId);
    } else if (!sessionId) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: No valid session ID provided" },
        id: null,
      });
      return;
    }

    if (method === "DELETE") {
      mcpSessions.delete(sessionId);
      res.writeHead(200).end();
      return;
    }

    const server = createDiscordMcpServer(client, {
      eventStore,
      gateway,
      copilotBridge,
      voiceManager,
      voiceGateway: gateway,
      scheduler,
      actor,
      lifecycle: services?.lifecycle,
      desktop,
      lolTracker,
      currentChannelId: () => copilotBridge.currentChannelOf(laneKey),
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.once("close", () => void server.close().catch(() => {}));
    await server.connect(transport);
    if (!mcpSessions.has(sessionId) && isJSONRPCRequest(parsedBody)) {
      mcpSessions.add(sessionId);
      const handle = transport.onmessage;
      transport.onmessage = (message, extra) => {
        void transport
          .send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }, { relatedRequestId: parsedBody.id })
          .catch(() => {})
          .then(() => handle?.(message, extra));
      };
    }
    await transport.handleRequest(req, res, parsedBody);
  };

  const identifyCaller = (req: IncomingMessage): ApiCaller | null => {
    const token = bearerToken(req.headers.authorization);
    if (services?.tokens.verifyService("lol-tracker", token)) return { kind: "lol-tracker" };
    const chat = copilotBridge.chatForToken(token);
    return chat && { kind: "chat", ...chat };
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    if (!isLocalRequest(req)) {
      sendJson(res, 403, { error: "Only local requests are accepted." });
      return;
    }
    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
    const caller = identifyCaller(req);
    const refusal = refuseRoute(pathname, caller);
    if (refusal) {
      sendJson(res, refusal.status, { error: refusal.error });
      return;
    }

    if (pathname === "/health") {
      if ((req.method ?? "GET").toUpperCase() !== "GET") {
        res.setHeader("Allow", "GET");
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      if (!isAdminCaller(caller)) {
        sendJson(res, 200, { status: "ok" });
        return;
      }
      sendJson(res, 200, {
        status: "ok",
        server: SERVER_NAME,
        version: SERVER_VERSION,
        uptime_seconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
        active_sessions: mcpSessions.size,
        gateway: gateway.getStatus(),
        copilot_bridge: copilotBridge.getStatus(),
        voice: voiceManager.getStatus(),
        vision: visionRelay
          ? {
              ...visionRelay.getStatus(),
              tunnel_connected: visionTunnel?.isConnected() ?? false,
            }
          : { enabled: false, listening: false },
        scheduler: scheduler.getStatus(),
        dependencies: getDependencyStatus(),
      });
      return;
    }

    if (pathname === "/mcp" && caller?.kind === "chat") {
      handleMcpRequest(req, res, caller.actor, caller.laneKey).catch((err) => {
        log(`Unhandled /mcp request error: ${err instanceof Error ? err.message : String(err)}`);
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      });
      return;
    }

    if (pathname.startsWith("/voice/")) {
      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      (async () => {
        const bodyResult = await readJsonBody(req);
        if (!bodyResult.ok) {
          sendJson(res, bodyResult.status, { error: bodyResult.message });
          return;
        }
        const body = (bodyResult.value ?? {}) as Record<string, unknown>;
        if (pathname === "/voice/prewarm") {
          const texts = Array.isArray(body.texts)
            ? body.texts.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
            : [];
          if (texts.length === 0) {
            sendJson(res, 400, { error: "Non-empty texts array is required." });
            return;
          }
          const result = voiceManager.prewarmPhrases(texts.slice(0, 64));
          sendJson(res, 200, result);
          return;
        }
        const guildId = typeof body.guild_id === "string" ? body.guild_id.trim() : "";
        if (!/^\d{17,22}$/.test(guildId)) {
          sendJson(res, 400, { error: "Valid guild_id is required." });
          return;
        }
        if (pathname === "/voice/speak") {
          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (!text) {
            sendJson(res, 400, { error: "Non-empty text is required." });
            return;
          }
          const interrupt = body.interrupt === true;
          const spoke = await voiceManager.speak(guildId, text, { force: true, interrupt });
          sendJson(res, 200, { guild_id: guildId, spoke });
          return;
        }
        sendJson(res, 404, { error: "Unknown /voice endpoint" });
      })().catch((err) => {
        const msg = redactToken(err instanceof Error ? err.message : String(err));
        sendJson(res, 500, { error: msg });
      });
      return;
    }

    if (pathname.startsWith("/jobs/")) {
      if ((req.method ?? "GET").toUpperCase() !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const action = pathname.slice("/jobs/".length);
      const token = bearerToken(req.headers.authorization);
      (async () => {
        const bodyResult = await readJsonBody(req);
        if (!bodyResult.ok) {
          sendJson(res, bodyResult.status, { error: bodyResult.message });
          return;
        }
        const body = (bodyResult.value ?? {}) as Record<string, unknown>;
        const result = await copilotBridge.handleJobsApi(token, action, body);
        sendJson(res, result.status, result.body);
      })().catch((err) => {
        sendJson(res, 500, { error: redactToken(err instanceof Error ? err.message : String(err)) });
      });
      return;
    }

    if (pathname === "/channel/messages" && caller?.kind === "chat") {
      const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
      const messageId = (name: string) => query.get(name)?.match(/^\d{17,22}$/)?.[0];
      const limit = Math.min(50, Math.max(1, Number.parseInt(query.get("limit") ?? "", 10) || 25));
      copilotBridge.readOwnChannel(caller.laneKey, { before: messageId("before"), around: messageId("around"), limit }).then(
        (messages) => sendJson(res, 200, messages),
        (err) => sendJson(res, 502, { error: redactToken(err instanceof Error ? err.message : String(err)) }),
      );
      return;
    }

    if (pathname === "/schedules" || pathname.startsWith("/schedules/")) {
      const reqUrl = new URL(req.url ?? "/schedules", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      if (caller?.kind !== "chat") return;
      const { actor } = caller;

      const handleScheduleError = (err: unknown): void => {
        const msg = redactToken(err instanceof Error ? err.message : String(err));
        if (err instanceof SchedulerValidationError) {
          sendJson(res, 400, { error: msg });
        } else if (err instanceof SchedulerPermissionError) {
          sendJson(res, 403, { error: msg });
        } else if (err instanceof SchedulerNotFoundError) {
          sendJson(res, 404, { error: msg });
        } else {
          sendJson(res, 500, { error: msg });
        }
      };

      if (pathname === "/schedules" && method === "GET") {
        try {
          const ownerParam = reqUrl.searchParams.get("owner_user_id") ?? undefined;
          const channelParam = reqUrl.searchParams.get("channel_id") ?? undefined;
          const tasks = scheduler.listTasks(actor, {
            owner_user_id: ownerParam,
            channel_id: channelParam,
          });
          sendJson(res, 200, { count: tasks.length, tasks });
        } catch (err) {
          handleScheduleError(err);
        }
        return;
      }

      if (pathname === "/schedules" && method === "POST") {
        (async () => {
          const bodyResult = await readJsonBody(req);
          if (!bodyResult.ok) {
            sendJson(res, bodyResult.status, { error: bodyResult.message });
            return;
          }
          const body = (bodyResult.value ?? {}) as Record<string, unknown>;
          const input: CreateScheduleInput = {
            name: typeof body.name === "string" ? body.name : "",
            owner_user_id: typeof body.owner_user_id === "string" ? body.owner_user_id : undefined,
            guild_id: typeof body.guild_id === "string" ? body.guild_id : undefined,
            channel_id: typeof body.channel_id === "string" ? body.channel_id : "",
            action_kind: body.action_kind as CreateScheduleInput["action_kind"],
            dm_owner: typeof body.dm_owner === "boolean" ? body.dm_owner : undefined,
            payload: typeof body.payload === "string" ? body.payload : "",
            schedule_kind: body.schedule_kind as CreateScheduleInput["schedule_kind"],
            run_at: typeof body.run_at === "string" ? body.run_at : undefined,
            every_ms: typeof body.every_ms === "number" ? body.every_ms : undefined,
            cron: typeof body.cron === "string" ? body.cron : undefined,
            timezone: typeof body.timezone === "string" ? body.timezone : undefined,
            misfire_policy: body.misfire_policy as CreateScheduleInput["misfire_policy"],
          };
          const created = await scheduler.createTask(input, actor);
          sendJson(res, 201, created);
        })().catch(handleScheduleError);
        return;
      }

      const subPath = pathname.slice("/schedules/".length);
      const parts = subPath.split("/").filter(Boolean);
      if (parts.length === 1 && method === "DELETE") {
        try {
          const deleted = scheduler.deleteTask(decodeURIComponent(parts[0]), actor);
          sendJson(res, 200, { deleted });
        } catch (err) {
          handleScheduleError(err);
        }
        return;
      }

      if (parts.length === 2 && parts[1] === "run" && method === "POST") {
        void scheduler
          .runTaskNow(decodeURIComponent(parts[0]), actor)
          .then((task) => sendJson(res, 200, { ran: task }))
          .catch(handleScheduleError);
        return;
      }

      res.setHeader("Allow", "GET, POST, DELETE");
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    if (pathname === "/messages/send") {
      if ((req.method ?? "GET").toUpperCase() !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      (async () => {
        const bodyResult = await readJsonBody(req);
        if (!bodyResult.ok) {
          sendJson(res, bodyResult.status, { error: bodyResult.message });
          return;
        }
        const body = (bodyResult.value ?? {}) as Record<string, unknown>;
        const channelId = typeof body.channel_id === "string" ? body.channel_id.trim() : "";
        if (!/^\d{17,22}$/.test(channelId)) {
          sendJson(res, 400, { error: "Valid channel_id is required." });
          return;
        }
        const content = typeof body.content === "string" ? body.content : "";
        if (!content.trim() || content.length > 2000) {
          sendJson(res, 400, { error: "Non-empty content (<= 2000 chars) is required." });
          return;
        }
        const replyTo =
          typeof body.reply_to_message_id === "string" && /^\d{17,22}$/.test(body.reply_to_message_id.trim())
            ? body.reply_to_message_id.trim()
            : undefined;
        const silent = body.silent === true;
        const sent = await client.sendMessage(channelId, content, {
          replyToMessageId: replyTo,
          silent,
          repliedUser: false,
        });
        sendJson(res, 200, sent);
      })().catch((err) => {
        const msg = redactToken(err instanceof Error ? err.message : String(err));
        sendJson(res, 500, { error: msg });
      });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  };

  // An error that escapes here would stop Teto, so a malformed request must never get that far.
  const httpServer = createServer((req, res) => {
    try {
      handleRequest(req, res);
    } catch (err) {
      log(`Bad request: ${err instanceof Error ? err.message : String(err)}`);
      sendJson(res, 400, { error: "Bad request" });
    }
  });

  await listenWhenFree(httpServer, config.httpPort, config.httpHost);

  const addr = httpServer.address();
  const actualPort = addr && typeof addr !== "string" ? addr.port : config.httpPort;
  const host = config.httpHost;
  const baseUrl = `http://${host}:${actualPort}`;

  const dependencyStatus = getDependencyStatus();
  if (!dependencyStatus.ok) {
    log(`Dependencies incomplete (venv=${dependencyStatus.python_venv}, vendor=${JSON.stringify(dependencyStatus.vendor)}); run \`npm run setup\`.`);
  }

  if (visionRelay) {
    try {
      const bound = await visionRelay.start();
      if (config.copilotBridge.visionTunnelEnabled !== false) {
        visionTunnel = new VisionSshTunnel({
          target: config.copilotBridge.visionTunnelTarget ?? "",
          keyPath: config.copilotBridge.visionTunnelKeyPath ?? "",
          knownHostsPath: config.copilotBridge.visionTunnelKnownHostsPath,
          localPort: bound.port,
          remotePort: config.copilotBridge.visionPort ?? bound.port,
          onLog: log,
        });
        visionTunnel.start();
      }
    } catch (err) {
      log(`Vision relay startup error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Start single shared Gateway listener without blocking HTTP startup
  void gateway.start().catch((err) => {
    log(`Gateway startup error: ${err instanceof Error ? err.message : String(err)}`);
  });
  if (!config.gatewayEnabled) {
    scheduler.start();
  }

  // When WSL2 Docker backend is enabled, hold a lightweight WSL keep-alive so systemd and
  // discord-sandbox-dockerd stay warm across headless pre-logon boot without auto-suspending.
  let wslKeepAlive: ChildProcess | null = null;
  let wslKeepAliveRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const shouldKeepWslWarm =
    process.platform === "win32" &&
    config.copilotBridge.enabled &&
    (config.copilotBridge.sandboxMode ?? "docker") === "docker" &&
    config.copilotBridge.sandboxDockerBackend === "wsl";

  const startWslKeepAlive = (): void => {
    if (!shouldKeepWslWarm || closed) {
      return;
    }
    const distro = config.copilotBridge.sandboxWslDistro?.trim() || "Ubuntu";
    try {
      const child = spawn("wsl.exe", ["-d", distro, "--", "sleep", "infinity"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      wslKeepAlive = child;
      log(`Started WSL2 keep-alive for distro '${distro}' (pid=${child.pid ?? "unknown"})`);
      child.once("exit", (code) => {
        if (wslKeepAlive === child) {
          wslKeepAlive = null;
        }
        if (!closed) {
          log(`WSL2 keep-alive exited (code=${code ?? "null"}); retrying in 5s`);
          wslKeepAliveRetryTimer = setTimeout(() => {
            wslKeepAliveRetryTimer = null;
            startWslKeepAlive();
          }, 5_000);
          wslKeepAliveRetryTimer.unref();
        }
      });
      child.once("error", (err) => {
        log(`WSL2 keep-alive error: ${err.message}`);
      });
    } catch (err) {
      log(`Failed to start WSL2 keep-alive: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  startWslKeepAlive();
  void lolTracker?.resume();

  // Pre-warm Copilot ACP AFTER HTTP server is listening on /mcp so ACP can connect back to it
  if (services) copilotBridge.trackModelOptions();
  void copilotBridge
    .warmUp(online)
    .then(() => copilotBridge.refreshModelOptions())
    .catch((err) => {
      log(`Copilot bridge warm-up error: ${err instanceof Error ? err.message : String(err)}`);
    });

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;

    if (wslKeepAliveRetryTimer !== null) {
      clearTimeout(wslKeepAliveRetryTimer);
      wslKeepAliveRetryTimer = null;
    }
    if (wslKeepAlive && wslKeepAlive.exitCode === null && !wslKeepAlive.killed) {
      try {
        wslKeepAlive.kill("SIGTERM");
      } catch {
        // Ignore
      }
      wslKeepAlive = null;
    }

    // Stop Scheduler, Status Dashboard, Vision, Voice & Gateway first so no new messages/edits fire while shutting down
    scheduler.stop();
    statusDashboard?.stop();
    visionTunnel?.stop();
    await visionRelay?.close({ preserveSession: true }).catch(() => {});
    voiceManager.dispose();
    gateway.stop();
    const bridgeStopped = copilotBridge.stop();
    eventStore.dispose();
    await bridgeStopped;

    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections();
    });
  };

  log(`Listening on ${baseUrl} (MCP: ${baseUrl}/mcp, Health: ${baseUrl}/health)`);

  return {
    host,
    port: actualPort,
    url: baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    healthUrl: `${baseUrl}/health`,
    httpServer,
    gateway,
    eventStore,
    copilotBridge,
    scheduler,
    getActiveSessionCount: () => mcpSessions.size,
    close,
  };
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runMain(async (services) => {
    const running = await startDiscordHttpServer({ services });
    void watchDowntime({
      file: path.join(getProjectRoot(), ".data", "last-online"),
      isOnline: () => running.gateway.getStatus().connected,
      onReturn: (since) => running.copilotBridge.announceRestart({ kind: "back", since }),
      log: defaultLog,
    });
    return {
      isIdle: () => running.copilotBridge.canRestartFully(),
      hold: (on) => running.copilotBridge.setHolding(on),
      pause: () => running.copilotBridge.pauseQueues(),
      announce: async (news) => {
        // Only call a restart successful once Teto can receive messages again.
        for (let i = 0; news.kind === "done" && !running.gateway.getStatus().connected; i++) {
          if (i === 120) return;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        await running.copilotBridge.announceRestart(news);
      },
      close: () => running.close(),
    };
  }).catch((err) => crash("main Teto", `Couldn't start: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`));
}
