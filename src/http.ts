#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { DiscordVoiceManager } from "./voice/bridge-voice.js";
import { VisionRelayManager, type VisionFeedItem } from "./voice/vision-relay.js";
import { VisionSshTunnel } from "./voice/vision-tunnel.js";
import { loadConfig, redactToken, type DiscordMcpConfig } from "./config.js";
import { getDependencyStatus } from "./dependencies.js";
import { CopilotBridge, type CopilotCliRunner } from "./bridge/copilot-bridge.js";
import { DiscordClient } from "./discord/discord.js";
import { EventRingBuffer } from "./discord/events.js";
import { DiscordGateway, type WebSocketFactory } from "./discord/gateway.js";
import { createDiscordMcpServer, SERVER_NAME, SERVER_VERSION } from "./mcp/server.js";
import { StatusDashboard } from "./dashboard/status-dashboard.js";
import {
  Scheduler,
  SchedulerNotFoundError,
  SchedulerPermissionError,
  SchedulerValidationError,
  type CreateScheduleInput,
} from "./scheduler/scheduler.js";

const MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1 MiB
const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface StartHttpServerOptions {
  config?: DiscordMcpConfig;
  client?: DiscordClient;
  eventStore?: EventRingBuffer;
  gateway?: DiscordGateway;
  copilotBridge?: CopilotBridge;
  scheduler?: Scheduler;
  cliRunner?: CopilotCliRunner;
  webSocketFactory?: WebSocketFactory;
  onLog?: (message: string) => void;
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
  close: (options?: { drainTimeoutMs?: number }) => Promise<void>;
}

interface SessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

function defaultLog(message: string): void {
  process.stderr.write(`[magic-maid-http] ${redactToken(message)}\n`);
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

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    return LOCAL_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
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
  const config = options.config ?? loadConfig();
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
      cliRunner: options.cliRunner,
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
      isChannelAllowed: (channelId, parentChannelId) =>
        copilotBridge.isChannelAllowed(channelId, parentChannelId),
      resolveChannelInfo: (channelId) => copilotBridge.resolveScheduleChannelInfo(channelId),
      executeMessage: (task) => copilotBridge.executeScheduledMessage(task),
      executePrompt: (task) => copilotBridge.executeScheduledPrompt(task),
      onThreadScheduleCountChanged: (threadId) => copilotBridge.syncThreadPinState(threadId),
      onLog: log,
    });
  copilotBridge.attachScheduler(scheduler);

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
      onReactionAdd: (reaction) => {
        visionRelay?.handleReactionConfirm(reaction);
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
        void (async () => {
          try {
            await copilotBridge.reattachPendingTurns();
          } catch (err) {
            log(`ACP daemon turn reattach error: ${err instanceof Error ? err.message : String(err)}`);
          }
          copilotBridge.startJobs();
          try {
            await copilotBridge.cleanupStrandedProgressMessages();
          } catch (err) {
            log(`Stranded progress cleanup error: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
        void copilotBridge.recoverPendingNukes().catch((err) => {
          log(`Pending !nuke recovery error: ${err instanceof Error ? err.message : String(err)}`);
        });
        scheduler.start();
        void copilotBridge.reconcilePinnedThreads().catch((err) => {
          log(`Pinned thread reconciliation error: ${err instanceof Error ? err.message : String(err)}`);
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
    debugRecordEnabled: config.copilotBridge.voiceDebugRecordEnabled ?? true,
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
        publicUrl: config.copilotBridge.visionPublicUrl ?? "https://teto.example.com",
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

  const sessions = new Map<string, SessionEntry>();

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
        getActiveMcpSessions: () => sessions.size,
        getGatewayStatus: () => gateway.getStatus(),
        getBridgeStatus: () => copilotBridge.getStatus(),
        getThreadSessions: () => copilotBridge.getThreadSessions(),
        getThreadRuntimeStatus: (tid) => copilotBridge.getThreadRuntimeStatus(tid),
        getThreadScheduleCount: (tid) => scheduler.countActiveSchedulesForThread(tid),
        getVoiceStatus: () => voiceManager.getStatus(),
        getBotRoleIds: (gid) => gateway.getBotRoleIds(gid),
      },
      acpDaemonUrl: config.copilotBridge.acpDaemonUrl ?? null,
      asrHealthUrl,
      elvenreaderPingUrl,
      gpuQueueStatusUrl: "http://10.0.1.4:7777/queue/api/status",
      bannerFilePaths,
      bannerTextFilePath: config.copilotBridge.nukeBannerTextFilePath ?? null,
      onLog: log,
    });
  }

  const handleMcpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Forbidden: non-local Origin header." },
        id: null,
      });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      res.setHeader("Allow", "GET, POST, DELETE");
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
    const sessionId = Array.isArray(headerSessionId) ? headerSessionId[0] : headerSessionId;

    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (!existing) {
        sendJson(res, 404, {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        });
        return;
      }
      await existing.transport.handleRequest(req, res, parsedBody);
      return;
    }

    if (method === "POST" && isInitializeRequest(parsedBody)) {
      const server = createDiscordMcpServer(client, {
        eventStore,
        gateway,
        copilotBridge,
        voiceManager,
        voiceGateway: gateway,
        scheduler,
        getPrimaryAdminUserId: () => copilotBridge.getPrimaryAdminUserId(),
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          sessions.set(newSessionId, { server, transport });
        },
        onsessionclosed: (closedSessionId) => {
          sessions.delete(closedSessionId);
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
        }
      };

      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    sendJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: No valid session ID provided" },
      id: null,
    });
  };

  const httpServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    if (pathname === "/health") {
      if ((req.method ?? "GET").toUpperCase() !== "GET") {
        res.setHeader("Allow", "GET");
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      sendJson(res, 200, {
        status: "ok",
        server: SERVER_NAME,
        version: SERVER_VERSION,
        uptime_seconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
        active_sessions: sessions.size,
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

    if (pathname === "/mcp") {
      handleMcpRequest(req, res).catch((err) => {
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
      if (!isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Forbidden: non-local Origin header." });
        return;
      }
      const method = (req.method ?? "GET").toUpperCase();
      if (pathname === "/voice/status" && method === "GET") {
        sendJson(res, 200, voiceManager.getStatus());
        return;
      }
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
        if (pathname === "/voice/join") {
          const channelId = typeof body.channel_id === "string" ? body.channel_id.trim() : "";
          const textChannelId =
            typeof body.text_channel_id === "string" ? body.text_channel_id.trim() : "";
          if (!/^\d{17,22}$/.test(channelId) || !/^\d{17,22}$/.test(textChannelId)) {
            sendJson(res, 400, { error: "Valid channel_id and text_channel_id are required." });
            return;
          }
          const status = await voiceManager.join({
            guildId,
            channelId,
            textChannelId,
            adapterCreator: gateway.getVoiceAdapterCreator(guildId),
          });
          sendJson(res, 200, status);
          return;
        }
        if (pathname === "/voice/leave") {
          sendJson(res, 200, { guild_id: guildId, disconnected: voiceManager.leave(guildId) });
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
      if (!isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Forbidden: non-local Origin header." });
        return;
      }
      if ((req.method ?? "GET").toUpperCase() !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const action = pathname.slice("/jobs/".length);
      const rawAuth = req.headers.authorization;
      const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
      const token = authHeader?.replace(/^Bearer\s+/i, "").trim();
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

    if (pathname === "/schedules" || pathname.startsWith("/schedules/")) {
      if (!isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Forbidden: non-local Origin header." });
        return;
      }
      const reqUrl = new URL(req.url ?? "/schedules", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      const rawActorHeader = req.headers["x-magic-maid-actor-user-id"];
      const headerActor = Array.isArray(rawActorHeader) ? rawActorHeader[0] : rawActorHeader;
      const actorUserId = headerActor?.trim() ?? "";
      if (!/^\d{17,22}$/.test(actorUserId)) {
        sendJson(res, 400, { error: "x-magic-maid-actor-user-id header with the caller's Discord user ID is required." });
        return;
      }
      const actorRole = copilotBridge.getUserRole(actorUserId);
      if (!actorRole) {
        sendJson(res, 403, { error: "Actor user is not allowlisted for scheduling." });
        return;
      }
      const actor = { userId: actorUserId, role: actorRole };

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

    if (pathname === "/status/refresh") {
      if (!isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Forbidden: non-local Origin header." });
        return;
      }
      if ((req.method ?? "GET").toUpperCase() !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      if (!statusDashboard) {
        sendJson(res, 404, { error: "Status dashboard is not configured." });
        return;
      }
      void statusDashboard
        .refresh(true)
        .then(() => {
          sendJson(res, 200, {
            ok: true,
            channel_id: statusDashboard!.channelId,
            message_id: statusDashboard!.currentStatusMessageId,
          });
        })
        .catch((err) => {
          sendJson(res, 500, { error: redactToken(err instanceof Error ? err.message : String(err)) });
        });
      return;
    }

    if (pathname === "/messages/send") {
      if (!isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Forbidden: non-local Origin header." });
        return;
      }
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

    if (pathname === "/bridge/handoff") {
      if (!isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Forbidden: non-local Origin header." });
        return;
      }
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
        const threadId = typeof body.thread_id === "string" ? body.thread_id.trim() : "";
        if (!/^\d{17,22}$/.test(threadId)) {
          sendJson(res, 400, { error: "Valid thread_id is required." });
          return;
        }
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!prompt || prompt.length > 16000) {
          sendJson(res, 400, { error: "Non-empty prompt (<= 16000 chars) is required." });
          return;
        }
        const ownerUserId = typeof body.owner_user_id === "string" ? body.owner_user_id.trim() : "";
        if (!/^\d{17,22}$/.test(ownerUserId)) {
          sendJson(res, 400, { error: "owner_user_id (the thread owner's Discord user ID) is required." });
          return;
        }
        const sourceLabel =
          typeof body.source_label === "string" && body.source_label.trim()
            ? body.source_label.trim().slice(0, 80)
            : undefined;
        const summary =
          typeof body.summary === "string" && body.summary.trim()
            ? body.summary.trim().slice(0, 400)
            : undefined;
        const result = await copilotBridge.handoffToThread({
          ownerUserId,
          threadId,
          prompt,
          sourceLabel,
          summary,
        });
        sendJson(res, 200, result);
      })().catch((err) => {
        const msg = redactToken(err instanceof Error ? err.message : String(err));
        const status = /Unknown thread session/i.test(msg)
          ? 404
          : /not configured|cannot hand off/i.test(msg)
            ? 403
            : /queue is full/i.test(msg)
              ? 429
              : 500;
        sendJson(res, status, { error: msg });
      });
      return;
    }

    if (pathname === "/admin/shutdown") {
      if (!isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Forbidden: non-local Origin header." });
        return;
      }
      if ((req.method ?? "GET").toUpperCase() !== "POST") {
        res.setHeader("Allow", "POST");
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        shutting_down: true,
        acp_daemon_enabled: copilotBridge.getStatus().acp_daemon.enabled,
      });
      setTimeout(() => {
        log("Received /admin/shutdown; detaching cleanly and exiting...");
        void close({ drainTimeoutMs: 0 }).finally(() => {
          if (isExecutedDirectly()) {
            process.exit(0);
          }
        });
      }, 25);
      return;
    }

    sendJson(res, 404, {
      error: "Not found",
      endpoints: [
        "/mcp",
        "/health",
        "/schedules",
        "/messages/send",
        "/bridge/handoff",
        "/voice/status",
        "/voice/join",
        "/voice/leave",
        "/voice/speak",
        "/admin/shutdown",
      ],
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.httpPort, config.httpHost, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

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
          target: config.copilotBridge.visionTunnelTarget ?? "user@192.0.2.10",
          keyPath:
            config.copilotBridge.visionTunnelKeyPath ??
            "C:\\keys\\web_ed25519",
          knownHostsPath:
            config.copilotBridge.visionTunnelKnownHostsPath ??
            "C:\\keys\\known_hosts",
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

  // Pre-warm Copilot ACP AFTER HTTP server is listening on /mcp so ACP can connect back to it
  void copilotBridge.warmUp().catch((err) => {
    log(`Copilot bridge warm-up error: ${err instanceof Error ? err.message : String(err)}`);
  });

  const close = async (closeOptions: { drainTimeoutMs?: number } = {}): Promise<void> => {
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
    await copilotBridge.gracefulStop({ drainTimeoutMs: closeOptions.drainTimeoutMs ?? 0 });
    eventStore.dispose();

    const activeEntries = Array.from(sessions.values());
    sessions.clear();
    await Promise.allSettled(
      activeEntries.map(async (entry) => {
        try {
          await entry.transport.close();
        } catch {
          // Ignore individual transport close errors
        }
        try {
          await entry.server.close();
        } catch {
          // Ignore individual server close errors
        }
      }),
    );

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
    getActiveSessionCount: () => sessions.size,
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
  startDiscordHttpServer()
    .then((running) => {
      const shutdown = (signal: string) => {
        defaultLog(`Received ${signal}; draining active turns and shutting down cleanly...`);
        void running.close({ drainTimeoutMs: 30_000 }).finally(() => process.exit(0));
      };
      process.once("SIGINT", () => shutdown("SIGINT"));
      process.once("SIGTERM", () => shutdown("SIGTERM"));
    })
    .catch((err) => {
      defaultLog(`Fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      process.exit(1);
    });
}
