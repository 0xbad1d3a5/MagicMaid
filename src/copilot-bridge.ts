import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_USER_AVAILABLE_TOOLS,
  DEFAULT_USER_DENY_TOOLS,
  DEFAULT_USER_DISABLED_MCPS,
  parseContextTier,
  parseReasoningEffort,
  redactToken,
  VALID_CONTEXT_TIERS,
  VALID_REASONING_EFFORTS,
  type ContextTier,
  type CopilotBridgeConfig,
  type CopilotBridgeMode,
  type ReasoningEffort,
  type SandboxDockerBackend,
  type SandboxMode,
  type UserRole,
} from "./config.js";
import {
  CopilotAcpClient,
  type AcpMcpServerSpec,
  type AcpProgressUpdate,
  type CopilotAcpRestrictionOptions,
} from "./copilot-acp.js";
import { DiscordApiError, MAX_MESSAGE_LENGTH, type DiscordClient } from "./discord.js";
import {
  DEFAULT_SANDBOX_CPUS,
  DEFAULT_SANDBOX_DISK_LIMIT_MB,
  DEFAULT_SANDBOX_DOCKER_BACKEND,
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_MEMORY,
  DEFAULT_SANDBOX_NETWORK,
  DEFAULT_SANDBOX_PIDS_LIMIT,
  DEFAULT_SANDBOX_WSL_DISTRO,
  DEFAULT_SANDBOX_WSL_DOCKER_HOST,
  DockerSandbox,
  getSandboxContainerName,
  sanitizeSandboxUserId,
} from "./docker-sandbox.js";
import type { DiscordEventRecord } from "./events.js";
import { SANDBOX_MCP_SERVER_NAME, SANDBOX_MCP_TOOL_NAMES } from "./sandbox-mcp.js";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const DEFAULT_TYPING_INTERVAL_MS = 8_000;

export interface RoleSandboxConfig {
  containerName: string;
  workspaceDir: string;
  image: string;
  network: string;
  memory: string;
  cpus: string;
  pidsLimit: number;
  diskLimitMb: number;
  dockerBackend: SandboxDockerBackend;
  wslDistro: string;
  dockerHost?: string;
}

export interface RolePermissionProfile extends CopilotAcpRestrictionOptions {
  role: UserRole;
  sandboxMode: SandboxMode;
  sandbox?: RoleSandboxConfig;
  mcpServers: AcpMcpServerSpec[];
  allowAll: boolean;
  allowAllTools: boolean;
  autoApprovePermissions: boolean;
  canManageModel: boolean;
  canViewAllUsers: boolean;
  canClearChannel: boolean;
  canNukeChannel: boolean;
  cwd: string;
}

export interface CopilotBridgeUserStatus {
  user_id: string;
  role: UserRole;
  session_id: string | null;
  model: string | null;
  reasoning_effort: ReasoningEffort | null;
  context_tier: ContextTier | null;
  acp_connected: boolean;
  acp_pid: number | null;
  busy: boolean;
  queue_length: number;
  processed_count: number;
  last_run_at: string | null;
  last_error: string | null;
}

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
  users: CopilotBridgeUserStatus[];
}

interface PersistedUserModelSettings {
  model?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  context_tier?: ContextTier | null;
}

interface PersistedBridgeSettings extends PersistedUserModelSettings {
  users?: Record<string, PersistedUserModelSettings>;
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
  deleteMessage?: DiscordClient["deleteMessage"];
  clearChannelMessages?: DiscordClient["clearChannelMessages"];
  nukeChannel?: DiscordClient["nukeChannel"];
  addReaction: DiscordClient["addReaction"];
  triggerTyping: DiscordClient["triggerTyping"];
}

export interface CopilotBridgeOptions {
  config: CopilotBridgeConfig;
  client: CopilotBridgeDiscordClient;
  tokenProvider?: () => string | undefined;
  cliRunner?: CopilotCliRunner;
  acpClient?: CopilotAcpClient;
  acpClientFactory?: (userId: string, permissions: RolePermissionProfile) => CopilotAcpClient;
  typingIntervalMs?: number;
  clearNoticeAutoDeleteMs?: number;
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
      kind: "reset_sandbox";
      event: DiscordEventRecord;
    }
  | {
      kind: "apply_settings";
    };

export function resolveSandboxMcpScriptPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "sandbox-mcp.js");
}

export function resolveRolePermissions(
  role: UserRole,
  config: CopilotBridgeConfig,
  userId: string,
): RolePermissionProfile {
  if (role === "admin") {
    return {
      role: "admin",
      sandboxMode: "none",
      mcpServers: [],
      allowAll: config.allowAll,
      allowAllTools: config.allowAllTools,
      autoApprovePermissions: config.allowAll || config.allowAllTools,
      canManageModel: true,
      canViewAllUsers: true,
      canClearChannel: true,
      canNukeChannel: true,
      restricted: false,
      disallowTempDir: false,
      noCustomInstructions: false,
      disableBuiltinMcps: false,
      disableMcpServers: [],
      availableTools: [],
      allowTools: [],
      denyTools: [],
      cwd: config.cwd,
    };
  }

  const safeUserDir = sanitizeSandboxUserId(userId);
  const sandboxRoot =
    config.sandboxRootDir ?? path.join(path.dirname(config.sessionIdFilePath), "sandboxes");
  const sandboxMode: SandboxMode = config.sandboxMode ?? "docker";
  const baseTools = [...(config.userAvailableTools ?? DEFAULT_USER_AVAILABLE_TOOLS)];

  if (sandboxMode === "docker") {
    const workspaceDir = path.join(sandboxRoot, safeUserDir, "workspace");
    const hostCwd = path.join(sandboxRoot, safeUserDir, "host-cwd");
    const image = config.sandboxImage ?? DEFAULT_SANDBOX_IMAGE;
    const network = config.sandboxNetwork ?? DEFAULT_SANDBOX_NETWORK;
    const memory = config.sandboxMemory ?? DEFAULT_SANDBOX_MEMORY;
    const cpus = config.sandboxCpus ?? DEFAULT_SANDBOX_CPUS;
    const pidsLimit = config.sandboxPidsLimit ?? DEFAULT_SANDBOX_PIDS_LIMIT;
    const diskLimitMb = config.sandboxDiskLimitMb ?? DEFAULT_SANDBOX_DISK_LIMIT_MB;
    const dockerBackend: SandboxDockerBackend =
      config.sandboxDockerBackend ?? DEFAULT_SANDBOX_DOCKER_BACKEND;
    const wslDistro = config.sandboxWslDistro?.trim() || DEFAULT_SANDBOX_WSL_DISTRO;
    const dockerHost =
      config.sandboxDockerHost?.trim() ||
      (dockerBackend === "wsl" ? DEFAULT_SANDBOX_WSL_DOCKER_HOST : undefined);
    const containerName = getSandboxContainerName(userId);

    const availableTools = Array.from(new Set([...baseTools, ...SANDBOX_MCP_TOOL_NAMES]));
    const mcpEnv = [
      { name: "SANDBOX_USER_ID", value: userId },
      { name: "SANDBOX_WORKSPACE_DIR", value: workspaceDir },
      { name: "SANDBOX_IMAGE", value: image },
      { name: "SANDBOX_NETWORK", value: network },
      { name: "SANDBOX_MEMORY", value: memory },
      { name: "SANDBOX_CPUS", value: cpus },
      { name: "SANDBOX_PIDS_LIMIT", value: String(pidsLimit) },
      { name: "SANDBOX_DISK_LIMIT_MB", value: String(diskLimitMb) },
      { name: "SANDBOX_DOCKER_BACKEND", value: dockerBackend },
      { name: "SANDBOX_WSL_DISTRO", value: wslDistro },
    ];
    if (dockerHost) {
      mcpEnv.push({ name: "SANDBOX_DOCKER_HOST", value: dockerHost });
    }
    const mcpServers: AcpMcpServerSpec[] = [
      {
        name: SANDBOX_MCP_SERVER_NAME,
        command: process.execPath,
        args: [resolveSandboxMcpScriptPath()],
        env: mcpEnv,
      },
    ];

    return {
      role: "user",
      sandboxMode: "docker",
      sandbox: {
        containerName,
        workspaceDir,
        image,
        network,
        memory,
        cpus,
        pidsLimit,
        diskLimitMb,
        dockerBackend,
        wslDistro,
        dockerHost,
      },
      mcpServers,
      allowAll: false,
      allowAllTools: false,
      autoApprovePermissions: false,
      canManageModel: true,
      canViewAllUsers: false,
      canClearChannel: false,
      canNukeChannel: true,
      restricted: true,
      disallowTempDir: true,
      noCustomInstructions: true,
      disableBuiltinMcps: true,
      disableMcpServers: [...(config.userDisabledMcps ?? DEFAULT_USER_DISABLED_MCPS)],
      availableTools,
      allowTools: [SANDBOX_MCP_SERVER_NAME],
      denyTools: [...(config.userDenyTools ?? DEFAULT_USER_DENY_TOOLS)],
      cwd: hostCwd,
    };
  }

  return {
    role: "user",
    sandboxMode: "none",
    mcpServers: [],
    allowAll: false,
    allowAllTools: false,
    autoApprovePermissions: false,
    canManageModel: true,
    canViewAllUsers: false,
    canClearChannel: false,
    canNukeChannel: true,
    restricted: true,
    disallowTempDir: true,
    noCustomInstructions: true,
    disableBuiltinMcps: true,
    disableMcpServers: [...(config.userDisabledMcps ?? DEFAULT_USER_DISABLED_MCPS)],
    availableTools: baseTools,
    allowTools: [],
    denyTools: [...(config.userDenyTools ?? DEFAULT_USER_DENY_TOOLS)],
    cwd: path.join(sandboxRoot, safeUserDir),
  };
}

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

export function buildCopilotCliArgs(
  options: {
    sessionId: string;
    prompt: string;
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    contextTier?: ContextTier | null;
    allowAll?: boolean;
    allowAllTools: boolean;
  } & CopilotAcpRestrictionOptions,
): string[] {
  const args = [
    "--session-id",
    options.sessionId,
    "-s",
    "--no-color",
    "--no-ask-user",
    "--autopilot",
    "--secret-env-vars=DISCORD_BOT_TOKEN,COPILOT_GITHUB_TOKEN",
  ];

  if (options.restricted) {
    // Restricted roles never receive --allow-all, --allow-all-tools, or --allow-tool discord.
  } else if (options.allowAll) {
    args.push("--allow-all");
  } else if (options.allowAllTools) {
    args.push("--allow-all-tools");
  } else {
    args.push("--allow-tool", "discord");
  }

  if (options.disallowTempDir) {
    args.push("--disallow-temp-dir");
  }
  if (options.noCustomInstructions) {
    args.push("--no-custom-instructions");
  }
  if (options.disableBuiltinMcps) {
    args.push("--disable-builtin-mcps");
  }
  if (options.disableMcpServers && options.disableMcpServers.length > 0) {
    for (const serverName of options.disableMcpServers) {
      if (serverName.trim()) {
        args.push("--disable-mcp-server", serverName.trim());
      }
    }
  }
  if (options.availableTools && options.availableTools.length > 0) {
    const tools = options.availableTools.map((t) => t.trim()).filter(Boolean);
    if (tools.length > 0) {
      args.push("--available-tools", ...tools);
    }
  }
  if (options.allowTools && options.allowTools.length > 0) {
    const allowed = options.allowTools.map((t) => t.trim()).filter(Boolean);
    if (allowed.length > 0) {
      args.push("--allow-tool", ...allowed);
    }
  }
  if (options.denyTools && options.denyTools.length > 0) {
    const denied = options.denyTools.map((t) => t.trim()).filter(Boolean);
    if (denied.length > 0) {
      args.push("--deny-tool", ...denied);
    }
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
  options: { copilotGithubToken?: string } = {},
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
  if (options.copilotGithubToken) {
    sanitized.COPILOT_GITHUB_TOKEN = options.copilotGithubToken;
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

export function formatBridgePrompt(
  event: DiscordEventRecord,
  cleanedText: string,
  role?: UserRole,
  sandboxMode?: SandboxMode,
): string {
  const authorLabel = event.author.global_name
    ? `${event.author.global_name} (@${event.author.username})`
    : `@${event.author.username}`;

  const roleTag = role ? `, role=${role}` : "";
  const lines = [
    `[Discord message in channel ${event.channel_id} from ${authorLabel} (${event.author.id}${roleTag}), message_id=${event.id}]`,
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

  if (role === "user" && sandboxMode === "docker") {
    lines.push(
      "",
      "(Environment note: You are running inside this user's isolated Linux Docker sandbox at /workspace with Python, Node.js, Git, and Bash via the sandbox-* tools. You do not have access to the host PC.)",
    );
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
  if (elapsedSeconds <= 0) {
    return `⏳ ${clamped}`;
  }
  const safeElapsed = Math.max(1, Math.round(elapsedSeconds));
  return `⏳ ${clamped} (${safeElapsed}s)`;
}

export interface PersistedProgressEntry {
  channel_id: string;
  message_id: string;
  user_id: string;
  started_at: string;
}

class TurnProgressTracker {
  private readonly client: CopilotBridgeDiscordClient;
  private readonly channelId: string;
  private readonly triggerMessageId: string;
  private readonly intervalMs: number;
  private readonly tokenProvider?: () => string | undefined;
  private readonly onMessageCreated?: (messageId: string) => void;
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
  private dismissed = false;

  constructor(options: {
    client: CopilotBridgeDiscordClient;
    channelId: string;
    triggerMessageId: string;
    intervalMs: number;
    tokenProvider?: () => string | undefined;
    onMessageCreated?: (messageId: string) => void;
    onLog: (message: string) => void;
  }) {
    this.client = options.client;
    this.channelId = options.channelId;
    this.triggerMessageId = options.triggerMessageId;
    this.intervalMs = options.intervalMs;
    this.tokenProvider = options.tokenProvider;
    this.onMessageCreated = options.onMessageCreated;
    this.onLog = options.onLog;
  }

  start(): void {
    if (this.intervalMs <= 0 || this.stopped) {
      return;
    }
    // Immediately send the initial "Working…" reply so the user gets instant feedback
    void this.tick(true);
    this.timer = setInterval(() => {
      void this.tick(false);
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

  async dismiss(): Promise<string | null> {
    const msgId = await this.finish();
    if (this.dismissed) {
      return null;
    }
    this.dismissed = true;
    this.progressMessageId = null;
    return msgId;
  }

  private async tick(immediate = false): Promise<void> {
    if (this.stopped || this.inFlight !== null) {
      return;
    }

    const elapsedSeconds = immediate
      ? 0
      : Math.max(1, Math.round((Date.now() - this.startedAtMs) / 1000));
    const text = formatProgressMessage(this.state, elapsedSeconds, this.tokenProvider?.());

    const op = (async () => {
      try {
        if (!this.progressMessageId) {
          const sent = await this.client.sendMessage(this.channelId, text, {
            replyToMessageId: this.triggerMessageId,
            repliedUser: false,
            silent: true,
          });
          this.progressMessageId = sent.id;
          this.onMessageCreated?.(sent.id);
        } else {
          await this.client.editMessage(this.channelId, this.progressMessageId, text, {
            repliedUser: false,
          });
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

    const timeoutTimer =
      req.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, req.timeoutMs)
        : null;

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
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
      }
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

interface ActivePromptTurn {
  channelId: string;
  abortController: AbortController;
  progress: TurnProgressTracker;
  interrupted: boolean;
  cleanupPromise: Promise<void> | null;
}

interface UserRuntime {
  userId: string;
  role: UserRole;
  permissions: RolePermissionProfile;
  sessionId: string | null;
  activeModel: string | null;
  activeReasoningEffort: ReasoningEffort | null;
  activeContextTier: ContextTier | null;
  hasCustomSettings: boolean;
  acpClient: CopilotAcpClient | null;
  queue: QueueItem[];
  busy: boolean;
  draining: boolean;
  processedCount: number;
  lastRunAt: string | null;
  lastError: string | null;
  activeTurn: ActivePromptTurn | null;
}

export class CopilotBridge {
  private readonly config: CopilotBridgeConfig;
  private readonly client: CopilotBridgeDiscordClient;
  private readonly tokenProvider?: () => string | undefined;
  private readonly cliRunner: CopilotCliRunner;
  private readonly injectedAcpClient?: CopilotAcpClient;
  private readonly acpClientFactory?: (
    userId: string,
    permissions: RolePermissionProfile,
  ) => CopilotAcpClient;
  private readonly typingIntervalMs: number;
  private readonly clearNoticeAutoDeleteMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly onLog?: (message: string) => void;

  private readonly channelIds: Set<string>;
  private readonly sessionsFilePath: string;
  private readonly activeProgressFilePath: string;
  private readonly activeProgressEntries = new Map<string, PersistedProgressEntry>();
  private readonly clearingChannels = new Set<string>();
  private readonly userRuntimes = new Map<string, UserRuntime>();
  private readonly primaryUserId: string | null;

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
    this.baseEnv = options.baseEnv ?? process.env;
    this.onLog = options.onLog;

    this.channelIds = new Set(options.config.channelIds);
    this.sessionsFilePath =
      options.config.sessionsFilePath ??
      path.join(path.dirname(options.config.sessionIdFilePath), "copilot-sessions.json");
    this.activeProgressFilePath =
      options.config.activeProgressFilePath ??
      path.join(path.dirname(options.config.sessionIdFilePath), "active-progress.json");

    const resolvedRoles = this.resolveConfiguredUserRoles();
    const userEntries = Object.entries(resolvedRoles);
    const firstAdmin = userEntries.find(([, role]) => role === "admin")?.[0] ?? null;
    this.primaryUserId = firstAdmin ?? userEntries[0]?.[0] ?? null;

    if (this.config.enabled) {
      const persistedSettings = this.loadPersistedSettingsMap();
      const persistedSessions = this.loadPersistedSessionsMap();
      const legacySessionId = this.loadLegacySessionId();
      let sessionsDirty = false;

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

  getStatus(): CopilotBridgeStatus {
    const users: CopilotBridgeUserStatus[] = Array.from(this.userRuntimes.values()).map((u) => ({
      user_id: u.userId,
      role: u.role,
      session_id: u.sessionId,
      model: u.activeModel,
      reasoning_effort: u.activeReasoningEffort,
      context_tier: u.activeContextTier,
      acp_connected: u.acpClient ? u.acpClient.connected : false,
      acp_pid: u.acpClient ? u.acpClient.pid : null,
      busy: u.busy,
      queue_length: u.queue.length,
      processed_count: u.processedCount,
      last_run_at: u.lastRunAt,
      last_error: u.lastError,
    }));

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

  async warmUp(): Promise<void> {
    if (!this.config.enabled || this.disposed) {
      return;
    }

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

    const runtime = this.userRuntimes.get(event.author.id);
    if (!runtime) {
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
      void this.replyStatus(event, runtime);
      return;
    }

    if (lowerCmd === "!model" || lowerCmd.startsWith("!model ")) {
      this.handleModelCommand(event, runtime, cleanedText);
      return;
    }

    if (lowerCmd === "!reset") {
      this.interruptActiveTurn(runtime);
      this.dropQueuedPrompts(runtime);
      this.enqueue(runtime, { kind: "reset", event });
      return;
    }

    if (lowerCmd === "!stop" || lowerCmd === "!cancel") {
      const hadActive = this.interruptActiveTurn(runtime);
      const dropped = this.dropQueuedPrompts(runtime);
      const replyText =
        hadActive || dropped > 0 ? "⏹ Stopped." : "Nothing is currently running.";
      void this.safeSendReply(event.channel_id, replyText, event.id);
      return;
    }

    if (lowerCmd === "!clear" || lowerCmd.startsWith("!clear ")) {
      void this.handleClearCommand(event, runtime, cleanedText);
      return;
    }

    if (lowerCmd === "!nuke") {
      void this.handleNukeCommand(event, runtime);
      return;
    }

    if (lowerCmd === "!sandbox reset" || lowerCmd === "!reset sandbox") {
      this.enqueue(runtime, { kind: "reset_sandbox", event });
      return;
    }

    let promptText = cleanedText;
    let forceQueue = false;
    if (lowerCmd === "!queue" || lowerCmd.startsWith("!queue ")) {
      forceQueue = true;
      promptText = cleanedText.slice("!queue".length).trim();
      if (!promptText && event.attachments.length === 0) {
        void this.safeSendReply(
          event.channel_id,
          "Usage: `!queue <message>` to queue a turn behind the current one without interrupting.",
          event.id,
        );
        return;
      }
    }

    if (!promptText && event.attachments.length === 0) {
      void this.safeSendReply(
        event.channel_id,
        "Mention me with a message, or use `!status`, `!model`, `!stop`, `!queue <msg>`, `!clear`, `!nuke`, or `!reset`.",
        event.id,
      );
      return;
    }

    const interruptByDefault = this.config.interruptOnNewMessage !== false;
    if (!forceQueue && interruptByDefault) {
      const hadActive = this.interruptActiveTurn(runtime);
      const dropped = this.dropQueuedPrompts(runtime);
      if (hadActive || dropped > 0) {
        this.log(
          `[user:${runtime.userId}] Interrupted in-flight turn (dropped=${dropped}) with new message ${event.id}`,
        );
      }
    }

    if (runtime.queue.length >= this.config.maxQueueSize) {
      void this.safeSendReply(
        event.channel_id,
        `Bridge queue is full (${this.config.maxQueueSize} pending). Please wait for current tasks to finish.`,
        event.id,
      );
      return;
    }

    this.enqueue(runtime, { kind: "prompt", event, cleanedText: promptText });
  }

  async gracefulStop(options: { drainTimeoutMs?: number } = {}): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.acceptingNewEvents = false;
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
    for (const runtime of this.userRuntimes.values()) {
      runtime.queue.length = 0;
      if (runtime.activeTurn) {
        runtime.activeTurn.interrupted = true;
        runtime.activeTurn.abortController.abort();
        runtime.activeTurn = null;
      }
      runtime.acpClient?.stop();
    }
    this.resolveIdleWaiters();
  }

  private dropQueuedPrompts(runtime: UserRuntime): number {
    let dropped = 0;
    for (let i = runtime.queue.length - 1; i >= 0; i--) {
      if (runtime.queue[i].kind === "prompt") {
        runtime.queue.splice(i, 1);
        dropped += 1;
      }
    }
    return dropped;
  }

  private interruptActiveTurn(runtime: UserRuntime): boolean {
    const turn = runtime.activeTurn;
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
    try {
      if (!existsSync(this.activeProgressFilePath)) {
        return [];
      }
      const raw = readFileSync(this.activeProgressFilePath, "utf8");
      const parsed = JSON.parse(raw) as { entries?: unknown } | null;
      if (!parsed || !Array.isArray(parsed.entries)) {
        return [];
      }
      const out: PersistedProgressEntry[] = [];
      for (const item of parsed.entries) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as PersistedProgressEntry).channel_id === "string" &&
          typeof (item as PersistedProgressEntry).message_id === "string"
        ) {
          const entry = item as PersistedProgressEntry;
          out.push({
            channel_id: entry.channel_id,
            message_id: entry.message_id,
            user_id: typeof entry.user_id === "string" ? entry.user_id : "",
            started_at: typeof entry.started_at === "string" ? entry.started_at : "",
          });
        }
      }
      return out;
    } catch (err) {
      this.log(
        `Failed to read active progress file: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  private persistActiveProgressEntries(): void {
    const entries = Array.from(this.activeProgressEntries.values());
    if (entries.length === 0) {
      try {
        if (existsSync(this.activeProgressFilePath)) {
          unlinkSync(this.activeProgressFilePath);
        }
      } catch (err) {
        this.log(
          `Failed to remove active progress file: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }
    try {
      const dir = path.dirname(this.activeProgressFilePath);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        this.activeProgressFilePath,
        `${JSON.stringify({ entries }, null, 2)}\n`,
        "utf8",
      );
    } catch (err) {
      this.log(
        `Failed to persist active progress file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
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
        if (permissions.sandbox?.workspaceDir) {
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

  private createAcpClientForUser(runtime: UserRuntime): CopilotAcpClient {
    if (this.injectedAcpClient && runtime.userId === this.primaryUserId) {
      return this.injectedAcpClient;
    }
    if (this.acpClientFactory) {
      return this.acpClientFactory(runtime.userId, runtime.permissions);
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
      onLog: (msg) => this.log(`[user:${runtime.userId}/${runtime.role}] ${msg}`),
    });
  }

  private isAllIdle(): boolean {
    for (const runtime of this.userRuntimes.values()) {
      if (runtime.draining || runtime.busy || runtime.queue.length > 0) {
        return false;
      }
    }
    return true;
  }

  private log(message: string): void {
    this.onLog?.(redactToken(message, this.tokenProvider?.()));
  }

  private loadLegacySessionId(): string | null {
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

  private loadPersistedSessionsMap(): Record<string, string> {
    const map: Record<string, string> = {};
    try {
      if (!existsSync(this.sessionsFilePath)) {
        return map;
      }
      const raw = readFileSync(this.sessionsFilePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return map;
      }
      for (const [userId, sid] of Object.entries(parsed)) {
        if (typeof sid === "string" && sid.trim()) {
          map[userId] = sid.trim();
        }
      }
    } catch (err) {
      this.log(
        `Failed to read sessions map file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return map;
  }

  private persistAllSessions(): void {
    const payload: Record<string, string> = {};
    for (const [userId, runtime] of this.userRuntimes.entries()) {
      if (runtime.sessionId) {
        payload[userId] = runtime.sessionId;
      }
    }

    try {
      const dir = path.dirname(this.sessionsFilePath);
      mkdirSync(dir, { recursive: true });
      writeFileSync(this.sessionsFilePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    } catch (err) {
      this.log(
        `Failed to persist sessions map: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Keep legacy single-session file updated for primary user (backwards compatibility)
    const primary = this.primaryUserId ? this.userRuntimes.get(this.primaryUserId) : null;
    if (primary?.sessionId) {
      try {
        const legacyDir = path.dirname(this.config.sessionIdFilePath);
        mkdirSync(legacyDir, { recursive: true });
        writeFileSync(this.config.sessionIdFilePath, `${primary.sessionId}\n`, "utf8");
      } catch (err) {
        this.log(
          `Failed to persist legacy session ID: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private parseUserModelSettings(raw: unknown): PersistedUserModelSettings | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return undefined;
    }
    const obj = raw as Record<string, unknown>;
    const out: PersistedUserModelSettings = {};
    let hasAny = false;
    if (typeof obj.model === "string" && obj.model.trim()) {
      out.model = obj.model.trim();
      hasAny = true;
    } else if (obj.model === null) {
      out.model = null;
      hasAny = true;
    }
    if (typeof obj.reasoning_effort === "string") {
      const valid = parseReasoningEffort(obj.reasoning_effort);
      if (valid) {
        out.reasoning_effort = valid;
        hasAny = true;
      }
    } else if (obj.reasoning_effort === null) {
      out.reasoning_effort = null;
      hasAny = true;
    }
    if (typeof obj.context_tier === "string") {
      const valid = parseContextTier(obj.context_tier);
      if (valid) {
        out.context_tier = valid;
        hasAny = true;
      }
    } else if (obj.context_tier === null) {
      out.context_tier = null;
      hasAny = true;
    }
    return hasAny ? out : undefined;
  }

  private loadPersistedSettingsMap(): {
    users: Record<string, PersistedUserModelSettings>;
    legacy?: PersistedUserModelSettings;
  } {
    const result: {
      users: Record<string, PersistedUserModelSettings>;
      legacy?: PersistedUserModelSettings;
    } = { users: {} };

    try {
      if (!existsSync(this.config.settingsFilePath)) {
        return result;
      }
      const raw = readFileSync(this.config.settingsFilePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedBridgeSettings | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return result;
      }
      if (parsed.users && typeof parsed.users === "object" && !Array.isArray(parsed.users)) {
        for (const [uid, val] of Object.entries(parsed.users)) {
          const parsedUser = this.parseUserModelSettings(val);
          if (parsedUser) {
            result.users[uid] = parsedUser;
          }
        }
      }
      const legacy = this.parseUserModelSettings(parsed);
      if (legacy) {
        result.legacy = legacy;
      }
    } catch (err) {
      this.log(
        `Failed to load persisted bridge settings: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return result;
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

    if (Object.keys(usersPayload).length === 0) {
      this.clearPersistedSettings();
      return;
    }

    try {
      const dir = path.dirname(this.config.settingsFilePath);
      mkdirSync(dir, { recursive: true });
      const payload: PersistedBridgeSettings = {
        users: usersPayload,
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

  private handleModelCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    cleanedText: string,
  ): void {
    const tokens = cleanedText.trim().split(/\s+/);
    const args = tokens.slice(1);

    if (args.length === 0) {
      const lines = [
        "**Copilot Bridge Model Settings**",
        `- Model: \`${runtime.activeModel ?? "CLI default"}\``,
        `- Reasoning effort: \`${runtime.activeReasoningEffort ?? "CLI default"}\``,
        `- Context tier: \`${runtime.activeContextTier ?? "CLI default"}\``,
      ];
      if (runtime.permissions.canManageModel) {
        lines.push(`Usage: \`!model <model> [reasoning_effort] [context_tier]\` or \`!model reset\``);
      }
      void this.safeSendReply(event.channel_id, lines.join("\n"), event.id);
      return;
    }

    if (!runtime.permissions.canManageModel) {
      void this.safeSendReply(
        event.channel_id,
        "⛔ Your role does not have permission to change Copilot model settings.",
        event.id,
      );
      return;
    }

    if (args.length === 1 && args[0].toLowerCase() === "reset") {
      runtime.activeModel = this.config.model ?? null;
      runtime.activeReasoningEffort = this.config.reasoningEffort ?? null;
      runtime.activeContextTier = this.config.contextTier ?? null;
      runtime.hasCustomSettings = false;
      this.persistAllSettings();
      if (runtime.acpClient) {
        this.enqueue(runtime, { kind: "apply_settings" });
      }
      this.log(`[user:${runtime.userId}] Reset Copilot bridge model settings to environment defaults`);
      const lines = [
        "Reset your Copilot model settings to environment defaults:",
        `- Model: \`${runtime.activeModel ?? "CLI default"}\``,
        `- Reasoning effort: \`${runtime.activeReasoningEffort ?? "CLI default"}\``,
        `- Context tier: \`${runtime.activeContextTier ?? "CLI default"}\``,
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
    let nextEffort: ReasoningEffort | null = runtime.activeReasoningEffort;
    let nextContext: ContextTier | null = runtime.activeContextTier;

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

    runtime.activeModel = nextModel;
    runtime.activeReasoningEffort = nextEffort;
    runtime.activeContextTier = nextContext;
    runtime.hasCustomSettings = true;
    this.persistAllSettings();
    if (runtime.acpClient) {
      this.enqueue(runtime, { kind: "apply_settings" });
    }
    this.log(
      `[user:${runtime.userId}] Updated Copilot bridge model settings: model=${runtime.activeModel}, reasoning_effort=${runtime.activeReasoningEffort ?? "default"}, context_tier=${runtime.activeContextTier ?? "default"}`,
    );

    const lines = [
      "Updated your Copilot model settings (persisted):",
      `- Model: \`${runtime.activeModel}\``,
      `- Reasoning effort: \`${runtime.activeReasoningEffort ?? "CLI default"}\``,
      `- Context tier: \`${runtime.activeContextTier ?? "CLI default"}\``,
    ];
    void this.safeSendReply(event.channel_id, lines.join("\n"), event.id);
  }

  private enqueue(runtime: UserRuntime, item: QueueItem): void {
    runtime.queue.push(item);
    if (!runtime.draining) {
      void this.drainUserQueue(runtime);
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
            await this.executeApplySettings(runtime);
          } else {
            await this.executePrompt(runtime, item.event, item.cleanedText);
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

  private resolveIdleWaiters(): void {
    if (this.isAllIdle()) {
      const resolvers = this.idleResolvers.splice(0, this.idleResolvers.length);
      for (const resolve of resolvers) {
        resolve();
      }
    }
  }

  private async handleClearCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    cleanedText: string,
  ): Promise<void> {
    if (!runtime.permissions.canClearChannel) {
      await this.safeSendReply(
        event.channel_id,
        "⛔ Only admins can clear channel messages.",
        event.id,
      );
      return;
    }

    const tokens = cleanedText.trim().split(/\s+/);
    const args = tokens.slice(1);
    let requestedCount: number | undefined;
    if (args.length > 1) {
      await this.safeSendReply(
        event.channel_id,
        "Usage: `!clear` (delete all messages in this channel) or `!clear <count>` (delete the last N messages).",
        event.id,
      );
      return;
    }
    if (args.length === 1) {
      const parsed = Number.parseInt(args[0], 10);
      if (!/^\d+$/.test(args[0]) || !Number.isFinite(parsed) || parsed <= 0) {
        await this.safeSendReply(
          event.channel_id,
          "Invalid count. Usage: `!clear` (all messages) or `!clear <count>` (positive integer).",
          event.id,
        );
        return;
      }
      requestedCount = parsed;
    }

    if (!this.client.clearChannelMessages) {
      await this.safeSendReply(
        event.channel_id,
        "⚠️ Channel clearing is not supported by this Discord client.",
        event.id,
      );
      return;
    }

    if (this.clearingChannels.has(event.channel_id)) {
      await this.safeSendReply(
        event.channel_id,
        "A `!clear` is already running in this channel.",
        event.id,
      );
      return;
    }

    this.clearingChannels.add(event.channel_id);
    try {
      // Include the !clear trigger message itself when deleting N previous messages
      const deleteLimit = requestedCount !== undefined ? requestedCount + 1 : undefined;
      const result = await this.client.clearChannelMessages(event.channel_id, {
        limit: deleteLimit,
      });

      // Clear any persisted progress entries for this channel if we cleared the whole channel
      if (deleteLimit === undefined) {
        let removedAny = false;
        for (const [mid, entry] of this.activeProgressEntries.entries()) {
          if (entry.channel_id === event.channel_id) {
            this.activeProgressEntries.delete(mid);
            removedAny = true;
          }
        }
        if (removedAny) {
          this.persistActiveProgressEntries();
        }
      }

      this.log(
        `[user:${runtime.userId}] Cleared ${result.deleted_count} message(s) in channel ${event.channel_id} (missing_manage_messages=${result.missing_manage_messages})`,
      );

      if (result.missing_manage_messages) {
        const prefix =
          result.deleted_count > 0
            ? `Deleted ${result.deleted_count} message(s), then stopped: `
            : "";
        await this.safeSendReply(
          event.channel_id,
          `⚠️ ${prefix}missing **Manage Messages** permission on this channel. Grant **Manage Messages** to this bot in **Channel Settings → Permissions** so \`!clear\` can delete everyone's messages.`,
          event.id,
        );
        return;
      }

      try {
        const notice = await this.client.sendMessage(
          event.channel_id,
          `🧹 Cleared ${result.deleted_count} message(s). *(Your Copilot session history is preserved; use \`!reset\` to start a new session.)*`,
          { silent: true },
        );
        if (this.clearNoticeAutoDeleteMs > 0 && this.client.deleteMessage) {
          const deleteFn = this.client.deleteMessage.bind(this.client);
          const timer = setTimeout(() => {
            void deleteFn(event.channel_id, notice.id).catch(() => {});
          }, this.clearNoticeAutoDeleteMs);
          timer.unref();
        }
      } catch (err) {
        this.log(
          `Failed to post !clear completion notice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } catch (err) {
      const safe = redactToken(
        err instanceof Error ? err.message : String(err),
        this.tokenProvider?.(),
      ).slice(0, 300);
      this.log(`[user:${runtime.userId}] !clear failed: ${safe}`);
      await this.safeSendReply(
        event.channel_id,
        `⚠️ Failed to clear channel messages: ${safe}`,
        event.id,
      );
    } finally {
      this.clearingChannels.delete(event.channel_id);
    }
  }

  private async handleNukeCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
  ): Promise<void> {
    if (!runtime.permissions.canNukeChannel) {
      await this.safeSendReply(
        event.channel_id,
        "⛔ Your role does not have permission to nuke a channel.",
        event.id,
      );
      return;
    }

    if (!this.client.nukeChannel) {
      await this.safeSendReply(
        event.channel_id,
        "⚠️ Channel nuking is not supported by this Discord client.",
        event.id,
      );
      return;
    }

    if (this.clearingChannels.has(event.channel_id)) {
      await this.safeSendReply(
        event.channel_id,
        "A channel clear/nuke is already running in this channel.",
        event.id,
      );
      return;
    }

    this.clearingChannels.add(event.channel_id);
    try {
      const result = await this.client.nukeChannel(event.channel_id);

      // Update in-memory channel allowlist if the old channel ID was explicitly listed
      if (this.channelIds.has(result.old_channel_id)) {
        this.channelIds.delete(result.old_channel_id);
        this.channelIds.add(result.new_channel_id);
      }

      // Remove any tracked progress entries from the deleted channel
      let removedAny = false;
      for (const [mid, entry] of this.activeProgressEntries.entries()) {
        if (entry.channel_id === result.old_channel_id) {
          this.activeProgressEntries.delete(mid);
          removedAny = true;
        }
      }
      if (removedAny) {
        this.persistActiveProgressEntries();
      }

      this.log(
        `[user:${runtime.userId}] Nuked channel #${result.name} (${result.old_channel_id} -> ${result.new_channel_id}, overwrites=${result.overwrites_copied})`,
      );

      try {
        const notice = await this.client.sendMessage(
          result.new_channel_id,
          `💥 Channel nuked — all ${result.overwrites_copied} permission overwrite(s) & Copilot user sessions preserved. *(Use \`!reset\` to reset your Copilot session.)*`,
          { silent: true },
        );
        if (this.clearNoticeAutoDeleteMs > 0 && this.client.deleteMessage) {
          const deleteFn = this.client.deleteMessage.bind(this.client);
          const timer = setTimeout(() => {
            void deleteFn(result.new_channel_id, notice.id).catch(() => {});
          }, this.clearNoticeAutoDeleteMs);
          timer.unref();
        }
      } catch (err) {
        this.log(
          `Failed to post !nuke completion notice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } catch (err) {
      const isForbidden =
        (err instanceof DiscordApiError && err.status === 403) ||
        (typeof (err as { status?: unknown })?.status === "number" &&
          (err as { status: number }).status === 403);
      if (isForbidden) {
        await this.safeSendReply(
          event.channel_id,
          "⚠️ Missing permissions to nuke this channel (nothing was deleted). Grant **Manage Channels** and **Manage Roles** to this bot in **Server Settings → Roles → Teto**, then try `!nuke` again.",
          event.id,
        );
        return;
      }

      const safe = redactToken(
        err instanceof Error ? err.message : String(err),
        this.tokenProvider?.(),
      ).slice(0, 300);
      this.log(`[user:${runtime.userId}] !nuke failed: ${safe}`);
      await this.safeSendReply(
        event.channel_id,
        `⚠️ Failed to nuke channel: ${safe}`,
        event.id,
      );
    } finally {
      this.clearingChannels.delete(event.channel_id);
    }
  }

  private async replyStatus(event: DiscordEventRecord, runtime: UserRuntime): Promise<void> {
    const connected = runtime.acpClient ? runtime.acpClient.connected : false;
    const pid = runtime.acpClient ? runtime.acpClient.pid : null;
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

    const lines = [
      `**Copilot Bridge Status**`,
      `- Role: \`${runtime.role}\` — ${accessSummary}`,
      `- Mode: \`${this.config.mode}\`${this.config.mode === "acp" ? ` (connected: \`${connected}\`, pid: \`${pid ?? "none"}\`)` : ""}`,
      `- Session ID: \`${runtime.sessionId ?? "none"}\``,
      `- Model: \`${runtime.activeModel ?? "CLI default"}\``,
      `- Reasoning effort: \`${runtime.activeReasoningEffort ?? "CLI default"}\``,
      `- Context tier: \`${runtime.activeContextTier ?? "CLI default"}\``,
      `- Allow all: \`${runtime.permissions.allowAll}\``,
      `- Busy: \`${runtime.busy}\``,
      `- Queue length: \`${runtime.queue.length}\``,
      `- Processed turns: \`${runtime.processedCount}\``,
    ];
    if (runtime.lastError) {
      lines.push(`- Last error: ${runtime.lastError.slice(0, 200)}`);
    }
    if (runtime.permissions.canViewAllUsers && this.userRuntimes.size > 1) {
      const userList = Array.from(this.userRuntimes.values())
        .map((u) => `\`${u.userId}\` (${u.role}, session: \`${u.sessionId ?? "pending"}\`)`)
        .join(", ");
      lines.push(`- Users (${this.userRuntimes.size}): ${userList}`);
    }
    await this.safeSendReply(event.channel_id, lines.join("\n"), event.id);
  }

  private async executeApplySettings(runtime: UserRuntime): Promise<void> {
    if (!runtime.acpClient) {
      return;
    }
    await runtime.acpClient.applyModelSettings({
      model: runtime.activeModel,
      reasoningEffort: runtime.activeReasoningEffort,
      contextTier: runtime.activeContextTier,
    });
  }

  private async executeReset(runtime: UserRuntime, event: DiscordEventRecord): Promise<void> {
    let newSessionId: string;
    if (this.config.mode === "acp" && runtime.acpClient) {
      newSessionId = await runtime.acpClient.resetSession();
      runtime.sessionId = newSessionId;
      this.persistAllSessions();
    } else {
      newSessionId = randomUUID();
      runtime.sessionId = newSessionId;
      this.persistAllSessions();
    }
    runtime.lastError = null;
    this.log(`[user:${runtime.userId}] Rotated Copilot bridge session to ${newSessionId}`);
    await this.safeSendReply(
      event.channel_id,
      `Started a fresh Copilot session: \`${newSessionId}\`.`,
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
      image: runtime.permissions.sandbox.image,
      network: runtime.permissions.sandbox.network,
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

  private async executePrompt(
    runtime: UserRuntime,
    event: DiscordEventRecord,
    cleanedText: string,
  ): Promise<void> {
    if (this.config.mode === "acp" && runtime.acpClient) {
      await this.executePromptViaAcp(runtime, event, cleanedText);
      return;
    }

    if (!runtime.sessionId) {
      runtime.sessionId = randomUUID();
      this.persistAllSessions();
    }

    // Best-effort typing indicator immediately and every ~8s
    const triggerTypingSafe = () => {
      void this.client.triggerTyping(event.channel_id).catch(() => {});
    };
    triggerTypingSafe();
    const typingTimer = setInterval(triggerTypingSafe, this.typingIntervalMs);

    const abortController = new AbortController();

    const progress = new TurnProgressTracker({
      client: this.client,
      channelId: event.channel_id,
      triggerMessageId: event.id,
      intervalMs: this.config.progressIntervalMs,
      tokenProvider: this.tokenProvider,
      onMessageCreated: (msgId) =>
        this.registerActiveProgress(event.channel_id, msgId, runtime.userId),
      onLog: (m) => this.log(`[user:${runtime.userId}] ${m}`),
    });
    const activeTurn: ActivePromptTurn = {
      channelId: event.channel_id,
      abortController,
      progress,
      interrupted: false,
      cleanupPromise: null,
    };
    runtime.activeTurn = activeTurn;
    progress.start();

    const invocation = resolveCopilotCliInvocation(
      this.config.cliPath,
      process.platform,
      this.baseEnv,
    );
    const cwd = this.ensureUserWorkingDir(runtime.permissions);
    const prompt = formatBridgePrompt(
      event,
      cleanedText,
      runtime.role,
      runtime.permissions.sandboxMode,
    );
    const cliArgs = [
      ...invocation.prefixArgs,
      ...buildCopilotCliArgs({
        sessionId: runtime.sessionId,
        prompt,
        model: runtime.activeModel,
        reasoningEffort: runtime.activeReasoningEffort,
        contextTier: runtime.activeContextTier,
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

    try {
      const result = await this.cliRunner({
        command: invocation.command,
        args: cliArgs,
        cwd,
        env: childEnv,
        timeoutMs: this.config.timeoutMs,
        signal: abortController.signal,
      });

      if (activeTurn.interrupted) {
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        return;
      }

      const progressMessageId = await progress.finish();

      runtime.lastRunAt = new Date().toISOString();
      runtime.processedCount += 1;

      if (this.disposed) {
        return;
      }

      if (result.timedOut) {
        const timeoutSeconds = Math.round(this.config.timeoutMs / 1000);
        const msg = `Copilot CLI timed out after ${timeoutSeconds}s.`;
        runtime.lastError = msg;
        this.log(`[user:${runtime.userId}] ${msg}`);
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
        runtime.lastError = msg;
        this.log(`[user:${runtime.userId}] ${msg}`);
        void this.client.addReaction(event.channel_id, event.id, "❌").catch(() => {});
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [`⚠️ ${msg}`]);
        return;
      }

      runtime.lastError = null;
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
      if (activeTurn.interrupted) {
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        return;
      }
      const progressMessageId = await progress.finish();
      if (this.disposed) {
        return;
      }
      runtime.lastRunAt = new Date().toISOString();
      runtime.processedCount += 1;
      const safeErr = redactToken(
        err instanceof Error ? err.message : String(err),
        this.tokenProvider?.(),
      ).slice(0, 300);
      const msg = `Failed to run Copilot CLI: ${safeErr}`;
      runtime.lastError = msg;
      this.log(`[user:${runtime.userId}] ${msg}`);
      void this.client.addReaction(event.channel_id, event.id, "❌").catch(() => {});
      await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [`⚠️ ${msg}`]);
    } finally {
      await progress.finish();
      clearInterval(typingTimer);
      if (runtime.activeTurn === activeTurn) {
        runtime.activeTurn = null;
      }
    }
  }

  private async executePromptViaAcp(
    runtime: UserRuntime,
    event: DiscordEventRecord,
    cleanedText: string,
  ): Promise<void> {
    if (!runtime.acpClient) {
      return;
    }

    const triggerTypingSafe = () => {
      void this.client.triggerTyping(event.channel_id).catch(() => {});
    };
    triggerTypingSafe();
    const typingTimer = setInterval(triggerTypingSafe, this.typingIntervalMs);

    const abortController = new AbortController();
    const progress = new TurnProgressTracker({
      client: this.client,
      channelId: event.channel_id,
      triggerMessageId: event.id,
      intervalMs: this.config.progressIntervalMs,
      tokenProvider: this.tokenProvider,
      onMessageCreated: (msgId) =>
        this.registerActiveProgress(event.channel_id, msgId, runtime.userId),
      onLog: (m) => this.log(`[user:${runtime.userId}] ${m}`),
    });
    const activeTurn: ActivePromptTurn = {
      channelId: event.channel_id,
      abortController,
      progress,
      interrupted: false,
      cleanupPromise: null,
    };
    runtime.activeTurn = activeTurn;
    progress.start();

    const prompt = formatBridgePrompt(
      event,
      cleanedText,
      runtime.role,
      runtime.permissions.sandboxMode,
    );

    try {
      const result = await runtime.acpClient.prompt(prompt, {
        preferredSessionId: runtime.sessionId,
        timeoutMs: this.config.timeoutMs,
        signal: abortController.signal,
        onProgress: (update) => progress.record(update),
      });

      if (
        runtime.acpClient.currentSessionId &&
        runtime.acpClient.currentSessionId !== runtime.sessionId
      ) {
        runtime.sessionId = runtime.acpClient.currentSessionId;
        this.persistAllSessions();
      }

      if (activeTurn.interrupted || result.cancelled) {
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        return;
      }

      const progressMessageId = await progress.finish();

      runtime.lastRunAt = new Date().toISOString();
      runtime.processedCount += 1;

      if (this.disposed) {
        return;
      }

      if (result.timedOut) {
        const timeoutSeconds = Math.round(this.config.timeoutMs / 1000);
        const msg = `Copilot ACP timed out after ${timeoutSeconds}s.`;
        runtime.lastError = msg;
        this.log(`[user:${runtime.userId}] ${msg}`);
        void this.client.addReaction(event.channel_id, event.id, "❌").catch(() => {});
        await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [`⚠️ ${msg}`]);
        return;
      }

      runtime.lastError = null;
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
      if (activeTurn.interrupted) {
        await (activeTurn.cleanupPromise ?? this.deleteInterruptedProgress(activeTurn));
        return;
      }
      const progressMessageId = await progress.finish();
      if (this.disposed) {
        return;
      }
      runtime.lastRunAt = new Date().toISOString();
      runtime.processedCount += 1;
      const safeErr = redactToken(
        err instanceof Error ? err.message : String(err),
        this.tokenProvider?.(),
      ).slice(0, 300);
      const msg = `Failed to run Copilot ACP: ${safeErr}`;
      runtime.lastError = msg;
      this.log(`[user:${runtime.userId}] ${msg}`);
      void this.client.addReaction(event.channel_id, event.id, "❌").catch(() => {});
      await this.postFinalChunks(event.channel_id, event.id, progressMessageId, [`⚠️ ${msg}`]);
    } finally {
      await progress.finish();
      clearInterval(typingTimer);
      if (runtime.activeTurn === activeTurn) {
        runtime.activeTurn = null;
      }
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
            await this.safeSendReply(channelId, chunks[i], i === 0 ? triggerMessageId : undefined);
          }
          return;
        }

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
      } finally {
        this.unregisterActiveProgress(progressMessageId);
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
