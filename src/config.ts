import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getProjectRoot } from "./paths.js";

export { getProjectRoot };

export const DEFAULT_DISCORD_API_BASE_URL = "https://discord.com/api/v10";
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 3847;
export const DEFAULT_EVENT_BUFFER_SIZE = 500;
export const DEFAULT_COPILOT_BRIDGE_TIMEOUT_MS = 0;
export const DEFAULT_COPILOT_BRIDGE_MAX_QUEUE = 20;
export const DEFAULT_COPILOT_BRIDGE_PROGRESS_INTERVAL_MS = 5_000;

const PLACEHOLDER_TOKENS = new Set([
  "your_discord_bot_token_here",
  "your-bot-token-here",
  "changeme",
]);

export const VALID_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningEffort = (typeof VALID_REASONING_EFFORTS)[number];

export const VALID_CONTEXT_TIERS = ["default", "long_context"] as const;

export type ContextTier = (typeof VALID_CONTEXT_TIERS)[number];

export const VALID_BRIDGE_MODES = ["acp", "cli"] as const;

export type CopilotBridgeMode = (typeof VALID_BRIDGE_MODES)[number];

export const VALID_USER_ROLES = ["admin", "user"] as const;

export type UserRole = (typeof VALID_USER_ROLES)[number];

export const VALID_SANDBOX_MODES = ["docker", "none"] as const;

export type SandboxMode = (typeof VALID_SANDBOX_MODES)[number];

export const VALID_SANDBOX_DOCKER_BACKENDS = ["desktop", "wsl"] as const;

export type SandboxDockerBackend = (typeof VALID_SANDBOX_DOCKER_BACKENDS)[number];

export const VALID_SANDBOX_WORKSPACE_MODES = ["host", "volume"] as const;

export type SandboxWorkspaceMode = (typeof VALID_SANDBOX_WORKSPACE_MODES)[number];

export const DEFAULT_USER_AVAILABLE_TOOLS: readonly string[] = ["sql"];

export const DEFAULT_USER_DENY_TOOLS: readonly string[] = [
  "shell",
  "write",
  "read",
  "memory",
  "url",
  "computer-use",
  "browser-use",
  "discord",
  "github-mcp-server",
];

export const DEFAULT_USER_DISABLED_MCPS: readonly string[] = [
  "computer-use",
  "browser-use",
  "discord",
];

export type TokenSource = "env" | "dotenv" | "missing";

export interface CopilotBridgeConfig {
  enabled: boolean;
  mode: CopilotBridgeMode;
  /** The Copilot manager main Teto started. Set at runtime, not from settings. */
  acpDaemonUrl?: string;
  acpDaemonToken?: string;
  allowedUserIds: string[];
  userRoles?: Record<string, UserRole>;
  channelIds: string[];
  mentionsOnly: boolean;
  sessionId?: string;
  sessionIdFilePath: string;
  sessionsFilePath?: string;
  activeProgressFilePath?: string;
  pendingNukesFilePath?: string;
  schedulesFilePath?: string;
  /** Background jobs: requests stay open while tracked work runs (default on). */
  jobsEnabled?: boolean;
  jobsFilePath?: string;
  /** "augment" adds Teto's tracked run_command next to the built-in shell; "replace" also denies the built-in shell. */
  jobsAdminShell?: "augment" | "replace";
  jobsPowershellPath?: string;
  /** Per-user `!instructions` files (feature is off when unset). */
  instructionsDir?: string;
  /** Extra Copilot instruction folder(s) loaded by admin workers only. */
  adminInstructionsDir?: string;
  httpBaseUrl?: string;
  sandboxRootDir?: string;
  sandboxMode?: SandboxMode;
  sandboxWorkspaceMode?: SandboxWorkspaceMode;
  sandboxDns?: string[];
  sandboxDockerBackend?: SandboxDockerBackend;
  sandboxWslDistro?: string;
  sandboxDockerHost?: string;
  sandboxImage?: string;
  sandboxNetwork?: string;
  sandboxUserNetworks?: Record<string, string>;
  sandboxUserMounts?: Record<string, string[]>;
  sandboxMemory?: string;
  sandboxCpus?: string;
  sandboxPidsLimit?: number;
  sandboxDiskLimitMb?: number;
  settingsFilePath: string;
  cliPath?: string;
  copilotGithubToken?: string;
  cwd: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: ContextTier;
  allowAll: boolean;
  allowAllTools: boolean;
  userAvailableTools?: string[];
  userDenyTools?: string[];
  userDisabledMcps?: string[];
  timeoutMs: number;
  progressIntervalMs: number;
  progressEmoji?: string;
  progressIntroEmoji?: string;
  progressIntroDurationMs?: number;
  progressIntroTexts?: string[];
  maxQueueSize: number;
  interruptOnNewMessage?: boolean;
  nukeBannerFilePath?: string;
  nukeBannerFilePaths?: string[];
  nukeBannerTextFilePath?: string;
  nukeSummaryEnabled?: boolean;
  nukeSummaryModel?: string;
  nukeSummaryPromptFilePath?: string;
  nukeSummaryMaxMessages?: number;
  asrUrl?: string;
  asrFallbackUrl?: string;
  asrModel?: string;
  asrHotwords?: string;
  asrTimeoutMs?: number;
  voiceEnabled?: boolean;
  ttsProvider?: "elvenreader" | "openai";
  elvenreaderUrl?: string;
  elvenreaderToken?: string;
  elvenreaderVoice?: string;
  elvenreaderDelivery?: string;
  ttsUrl?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsInstructions?: string;
  ttsRefAudioPath?: string;
  ttsRefText?: string;
  ttsSpeed?: number;
  ttsTimeoutMs?: number;
  voiceSilenceMs?: number;
  voiceSpeakReplies?: boolean;
  voicePostToText?: boolean;
  voiceAuditToVcChat?: boolean;
  voiceWakeWordEnabled?: boolean;
  voiceWakeWords?: string[];
  voiceFollowupWindowMs?: number;
  voiceCoalesceMs?: number;
  voiceAutoJoin?: boolean;
  voiceAutoLeaveDelayMs?: number;
  voiceDebugRecordEnabled?: boolean;
  voiceDebugRecordDir?: string;
  voiceTtsCacheDir?: string;
  voiceModel?: string;
  voiceReasoningEffort?: ReasoningEffort;
  visionEnabled?: boolean;
  visionHost?: string;
  visionPort?: number;
  visionPublicUrl?: string;
  visionTunnelEnabled?: boolean;
  visionTunnelTarget?: string;
  visionTunnelKeyPath?: string;
  visionTunnelKnownHostsPath?: string;
  visionHiddenIcePrefixes?: string[];
  gpuQueueStatusUrl?: string;
  gpuLabel?: string;
  statusChannelId?: string;
  statusRefreshIntervalMs?: number;
  statusStateFilePath?: string;
}

export interface DiscordMcpConfig {
  botToken?: string;
  tokenSource: TokenSource;
  apiBaseUrl: string;
  requestTimeoutMs: number;
  envFilePath: string;
  httpHost: string;
  httpPort: number;
  gatewayEnabled: boolean;
  gatewayUrl?: string;
  eventBufferSize: number;
  eventStorePath: string | null;
  copilotBridge: CopilotBridgeConfig;
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
}

export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const withoutExport = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\");
      }
    } else {
      const commentIndex = value.indexOf(" #");
      if (commentIndex !== -1) {
        value = value.slice(0, commentIndex).trim();
      }
    }

    result[key] = value;
  }

  return result;
}

function normalizeToken(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const cleaned = raw.trim().replace(/^Bot\s+/i, "").trim();
  if (!cleaned || PLACEHOLDER_TOKENS.has(cleaned.toLowerCase())) {
    return undefined;
  }
  return cleaned;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (["false", "0", "no", "off"].includes(normalized)) {
    return false;
  }
  if (["true", "1", "yes", "on"].includes(normalized)) {
    return true;
  }
  return fallback;
}

export function parseReasoningEffort(raw: string | undefined): ReasoningEffort | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  return (VALID_REASONING_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as ReasoningEffort)
    : undefined;
}

export function parseContextTier(raw: string | undefined): ContextTier | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  return (VALID_CONTEXT_TIERS as readonly string[]).includes(normalized)
    ? (normalized as ContextTier)
    : undefined;
}

export function parseBridgeMode(raw: string | undefined): CopilotBridgeMode {
  if (!raw) {
    return "acp";
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "cli" ? "cli" : "acp";
}

export function parseUserRole(raw: string | undefined): UserRole | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  return (VALID_USER_ROLES as readonly string[]).includes(normalized)
    ? (normalized as UserRole)
    : undefined;
}

export function parseSandboxMode(raw: string | undefined): SandboxMode {
  if (!raw) {
    return "docker";
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "none" ? "none" : "docker";
}

export function parseSandboxDockerBackend(raw: string | undefined): SandboxDockerBackend {
  if (!raw) {
    return "desktop";
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "wsl" ? "wsl" : "desktop";
}

export function parseSandboxWorkspaceMode(raw: string | undefined): SandboxWorkspaceMode {
  if (!raw) {
    return "host";
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "volume" ? "volume" : "host";
}

export function parseUserRoles(raw: string | undefined): Record<string, UserRole> {
  const roles: Record<string, UserRole> = {};
  if (!raw || !raw.trim()) {
    return roles;
  }

  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [userId, roleVal] of Object.entries(parsed)) {
          const cleanId = userId.trim();
          const role = typeof roleVal === "string" ? parseUserRole(roleVal) : undefined;
          if (cleanId && role) {
            roles[cleanId] = role;
          }
        }
      }
    } catch {
      // Fail closed on malformed JSON
    }
    return roles;
  }

  for (const entry of trimmed.split(",")) {
    const part = entry.trim();
    if (!part) continue;
    const sep = part.indexOf(":");
    if (sep <= 0) continue;
    const userId = part.slice(0, sep).trim();
    const role = parseUserRole(part.slice(sep + 1));
    if (userId && role) {
      roles[userId] = role;
    }
  }

  return roles;
}

export function parsePerUserStringMap(raw: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw || !raw.trim()) {
    return result;
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [userId, val] of Object.entries(parsed)) {
          const cleanId = userId.trim();
          const cleanVal = typeof val === "string" ? val.trim() : "";
          if (cleanId && cleanVal) {
            result[cleanId] = cleanVal;
          }
        }
      }
    } catch {
      // Fail closed on malformed JSON
    }
    return result;
  }

  for (const entry of trimmed.split(",")) {
    const part = entry.trim();
    if (!part) continue;
    const sep = part.indexOf(":");
    if (sep <= 0) continue;
    const userId = part.slice(0, sep).trim();
    const val = part.slice(sep + 1).trim();
    if (userId && val) {
      result[userId] = val;
    }
  }
  return result;
}

export function parsePerUserStringListMap(raw: string | undefined): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  if (!raw || !raw.trim()) {
    return result;
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [userId, val] of Object.entries(parsed)) {
          const cleanId = userId.trim();
          if (!cleanId) continue;
          if (Array.isArray(val)) {
            const list = val
              .filter((v): v is string => typeof v === "string")
              .map((v) => v.trim())
              .filter(Boolean);
            if (list.length > 0) {
              result[cleanId] = list;
            }
          } else if (typeof val === "string" && val.trim()) {
            result[cleanId] = [val.trim()];
          }
        }
      }
    } catch {
      // Fail closed on malformed JSON
    }
  }
  return result;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function resolveEventStorePath(raw: string | undefined): string | null {
  if (raw === undefined) {
    return path.join(getProjectRoot(), ".data", "events.json");
  }
  const trimmed = raw.trim();
  if (!trimmed || ["none", "false", "off", "null"].includes(trimmed.toLowerCase())) {
    return null;
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(getProjectRoot(), trimmed);
}

function normalizeBaseUrl(raw: string | undefined): string {
  const candidate = raw?.trim();
  if (!candidate) {
    return DEFAULT_DISCORD_API_BASE_URL;
  }
  return candidate.replace(/\/+$/, "");
}

export function loadConfig(options: LoadConfigOptions = {}): DiscordMcpConfig {
  const env = options.env ?? process.env;
  const envFilePath =
    options.envFilePath ??
    (env.DISCORD_ENV_FILE !== undefined
      ? env.DISCORD_ENV_FILE
      : path.join(getProjectRoot(), ".env"));

  let dotenvValues: Record<string, string> = {};
  if (envFilePath && existsSync(envFilePath)) {
    try {
      const content = readFileSync(envFilePath, "utf8");
      dotenvValues = parseEnvFile(content);
    } catch {
      // Do not fail server startup if .env cannot be read; missing token error will guide the user.
      dotenvValues = {};
    }
  }

  const envToken = normalizeToken(env.DISCORD_BOT_TOKEN);
  const dotenvToken = normalizeToken(dotenvValues.DISCORD_BOT_TOKEN);

  let botToken: string | undefined;
  let tokenSource: TokenSource;
  if (envToken) {
    botToken = envToken;
    tokenSource = "env";
  } else if (dotenvToken) {
    botToken = dotenvToken;
    tokenSource = "dotenv";
  } else {
    botToken = undefined;
    tokenSource = "missing";
  }

  const apiBaseUrl = normalizeBaseUrl(
    env.DISCORD_API_BASE_URL ?? dotenvValues.DISCORD_API_BASE_URL,
  );
  const requestTimeoutMs = parsePositiveInt(
    env.DISCORD_REQUEST_TIMEOUT_MS ?? dotenvValues.DISCORD_REQUEST_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const httpHost =
    (env.DISCORD_MCP_HOST ?? dotenvValues.DISCORD_MCP_HOST)?.trim() || DEFAULT_HTTP_HOST;
  const httpPort = parsePort(
    env.DISCORD_MCP_PORT ?? dotenvValues.DISCORD_MCP_PORT,
    DEFAULT_HTTP_PORT,
  );
  const gatewayEnabled = parseBoolean(
    env.DISCORD_GATEWAY_ENABLED ?? dotenvValues.DISCORD_GATEWAY_ENABLED,
    true,
  );
  const rawGatewayUrl = (env.DISCORD_GATEWAY_URL ?? dotenvValues.DISCORD_GATEWAY_URL)?.trim();
  const gatewayUrl = rawGatewayUrl || undefined;
  const eventBufferSize = parsePositiveInt(
    env.DISCORD_EVENT_BUFFER_SIZE ?? dotenvValues.DISCORD_EVENT_BUFFER_SIZE,
    DEFAULT_EVENT_BUFFER_SIZE,
  );
  const eventStorePath = resolveEventStorePath(
    env.DISCORD_EVENT_STORE_PATH !== undefined
      ? env.DISCORD_EVENT_STORE_PATH
      : dotenvValues.DISCORD_EVENT_STORE_PATH,
  );

  const readSetting = (key: string): string | undefined =>
    env[key] !== undefined ? env[key] : dotenvValues[key];

  const rawSessionFile = readSetting("COPILOT_BRIDGE_SESSION_FILE")?.trim();
  const sessionIdFilePath = rawSessionFile
    ? path.isAbsolute(rawSessionFile)
      ? rawSessionFile
      : path.resolve(getProjectRoot(), rawSessionFile)
    : path.join(getProjectRoot(), ".data", "copilot-session-id");

  const rawSessionsFile = readSetting("COPILOT_BRIDGE_SESSIONS_FILE")?.trim();
  const sessionsFilePath = rawSessionsFile
    ? path.isAbsolute(rawSessionsFile)
      ? rawSessionsFile
      : path.resolve(getProjectRoot(), rawSessionsFile)
    : path.join(getProjectRoot(), ".data", "copilot-sessions.json");

  const rawActiveProgressFile = readSetting("COPILOT_BRIDGE_ACTIVE_PROGRESS_FILE")?.trim();
  const activeProgressFilePath = rawActiveProgressFile
    ? path.isAbsolute(rawActiveProgressFile)
      ? rawActiveProgressFile
      : path.resolve(getProjectRoot(), rawActiveProgressFile)
    : path.join(getProjectRoot(), ".data", "active-progress.json");

  const rawPendingNukesFile = readSetting("COPILOT_BRIDGE_PENDING_NUKES_FILE")?.trim();
  const pendingNukesFilePath = rawPendingNukesFile
    ? path.isAbsolute(rawPendingNukesFile)
      ? rawPendingNukesFile
      : path.resolve(getProjectRoot(), rawPendingNukesFile)
    : path.join(getProjectRoot(), ".data", "pending-nukes.json");

  const rawSchedulesFile = readSetting("COPILOT_BRIDGE_SCHEDULES_FILE")?.trim();
  const schedulesFilePath = rawSchedulesFile
    ? path.isAbsolute(rawSchedulesFile)
      ? rawSchedulesFile
      : path.resolve(getProjectRoot(), rawSchedulesFile)
    : path.join(getProjectRoot(), ".data", "schedules.json");

  const rawSandboxDir = readSetting("COPILOT_BRIDGE_SANDBOX_DIR")?.trim();
  const sandboxRootDir = rawSandboxDir
    ? path.isAbsolute(rawSandboxDir)
      ? rawSandboxDir
      : path.resolve(getProjectRoot(), rawSandboxDir)
    : path.join(getProjectRoot(), ".data", "sandboxes");

  const rawSettingsFile = readSetting("COPILOT_BRIDGE_SETTINGS_FILE")?.trim();
  const settingsFilePath = rawSettingsFile
    ? path.isAbsolute(rawSettingsFile)
      ? rawSettingsFile
      : path.resolve(getProjectRoot(), rawSettingsFile)
    : path.join(getProjectRoot(), ".data", "copilot-bridge-settings.json");

  const rawBridgeCwd = readSetting("COPILOT_BRIDGE_CWD")?.trim();
  const bridgeCwd = rawBridgeCwd
    ? path.isAbsolute(rawBridgeCwd)
      ? rawBridgeCwd
      : path.resolve(getProjectRoot(), rawBridgeCwd)
    : getProjectRoot();

  const rawAllowedIds = parseCsvList(readSetting("COPILOT_BRIDGE_ALLOWED_USER_IDS"));
  const rawAdminIds = parseCsvList(readSetting("COPILOT_BRIDGE_ADMIN_USER_IDS"));
  const rawUserRolesSetting = readSetting("COPILOT_BRIDGE_USER_ROLES");
  const explicitUserRoles = parseUserRoles(rawUserRolesSetting);
  const hasExplicitRoleConfig =
    Boolean(rawUserRolesSetting && rawUserRolesSetting.trim().length > 0) ||
    rawAdminIds.length > 0;

  const userRoles: Record<string, UserRole> = {};
  for (const [userId, role] of Object.entries(explicitUserRoles)) {
    userRoles[userId] = role;
  }
  for (const adminId of rawAdminIds) {
    userRoles[adminId] = "admin";
  }
  for (const userId of rawAllowedIds) {
    if (!(userId in userRoles)) {
      // Backwards compatibility: if no explicit role config exists, legacy ALLOWED_USER_IDS are admins;
      // once role config is present, unspecified users fail closed to the restricted "user" role.
      userRoles[userId] = hasExplicitRoleConfig ? "user" : "admin";
    }
  }
  const allowedUserIds = Object.keys(userRoles);

  const rawUserAvailableTools = readSetting("COPILOT_BRIDGE_USER_AVAILABLE_TOOLS");
  const userAvailableTools =
    rawUserAvailableTools !== undefined
      ? parseCsvList(rawUserAvailableTools)
      : [...DEFAULT_USER_AVAILABLE_TOOLS];

  const rawUserDenyTools = readSetting("COPILOT_BRIDGE_USER_DENY_TOOLS");
  const userDenyTools =
    rawUserDenyTools !== undefined
      ? parseCsvList(rawUserDenyTools)
      : [...DEFAULT_USER_DENY_TOOLS];

  const rawUserDisabledMcps = readSetting("COPILOT_BRIDGE_USER_DISABLED_MCPS");
  const userDisabledMcps =
    rawUserDisabledMcps !== undefined
      ? parseCsvList(rawUserDisabledMcps)
      : [...DEFAULT_USER_DISABLED_MCPS];

  const copilotBridge: CopilotBridgeConfig = {
    enabled: parseBoolean(readSetting("COPILOT_BRIDGE_ENABLED"), false),
    mode: parseBridgeMode(readSetting("COPILOT_BRIDGE_MODE")),
    allowedUserIds,
    userRoles,
    channelIds: parseCsvList(readSetting("COPILOT_BRIDGE_CHANNEL_IDS")),
    mentionsOnly: parseBoolean(readSetting("COPILOT_BRIDGE_MENTIONS_ONLY"), true),
    sessionId: readSetting("COPILOT_BRIDGE_SESSION_ID")?.trim() || undefined,
    sessionIdFilePath,
    sessionsFilePath,
    activeProgressFilePath,
    pendingNukesFilePath,
    schedulesFilePath,
    jobsEnabled: parseBoolean(readSetting("COPILOT_BRIDGE_JOBS_ENABLED"), true),
    jobsFilePath: (() => {
      const raw = readSetting("COPILOT_BRIDGE_JOBS_FILE")?.trim();
      if (!raw) return path.join(getProjectRoot(), ".data", "jobs.json");
      return path.isAbsolute(raw) ? raw : path.resolve(getProjectRoot(), raw);
    })(),
    jobsAdminShell:
      readSetting("COPILOT_BRIDGE_JOBS_ADMIN_SHELL")?.trim().toLowerCase() === "replace" ? "replace" : "augment",
    jobsPowershellPath: readSetting("COPILOT_BRIDGE_JOBS_POWERSHELL")?.trim() || undefined,
    instructionsDir: (() => {
      const raw = readSetting("COPILOT_BRIDGE_INSTRUCTIONS_DIR")?.trim();
      return raw ? path.resolve(getProjectRoot(), raw) : path.join(getProjectRoot(), ".data", "instructions");
    })(),
    adminInstructionsDir: readSetting("COPILOT_BRIDGE_ADMIN_INSTRUCTIONS_DIR")?.trim() || undefined,
    httpBaseUrl: `http://${httpHost}:${httpPort}`,
    sandboxRootDir,
    sandboxMode: parseSandboxMode(readSetting("COPILOT_BRIDGE_SANDBOX_MODE")),
    sandboxWorkspaceMode: parseSandboxWorkspaceMode(
      readSetting("COPILOT_BRIDGE_SANDBOX_WORKSPACE_MODE"),
    ),
    sandboxDns: parseCsvList(readSetting("COPILOT_BRIDGE_SANDBOX_DNS")),
    sandboxDockerBackend: parseSandboxDockerBackend(
      readSetting("COPILOT_BRIDGE_SANDBOX_DOCKER_BACKEND"),
    ),
    sandboxWslDistro: readSetting("COPILOT_BRIDGE_SANDBOX_WSL_DISTRO")?.trim() || "Ubuntu",
    sandboxDockerHost: readSetting("COPILOT_BRIDGE_SANDBOX_DOCKER_HOST")?.trim() || undefined,
    sandboxImage: readSetting("COPILOT_BRIDGE_SANDBOX_IMAGE")?.trim() || "magic-maid-sandbox:latest",
    sandboxNetwork: readSetting("COPILOT_BRIDGE_SANDBOX_NETWORK")?.trim() || "none",
    sandboxUserNetworks: parsePerUserStringMap(readSetting("COPILOT_BRIDGE_SANDBOX_USER_NETWORKS")),
    sandboxUserMounts: parsePerUserStringListMap(readSetting("COPILOT_BRIDGE_SANDBOX_USER_MOUNTS")),
    sandboxMemory: readSetting("COPILOT_BRIDGE_SANDBOX_MEMORY")?.trim() || "2g",
    sandboxCpus: readSetting("COPILOT_BRIDGE_SANDBOX_CPUS")?.trim() || "2",
    sandboxPidsLimit: parsePositiveInt(readSetting("COPILOT_BRIDGE_SANDBOX_PIDS_LIMIT"), 256),
    sandboxDiskLimitMb: parsePositiveInt(readSetting("COPILOT_BRIDGE_SANDBOX_DISK_LIMIT_MB"), 1024),
    settingsFilePath,
    cliPath: readSetting("COPILOT_BRIDGE_CLI_PATH")?.trim() || undefined,
    copilotGithubToken: normalizeToken(readSetting("COPILOT_GITHUB_TOKEN")),
    cwd: bridgeCwd,
    model: readSetting("COPILOT_BRIDGE_MODEL")?.trim() || undefined,
    reasoningEffort: parseReasoningEffort(readSetting("COPILOT_BRIDGE_REASONING_EFFORT")),
    contextTier: parseContextTier(readSetting("COPILOT_BRIDGE_CONTEXT_TIER")),
    allowAll: parseBoolean(readSetting("COPILOT_BRIDGE_ALLOW_ALL"), false),
    allowAllTools: parseBoolean(readSetting("COPILOT_BRIDGE_ALLOW_ALL_TOOLS"), true),
    userAvailableTools,
    userDenyTools,
    userDisabledMcps,
    timeoutMs: parseNonNegativeInt(
      readSetting("COPILOT_BRIDGE_TIMEOUT_MS"),
      DEFAULT_COPILOT_BRIDGE_TIMEOUT_MS,
    ),
    progressIntervalMs: parseNonNegativeInt(
      readSetting("COPILOT_BRIDGE_PROGRESS_INTERVAL_MS"),
      DEFAULT_COPILOT_BRIDGE_PROGRESS_INTERVAL_MS,
    ),
    progressEmoji: readSetting("COPILOT_BRIDGE_PROGRESS_EMOJI")?.trim() || undefined,
    progressIntroEmoji: readSetting("COPILOT_BRIDGE_PROGRESS_INTRO_EMOJI")?.trim() || undefined,
    progressIntroDurationMs: parseNonNegativeInt(
      readSetting("COPILOT_BRIDGE_PROGRESS_INTRO_MS"),
      1_800,
    ),
    progressIntroTexts: (() => {
      const filePathRaw = readSetting("COPILOT_BRIDGE_PROGRESS_INTRO_TEXT_FILE")?.trim();
      let raw = readSetting("COPILOT_BRIDGE_PROGRESS_INTRO_TEXT");
      if (filePathRaw) {
        const resolved = path.isAbsolute(filePathRaw)
          ? filePathRaw
          : path.resolve(getProjectRoot(), filePathRaw);
        try {
          if (existsSync(resolved)) {
            raw = readFileSync(resolved, "utf8");
          }
        } catch {
          // Fall back to inline COPILOT_BRIDGE_PROGRESS_INTRO_TEXT if file cannot be read
        }
      }
      if (!raw) return undefined;
      const lines = raw
        .split(/\||\r?\n/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0 && !entry.startsWith("#"));
      return lines.length > 0 ? lines : undefined;
    })(),
    maxQueueSize: parsePositiveInt(
      readSetting("COPILOT_BRIDGE_MAX_QUEUE"),
      DEFAULT_COPILOT_BRIDGE_MAX_QUEUE,
    ),
    interruptOnNewMessage: parseBoolean(
      readSetting("COPILOT_BRIDGE_INTERRUPT_ON_NEW_MESSAGE"),
      true,
    ),
    nukeBannerFilePaths: (() => {
      const entries = parseCsvList(readSetting("COPILOT_BRIDGE_NUKE_BANNER_FILE"));
      if (entries.length === 0) return undefined;
      return entries.map((entry) =>
        path.isAbsolute(entry) ? entry : path.resolve(getProjectRoot(), entry),
      );
    })(),
    nukeBannerFilePath: (() => {
      const entries = parseCsvList(readSetting("COPILOT_BRIDGE_NUKE_BANNER_FILE"));
      if (entries.length === 0) return undefined;
      const first = entries[0];
      return path.isAbsolute(first) ? first : path.resolve(getProjectRoot(), first);
    })(),
    nukeBannerTextFilePath: (() => {
      const raw = readSetting("COPILOT_BRIDGE_NUKE_BANNER_TEXT_FILE")?.trim();
      if (!raw) return undefined;
      return path.isAbsolute(raw) ? raw : path.resolve(getProjectRoot(), raw);
    })(),
    nukeSummaryEnabled: parseBoolean(readSetting("COPILOT_BRIDGE_NUKE_SUMMARY_ENABLED"), false),
    nukeSummaryModel: readSetting("COPILOT_BRIDGE_NUKE_SUMMARY_MODEL")?.trim() || "auto",
    nukeSummaryPromptFilePath: (() => {
      const raw = readSetting("COPILOT_BRIDGE_NUKE_SUMMARY_PROMPT_FILE")?.trim();
      if (!raw) return undefined;
      return path.isAbsolute(raw) ? raw : path.resolve(getProjectRoot(), raw);
    })(),
    nukeSummaryMaxMessages: parsePositiveInt(
      readSetting("COPILOT_BRIDGE_NUKE_SUMMARY_MAX_MESSAGES"),
      1000,
    ),
    asrUrl:
      readSetting("COPILOT_BRIDGE_ASR_URL")?.trim() ||
      "http://127.0.0.1:8765/v1/audio/transcriptions",
    asrFallbackUrl: readSetting("COPILOT_BRIDGE_ASR_FALLBACK_URL")?.trim() || undefined,
    asrModel: readSetting("COPILOT_BRIDGE_ASR_MODEL")?.trim() || "Qwen/Qwen3-ASR-0.6B",
    asrHotwords: readSetting("COPILOT_BRIDGE_ASR_HOTWORDS")?.trim() ?? "",
    asrTimeoutMs: parsePositiveInt(readSetting("COPILOT_BRIDGE_ASR_TIMEOUT_MS"), 30_000),
    voiceEnabled: parseBoolean(readSetting("COPILOT_BRIDGE_VOICE_ENABLED"), true),
    ttsProvider: (() => {
      const raw = readSetting("COPILOT_BRIDGE_TTS_PROVIDER")?.trim().toLowerCase();
      if (raw === "openai") return "openai";
      if (raw === "elvenreader") return "elvenreader";
      return readSetting("COPILOT_BRIDGE_ELVENREADER_TOKEN")?.trim() ? "elvenreader" : "openai";
    })(),
    elvenreaderUrl:
      readSetting("COPILOT_BRIDGE_ELVENREADER_URL")?.trim() || "http://127.0.0.1:3950/api/tts",
    elvenreaderToken: readSetting("COPILOT_BRIDGE_ELVENREADER_TOKEN")?.trim() || undefined,
    elvenreaderVoice: readSetting("COPILOT_BRIDGE_ELVENREADER_VOICE")?.trim() || "your-voice-id",
    elvenreaderDelivery: readSetting("COPILOT_BRIDGE_ELVENREADER_DELIVERY")?.trim() || undefined,
    ttsUrl: readSetting("COPILOT_BRIDGE_TTS_URL")?.trim() || undefined,
    ttsModel:
      readSetting("COPILOT_BRIDGE_TTS_MODEL")?.trim() ||
      (readSetting("COPILOT_BRIDGE_ELVENREADER_TOKEN")?.trim() ? "voxcpm" : "omnivoice"),
    ttsVoice: readSetting("COPILOT_BRIDGE_TTS_VOICE")?.trim() || "alloy",
    ttsInstructions:
      readSetting("COPILOT_BRIDGE_TTS_INSTRUCTIONS")?.trim() ||
      "female, teenager, moderate pitch, japanese accent",
    ttsRefAudioPath: (() => {
      const raw = readSetting("COPILOT_BRIDGE_TTS_REF_AUDIO")?.trim();
      if (raw === "none" || raw === "off") return undefined;
      const candidate = raw
        ? path.isAbsolute(raw)
          ? raw
          : path.resolve(getProjectRoot(), raw)
        : path.join(getProjectRoot(), ".data", "teto-voice-ref.wav");
      return existsSync(candidate) ? candidate : undefined;
    })(),
    ttsRefText: (() => {
      const inline = readSetting("COPILOT_BRIDGE_TTS_REF_TEXT")?.trim();
      if (inline) return inline;
      const rawPath = readSetting("COPILOT_BRIDGE_TTS_REF_TEXT_FILE")?.trim();
      const candidate = rawPath
        ? path.isAbsolute(rawPath)
          ? rawPath
          : path.resolve(getProjectRoot(), rawPath)
        : path.join(getProjectRoot(), ".data", "teto-voice-ref.txt");
      try {
        return existsSync(candidate) ? readFileSync(candidate, "utf8").trim() : undefined;
      } catch {
        return undefined;
      }
    })(),
    ttsSpeed: (() => {
      const raw = readSetting("COPILOT_BRIDGE_TTS_SPEED")?.trim();
      if (!raw) return 1.05;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0.5 && n <= 2.0 ? n : 1.05;
    })(),
    ttsTimeoutMs: parsePositiveInt(readSetting("COPILOT_BRIDGE_TTS_TIMEOUT_MS"), 30_000),
    voiceSilenceMs: parsePositiveInt(readSetting("COPILOT_BRIDGE_VOICE_SILENCE_MS"), 250),
    voiceSpeakReplies: parseBoolean(readSetting("COPILOT_BRIDGE_VOICE_SPEAK_REPLIES"), true),
    voicePostToText: parseBoolean(readSetting("COPILOT_BRIDGE_VOICE_POST_TO_TEXT"), false),
    voiceAuditToVcChat: parseBoolean(readSetting("COPILOT_BRIDGE_VOICE_AUDIT_TO_VC_CHAT"), true),
    voiceWakeWordEnabled: parseBoolean(readSetting("COPILOT_BRIDGE_VOICE_WAKE_WORD_ENABLED"), true),
    voiceWakeWords: (() => {
      const raw = readSetting("COPILOT_BRIDGE_VOICE_WAKE_WORDS");
      if (raw !== undefined && raw.trim().length > 0) {
        return parseCsvList(raw);
      }
      return undefined;
    })(),
    voiceFollowupWindowMs: parseNonNegativeInt(
      readSetting("COPILOT_BRIDGE_VOICE_FOLLOWUP_WINDOW_MS"),
      60_000,
    ),
    voiceCoalesceMs: parseNonNegativeInt(readSetting("COPILOT_BRIDGE_VOICE_COALESCE_MS"), 150),
    voiceAutoJoin: parseBoolean(readSetting("COPILOT_BRIDGE_VOICE_AUTO_JOIN"), true),
    voiceAutoLeaveDelayMs: parseNonNegativeInt(
      readSetting("COPILOT_BRIDGE_VOICE_AUTO_LEAVE_DELAY_MS"),
      2_000,
    ),
    voiceDebugRecordEnabled: parseBoolean(
      readSetting("COPILOT_BRIDGE_VOICE_DEBUG_RECORD"),
      true,
    ),
    voiceDebugRecordDir: (() => {
      const raw = readSetting("COPILOT_BRIDGE_VOICE_DEBUG_DIR")?.trim();
      if (!raw) return path.join(getProjectRoot(), ".data", "voice-debug");
      return path.isAbsolute(raw) ? raw : path.resolve(getProjectRoot(), raw);
    })(),
    voiceTtsCacheDir: (() => {
      const raw = readSetting("COPILOT_BRIDGE_VOICE_TTS_CACHE_DIR")?.trim();
      if (raw === "none" || raw === "off") return undefined;
      if (!raw) return path.join(getProjectRoot(), ".data", "tts-cache");
      return path.isAbsolute(raw) ? raw : path.resolve(getProjectRoot(), raw);
    })(),
    voiceModel: readSetting("COPILOT_BRIDGE_VOICE_MODEL")?.trim() || "claude-haiku-5.5",
    voiceReasoningEffort:
      parseReasoningEffort(readSetting("COPILOT_BRIDGE_VOICE_REASONING_EFFORT")) ?? "low",
    visionEnabled: parseBoolean(readSetting("COPILOT_BRIDGE_VISION_ENABLED"), true),
    visionHost: readSetting("COPILOT_BRIDGE_VISION_HOST")?.trim() || "127.0.0.1",
    visionPort: parsePositiveInt(readSetting("COPILOT_BRIDGE_VISION_PORT"), 3849),
    visionPublicUrl: readSetting("COPILOT_BRIDGE_VISION_PUBLIC_URL")?.trim() || undefined,
    visionTunnelEnabled: parseBoolean(readSetting("COPILOT_BRIDGE_VISION_TUNNEL_ENABLED"), true),
    visionTunnelTarget: readSetting("COPILOT_BRIDGE_VISION_TUNNEL_TARGET")?.trim() || undefined,
    visionTunnelKeyPath: readSetting("COPILOT_BRIDGE_VISION_TUNNEL_KEY")?.trim() || undefined,
    visionTunnelKnownHostsPath: readSetting("COPILOT_BRIDGE_VISION_TUNNEL_KNOWN_HOSTS")?.trim() || undefined,
    visionHiddenIcePrefixes: (readSetting("COPILOT_BRIDGE_VISION_HIDDEN_ICE_PREFIXES") ?? "")
      .split(",")
      .map((prefix) => prefix.trim())
      .filter(Boolean),
    gpuQueueStatusUrl: readSetting("COPILOT_BRIDGE_GPU_QUEUE_STATUS_URL")?.trim() || undefined,
    gpuLabel: readSetting("COPILOT_BRIDGE_GPU_LABEL")?.trim() || undefined,
    statusChannelId: readSetting("COPILOT_BRIDGE_STATUS_CHANNEL_ID")?.trim() || undefined,
    statusRefreshIntervalMs: parsePositiveInt(
      readSetting("COPILOT_BRIDGE_STATUS_INTERVAL_MS"),
      30_000,
    ),
    statusStateFilePath: path.join(path.dirname(sessionIdFilePath), "status-dashboard.json"),
  };

  return {
    botToken,
    tokenSource,
    apiBaseUrl,
    requestTimeoutMs,
    envFilePath,
    httpHost,
    httpPort,
    gatewayEnabled,
    gatewayUrl,
    eventBufferSize,
    eventStorePath,
    copilotBridge,
  };
}

export function redactToken(text: string, token?: string): string {
  let sanitized = text;
  if (token && token.length >= 6) {
    sanitized = sanitized.split(token).join("[REDACTED]");
  }
  sanitized = sanitized.replace(/Bot\s+[A-Za-z0-9._-]{20,}/g, "Bot [REDACTED]");
  sanitized = sanitized.replace(/github_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED_GITHUB_PAT]");
  return sanitized;
}
