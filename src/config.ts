import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_DISCORD_API_BASE_URL = "https://discord.com/api/v10";
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 3847;
export const DEFAULT_EVENT_BUFFER_SIZE = 500;
export const DEFAULT_COPILOT_BRIDGE_TIMEOUT_MS = 300_000;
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

export type TokenSource = "env" | "dotenv" | "missing";

export interface CopilotBridgeConfig {
  enabled: boolean;
  mode: CopilotBridgeMode;
  allowedUserIds: string[];
  channelIds: string[];
  mentionsOnly: boolean;
  sessionId?: string;
  sessionIdFilePath: string;
  settingsFilePath: string;
  cliPath?: string;
  cwd: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: ContextTier;
  allowAll: boolean;
  allowAllTools: boolean;
  timeoutMs: number;
  progressIntervalMs: number;
  maxQueueSize: number;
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

export function getProjectRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..");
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

  const copilotBridge: CopilotBridgeConfig = {
    enabled: parseBoolean(readSetting("COPILOT_BRIDGE_ENABLED"), false),
    mode: parseBridgeMode(readSetting("COPILOT_BRIDGE_MODE")),
    allowedUserIds: parseCsvList(readSetting("COPILOT_BRIDGE_ALLOWED_USER_IDS")),
    channelIds: parseCsvList(readSetting("COPILOT_BRIDGE_CHANNEL_IDS")),
    mentionsOnly: parseBoolean(readSetting("COPILOT_BRIDGE_MENTIONS_ONLY"), true),
    sessionId: readSetting("COPILOT_BRIDGE_SESSION_ID")?.trim() || undefined,
    sessionIdFilePath,
    settingsFilePath,
    cliPath: readSetting("COPILOT_BRIDGE_CLI_PATH")?.trim() || undefined,
    cwd: bridgeCwd,
    model: readSetting("COPILOT_BRIDGE_MODEL")?.trim() || undefined,
    reasoningEffort: parseReasoningEffort(readSetting("COPILOT_BRIDGE_REASONING_EFFORT")),
    contextTier: parseContextTier(readSetting("COPILOT_BRIDGE_CONTEXT_TIER")),
    allowAll: parseBoolean(readSetting("COPILOT_BRIDGE_ALLOW_ALL"), false),
    allowAllTools: parseBoolean(readSetting("COPILOT_BRIDGE_ALLOW_ALL_TOOLS"), true),
    timeoutMs: parsePositiveInt(
      readSetting("COPILOT_BRIDGE_TIMEOUT_MS"),
      DEFAULT_COPILOT_BRIDGE_TIMEOUT_MS,
    ),
    progressIntervalMs: parseNonNegativeInt(
      readSetting("COPILOT_BRIDGE_PROGRESS_INTERVAL_MS"),
      DEFAULT_COPILOT_BRIDGE_PROGRESS_INTERVAL_MS,
    ),
    maxQueueSize: parsePositiveInt(
      readSetting("COPILOT_BRIDGE_MAX_QUEUE"),
      DEFAULT_COPILOT_BRIDGE_MAX_QUEUE,
    ),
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
  return sanitized;
}
