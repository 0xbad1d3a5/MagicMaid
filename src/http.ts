#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig, redactToken, type DiscordMcpConfig } from "./config.js";
import { CopilotBridge, type CopilotCliRunner } from "./copilot-bridge.js";
import { DiscordClient } from "./discord.js";
import { EventRingBuffer } from "./events.js";
import { DiscordGateway, type WebSocketFactory } from "./gateway.js";
import { createDiscordMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

const MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1 MiB
const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface StartHttpServerOptions {
  config?: DiscordMcpConfig;
  client?: DiscordClient;
  eventStore?: EventRingBuffer;
  gateway?: DiscordGateway;
  copilotBridge?: CopilotBridge;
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
  getActiveSessionCount: () => number;
  close: (options?: { drainTimeoutMs?: number }) => Promise<void>;
}

interface SessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

function defaultLog(message: string): void {
  process.stderr.write(`[discord-mcp-http] ${redactToken(message)}\n`);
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
        copilotBridge.handleEvent(
          event,
          gateway.getStatus().bot_user?.id,
          gateway.getBotRoleIds(event.guild_id),
        );
      },
      onReady: () => {
        void copilotBridge.recoverPendingNukes().catch((err) => {
          log(`Pending !nuke recovery error: ${err instanceof Error ? err.message : String(err)}`);
        });
        void copilotBridge.cleanupStrandedProgressMessages().catch((err) => {
          log(`Stranded progress cleanup error: ${err instanceof Error ? err.message : String(err)}`);
        });
      },
      onLog: log,
    });

  const sessions = new Map<string, SessionEntry>();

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
      const server = createDiscordMcpServer(client, { eventStore, gateway, copilotBridge });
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

    sendJson(res, 404, {
      error: "Not found",
      endpoints: ["/mcp", "/health"],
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

  // Start single shared Gateway listener without blocking HTTP startup
  void gateway.start().catch((err) => {
    log(`Gateway startup error: ${err instanceof Error ? err.message : String(err)}`);
  });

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

    // Stop Gateway first so no new Discord messages start turns while draining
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
