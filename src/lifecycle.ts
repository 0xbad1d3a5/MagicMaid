import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { ChatTokens } from "./access/chat-tokens.js";
import { loadConfig, redactToken } from "./config.js";
import { getProjectRoot, resolveDistEntrypoint } from "./paths.js";

/**
 * Main Teto (http.js) starts the Copilot manager (acp-daemon.js) and replaces itself for updates.
 * Keys pass between these processes over Node's private IPC channel, never through arguments,
 * environment variables or files.
 *
 * A crash is fatal by design: if either process disappears without saying so, the other one records it
 * and stops too. Nothing restarts by itself.
 */

const READY_TIMEOUT_MS = 45_000;
const MANAGER_START_TIMEOUT_MS = 30_000;
const FULL_RESTART_WAIT_MS = 2 * 60 * 60_000;
const MAX_LOG_BYTES = 10 * 1024 * 1024;
/** Set for processes that wait for their keys on the IPC channel. Not a secret. */
const START_MODE_VAR = "TETO_START_MODE";

export type RestartMode = "quick" | "full";

/** What a planned restart hands to the new process. Without a key it makes a new one. */
interface Handover {
  key?: string;
  managerUrl?: string;
  /** Fingerprint of the code the manager was started with. */
  managerCode?: string;
  /** Messages that were still queued. */
  queues?: unknown;
  /** A full restart that was still waiting for chats to finish. */
  fullRestart?: PendingFullRestart;
  restarted?: { mode: RestartMode } & RestartRequest;
}

/** Why someone asked for a restart, and where. */
export interface RestartRequest {
  reason?: string;
  channelId?: string;
}

interface PendingFullRestart extends RestartRequest {
  until: number;
}

export type RestartNews = RestartRequest &
  (
    | { kind: "back"; since: number }
    | { kind: "waiting"; until: number }
    | { kind: "cancelled"; cause: string }
    | { kind: "done"; mode: RestartMode }
  );

export interface TetoLifecycle {
  /** Resolves once the restart is certain to happen; the process exits shortly after. */
  restart(mode: RestartMode, request?: RestartRequest): Promise<{ message: string }>;
}

export interface MainServices {
  tokens: ChatTokens;
  manager: { url: string; token: string } | null;
  lifecycle: TetoLifecycle;
  /** What `takeQueues` returned in the process this one replaces. */
  queues?: unknown;
  /** A full restart is waiting, so queued and automatic work may not start. */
  holding?: boolean;
}

export interface MainServer {
  /** No reply is running. Queued work doesn't count, because it is handed over. */
  isIdle(): boolean;
  /** Stops queued and automatic work from starting, or lets it run again. Direct messages still run. */
  hold(on: boolean): void;
  /** Starts nothing new, and waits for anything that couldn't survive a restart yet. */
  pause(): Promise<void>;
  /** Messages still queued after `close`. */
  takeQueues(): unknown;
  /** Tells people about a restart. Never fails. */
  announce(news: RestartNews): Promise<void>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function dataPath(name: string): string {
  const dir = process.env.TETO_LOG_DIR || path.join(getProjectRoot(), ".data");
  mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

function recordCrash(role: string, detail: string): void {
  const line = `${new Date().toISOString()} [${role} pid=${process.pid}] ${redactToken(detail)}\n`;
  process.stderr.write(line);
  try {
    appendFileSync(dataPath("crash.log"), line, "utf8");
  } catch {
    // The same line is in the process's error log.
  }
}

/** Saves the reason for a crash. Node still exits afterwards. */
export function installCrashLog(role: string): void {
  process.on("uncaughtExceptionMonitor", (err, origin) => {
    recordCrash(role, `${origin}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  });
}

export function crash(role: string, reason: string): never {
  recordCrash(role, reason);
  process.exit(1);
}

function openLog(name: string): number {
  const file = dataPath(name);
  try {
    if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.old`);
  } catch {
    // Missing, or still open in the process being replaced.
  }
  return openSync(file, "a");
}

/** Picks up settings changed in Windows since this process started. */
async function currentEnvironment(): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env };
  if (process.platform !== "win32") return env;
  const script =
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $u = @{}; " +
    "[Environment]::GetEnvironmentVariables('User').GetEnumerator() | Where-Object { $_.Key -match '^(COPILOT_BRIDGE_|DISCORD_|COPILOT_GITHUB_TOKEN$|GH_TOKEN$)' } | ForEach-Object { $u[$_.Key] = $_.Value }; " +
    "$u['Path'] = (@([Environment]::GetEnvironmentVariable('Path','Machine'), [Environment]::GetEnvironmentVariable('Path','User')) | Where-Object { $_ }) -join ';'; $u | ConvertTo-Json -Compress";
  try {
    const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      timeout: 20_000,
    });
    for (const [name, value] of Object.entries(JSON.parse(stdout) as Record<string, string>)) {
      const existing = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
      if (value) env[existing ?? name] = value;
    }
  } catch (err) {
    process.stderr.write(`Couldn't refresh Windows settings: ${errorText(err)}\n`);
  }
  return env;
}

/** Starts one of Teto's processes so that it outlives this one, with its output appended to a log. */
function spawnDetached(script: string, log: string, env: NodeJS.ProcessEnv, withIpc: boolean): ChildProcess {
  const fd = openLog(log);
  try {
    return spawn(process.execPath, [script], {
      cwd: getProjectRoot(),
      detached: true,
      windowsHide: true,
      env: withIpc ? { ...env, [START_MODE_VAR]: "ipc" } : env,
      stdio: ["ignore", fd, fd, ...(withIpc ? (["ipc"] as const) : [])],
    });
  } finally {
    closeSync(fd);
  }
}

/** First message from a child that was just started, or why there wasn't one. */
function firstMessage<T>(child: ChildProcess, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("It took too long to start.")), timeoutMs);
    const finish = (err: Error | null, value?: T) => {
      clearTimeout(timer);
      child.removeAllListeners("message");
      child.removeAllListeners("exit");
      child.removeAllListeners("error");
      child.on("error", () => {});
      if (err) reject(err);
      else resolve(value as T);
    };
    child.once("message", (message) => finish(null, message as T));
    child.once("exit", (code) => finish(new Error(`It exited with code ${code}.`)));
    child.once("error", (err) => finish(err));
  });
}

/** For the child side: waits for what the parent has to hand over. */
export async function receiveFromParent<T>(ready: boolean): Promise<T | null> {
  const viaIpc = process.env[START_MODE_VAR] === "ipc" && Boolean(process.send);
  delete process.env[START_MODE_VAR];
  if (!viaIpc) return null;
  return new Promise<T>((resolve) => {
    const orphaned = () => process.exit(1);
    process.once("disconnect", orphaned);
    process.once("message", (message) => {
      process.off("disconnect", orphaned);
      resolve(message as T);
    });
    if (ready) process.send!({ ready: true });
  });
}

function logSince(name: string, offset: number): string {
  try {
    return redactToken(readFileSync(dataPath(name)).subarray(offset).toString("utf8")).trim().slice(-600);
  } catch {
    return "";
  }
}

function logSize(name: string): number {
  try {
    return statSync(dataPath(name)).size;
  } catch {
    return 0;
  }
}

/** Fingerprint of a script and every project file it loads. */
export function codeFingerprint(script: string): string {
  const contents = new Map<string, string>();
  const visit = (file: string): void => {
    if (contents.has(file)) return;
    const code = readFileSync(file, "utf8");
    contents.set(file, code);
    for (const [, target] of code.matchAll(/^(?:import|export)\b[^;]*?"(\.{1,2}\/[^"]+)"/gm)) visit(path.resolve(path.dirname(file), target));
  };
  visit(path.resolve(script));
  const hash = createHash("sha256");
  for (const file of [...contents.keys()].sort()) hash.update(`${path.basename(file)}\0${contents.get(file)}\0`);
  return hash.digest("hex");
}

async function startManager(token: string): Promise<string> {
  const child = spawnDetached(resolveDistEntrypoint("acp-daemon.js"), "acp-daemon-stderr.log", process.env, true);
  child.send({ token });
  try {
    const { url } = await firstMessage<{ url: string }>(child, MANAGER_START_TIMEOUT_MS);
    child.disconnect();
    child.unref();
    return url;
  } catch (err) {
    child.kill();
    throw new Error(`The Copilot manager didn't start. ${errorText(err)} See .data/acp-daemon-stderr.log.`);
  }
}

/** The connection that lets main Teto and the manager notice when the other one is gone. */
export class ManagerLink {
  private request: http.ClientRequest | null = null;
  private expected = false;

  private constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  static async open(url: string, token: string, onLost: () => void): Promise<ManagerLink> {
    const link = new ManagerLink(url, token);
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`${url}/main/attach`, { agent: false, headers: { authorization: `Bearer ${token}` } }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`The Copilot manager refused the connection (${res.statusCode}).`));
          return;
        }
        res.on("error", () => {});
        res.on("close", () => {
          if (!link.expected) onLost();
        });
        res.resume();
        resolve();
      });
      req.on("error", reject);
      link.request = req;
    });
    return link;
  }

  /** Tells the manager that this process is about to go away on purpose. */
  async leave(next: "replace" | "shutdown"): Promise<void> {
    this.expected = true;
    const res = await fetch(`${this.url}/main/leave`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: JSON.stringify({ next }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`The Copilot manager answered ${res.status}.`);
  }

  close(): void {
    this.expected = true;
    this.request?.destroy();
  }
}

/** Listens, waiting up to 20 seconds for a process that is being replaced to let go of the port. */
export async function listenWhenFree(server: http.Server, port: number, host: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt >= 40) throw err;
      await sleep(500);
    }
  }
}

function isPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = http.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

/** Runs main Teto until it is told to stop, replaced by an update, or crashes. */
export async function runMain(start: (services: MainServices) => Promise<MainServer>): Promise<void> {
  installCrashLog("main Teto");
  // Loading the settings before saying "ready" keeps a broken update from replacing a working Teto.
  const config = loadConfig();
  const usesManager = config.copilotBridge.enabled && config.copilotBridge.mode === "acp";
  if (usesManager) await import("./acp-daemon.js");
  const handover = await receiveFromParent<Handover>(true);
  if (handover) process.disconnect();
  else if (!(await isPortFree(config.httpHost, config.httpPort))) {
    throw new Error(`Teto is already running on port ${config.httpPort}.`);
  }

  const log = (message: string) => process.stderr.write(`[teto] ${redactToken(message)}\n`);
  const key = handover?.key ? Buffer.from(handover.key, "base64") : randomBytes(32);
  const tokens = new ChatTokens(key);

  let link: ManagerLink | null = null;
  let manager: MainServices["manager"] = null;
  const managerScript = resolveDistEntrypoint("acp-daemon.js");
  const managerCode = handover?.managerUrl ? handover.managerCode : usesManager ? codeFingerprint(managerScript) : undefined;
  if (usesManager) {
    const token = tokens.issueService("manager");
    const url = handover?.managerUrl ?? (await startManager(token));
    manager = { url, token };
    link = await ManagerLink.open(url, token, () => crash("main Teto", "The Copilot manager stopped unexpectedly, so Teto stopped too."));
  }

  let server!: MainServer;
  let committing = false;
  let fullRestart: PendingFullRestart | null = null;

  const prepareReplacement = async (): Promise<ChildProcess> => {
    const env = await currentEnvironment();
    const offset = logSize("http-stderr.log");
    const child = spawnDetached(process.argv[1], "http-stderr.log", env, true);
    try {
      await firstMessage(child, READY_TIMEOUT_MS);
      return child;
    } catch (err) {
      child.kill();
      const output = logSince("http-stderr.log", offset);
      throw new Error(`The new version didn't start, so nothing changed. ${errorText(err)}${output ? `\n${output}` : ""}`);
    }
  };

  /** From here on there is no way back: anything that goes wrong is a crash. */
  const switchTo = async (child: ChildProcess, mode: RestartMode, request: RestartRequest): Promise<void> => {
    committing = true;
    try {
      log(`Restarting (${mode})...`);
      await server.pause();
      if (mode === "quick") await link?.leave("replace");
      await Promise.race([server.close(), sleep(20_000)]);
      if (mode === "full") await link?.leave("shutdown");
      link?.close();
      const next: Handover = {
        queues: server.takeQueues(),
        ...(mode === "quick" ? { key: key.toString("base64"), managerUrl: manager?.url, managerCode } : {}),
        ...(mode === "quick" && fullRestart ? { fullRestart } : {}),
        restarted: { mode, ...request },
      };
      await new Promise<void>((resolve, reject) => {
        // The new process hangs up once it has the message.
        child.once("disconnect", resolve);
        setTimeout(() => reject(new Error("The new process didn't take over.")), 10_000);
        child.send(next, (err) => err && reject(err));
      });
      child.unref();
      process.exit(0);
    } catch (err) {
      child.kill();
      crash("main Teto", `A ${mode} restart failed halfway: ${errorText(err)}`);
    }
  };

  const isQuiet = async () => !committing && server.isIdle() && (await sleep(1_500), !committing && server.isIdle());

  const restartWhenIdle = async (pending: PendingFullRestart): Promise<void> => {
    const { until, ...request } = pending;
    const cancel = (cause: string) => {
      fullRestart = null;
      server.hold(false);
      void server.announce({ kind: "cancelled", cause, ...request });
    };
    while (!(await isQuiet())) {
      if (Date.now() > until) {
        log("Gave up on the full restart: chats stayed busy.");
        return cancel("Chats stayed busy for 2 hours");
      }
      await sleep(1_000);
    }
    try {
      const child = await prepareReplacement();
      if (!committing && server.isIdle()) await switchTo(child, "full", request);
      else {
        child.kill();
        return restartWhenIdle(pending);
      }
    } catch (err) {
      log(`Full restart cancelled: ${errorText(err)}`);
      cancel("The new version didn't start");
    }
  };

  const lifecycle: TetoLifecycle = {
    async restart(mode, request = {}) {
      if (committing) throw new Error("Teto is already restarting.");
      if (mode === "full") {
        if (fullRestart) return { message: "A full restart is already waiting for every chat to finish." };
        // Fail now rather than in two hours if the build is broken.
        (await prepareReplacement()).kill();
        fullRestart = { until: Date.now() + FULL_RESTART_WAIT_MS, ...request };
        server.hold(true);
        if (!server.isIdle()) void server.announce({ kind: "waiting", ...fullRestart });
        void restartWhenIdle(fullRestart);
        return { message: "Full restart queued. It happens when no chat is busy, and gives up after 2 hours." };
      }
      committing = true;
      let child: ChildProcess;
      try {
        child = await prepareReplacement();
      } catch (err) {
        committing = false;
        throw err;
      }
      // Leaves time for this answer to be delivered first.
      setTimeout(() => void switchTo(child, "quick", request), 2_000);
      const outdated = usesManager && managerCode !== codeFingerprint(managerScript);
      return {
        message:
          "Restarting now. Replies in progress continue, and queued messages are kept." +
          (outdated ? "\n⚠️ The ACP daemon still runs older code. Use `!restart full` to update it." : ""),
      };
    },
  };

  server = await start({ tokens, manager, lifecycle, queues: handover?.queues, holding: Boolean(handover?.fullRestart) });
  if (handover?.restarted) void server.announce({ kind: "done", ...handover.restarted });
  if (handover?.fullRestart) {
    fullRestart = handover.fullRestart;
    void restartWhenIdle(fullRestart);
  }

  const stop = (signal: string) => {
    if (committing) return;
    committing = true;
    log(`Received ${signal}; stopping.`);
    void (async () => {
      await Promise.race([server.close(), sleep(30_000)]);
      await link?.leave("shutdown").catch(() => {});
      process.exit(0);
    })();
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
}

/** Starts main Teto in the background and waits until it answers. */
export async function launchMain(): Promise<void> {
  const config = loadConfig();
  if (!(await isPortFree(config.httpHost, config.httpPort))) {
    throw new Error(`Teto is already running on port ${config.httpPort}.`);
  }
  const offset = logSize("http-stderr.log");
  const child = spawnDetached(resolveDistEntrypoint("http.js"), "http-stderr.log", process.env, false);
  let exitCode: number | null | undefined;
  child.once("exit", (code) => (exitCode = code));
  child.once("error", () => (exitCode = null));
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    if (exitCode !== undefined) {
      throw new Error(`Teto didn't start (exit code ${exitCode}).\n${logSince("http-stderr.log", offset)}`);
    }
    const up = await fetch(`http://${config.httpHost}:${config.httpPort}/health`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.ok, () => false);
    if (up) {
      child.unref();
      return;
    }
  }
  throw new Error("Teto started but isn't answering. See .data/http-stderr.log.");
}
