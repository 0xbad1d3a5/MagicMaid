#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AcpClientLike,
  AcpDaemonHealth,
  AcpTurnMetadata,
  AcpTurnStatus,
  AcpTurnStreamEvent,
  AcpTurnSummary,
  AcpWorkerSpec,
  AcpWorkerState,
} from "./acp/acp-daemon-protocol.js";
import { bearerToken, sameSecret } from "./access/chat-tokens.js";
import { isLocalRequest } from "./access/local-api.js";
import { loadConfig, redactToken } from "./core/config.js";
import { crash, installCrashLog, listenWhenFree, receiveFromParent } from "./service/lifecycle.js";
import {
  CopilotAcpClient,
  type AcpImageAttachment,
  type AcpModelSettings,
  type AcpProgressUpdate,
  type AcpPromptResult,
} from "./acp/copilot-acp.js";

const DEFAULT_ACP_DAEMON_HOST = "127.0.0.1";
const DEFAULT_ACP_DAEMON_PORT = 3848;
const MAX_DAEMON_BODY_BYTES = 32 * 1024 * 1024; // 32 MiB (accommodates base64 image attachments)
const ACKED_TURN_RETENTION_MS = 60_000;
const UNACKED_TURN_MAX_AGE_MS = 30 * 60 * 1000;
const STREAM_HEARTBEAT_MS = 30_000;
const MAIN_RETURN_MS = 90_000;

export interface StartAcpDaemonOptions {
  /** Main Teto's token. Every request has to carry it. */
  token: string;
  /**
   * Called when main Teto is gone: with a reason if it vanished, or null if it asked for a shutdown.
   * Without this the manager doesn't watch for it (tests).
   */
  onMainGone?: (reason: string | null) => void;
  mainReturnMs?: number;
  host?: string;
  port?: number;
  tokenProvider?: () => string | undefined;
  workerClientFactory?: (workerKey: string, spec: AcpWorkerSpec) => AcpClientLike;
  onLog?: (message: string) => void;
}

export interface RunningAcpDaemonServer {
  host: string;
  port: number;
  url: string;
  healthUrl: string;
  httpServer: Server;
  getHealth: () => AcpDaemonHealth;
  close: () => Promise<void>;
}

interface WorkerRecord {
  workerKey: string;
  spec: AcpWorkerSpec;
  client: AcpClientLike;
  activeTurnId: string | null;
}

interface TurnRecord {
  turnId: string;
  workerKey: string;
  status: AcpTurnStatus;
  acked: boolean;
  startedAt: string;
  startedAtMs: number;
  finishedAt: string | null;
  finishedAtMs: number | null;
  sessionId: string | null;
  metadata: AcpTurnMetadata | null;
  progress: AcpProgressUpdate[];
  result: AcpPromptResult | null;
  error: string | null;
  abortController: AbortController;
  subscribers: Set<ServerResponse>;
}

function defaultLog(message: string): void {
  process.stderr.write(`[magic-maid-acp-daemon] ${redactToken(message)}\n`);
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

async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_DAEMON_BODY_BYTES) {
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

function writeNdjson(res: ServerResponse, event: AcpTurnStreamEvent): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  try {
    res.write(`${JSON.stringify(event)}\n`);
  } catch {
    // Ignore client disconnect errors — the turn continues in the daemon!
  }
}

export async function startAcpDaemonServer(
  options: StartAcpDaemonOptions,
): Promise<RunningAcpDaemonServer> {
  const host = options.host?.trim() || process.env.COPILOT_BRIDGE_ACP_DAEMON_HOST?.trim() || DEFAULT_ACP_DAEMON_HOST;
  const rawPort = options.port ?? Number.parseInt(process.env.COPILOT_BRIDGE_ACP_DAEMON_PORT ?? "", 10);
  const port = Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : DEFAULT_ACP_DAEMON_PORT;
  const log = options.onLog ?? defaultLog;
  const tokenProvider = options.tokenProvider ?? (() => loadConfig().botToken);
  const startedAtMs = Date.now();

  const workers = new Map<string, WorkerRecord>();
  const turns = new Map<string, TurnRecord>();
  let closed = false;

  const toWorkerState = (record: WorkerRecord): AcpWorkerState => ({
    workerKey: record.workerKey,
    connected: record.client.connected,
    pid: record.client.pid,
    sessionId: record.client.currentSessionId,
    configOptions: record.client.currentConfigOptions,
    availableModels: record.client.getAvailableModels(),
    busy: Boolean(record.activeTurnId),
    activeTurnId: record.activeTurnId,
  });

  const toTurnSummary = (turn: TurnRecord): AcpTurnSummary => ({
    turnId: turn.turnId,
    workerKey: turn.workerKey,
    status: turn.status,
    acked: turn.acked,
    startedAt: turn.startedAt,
    startedAtMs: turn.startedAtMs,
    finishedAt: turn.finishedAt,
    sessionId: turn.sessionId,
    metadata: turn.metadata,
    progressCount: turn.progress.length,
    result: turn.result,
    error: turn.error,
  });

  const getOrCreateWorker = (workerKey: string, spec?: AcpWorkerSpec): WorkerRecord => {
    const existing = workers.get(workerKey);
    if (existing) {
      if (spec) {
        existing.spec = spec;
      }
      return existing;
    }
    if (!spec) {
      throw new Error(`Worker '${workerKey}' not found and no spec was provided.`);
    }

    const client: AcpClientLike = options.workerClientFactory
      ? options.workerClientFactory(workerKey, spec)
      : new CopilotAcpClient({
          command: spec.command,
          prefixArgs: spec.prefixArgs,
          cwd: spec.cwd,
          env: spec.env,
          allowAll: spec.allowAll,
          allowAllTools: spec.allowAllTools,
          autoApprovePermissions: spec.autoApprovePermissions,
          mcpServers: spec.mcpServers,
          restricted: spec.restricted,
          disallowTempDir: spec.disallowTempDir,
          noCustomInstructions: spec.noCustomInstructions,
          disableBuiltinMcps: spec.disableBuiltinMcps,
          allowMcpInstructions: spec.allowMcpInstructions,
          disableMcpServers: spec.disableMcpServers,
          availableTools: spec.availableTools,
          allowTools: spec.allowTools,
          denyTools: spec.denyTools,
          initialModel: spec.initialModel,
          initialReasoningEffort: spec.initialReasoningEffort,
          initialContextTier: spec.initialContextTier,
          rpcTimeoutMs: spec.rpcTimeoutMs,
          sessionLoadTimeoutMs: spec.sessionLoadTimeoutMs,
          cancelGraceMs: spec.cancelGraceMs,
          tokenProvider,
          onLog: (msg) => log(`[${spec.logLabel || workerKey}] ${msg}`),
        });

    const record: WorkerRecord = {
      workerKey,
      spec,
      client,
      activeTurnId: null,
    };
    workers.set(workerKey, record);
    return record;
  };

  const pruneTurns = (): void => {
    const now = Date.now();
    for (const [id, turn] of turns.entries()) {
      if (turn.status === "running" || turn.finishedAtMs === null) {
        continue;
      }
      const age = now - turn.finishedAtMs;
      if ((turn.acked && age > ACKED_TURN_RETENTION_MS) || age > UNACKED_TURN_MAX_AGE_MS) {
        turns.delete(id);
      }
    }
  };

  const gcTimer = setInterval(pruneTurns, 30_000);
  gcTimer.unref();

  const getHealth = (): AcpDaemonHealth => {
    const workerStates = Array.from(workers.values()).map(toWorkerState);
    let runningTurns = 0;
    let pendingTurns = 0;
    for (const turn of turns.values()) {
      if (turn.status === "running") runningTurns += 1;
      if (!turn.acked) pendingTurns += 1;
    }
    return {
      status: "ok",
      pid: process.pid,
      uptime_seconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
      worker_count: workerStates.length,
      connected_workers: workerStates.filter((w) => w.connected).length,
      running_turns: runningTurns,
      pending_turns: pendingTurns,
      workers: workerStates,
    };
  };

  const finishTurn = (
    worker: WorkerRecord,
    turn: TurnRecord,
    outcome:
      | { kind: "done"; result: AcpPromptResult }
      | { kind: "error"; error: string },
  ): void => {
    if (worker.activeTurnId === turn.turnId) {
      worker.activeTurnId = null;
    }
    turn.sessionId = worker.client.currentSessionId ?? turn.sessionId;
    turn.finishedAt = new Date().toISOString();
    turn.finishedAtMs = Date.now();

    let terminalEvent: AcpTurnStreamEvent;
    if (outcome.kind === "done") {
      turn.result = outcome.result;
      turn.status = outcome.result.cancelled ? "cancelled" : "completed";
      terminalEvent = {
        type: "done",
        result: outcome.result,
        sessionId: turn.sessionId,
      };
    } else {
      turn.error = outcome.error;
      turn.status = turn.abortController.signal.aborted ? "cancelled" : "failed";
      terminalEvent = {
        type: "error",
        error: outcome.error,
        sessionId: turn.sessionId,
      };
    }

    for (const sub of Array.from(turn.subscribers)) {
      writeNdjson(sub, terminalEvent);
      try {
        sub.end();
      } catch {
        // Ignore
      }
    }
    turn.subscribers.clear();
  };

  let mainLink: ServerResponse | null = null;
  let mainWillReturn = false;
  let mainTimer: ReturnType<typeof setTimeout> | null = null;
  const expectMain = (reason: string): void => {
    if (!options.onMainGone || closed) return;
    if (mainTimer) clearTimeout(mainTimer);
    mainTimer = setTimeout(() => options.onMainGone?.(reason), options.mainReturnMs ?? MAIN_RETURN_MS);
  };

  const attachMain = (res: ServerResponse): void => {
    if (mainTimer) clearTimeout(mainTimer);
    mainTimer = null;
    mainWillReturn = false;
    mainLink = res;
    res.once("close", () => {
      if (mainLink !== res) return;
      mainLink = null;
      if (closed) return;
      if (mainWillReturn) expectMain("Main Teto didn't come back after a restart.");
      else options.onMainGone?.("Main Teto stopped unexpectedly, so the Copilot manager stopped too.");
    });
    res.writeHead(200, { "content-type": "text/plain" });
    res.flushHeaders();
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isLocalRequest(req)) {
      sendJson(res, 403, { error: "Only local requests are accepted." });
      return;
    }
    if (!options.token || !sameSecret(bearerToken(req.headers.authorization) ?? "", options.token)) {
      sendJson(res, 401, { error: "Only main Teto can use this." });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/main/attach" && method === "GET") {
      attachMain(res);
      return;
    }

    if (pathname === "/health" && method === "GET") {
      sendJson(res, 200, getHealth());
      return;
    }

    if (pathname === "/workers" && method === "GET") {
      sendJson(res, 200, { workers: Array.from(workers.values()).map(toWorkerState) });
      return;
    }

    if (pathname === "/turns/pending" && method === "GET") {
      pruneTurns();
      const pending = Array.from(turns.values())
        .filter((t) => !t.acked)
        .sort((a, b) => a.startedAtMs - b.startedAtMs)
        .map(toTurnSummary);
      sendJson(res, 200, { turns: pending });
      return;
    }

    // Stream turn events as NDJSON: GET /turns/:turnId/stream?from=0
    const streamMatch = /^\/turns\/([^/]+)\/stream$/.exec(pathname);
    if (streamMatch && method === "GET") {
      const turnId = decodeURIComponent(streamMatch[1]);
      const turn = turns.get(turnId);
      if (!turn) {
        sendJson(res, 404, { error: `Turn '${turnId}' not found.` });
        return;
      }

      const rawFrom = Number.parseInt(url.searchParams.get("from") ?? "0", 10);
      const fromIndex = Number.isFinite(rawFrom) && rawFrom > 0 ? rawFrom : 0;

      res.writeHead(200, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.flushHeaders?.();

      // Replay buffered progress events from `fromIndex`
      for (let i = fromIndex; i < turn.progress.length; i++) {
        writeNdjson(res, { type: "progress", index: i, update: turn.progress[i] });
      }

      if (turn.status !== "running") {
        if (turn.result) {
          writeNdjson(res, { type: "done", result: turn.result, sessionId: turn.sessionId });
        } else {
          writeNdjson(res, {
            type: "error",
            error: turn.error ?? "Turn ended without result",
            sessionId: turn.sessionId,
          });
        }
        res.end();
        return;
      }

      turn.subscribers.add(res);
      // Node's fetch aborts a response body after 5 idle minutes; long silent tool calls must not look idle.
      const heartbeat = setInterval(() => writeNdjson(res, { type: "heartbeat" }), STREAM_HEARTBEAT_MS);
      heartbeat.unref();
      const detach = () => {
        clearInterval(heartbeat);
        turn.subscribers.delete(res);
      };
      req.once("close", detach);
      res.once("close", detach);
      return;
    }

    // Parse JSON body for POST / PATCH / DELETE routes
    let body: Record<string, unknown> = {};
    if (method === "POST" || method === "PATCH") {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendJson(res, parsed.status, { error: parsed.message });
        return;
      }
      if (parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
        body = parsed.value as Record<string, unknown>;
      }
    }

    if (pathname === "/main/leave" && method === "POST") {
      if (body.next === "replace") mainWillReturn = true;
      sendJson(res, 200, { ok: true });
      if (body.next === "shutdown") setImmediate(() => options.onMainGone?.(null));
      return;
    }

    // POST /workers/ensure
    if (pathname === "/workers/ensure" && method === "POST") {
      const workerKey = typeof body.workerKey === "string" ? body.workerKey.trim() : "";
      if (!workerKey) {
        sendJson(res, 400, { error: "workerKey is required." });
        return;
      }
      const spec = body.spec as AcpWorkerSpec | undefined;
      const preferredSessionId =
        typeof body.preferredSessionId === "string" ? body.preferredSessionId : null;
      const worker = getOrCreateWorker(workerKey, spec);
      const sessionId = await worker.client.ensureReady(preferredSessionId);
      sendJson(res, 200, { sessionId, worker: toWorkerState(worker) });
      return;
    }

    // Worker-scoped routes: /workers/:key[/action]
    const workerMatch = /^\/workers\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
    if (workerMatch) {
      const workerKey = decodeURIComponent(workerMatch[1]);
      const action = workerMatch[2] ?? "";

      if (method === "GET" && !action) {
        const worker = workers.get(workerKey);
        if (!worker) {
          sendJson(res, 404, { error: `Worker '${workerKey}' not found.` });
          return;
        }
        sendJson(res, 200, { worker: toWorkerState(worker) });
        return;
      }

      if (method === "DELETE" && !action) {
        const worker = workers.get(workerKey);
        if (!worker) {
          sendJson(res, 200, { deleted: false });
          return;
        }
        if (worker.activeTurnId) {
          const active = turns.get(worker.activeTurnId);
          active?.abortController.abort();
        }
        worker.client.stop();
        workers.delete(workerKey);
        log(`Disposed worker '${workerKey}'`);
        sendJson(res, 200, { deleted: true });
        return;
      }

      if (method === "POST" && action === "restart") {
        const spec = body.spec as AcpWorkerSpec | undefined;
        const preferredSessionId =
          typeof body.preferredSessionId === "string" ? body.preferredSessionId : null;
        const worker = getOrCreateWorker(workerKey, spec);
        const restarted = await worker.client.restart(preferredSessionId);
        sendJson(res, 200, {
          sessionId: restarted.sessionId,
          availableModels: restarted.availableModels,
          worker: toWorkerState(worker),
        });
        return;
      }

      if (method === "POST" && action === "reset-session") {
        const spec = body.spec as AcpWorkerSpec | undefined;
        const worker = getOrCreateWorker(workerKey, spec);
        const sessionId = await worker.client.resetSession();
        sendJson(res, 200, { sessionId, worker: toWorkerState(worker) });
        return;
      }

      if (method === "POST" && action === "switch-session") {
        const spec = body.spec as AcpWorkerSpec | undefined;
        const targetSessionId =
          typeof body.targetSessionId === "string" ? body.targetSessionId.trim() : "";
        if (!targetSessionId) {
          sendJson(res, 400, { error: "targetSessionId is required." });
          return;
        }
        const worker = getOrCreateWorker(workerKey, spec);
        const sessionId = await worker.client.switchSession(targetSessionId);
        sendJson(res, 200, { sessionId, worker: toWorkerState(worker) });
        return;
      }

      if (method === "POST" && action === "apply-settings") {
        const spec = body.spec as AcpWorkerSpec | undefined;
        const settings = body.settings as AcpModelSettings | undefined;
        if (!settings) {
          sendJson(res, 400, { error: "settings is required." });
          return;
        }
        const worker = getOrCreateWorker(workerKey, spec);
        await worker.client.applyModelSettings(settings);
        sendJson(res, 200, { ok: true, worker: toWorkerState(worker) });
        return;
      }

      if (method === "POST" && action === "turns") {
        const spec = body.spec as AcpWorkerSpec | undefined;
        const prompt = typeof body.prompt === "string" ? body.prompt : "";
        if (!prompt) {
          sendJson(res, 400, { error: "prompt is required." });
          return;
        }
        const worker = getOrCreateWorker(workerKey, spec);
        if (worker.activeTurnId) {
          const prev = turns.get(worker.activeTurnId);
          if (prev && prev.status === "running") {
            sendJson(res, 409, {
              error: `Worker '${workerKey}' already has running turn '${worker.activeTurnId}'.`,
              activeTurnId: worker.activeTurnId,
            });
            return;
          }
        }

        const turnId =
          typeof body.turnId === "string" && body.turnId.trim() ? body.turnId.trim() : randomUUID();
        const preferredSessionId =
          typeof body.preferredSessionId === "string" ? body.preferredSessionId : null;
        const timeoutMs =
          typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
            ? body.timeoutMs
            : 0;
        const images = Array.isArray(body.images)
          ? (body.images as AcpImageAttachment[])
          : undefined;
        const metadata =
          body.metadata && typeof body.metadata === "object"
            ? (body.metadata as AcpTurnMetadata)
            : null;

        const nowMs = Date.now();
        const turn: TurnRecord = {
          turnId,
          workerKey,
          status: "running",
          acked: false,
          startedAt: new Date(nowMs).toISOString(),
          startedAtMs: nowMs,
          finishedAt: null,
          finishedAtMs: null,
          sessionId: worker.client.currentSessionId ?? preferredSessionId,
          metadata,
          progress: [],
          result: null,
          error: null,
          abortController: new AbortController(),
          subscribers: new Set(),
        };
        turns.set(turnId, turn);
        worker.activeTurnId = turnId;

        // Fire-and-forget inside daemon so disconnecting http.js NEVER cancels this turn!
        void worker.client
          .prompt(prompt, {
            preferredSessionId,
            timeoutMs,
            signal: turn.abortController.signal,
            images,
            onProgress: (update) => {
              const index = turn.progress.length;
              turn.progress.push(update);
              if (worker.client.currentSessionId) {
                turn.sessionId = worker.client.currentSessionId;
              }
              for (const sub of Array.from(turn.subscribers)) {
                writeNdjson(sub, { type: "progress", index, update });
              }
            },
          })
          .then(
            (result) => finishTurn(worker, turn, { kind: "done", result }),
            (err) =>
              finishTurn(worker, turn, {
                kind: "error",
                error: redactToken(
                  err instanceof Error ? err.message : String(err),
                  tokenProvider(),
                ),
              }),
          );

        sendJson(res, 202, {
          turnId,
          turn: toTurnSummary(turn),
          worker: toWorkerState(worker),
        });
        return;
      }
    }

    // Turn-scoped routes: /turns/:turnId/(cancel|ack|metadata)
    const turnMatch = /^\/turns\/([^/]+)\/([a-z-]+)$/.exec(pathname);
    if (turnMatch) {
      const turnId = decodeURIComponent(turnMatch[1]);
      const action = turnMatch[2];
      const turn = turns.get(turnId);
      if (!turn) {
        sendJson(res, 404, { error: `Turn '${turnId}' not found.` });
        return;
      }

      if (method === "POST" && action === "cancel") {
        if (turn.status === "running") {
          turn.abortController.abort();
        }
        sendJson(res, 200, { ok: true, turn: toTurnSummary(turn) });
        return;
      }

      if (method === "POST" && action === "ack") {
        turn.acked = true;
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "PATCH" && action === "metadata") {
        const patch = body as Partial<AcpTurnMetadata>;
        turn.metadata = {
          ...(turn.metadata ?? {
            userId: "",
            channelId: "",
            triggerMessageId: "",
          }),
          ...patch,
        };
        sendJson(res, 200, { ok: true, metadata: turn.metadata });
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  };

  const httpServer = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      const safe = redactToken(err instanceof Error ? err.message : String(err), tokenProvider());
      log(`Unhandled request error (${req.method} ${req.url}): ${safe}`);
      sendJson(res, 500, { error: safe });
    });
  });

  await listenWhenFree(httpServer, port, host);
  expectMain("Main Teto never connected.");

  const addr = httpServer.address();
  const actualPort = addr && typeof addr !== "string" ? addr.port : port;
  const baseUrl = `http://${host}:${actualPort}`;
  log(`ACP daemon listening on ${baseUrl} (pid=${process.pid})`);

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(gcTimer);
    if (mainTimer) clearTimeout(mainTimer);
    for (const turn of turns.values()) {
      turn.abortController.abort();
      for (const sub of Array.from(turn.subscribers)) {
        try {
          sub.end();
        } catch {
          // Ignore
        }
      }
      turn.subscribers.clear();
    }
    for (const worker of workers.values()) {
      try {
        worker.client.stop();
      } catch {
        // Ignore
      }
    }
    workers.clear();
    turns.clear();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections();
    });
  };

  return {
    host,
    port: actualPort,
    url: baseUrl,
    healthUrl: `${baseUrl}/health`,
    httpServer,
    getHealth,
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
  installCrashLog("Copilot manager");
  void (async () => {
    const start = await receiveFromParent<{ token: string }>(false);
    if (!start?.token) {
      throw new Error("Main Teto starts this process. Run dist/launch.js instead.");
    }
    const running = await startAcpDaemonServer({
      token: start.token,
      onMainGone: (reason) => {
        void running.close().finally(() => (reason ? crash("Copilot manager", reason) : process.exit(0)));
      },
    });
    process.send!({ url: running.url }, () => process.disconnect?.());
  })().catch((err) => crash("Copilot manager", `Couldn't start: ${err instanceof Error ? err.message : String(err)}`));
}
