import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  parseContextTier,
  parseReasoningEffort,
  redactToken,
  VALID_CONTEXT_TIERS,
  VALID_REASONING_EFFORTS,
  type ContextTier,
  type CopilotBridgeConfig,
  type CopilotBridgeMode,
  type ReasoningEffort,
} from "./config.js";
import { CopilotAcpClient, type AcpProgressUpdate } from "./copilot-acp.js";
import { MAX_MESSAGE_LENGTH, type DiscordClient } from "./discord.js";
import type { DiscordEventRecord } from "./events.js";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const DEFAULT_TYPING_INTERVAL_MS = 8_000;

export interface CopilotBridgeStatus {
  enabled: boolean;
  mode: CopilotBridgeMode;
  acp_connected: boolean;
  acp_pid: number | null;
  session_id: string | null;
  model: string | null;
  reasoning_effort: ReasoningEffort | null;
  context_tier: ContextTier | null;
  allow_all: boolean;
  busy: boolean;
  queue_length: number;
  processed_count: number;
  last_run_at: string | null;
  last_error: string | null;
  mentions_only: boolean;
  allowed_user_count: number;
}

interface PersistedBridgeSettings {
  model?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  context_tier?: ContextTier | null;
}

export interface CopilotCliRunRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface CopilotCliRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export type CopilotCliRunner = (req: CopilotCliRunRequest) => Promise<CopilotCliRunResult>;

export interface CopilotBridgeDiscordClient {
  sendMessage: DiscordClient["sendMessage"];
  editMessage: DiscordClient["editMessage"];
  addReaction: DiscordClient["addReaction"];
  triggerTyping: DiscordClient["triggerTyping"];
}

export interface CopilotBridgeOptions {
  config: CopilotBridgeConfig;
  client: CopilotBridgeDiscordClient;
  tokenProvider?: () => string | undefined;
  cliRunner?: CopilotCliRunner;
  acpClient?: CopilotAcpClient;
  typingIntervalMs?: number;
  baseEnv?: NodeJS.ProcessEnv;
  onLog?: (message: string) => void;
}

type QueueItem =
  | {
      kind: "prompt";
      event: DiscordEventRecord;
      cleanedText: string;
    }
  | {
      kind: "reset";
      event: DiscordEventRecord;
    }
  | {
      kind: "apply_settings";
    };

export function resolveCopilotCliInvocation(
  cliPath?: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; prefixArgs: string[] } {
  const explicit = cliPath?.trim();
  if (explicit) {
    if (/\.(c|m)?js$/i.test(explicit)) {
      return { command: process.execPath, prefixArgs: [explicit] };
    }
    return { command: explicit, prefixArgs: [] };
  }

  if (platform === "win32" && env.APPDATA) {
    const npmLoader = path.join(
      env.APPDATA,
      "npm",
      "node_modules",
      "@github",
      "copilot",
      "npm-loader.js",
    );
    if (existsSync(npmLoader)) {
      return { command: process.execPath, prefixArgs: [npmLoader] };
    }
  }

  return { command: "copilot", prefixArgs: [] };
}

export function buildCopilotCliArgs(options: {
  sessionId: string;
  prompt: string;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  contextTier?: ContextTier | null;
  allowAll?: boolean;
  allowAllTools: boolean;
}): string[] {
  const args = [
    "--session-id",
    options.sessionId,
    "-s",
    "--no-color",
    "--no-ask-user",
    "--autopilot",
    "--secret-env-vars=DISCORD_BOT_TOKEN",
  ];

  if (options.allowAll) {
    args.push("--allow-all");
  } else if (options.allowAllTools) {
    args.push("--allow-all-tools");
  } else {
    args.push("--allow-tool", "discord");
  }

  if (options.model) {
    args.push("--model", options.model);
  }

  if (options.reasoningEffort) {
    args.push("--reasoning-effort", options.reasoningEffort);
  }

  if (options.contextTier) {
    args.push("--context", options.contextTier);
  }

  args.push("-p", options.prompt);
  return args;
}

export function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (key.toUpperCase() === "DISCORD_BOT_TOKEN") {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

export function stripBotMention(
  content: string,
  botUserId?: string | null,
  botRoleIds?: readonly string[],
): string {
  let result = content;

  if (botUserId) {
    const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mentionRe = new RegExp(`<@!?${escaped}>`, "g");
    result = result.replace(mentionRe, "");
  }

  if (botRoleIds && botRoleIds.length > 0) {
    for (const roleId of botRoleIds) {
      if (!roleId) continue;
      const escaped = roleId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const roleMentionRe = new RegExp(`<@&${escaped}>`, "g");
      result = result.replace(roleMentionRe, "");
    }
  }

  return result.replace(/[ \t]{2,}/g, " ").trim();
}

export function formatBridgePrompt(event: DiscordEventRecord, cleanedText: string): string {
  const authorLabel = event.author.global_name
    ? `${event.author.global_name} (@${event.author.username})`
    : `@${event.author.username}`;

  const lines = [
    `[Discord message in channel ${event.channel_id} from ${authorLabel} (${event.author.id}), message_id=${event.id}]`,
  ];

  if (cleanedText) {
    lines.push(cleanedText);
  }

  if (event.attachments.length > 0) {
    const attSummary = event.attachments
      .map((a) => `- ${a.filename} (${a.url})`)
      .join("\n");
    lines.push(`Attachments:\n${attSummary}`);
  }

  lines.push(
    "",
    "(Note: Your final text output will automatically be posted back as a Discord reply to this message; do not duplicate the same reply using send_message.)",
  );

  return lines.join("\n");
}

function findOpenCodeFence(text: string): string | null {
  let openLang: string | null = null;
  const lines = text.split("\n");
  for (const line of lines) {
    const match = /^```([A-Za-z0-9_+-]*)/.exec(line.trim());
    if (match) {
      if (openLang === null) {
        openLang = match[1] ?? "";
      } else {
        openLang = null;
      }
    }
  }
  return openLang;
}

export function splitDiscordMessage(
  text: string,
  maxLength: number = MAX_MESSAGE_LENGTH,
): string[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.length <= maxLength) {
    return [trimmed];
  }

  const chunks: string[] = [];
  let remaining = trimmed;
  const fenceCloseSuffix = "\n```";

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }

    // Reserve room in case we need to close an open code fence
    const searchLimit = Math.max(1, maxLength - fenceCloseSuffix.length);
    const slice = remaining.slice(0, searchLimit);

    let splitAt = slice.lastIndexOf("\n\n");
    if (splitAt < Math.floor(searchLimit * 0.35)) {
      splitAt = slice.lastIndexOf("\n");
    }
    if (splitAt < Math.floor(searchLimit * 0.35)) {
      splitAt = slice.lastIndexOf(" ");
    }
    if (splitAt <= 0) {
      splitAt = searchLimit;
    }

    let chunk = remaining.slice(0, splitAt).trimEnd();
    if (!chunk) {
      chunk = remaining.slice(0, searchLimit);
      splitAt = searchLimit;
    }

    let rest = remaining.slice(splitAt).trimStart();
    const openFenceLang = findOpenCodeFence(chunk);
    if (openFenceLang !== null && rest.length > 0) {
      chunk = `${chunk}${fenceCloseSuffix}`;
      rest = `\`\`\`${openFenceLang}\n${rest}`;
    }

    chunks.push(chunk);
    remaining = rest;
  }

  return chunks;
}

export interface ProgressState {
  latestMessageText: string;
  activeTool: string | null;
  lastCompletedTool: string | null;
  sawThought: boolean;
}

export function extractConciseSentences(rawText: string, maxChars = 220): string {
  // Strip fenced code blocks and collapse markdown/whitespace into clean prose
  const withoutCodeBlocks = rawText.replace(/```[\s\S]*?```/g, " ");
  const cleaned = withoutCodeBlocks
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~#>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) {
    return "";
  }

  // Keep at most the first 2 sentences
  const sentenceMatch = cleaned.match(/^[^.!?]+[.!?](?:\s+[^.!?]+[.!?])?/);
  const candidate = sentenceMatch ? sentenceMatch[0].trim() : cleaned;

  if (candidate.length <= maxChars) {
    return candidate;
  }
  const truncated = candidate.slice(0, maxChars - 1);
  const lastSpace = truncated.lastIndexOf(" ");
  const cut = lastSpace > Math.floor(maxChars * 0.5) ? truncated.slice(0, lastSpace) : truncated;
  return `${cut.trimEnd()}…`;
}

export function formatProgressMessage(
  state: ProgressState,
  elapsedSeconds: number,
  token?: string,
): string {
  const safeElapsed = Math.max(1, Math.round(elapsedSeconds));
  const msgSummary = extractConciseSentences(state.latestMessageText, 190);
  const toolLabel = state.activeTool ? redactToken(state.activeTool, token).slice(0, 80) : null;
  const completedLabel = state.lastCompletedTool
    ? redactToken(state.lastCompletedTool, token).slice(0, 80)
    : null;

  let body: string;
  if (msgSummary && toolLabel) {
    body = `${msgSummary} — Running ${toolLabel}`;
  } else if (msgSummary) {
    body = msgSummary;
  } else if (toolLabel) {
    body = `Running ${toolLabel}…`;
  } else if (completedLabel) {
    body = `Finished ${completedLabel}; working…`;
  } else if (state.sawThought) {
    body = "Thinking…";
  } else {
    body = "Working…";
  }

  const sanitized = redactToken(body, token);
  const clamped = sanitized.length > 260 ? `${sanitized.slice(0, 259).trimEnd()}…` : sanitized;
  return `⏳ ${clamped} (${safeElapsed}s)`;
}

class TurnProgressTracker {
  private readonly client: CopilotBridgeDiscordClient;
  private readonly channelId: string;
  private readonly triggerMessageId: string;
  private readonly intervalMs: number;
  private readonly tokenProvider?: () => string | undefined;
  private readonly onLog: (message: string) => void;

  private readonly startedAtMs = Date.now();
  private readonly state: ProgressState = {
    latestMessageText: "",
    activeTool: null,
    lastCompletedTool: null,
    sawThought: false,
  };

  private timer: ReturnType<typeof setInterval> | null = null;
  private progressMessageId: string | null = null;
  private inFlight: Promise<void> | null = null;
  private stopped = false;

  constructor(options: {
    client: CopilotBridgeDiscordClient;
    channelId: string;
    triggerMessageId: string;
    intervalMs: number;
    tokenProvider?: () => string | undefined;
    onLog: (message: string) => void;
  }) {
    this.client = options.client;
    this.channelId = options.channelId;
    this.triggerMessageId = options.triggerMessageId;
    this.intervalMs = options.intervalMs;
    this.tokenProvider = options.tokenProvider;
    this.onLog = options.onLog;
  }

  start(): void {
    if (this.intervalMs <= 0 || this.stopped) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
  }

  record(update: AcpProgressUpdate): void {
    if (this.stopped) {
      return;
    }
    if (update.kind === "message" && update.text) {
      this.state.latestMessageText = update.text;
      return;
    }
    if (update.kind === "tool") {
      const done =
        update.toolStatus === "completed" ||
        update.toolStatus === "failed" ||
        update.toolStatus === "cancelled" ||
        update.toolStatus === "done";
      if (done) {
        if (update.toolName) {
          this.state.lastCompletedTool = update.toolName;
        } else if (this.state.activeTool) {
          this.state.lastCompletedTool = this.state.activeTool;
        }
        this.state.activeTool = null;
      } else if (update.toolName) {
        this.state.activeTool = update.toolName;
      }
      return;
    }
    if (update.kind === "thought") {
      this.state.sawThought = true;
    }
  }

  async finish(): Promise<string | null> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
    return this.progressMessageId;
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.inFlight !== null) {
      return;
    }

    const elapsedSeconds = Math.max(1, Math.round((Date.now() - this.startedAtMs) / 1000));
    const text = formatProgressMessage(this.state, elapsedSeconds, this.tokenProvider?.());

    const op = (async () => {
      try {
        if (!this.progressMessageId) {
          const sent = await this.client.sendMessage(this.channelId, text, {
            replyToMessageId: this.triggerMessageId,
          });
          this.progressMessageId = sent.id;
        } else {
          await this.client.editMessage(this.channelId, this.progressMessageId, text);
        }
      } catch (err) {
        this.onLog(
          `Progress update failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();

    this.inFlight = op;
    try {
      await op;
    } finally {
      if (this.inFlight === op) {
        this.inFlight = null;
      }
    }
  }
}

export function spawnCopilotCli(req: CopilotCliRunRequest): Promise<CopilotCliRunResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(req.command, req.args, {
        cwd: req.cwd,
        env: req.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      reject(err);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }, 3_000);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, req.timeoutMs);

    const onAbort = () => {
      killChild();
    };
    if (req.signal) {
      if (req.signal.aborted) {
        onAbort();
      } else {
        req.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      req.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < MAX_OUTPUT_BYTES) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes < MAX_OUTPUT_BYTES) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code,
        timedOut,
      });
    });
  });
}

export class CopilotBridge {
  private readonly config: CopilotBridgeConfig;
  private readonly client: CopilotBridgeDiscordClient;
  private readonly tokenProvider?: () => string | undefined;
  private readonly cliRunner: CopilotCliRunner;
  private readonly acpClient: CopilotAcpClient | null;
  private readonly typingIntervalMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly onLog?: (message: string) => void;

  private readonly allowedUserIds: Set<string>;
  private readonly channelIds: Set<string>;
  private readonly queue: QueueItem[] = [];

  private sessionId: string | null = null;
  private activeModel: string | null = null;
  private activeReasoningEffort: ReasoningEffort | null = null;
  private activeContextTier: ContextTier | null = null;
  private busy = false;
  private draining = false;
  private disposed = false;
  private processedCount = 0;
  private lastRunAt: string | null = null;
  private lastError: string | null = null;
  private activeAbortController: AbortController | null = null;
  private idleResolvers: Array<() => void> = [];

  constructor(options: CopilotBridgeOptions) {
    this.config = options.config;
    this.client = options.client;
    this.tokenProvider = options.tokenProvider;
    this.cliRunner = options.cliRunner ?? spawnCopilotCli;
    this.typingIntervalMs = options.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS;
    this.baseEnv = options.baseEnv ?? process.env;
    this.onLog = options.onLog;

    this.allowedUserIds = new Set(options.config.allowedUserIds);
    this.channelIds = new Set(options.config.channelIds);

    this.activeModel = this.config.model ?? null;
    this.activeReasoningEffort = this.config.reasoningEffort ?? null;
    this.activeContextTier = this.config.contextTier ?? null;

    if (this.config.enabled) {
      this.loadPersistedSettings();
      if (this.config.mode === "acp") {
        this.sessionId = this.loadExistingSessionId();
        if (options.acpClient) {
          this.acpClient = options.acpClient;
        } else {
          const invocation = resolveCopilotCliInvocation(
            this.config.cliPath,
            process.platform,
            this.baseEnv,
          );
          this.acpClient = new CopilotAcpClient({
            command: invocation.command,
            prefixArgs: invocation.prefixArgs,
            cwd: this.config.cwd,
            env: buildSanitizedChildEnv(this.baseEnv),
            allowAll: this.config.allowAll,
            allowAllTools: this.config.allowAllTools,
            initialModel: this.activeModel,
            initialReasoningEffort: this.activeReasoningEffort,
            initialContextTier: this.activeContextTier,
            tokenProvider: this.tokenProvider,
            onSessionIdChanged: (newSessionId) => {
              this.sessionId = newSessionId;
              this.persistSessionId(newSessionId);
            },
            onLog: (msg) => this.log(msg),
          });
        }
      } else {
        this.acpClient = null;
        this.sessionId = this.loadOrCreateSessionId();
      }

      if (this.allowedUserIds.size === 0) {
        this.lastError =
          "COPILOT_BRIDGE_ENABLED=true but COPILOT_BRIDGE_ALLOWED_USER_IDS is empty; ignoring all messages (fail closed).";
        this.log(this.lastError);
      } else {
        this.log(
          `Copilot CLI bridge enabled (mode=${this.config.mode}, session_id=${this.sessionId ?? "pending"}, allowed_users=${this.allowedUserIds.size}, mentions_only=${this.config.mentionsOnly})`,
        );
      }
    } else {
      this.acpClient = null;
    }
  }

  getStatus(): CopilotBridgeStatus {
    return {
      enabled: this.config.enabled,
      mode: this.config.mode,
      acp_connected: this.acpClient ? this.acpClient.connected : false,
      acp_pid: this.acpClient ? this.acpClient.pid : null,
      session_id: this.sessionId,
      model: this.activeModel,
      reasoning_effort: this.activeReasoningEffort,
      context_tier: this.activeContextTier,
      allow_all: this.config.allowAll,
      busy: this.busy,
      queue_length: this.queue.length,
      processed_count: this.processedCount,
      last_run_at: this.lastRunAt,
      last_error: this.lastError,
      mentions_only: this.config.mentionsOnly,
      allowed_user_count: this.allowedUserIds.size,
    };
  }

  async warmUp(): Promise<void> {
    if (
      !this.config.enabled ||
      this.disposed ||
      this.allowedUserIds.size === 0 ||
      this.config.mode !== "acp" ||
      !this.acpClient
    ) {
      return;
    }
    try {
      const sid = await this.acpClient.ensureReady(this.sessionId);
      if (sid && sid !== this.sessionId) {
        this.sessionId = sid;
        this.persistSessionId(sid);
      }
      this.lastError = null;
    } catch (err) {
      const safe = redactToken(
        err instanceof Error ? err.message : String(err),
        this.tokenProvider?.(),
      );
      this.lastError = `Failed to pre-warm Copilot ACP: ${safe}`;
      this.log(this.lastError);
    }
  }

  waitForIdle(): Promise<void> {
    if (!this.draining && !this.busy && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  handleEvent(
    event: DiscordEventRecord,
    botUserId?: string | null,
    botRoleIds?: readonly string[],
  ): void {
    if (!this.config.enabled || this.disposed) {
      return;
    }

    // Fail closed if no allowlisted users are configured
    if (this.allowedUserIds.size === 0) {
      return;
    }

    // Never trigger on bot messages
    if (event.author.bot) {
      return;
    }

    if (!this.allowedUserIds.has(event.author.id)) {
      return;
    }

    if (this.channelIds.size > 0 && !this.channelIds.has(event.channel_id)) {
      return;
    }

    if (this.config.mentionsOnly && !event.mentions_bot) {
      return;
    }

    const cleanedText = stripBotMention(event.content, botUserId, botRoleIds);
    const lowerCmd = cleanedText.toLowerCase();

    if (lowerCmd === "!status") {
      void this.replyStatus(event);
      return;
    }

    if (lowerCmd === "!model" || lowerCmd.startsWith("!model ")) {
      this.handleModelCommand(event, cleanedText);
      return;
    }

    if (lowerCmd === "!reset") {
      this.enqueue({ kind: "reset", event });
      return;
    }

    if (!cleanedText && event.attachments.length === 0) {
      void this.safeSendReply(
        event.channel_id,
        "Mention me with a message, or use `!status`, `!model`, or `!reset`.",
        event.id,
      );
      return;
    }

    if (this.queue.length >= this.config.maxQueueSize) {
      void this.safeSendReply(
        event.channel_id,
        `Bridge queue is full (${this.config.maxQueueSize} pending). Please wait for current tasks to finish.`,
        event.id,
      );
      return;
    }

    this.enqueue({ kind: "prompt", event, cleanedText });
  }

  stop(): void {
    this.disposed = true;
    this.queue.length = 0;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.acpClient?.stop();
    this.resolveIdleWaiters();
  }

  private log(message: string): void {
    this.onLog?.(redactToken(message, this.tokenProvider?.()));
  }

  private loadExistingSessionId(): string | null {
    if (this.config.sessionId) {
      return this.config.sessionId;
    }

    try {
      if (existsSync(this.config.sessionIdFilePath)) {
        const existing = readFileSync(this.config.sessionIdFilePath, "utf8").trim();
        if (existing) {
          return existing;
        }
      }
    } catch (err) {
      this.log(
        `Failed to read session ID file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return null;
  }

  private loadOrCreateSessionId(): string {
    const existing = this.loadExistingSessionId();
    if (existing) {
      return existing;
    }

    const generated = randomUUID();
    this.persistSessionId(generated);
    return generated;
  }

  private persistSessionId(sessionId: string): void {
    try {
      const dir = path.dirname(this.config.sessionIdFilePath);
      mkdirSync(dir, { recursive: true });
      writeFileSync(this.config.sessionIdFilePath, `${sessionId}\n`, "utf8");
    } catch (err) {
      this.log(
        `Failed to persist session ID: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private loadPersistedSettings(): void {
    try {
      if (!existsSync(this.config.settingsFilePath)) {
        return;
      }
      const raw = readFileSync(this.config.settingsFilePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedBridgeSettings | null;
      if (!parsed || typeof parsed !== "object") {
        return;
      }
      if (typeof parsed.model === "string" && parsed.model.trim()) {
        this.activeModel = parsed.model.trim();
      } else if (parsed.model === null) {
        this.activeModel = null;
      }
      if (typeof parsed.reasoning_effort === "string") {
        const valid = parseReasoningEffort(parsed.reasoning_effort);
        if (valid) {
          this.activeReasoningEffort = valid;
        }
      } else if (parsed.reasoning_effort === null) {
        this.activeReasoningEffort = null;
      }
      if (typeof parsed.context_tier === "string") {
        const valid = parseContextTier(parsed.context_tier);
        if (valid) {
          this.activeContextTier = valid;
        }
      } else if (parsed.context_tier === null) {
        this.activeContextTier = null;
      }
    } catch (err) {
      this.log(
        `Failed to load persisted bridge settings: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private persistSettings(): void {
    try {
      const dir = path.dirname(this.config.settingsFilePath);
      mkdirSync(dir, { recursive: true });
      const payload: PersistedBridgeSettings = {
        model: this.activeModel,
        reasoning_effort: this.activeReasoningEffort,
        context_tier: this.activeContextTier,
      };
      writeFileSync(this.config.settingsFilePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    } catch (err) {
      this.log(
        `Failed to persist bridge settings: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private clearPersistedSettings(): void {
    try {
      if (existsSync(this.config.settingsFilePath)) {
        unlinkSync(this.config.settingsFilePath);
      }
    } catch (err) {
      this.log(
        `Failed to remove persisted bridge settings: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private handleModelCommand(event: DiscordEventRecord, cleanedText: string): void {
    const tokens = cleanedText.trim().split(/\s+/);
    const args = tokens.slice(1);

    if (args.length === 0) {
      const lines = [
        "**Copilot Bridge Model Settings**",
        `- Model: \`${this.activeModel ?? "CLI default"}\``,
        `- Reasoning effort: \`${this.activeReasoningEffort ?? "CLI default"}\``,
        `- Context tier: \`${this.activeContextTier ?? "CLI default"}\``,
        `Usage: \`!model <model> [reasoning_effort] [context_tier]\` or \`!model reset\``,
      ];
      void this.safeSendReply(event.channel_id, lines.join("\n"), event.id);
      return;
    }

    if (args.length === 1 && args[0].toLowerCase() === "reset") {
      this.clearPersistedSettings();
      this.activeModel = this.config.model ?? null;
      this.activeReasoningEffort = this.config.reasoningEffort ?? null;
      this.activeContextTier = this.config.contextTier ?? null;
      if (this.acpClient) {
        this.enqueue({ kind: "apply_settings" });
      }
      this.log("Reset Copilot bridge model settings to environment defaults");
      const lines = [
        "Reset Copilot model settings to environment defaults:",
        `- Model: \`${this.activeModel ?? "CLI default"}\``,
        `- Reasoning effort: \`${this.activeReasoningEffort ?? "CLI default"}\``,
        `- Context tier: \`${this.activeContextTier ?? "CLI default"}\``,
      ];
      void this.safeSendReply(event.channel_id, lines.join("\n"), event.id);
      return;
    }

    if (args.length > 3) {
      void this.safeSendReply(
        event.channel_id,
        `Invalid \`!model\` usage. Expected: \`!model <model> [reasoning_effort] [context_tier]\` or \`!model reset\`.`,
        event.id,
      );
      return;
    }

    const nextModel = args[0].trim();
    let nextEffort: ReasoningEffort | null = this.activeReasoningEffort;
    let nextContext: ContextTier | null = this.activeContextTier;

    if (args.length === 2) {
      const parsedEffort = parseReasoningEffort(args[1]);
      const parsedContext = parseContextTier(args[1]);
      if (parsedEffort) {
        nextEffort = parsedEffort;
      } else if (parsedContext) {
        nextContext = parsedContext;
      } else {
        void this.safeSendReply(
          event.channel_id,
          `Invalid option \`${args[1]}\`. Valid \`reasoning_effort\`: ${VALID_REASONING_EFFORTS.join(", ")}. Valid \`context_tier\`: ${VALID_CONTEXT_TIERS.join(", ")}.`,
          event.id,
        );
        return;
      }
    } else if (args.length === 3) {
      const parsedEffort = parseReasoningEffort(args[1]);
      if (!parsedEffort) {
        void this.safeSendReply(
          event.channel_id,
          `Invalid \`reasoning_effort\` \`${args[1]}\`. Valid values: ${VALID_REASONING_EFFORTS.join(", ")}.`,
          event.id,
        );
        return;
      }
      const parsedContext = parseContextTier(args[2]);
      if (!parsedContext) {
        void this.safeSendReply(
          event.channel_id,
          `Invalid \`context_tier\` \`${args[2]}\`. Valid values: ${VALID_CONTEXT_TIERS.join(", ")}.`,
          event.id,
        );
        return;
      }
      nextEffort = parsedEffort;
      nextContext = parsedContext;
    }

    this.activeModel = nextModel;
    this.activeReasoningEffort = nextEffort;
    this.activeContextTier = nextContext;
    this.persistSettings();
    if (this.acpClient) {
      this.enqueue({ kind: "apply_settings" });
    }
    this.log(
      `Updated Copilot bridge model settings: model=${this.activeModel}, reasoning_effort=${this.activeReasoningEffort ?? "default"}, context_tier=${this.activeContextTier ?? "default"}`,
    );

    const lines = [
      "Updated Copilot model settings (persisted):",
      `- Model: \`${this.activeModel}\``,
      `- Reasoning effort: \`${this.activeReasoningEffort ?? "CLI default"}\``,
      `- Context tier: \`${this.activeContextTier ?? "CLI default"}\``,
    ];
    void this.safeSendReply(event.channel_id, lines.join("\n"), event.id);
  }

  private enqueue(item: QueueItem): void {
    this.queue.push(item);
    if (!this.draining) {
      void this.drainQueue();
    }
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;

    try {
      while (!this.disposed && this.queue.length > 0) {
        const item = this.queue.shift()!;
        this.busy = true;
        try {
          if (item.kind === "reset") {
            await this.executeReset(item.event);
          } else if (item.kind === "apply_settings") {
            await this.executeApplySettings();
          } else {
            await this.executePrompt(item.event, item.cleanedText);
          }
        } catch (err) {
          const safe = redactToken(
            err instanceof Error ? err.message : String(err),
            this.tokenProvider?.(),
          );
          this.lastError = safe;
          this.log(`Unexpected bridge turn error: ${safe}`);
        } finally {
          this.busy = false;
        }
      }
    } finally {
      this.draining = false;
      this.busy = false;
      this.resolveIdleWaiters();
    }
  }

  private resolveIdleWaiters(): void {
    if (!this.draining && !this.busy && this.queue.length === 0) {
      const resolvers = this.idleResolvers.splice(0, this.idleResolvers.length);
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  private async replyStatus(event: DiscordEventRecord): Promise<void> {
    const status = this.getStatus();
    const lines = [
      `**Copilot Bridge Status**`,
      `- Mode: \`${status.mode}\`${status.mode === "acp" ? ` (connected: \`${status.acp_connected}\`, pid: \`${status.acp_pid ?? "none"}\`)` : ""}`,
      `- Session ID: \`${status.session_id ?? "none"}\``,
      `- Model: \`${status.model ?? "CLI default"}\``,
      `- Reasoning effort: \`${status.reasoning_effort ?? "CLI default"}\``,
      `- Context tier: \`${status.context_tier ?? "CLI default"}\``,
      `- Allow all: \`${status.allow_all}\``,
      `- Busy: \`${status.busy}\``,
      `- Queue length: \`${status.queue_length}\``,
      `- Processed turns: \`${status.processed_count}\``,
    ];
    if (status.last_error) {
      lines.push(`- Last error: ${status.last_error.slice(0, 200)}`);
    }
    await this.safeSendReply(event.channel_id, lines.join("\n"), event.id);
  }

  private async executeApplySettings(): Promise<void> {
    if (!this.acpClient) {
      return;
    }
    await this.acpClient.applyModelSettings({
      model: this.activeModel,
      reasoningEffort: this.activeReasoningEffort,
      contextTier: this.activeContextTier,
    });
  }

  private async executeReset(event: DiscordEventRecord): Promise<void> {
    let newSessionId: string;
    if (this.config.mode === "acp" && this.acpClient) {
      newSessionId = await this.acpClient.resetSession();
      this.sessionId = newSessionId;
      this.persistSessionId(newSessionId);
    } else {
      newSessionId = randomUUID();
      this.sessionId = newSessionId;
      this.persistSessionId(newSessionId);
    }
    this.lastError = null;
    this.log(`Rotated Copilot bridge session to ${newSessionId}`);
    await this.safeSendReply(
      event.channel_id,
      `Started a fresh Copilot session: \`${newSessionId}\`.`,
      event.id,
    );
  }

  private async executePrompt(event: DiscordEventRecord, cleanedText: string): Promise<void> {
    if (this.config.mode === "acp" && this.acpClient) {
      await this.executePromptViaAcp(event, cleanedText);
      return;
    }

    if (!this.sessionId) {
      this.sessionId = this.loadOrCreateSessionId();
    }

    // Best-effort 👀 acknowledgement
    void this.client.addReaction(event.channel_id, event.id, "👀").catch(() => {});

    // Best-effort typing indicator immediately and every ~8s
    const triggerTypingSafe = () => {
      void this.client.triggerTyping(event.channel_id).catch(() => {});
    };
    triggerTypingSafe();
    const typingTimer = setInterval(triggerTypingSafe, this.typingIntervalMs);

    const abortController = new AbortController();
    this.activeAbortController = abortController;

    const progress = new TurnProgressTracker({
      client: this.client,
      channelId: event.channel_id,
      triggerMessageId: event.id,
      intervalMs: this.config.progressIntervalMs,
      tokenProvider: this.tokenProvider,
      onLog: (m) => this.log(m),
    });
    progress.start();

    const invocation = resolveCopilotCliInvocation(
      this.config.cliPath,
      process.platform,
      this.baseEnv,
    );
    const prompt = formatBridgePrompt(event, cleanedText);
    const cliArgs = [
      ...invocation.prefixArgs,
      ...buildCopilotCliArgs({
        sessionId: this.sessionId,
        prompt,
        model: this.activeModel,
        reasoningEffort: this.activeReasoningEffort,
        contextTier: this.activeContextTier,
        allowAll: this.config.allowAll,
        allowAllTools: this.config.allowAllTools,
      }),
    ];
    const childEnv = buildSanitizedChildEnv(this.baseEnv);

    try {
      const result = await this.cliRunner({
        command: invocation.command,
        args: cliArgs,
        cwd: this.config.cwd,
        env: childEnv,
        timeoutMs: this.config.timeoutMs,
        signal: abortController.signal,
      });

      const progressMessageId = await progress.finish();

      this.lastRunAt = new Date().toISOString();
      this.processedCount += 1;

      if (this.disposed) {
        return;
      }

      if (result.timedOut) {
        const timeoutSeconds = Math.round(this.config.timeoutMs / 1000);
        const msg = `Copilot CLI timed out after ${timeoutSeconds}s.`;
        this.lastError = msg;
        this.log(msg);
        void this.client.addReaction(event.channel_id, event.id, "❌").catch(() => {});
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [`⚠️ ${msg}`]);
        return;
      }

      if (result.exitCode !== 0) {
        const rawErr = (result.stderr || result.stdout || "").trim();
        const firstLine = rawErr.split(/\r?\n/)[0] ?? "";
        const sanitized = redactToken(firstLine, this.tokenProvider?.()).slice(0, 300);
        const msg = sanitized
          ? `Copilot CLI failed (exit ${result.exitCode ?? "unknown"}): ${sanitized}`
          : `Copilot CLI failed (exit ${result.exitCode ?? "unknown"}).`;
        this.lastError = msg;
        this.log(msg);
        void this.client.addReaction(event.channel_id, event.id, "❌").catch(() => {});
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [`⚠️ ${msg}`]);
        return;
      }

      this.lastError = null;
      const sanitizedOut = redactToken(result.stdout.trim(), this.tokenProvider?.());
      if (!sanitizedOut) {
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [
          "(Copilot completed with no text output.)",
        ]);
        return;
      }

      const chunks = splitDiscordMessage(sanitizedOut, MAX_MESSAGE_LENGTH);
      await this.postFinalChunks(event.channel_id, event.id, progressMessageId, chunks);
    } catch (err) {
      const progressMessageId = await progress.finish();
      if (this.disposed) {
        return;
      }
      this.lastRunAt = new Date().toISOString();
      this.processedCount += 1;
      const safeErr = redactToken(
        err instanceof Error ? err.message : String(err),
        this.tokenProvider?.(),
      ).slice(0, 300);
      const msg = `Failed to run Copilot CLI: ${safeErr}`;
      this.lastError = msg;
      this.log(msg);
      void this.client.addReaction(event.channel_id, event.id, "❌").catch(() => {});
      await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [`⚠️ ${msg}`]);
    } finally {
      await progress.finish();
      clearInterval(typingTimer);
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }

  private async executePromptViaAcp(
    event: DiscordEventRecord,
    cleanedText: string,
  ): Promise<void> {
    if (!this.acpClient) {
      return;
    }

    void this.client.addReaction(event.channel_id, event.id, "👀").catch(() => {});

    const triggerTypingSafe = () => {
      void this.client.triggerTyping(event.channel_id).catch(() => {});
    };
    triggerTypingSafe();
    const typingTimer = setInterval(triggerTypingSafe, this.typingIntervalMs);

    const progress = new TurnProgressTracker({
      client: this.client,
      channelId: event.channel_id,
      triggerMessageId: event.id,
      intervalMs: this.config.progressIntervalMs,
      tokenProvider: this.tokenProvider,
      onLog: (m) => this.log(m),
    });
    progress.start();

    const prompt = formatBridgePrompt(event, cleanedText);

    try {
      const result = await this.acpClient.prompt(prompt, {
        preferredSessionId: this.sessionId,
        timeoutMs: this.config.timeoutMs,
        onProgress: (update) => progress.record(update),
      });

      const progressMessageId = await progress.finish();

      if (this.acpClient.currentSessionId && this.acpClient.currentSessionId !== this.sessionId) {
        this.sessionId = this.acpClient.currentSessionId;
        this.persistSessionId(this.sessionId);
      }

      this.lastRunAt = new Date().toISOString();
      this.processedCount += 1;

      if (this.disposed) {
        return;
      }

      if (result.timedOut) {
        const timeoutSeconds = Math.round(this.config.timeoutMs / 1000);
        const msg = `Copilot ACP timed out after ${timeoutSeconds}s.`;
        this.lastError = msg;
        this.log(msg);
        void this.client.addReaction(event.channel_id, event.id, "❌").catch(() => {});
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [`⚠️ ${msg}`]);
        return;
      }

      this.lastError = null;
      const sanitizedOut = redactToken(result.text.trim(), this.tokenProvider?.());
      if (!sanitizedOut) {
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [
          "(Copilot completed with no text output.)",
        ]);
        return;
      }

      const chunks = splitDiscordMessage(sanitizedOut, MAX_MESSAGE_LENGTH);
      await this.postFinalChunks(event.channel_id, event.id, progressMessageId, chunks);
    } catch (err) {
      const progressMessageId = await progress.finish();
      if (this.disposed) {
        return;
      }
      this.lastRunAt = new Date().toISOString();
      this.processedCount += 1;
      const safeErr = redactToken(
        err instanceof Error ? err.message : String(err),
        this.tokenProvider?.(),
      ).slice(0, 300);
      const msg = `Failed to run Copilot ACP: ${safeErr}`;
      this.lastError = msg;
      this.log(msg);
      void this.client.addReaction(event.channel_id, event.id, "❌").catch(() => {});
      await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [`⚠️ ${msg}`]);
    } finally {
      await progress.finish();
      clearInterval(typingTimer);
    }
  }

  private async postFinalChunks(
    channelId: string,
    triggerMessageId: string,
    progressMessageId: string | null,
    chunks: string[],
  ): Promise<void> {
    if (chunks.length === 0) {
      return;
    }

    if (progressMessageId) {
      let edited = false;
      try {
        await this.client.editMessage(channelId, progressMessageId, chunks[0]);
        edited = true;
      } catch (err) {
        this.log(
          `Failed to edit progress message with final reply; falling back to new reply: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!edited) {
        await this.safeSendReply(channelId, chunks[0], triggerMessageId);
      }
      for (let i = 1; i < chunks.length; i++) {
        await this.safeSendReply(channelId, chunks[i]);
      }
      return;
    }

    for (let i = 0; i < chunks.length; i++) {
      await this.safeSendReply(channelId, chunks[i], i === 0 ? triggerMessageId : undefined);
    }
  }

  private async safeSendReply(
    channelId: string,
    content: string,
    replyToMessageId?: string,
  ): Promise<void> {
    try {
      await this.client.sendMessage(channelId, content, {
        replyToMessageId,
      });
    } catch (err) {
      this.log(
        `Failed to post Discord reply: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
