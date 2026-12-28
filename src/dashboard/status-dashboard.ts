import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { z } from "zod";
import type { PersistedThreadSession } from "../bridge/store.js";
import type { CopilotModel } from "../models/model-catalog.js";
import { formatAvailableModelsList, formatModelOptions, type ModelDisplay } from "../models/model-controller.js";
import { VALID_CONTEXT_TIERS, VALID_REASONING_EFFORTS } from "../core/config.js";
import { atomicWriteFileSync } from "../core/fs-utils.js";
import type { VoiceManagerStatus } from "../voice/voice-manager.js";
import type { CopilotBridgeStatus } from "../bridge/copilot-bridge.js";
import {
  computeMonthlyProjection,
  fetchGitHubCopilotQuota,
  formatCompactNumber,
  CopilotUsageWorker,
  renderCopilotUsageChart,
  renderUsageBar,
  type CopilotUsageSnapshot,
  type GitHubCopilotQuota,
  type LocalCopilotUsage,
  type MonthlyUsageProjection,
  type UsageChart,
} from "./copilot-usage.js";
import { DiscordApiError, type DiscordClient, type DiscordEmbed } from "../discord/rest-client.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { GatewayStatus, GatewayThreadInfo } from "../discord/gateway.js";
import { formatModelBadge, syncAppEmojis } from "../models/model-badges.js";
import type { DockerSandbox, SandboxUsage } from "../sandbox/docker-sandbox.js";
import { RefreshWindow, type Reading } from "./refresh-window.js";
import { describeContext, readSessionContexts } from "./session-context.js";

const isThisMonth = (usage: LocalCopilotUsage | null) =>
  usage?.dailyMonth[0]?.date.slice(0, 7) === new Date().toISOString().slice(0, 7);

const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
const HEARTBEAT_REFRESH_MS = 5 * 60 * 1000; // Refresh timestamp at least every 5m even if unchanged
const QUOTA_CACHE_TTL_MS = 5 * 60 * 1000; // Poll GitHub account quota at most every 5m
const CHART_CDN_REFRESH_MS = 6 * 60 * 60 * 1000; // Re-upload chart PNG well before Discord's 24h CDN expiry
const STATUS_CHANNEL_TOPIC =
  "Read-only live status page for MagicMaid. New messages posted here are automatically deleted.";

// Discord permission bitflags (BigInt to stay exact past 32 bits)
const PERM_VIEW_CHANNEL = 1n << 10n;
const PERM_SEND_MESSAGES = 1n << 11n;
const PERM_ADD_REACTIONS = 1n << 6n;
const PERM_MANAGE_MESSAGES = 1n << 13n;
const PERM_EMBED_LINKS = 1n << 14n;
const PERM_READ_MESSAGE_HISTORY = 1n << 16n;
const PERM_CREATE_PUBLIC_THREADS = 1n << 35n;
const PERM_CREATE_PRIVATE_THREADS = 1n << 36n;
const PERM_SEND_MESSAGES_IN_THREADS = 1n << 38n;

const LOCKDOWN_DENY_MASK =
  PERM_SEND_MESSAGES |
  PERM_ADD_REACTIONS |
  PERM_CREATE_PUBLIC_THREADS |
  PERM_CREATE_PRIVATE_THREADS |
  PERM_SEND_MESSAGES_IN_THREADS;

const BOT_ALLOW_MASK =
  PERM_VIEW_CHANNEL |
  PERM_SEND_MESSAGES |
  PERM_MANAGE_MESSAGES |
  PERM_EMBED_LINKS |
  PERM_READ_MESSAGE_HISTORY;

const COLOR_OK = 0x2ecc71; // Green — healthy / operational
const COLOR_ACTIVE = 0x3498db; // Blue — healthy & actively working
const COLOR_WARN = 0xf1c40f; // Yellow — warning / partial degradation
const COLOR_DEGRADED = 0xe74c3c; // Red — outage / critical
const COLOR_UNKNOWN = 0x95a5a6;

export interface StatusDashboardDiscordClient {
  getChannel: DiscordClient["getChannel"];
  updateChannel: DiscordClient["updateChannel"];
  getMessages: DiscordClient["getMessages"];
  sendMessage: DiscordClient["sendMessage"];
  editMessage: DiscordClient["editMessage"];
  deleteMessage: DiscordClient["deleteMessage"];
  deleteChannel?: DiscordClient["deleteChannel"];
  listApplicationEmojis?: DiscordClient["listApplicationEmojis"];
  createApplicationEmoji?: DiscordClient["createApplicationEmoji"];
  deleteApplicationEmoji?: DiscordClient["deleteApplicationEmoji"];
}

export interface StatusDashboardProviders {
  getHttpUptimeSeconds: () => number;
  getActiveMcpSessions: () => number;
  getGatewayStatus: () => GatewayStatus;
  getBridgeStatus: () => CopilotBridgeStatus;
  getThreadSessions: () => PersistedThreadSession[];
  /** Every Copilot session each person has used, so credits don't drop when a chat is reset or deleted. */
  getSessionsByUser: () => Record<string, string[]>;
  getSandboxes?: () => ReadonlyArray<Pick<DockerSandbox, "userId" | "readUsage">>;
  getThreadRuntimeStatus: (threadId: string) => {
    connected: boolean;
    pid: number | null;
    busy: boolean;
    queue_length: number;
  } | null;
  getThreadScheduleCount?: (threadId: string) => number;
  getVoiceStatus: () => VoiceManagerStatus;
  getBotRoleIds?: (guildId: string) => readonly string[];
}

export interface StatusDashboardOptions {
  channelId: string;
  stateFilePath?: string;
  refreshIntervalMs?: number;
  client: StatusDashboardDiscordClient;
  providers: StatusDashboardProviders;
  acpDaemonUrl?: string | null;
  acpDaemonToken?: string | null;
  asrHealthUrl?: string | null;
  elvenreaderPingUrl?: string | null;
  gpuQueueStatusUrl?: string | null;
  gpuLabel?: string;
  bannerFilePaths?: readonly string[];
  bannerTextFilePath?: string | null;
  emojiDir?: string;
  usageProvider?: (userSessionIds: Record<string, readonly string[]>) => Promise<CopilotUsageSnapshot>;
  quotaProvider?: typeof fetchGitHubCopilotQuota;
  contextProvider?: typeof readSessionContexts;
  /** Copilot's models, or null while they aren't known. */
  modelsProvider: () => Promise<CopilotModel[] | null>;
  usageChartRenderer?: (projection: MonthlyUsageProjection) => Promise<UsageChart | null>;
  fetchFn?: typeof fetch;
  onLog?: (message: string) => void;
}

const daemonHealth = z.object({
  status: z.literal("ok"),
  uptime_seconds: z.number(),
  connected_workers: z.number(),
  worker_count: z.number(),
  running_turns: z.number(),
});
const asrHealth = z.object({
  status: z.literal("ok"),
  model: z.string().optional(),
  vram_allocated_mb: z.number().optional(),
});
const ttsHealth = z.object({ service: z.string().min(1), version: z.string().optional() });
const gpuHealth = z.object({
  upstream_running: z.array(z.object({ model: z.string().optional() })).nullable(),
  scheduler: z.object({ queued: z.array(z.unknown()).nullable() }),
});

const MODEL_TYPE_LABELS: Record<string, string> = {
  chat: "Chat",
  image: "Image",
  embeddings: "Embeddings",
  completion: "Completion",
  decisions: "Decisions",
};

function buildModelsCard(models: readonly CopilotModel[] | null, display: ModelDisplay): DiscordEmbed {
  if (!models || models.length === 0) {
    return {
      title: "Available Models",
      description: "⚪ Unknown (Copilot's model list couldn't be read; retrying next refresh)",
      color: COLOR_UNKNOWN,
    };
  }
  const unique = [...new Map(models.map((m) => [m.id.toLowerCase(), m])).values()];
  const pickerModels = unique.filter((m) => m.picker && m.type === "chat");
  const [, ...pickerGroups] = formatAvailableModelsList(pickerModels.map((m) => m.id), null, display);
  const efforts = VALID_REASONING_EFFORTS.filter((effort) => pickerModels.some((m) => m.efforts?.includes(effort)));
  const apiOnly = new Map<string, string[]>();
  for (const m of unique) {
    if (m.picker && m.type === "chat") continue;
    const label = MODEL_TYPE_LABELS[m.type] ?? m.type;
    apiOnly.set(label, [...(apiOnly.get(label) ?? []), `\`${m.id}\``]);
  }
  const lines: string[] = [];
  if (pickerGroups.length > 0) {
    lines.push(`**Model picker (${pickerModels.length})**`, ...pickerGroups);
    lines.push(...formatModelOptions(efforts, VALID_CONTEXT_TIERS, display.icons));
  }
  if (apiOnly.size > 0) {
    const count = unique.length - pickerModels.length;
    lines.push(`**API only (${count})**`, ...[...apiOnly].map(([label, ids]) => `- **${label}:** ${ids.join(" · ")}`));
  }
  return {
    title: `Available Models (${unique.length})`,
    description: lines.join("\n").slice(0, 4096),
    color: COLOR_OK,
  };
}

type SandboxReading = { userId: string; usage: Reading<{ running: SandboxUsage | null }> };

function formatBytes(bytes: number): string {
  const mb = bytes / 1024 ** 2;
  // Steps of 10 MB, so small changes don't edit the status message.
  return mb < 1_000 ? `${Math.round(mb / 10) * 10} MB` : `${(mb / 1024).toFixed(1)} GB`;
}

/** Our own ❒ emojis, because text can't have a colour. The second one is shown until they're uploaded. */
const SANDBOX_ICONS = {
  normal: ["sandbox_normal", "🟢"],
  raised: ["sandbox_raised", "🟡"],
  high: ["sandbox_high", "🔴"],
  unknown: ["sandbox_unknown", "⚪"],
} as const;

/** The quoted block under a user's name, and how full the sandbox is (0 to 1, whichever limit is closest). */
function describeSandbox(
  { data }: SandboxReading["usage"],
  emojis: ReadonlyMap<string, string>,
): { lines: string[]; fullness: number } {
  const heading = (level: keyof typeof SANDBOX_ICONS, state: string) => {
    const [emoji, fallback] = SANDBOX_ICONS[level];
    return `> ${emojis.get(emoji) ?? fallback} **Sandbox** · ${state}`;
  };
  if (!data) return { lines: [heading("unknown", "unknown")], fullness: 0 };
  const u = data.running;
  if (!u) return { lines: [heading("unknown", "not running (starts with the next command)")], fullness: 0 };
  const disk = u.diskBytes / u.diskLimitBytes;
  const fullness = Math.max(
    disk,
    u.memoryLimitBytes ? u.memoryBytes / u.memoryLimitBytes : 0,
    u.processLimit ? u.processes / u.processLimit : 0,
  );
  const memoryLimit = u.memoryLimitBytes ? ` / ${formatBytes(u.memoryLimitBytes)}` : "";
  const processLimit = u.processLimit ? ` / ${u.processLimit}` : "";
  return {
    lines: [
      heading(
        fullness >= 0.9 ? "high" : fullness >= 0.75 ? "raised" : "normal",
        `started <t:${Math.floor(Date.parse(u.startedAt) / 1000)}:R>`,
      ),
      `> **Disk:** \`${renderUsageBar(disk * 100, 10)}\` **${Math.round(disk * 100)}%** (\`${formatBytes(u.diskBytes)} / ${formatBytes(u.diskLimitBytes)}\`)`,
      `> **Memory:** \`${formatBytes(u.memoryBytes)}${memoryLimit}\` · **Processes:** \`${u.processes}${processLimit}\``,
    ],
    fullness,
  };
}

/** How long ago something happened, in 2 to 4 characters where possible: "now", "12m", "10h", "3d". */
export function formatAge(iso: string, nowMs = Date.now()): string {
  const minutes = Math.floor((nowMs - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return "?";
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1_440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1_440)}d`;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function isUnknownMessageError(err: unknown): boolean {
  if (err instanceof DiscordApiError) {
    return err.code === 10008 || (err.status === 404 && err.code !== 10003);
  }
  if (err && typeof err === "object") {
    const rec = err as { status?: unknown; code?: unknown };
    if (rec.code === 10008) return true;
    if (rec.status === 404 && rec.code !== 10003) return true;
  }
  return false;
}

export function computeLockdownOverwrites(
  existingOverwrites: ReadonlyArray<{ id: string; type: number; allow?: string; deny?: string }>,
  guildId: string,
  botUserId: string | null,
  botRoleIds: readonly string[] = [],
): Array<{ id: string; type: 0 | 1; allow: string; deny: string }> {
  const botRoleSet = new Set(botRoleIds);
  const result: Array<{ id: string; type: 0 | 1; allow: string; deny: string }> = [];
  let sawEveryone = false;
  let sawBotUser = false;

  for (const ow of existingOverwrites) {
    const type: 0 | 1 = ow.type === 1 ? 1 : 0;
    const origAllow = BigInt(ow.allow || "0");
    const origDeny = BigInt(ow.deny || "0");

    if (botUserId && ow.id === botUserId && type === 1) {
      sawBotUser = true;
      const allow = origAllow | BOT_ALLOW_MASK;
      const deny = origDeny & ~BOT_ALLOW_MASK;
      result.push({ id: ow.id, type: 1, allow: allow.toString(), deny: deny.toString() });
      continue;
    }

    if (type === 0 && botRoleSet.has(ow.id)) {
      const allow = origAllow | BOT_ALLOW_MASK;
      const deny = origDeny & ~BOT_ALLOW_MASK;
      result.push({ id: ow.id, type: 0, allow: allow.toString(), deny: deny.toString() });
      continue;
    }

    if (ow.id === guildId && type === 0) {
      sawEveryone = true;
    }

    // Preserve VIEW_CHANNEL/history visibility while denying send/react/threads
    const allow = origAllow & ~LOCKDOWN_DENY_MASK;
    const deny = origDeny | LOCKDOWN_DENY_MASK;
    result.push({ id: ow.id, type, allow: allow.toString(), deny: deny.toString() });
  }

  if (!sawEveryone && guildId) {
    result.push({
      id: guildId,
      type: 0,
      allow: "0",
      deny: LOCKDOWN_DENY_MASK.toString(),
    });
  }

  if (botUserId && !sawBotUser) {
    result.push({
      id: botUserId,
      type: 1,
      allow: BOT_ALLOW_MASK.toString(),
      deny: "0",
    });
  }

  return result;
}

export class StatusDashboard {
  readonly channelId: string;
  private readonly stateFilePath?: string;
  private readonly refreshIntervalMs: number;
  private readonly client: StatusDashboardDiscordClient;
  private readonly providers: StatusDashboardProviders;
  private readonly acpDaemonUrl: string | null;
  private readonly acpDaemonToken: string;
  private readonly asrHealthUrl: string | null;
  private readonly elvenreaderPingUrl: string | null;
  private readonly gpuQueueStatusUrl: string | null;
  private readonly gpuLabel: string;
  private readonly bannerFilePaths: string[];
  private readonly bannerTextFilePath: string | null;
  private readonly emojiDir?: string;
  private readonly contextProvider: typeof readSessionContexts;
  private readonly usageProvider?: (
    userSessionIds: Record<string, readonly string[]>,
  ) => Promise<CopilotUsageSnapshot>;
  private readonly usageChartRenderer?: (projection: MonthlyUsageProjection) => Promise<UsageChart | null>;
  private readonly quotaProvider: typeof fetchGitHubCopilotQuota;
  private readonly modelsProvider: StatusDashboardOptions["modelsProvider"];
  private readonly fetchFn: typeof fetch;
  private readonly onLog?: (message: string) => void;

  private bannerMessageIds: string[] = [];
  private statusMessageId: string | null = null;
  private emojis = new Map<string, string>();
  private postingOwnMessages = false;
  private cachedQuota: GitHubCopilotQuota | null = null;
  private cachedQuotaAtMs = 0;
  private lastLocalUsage: LocalCopilotUsage | null = null;
  /** Kept when a later read fails, so the order in `!model` doesn't change. */
  private modelCategories = new Map<string, string>();
  /** The newest chart. While no current one can be made, its outdated version is shown. */
  private chart: (UsageChart & { key: string }) | null = null;
  private uploadedChartKey: string | null = null;
  private uploadedChartUrl: string | null = null;
  private uploadedChartAtMs = 0;
  private readonly usageWorker = new CopilotUsageWorker((message) => this.log(message));
  private readonly loopDelay = monitorEventLoopDelay({ resolution: 20 });
  private activeWindow: RefreshWindow | null = null;
  private lastFingerprint: string | null = null;
  private lastPublishedAtMs = 0;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private started = false;
  private disposed = false;

  constructor(options: StatusDashboardOptions) {
    this.channelId = options.channelId.trim();
    this.stateFilePath = options.stateFilePath;
    this.refreshIntervalMs = Math.max(5_000, options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS);
    this.client = options.client;
    this.providers = options.providers;
    this.acpDaemonUrl = options.acpDaemonUrl?.trim().replace(/\/+$/, "") || null;
    this.acpDaemonToken = options.acpDaemonToken ?? "";
    this.asrHealthUrl = options.asrHealthUrl?.trim() || null;
    this.elvenreaderPingUrl = options.elvenreaderPingUrl?.trim() || null;
    this.gpuQueueStatusUrl = options.gpuQueueStatusUrl?.trim() || null;
    this.gpuLabel = options.gpuLabel?.trim() || "GPU server";
    this.bannerFilePaths = (options.bannerFilePaths ?? [])
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    this.bannerTextFilePath = options.bannerTextFilePath?.trim() || null;
    this.emojiDir = options.emojiDir;
    this.usageProvider = options.usageProvider;
    this.contextProvider = options.contextProvider ?? readSessionContexts;
    this.quotaProvider = options.quotaProvider ?? fetchGitHubCopilotQuota;
    this.modelsProvider = options.modelsProvider;
    this.usageChartRenderer = options.usageChartRenderer;
    this.fetchFn = options.fetchFn ?? fetch;
    this.onLog = options.onLog;

    this.loadPersistedState();
  }

  get currentStatusMessageId(): string | null {
    return this.statusMessageId;
  }

  private log(message: string): void {
    this.onLog?.(`[status-dashboard] ${message}`);
  }

  private getBannerContentType(filename: string): string {
    const ext = path.extname(filename).toLowerCase();
    if (ext === ".mp4") return "video/mp4";
    if (ext === ".webm") return "video/webm";
    if (ext === ".mov") return "video/quicktime";
    if (ext === ".gif") return "image/gif";
    if (ext === ".png") return "image/png";
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".webp") return "image/webp";
    return "application/octet-stream";
  }

  private readConfiguredBannerAssets(): { filePaths: string[]; text: string } {
    const filePaths = this.bannerFilePaths.filter((p) => existsSync(p));
    let text = "";
    if (this.bannerTextFilePath && existsSync(this.bannerTextFilePath)) {
      try {
        text = readFileSync(this.bannerTextFilePath, "utf8").trimEnd();
      } catch (err) {
        this.log(
          `Failed to read banner text file: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { filePaths, text };
  }

  private loadPersistedState(): void {
    if (!this.stateFilePath) return;
    try {
      if (!existsSync(this.stateFilePath)) return;
      const raw = JSON.parse(readFileSync(this.stateFilePath, "utf8")) as {
        channel_id?: unknown;
        message_id?: unknown;
        banner_message_ids?: unknown;
      };
      if (raw?.channel_id === this.channelId) {
        if (typeof raw.message_id === "string" && raw.message_id.trim()) {
          this.statusMessageId = raw.message_id.trim();
        }
        if (Array.isArray(raw.banner_message_ids)) {
          this.bannerMessageIds = raw.banner_message_ids
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .map((x) => x.trim());
        }
      }
    } catch {
      // Ignore corrupt state file
    }
    try {
      const outdatedPng = readFileSync(this.savedChartPath!);
      this.chart = { key: "saved", png: outdatedPng, outdatedPng };
    } catch {
      // None yet.
    }
  }

  /** So there's a chart after a restart, until a current one is made. */
  private get savedChartPath(): string | null {
    return this.stateFilePath ? path.join(path.dirname(this.stateFilePath), "usage-chart-outdated.png") : null;
  }

  private saveChart(outdatedPng: Buffer): void {
    if (!this.savedChartPath) return;
    try {
      atomicWriteFileSync(this.savedChartPath, outdatedPng);
    } catch (err) {
      this.log(`Failed to save the usage chart: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private persistState(): void {
    if (!this.stateFilePath) return;
    try {
      atomicWriteFileSync(
        this.stateFilePath,
        `${JSON.stringify(
          {
            channel_id: this.channelId,
            banner_message_ids: this.bannerMessageIds,
            message_id: this.statusMessageId,
            updated_at: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
      );
    } catch (err) {
      this.log(`Failed to persist status state: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Intercepts any message posted in `#status`.
   * Returns `true` when the message belongs to `#status` (caller must NOT pass it to CopilotBridge).
   */
  handleMessageCreate(event: DiscordEventRecord): boolean {
    if (event.channel_id !== this.channelId) {
      return false;
    }
    if (this.disposed) {
      return true;
    }
    if (
      (this.statusMessageId && event.id === this.statusMessageId) ||
      this.bannerMessageIds.includes(event.id)
    ) {
      return true;
    }
    // Avoid racing our own in-flight sendMessage(): Discord pushes MESSAGE_CREATE on the
    // Gateway before the REST POST response returns `sent.id`.
    const botUserId = this.providers.getGatewayStatus().bot_user?.id ?? null;
    if (this.postingOwnMessages && botUserId && event.author.id === botUserId) {
      if (event.embed_count > 0 && !event.content.trim()) {
        this.statusMessageId = event.id;
      } else if (!this.bannerMessageIds.includes(event.id)) {
        this.bannerMessageIds.push(event.id);
      }
      this.persistState();
      return true;
    }
    // Delete any new message posted into the locked #status channel
    void this.client.deleteMessage(this.channelId, event.id).catch((err) => {
      this.log(
        `Failed to delete stray message ${event.id} in <#${this.channelId}>: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
    return true;
  }

  /**
   * Intercepts any thread created under `#status` and removes it immediately.
   */
  handleThreadCreate(thread: GatewayThreadInfo): boolean {
    if (thread.parentId !== this.channelId) {
      return false;
    }
    if (!this.disposed && this.client.deleteChannel) {
      void this.client.deleteChannel(thread.id).catch((err) => {
        this.log(
          `Failed to delete stray thread ${thread.id} in <#${this.channelId}>: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }
    return true;
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    if (this.started) {
      await this.refresh(true);
      return;
    }
    this.started = true;
    this.loopDelay.enable();

    await this.syncEmojis();
    await this.lockdownChannel();
    await this.sweepAndEnsureMessage();
    await this.refresh(true);

    if (!this.disposed) {
      this.refreshTimer = setInterval(() => {
        void this.refresh(false);
      }, this.refreshIntervalMs);
      this.refreshTimer.unref();
    }
  }

  stop(): void {
    this.disposed = true;
    this.loopDelay.disable();
    this.activeWindow?.close();
    this.usageWorker.stop();
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  get modelDisplay(): ModelDisplay {
    return { icons: this.emojis, categories: this.modelCategories };
  }

  async syncEmojis(): Promise<void> {
    const appId = this.providers.getGatewayStatus().bot_user?.id ?? null;
    if (!appId) return;
    const hashFilePath = this.stateFilePath
      ? path.join(path.dirname(this.stateFilePath), "model-emoji-hashes.json")
      : undefined;
    try {
      this.emojis = await syncAppEmojis({
        client: this.client,
        applicationId: appId,
        emojiDir: this.emojiDir,
        hashFilePath,
        onLog: (msg) => this.log(msg),
      });
    } catch (err) {
      this.log(
        `Failed to sync application emojis: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async lockdownChannel(): Promise<void> {
    try {
      const ch = await this.client.getChannel(this.channelId);
      const guildId = ch.guild_id ?? "";
      const botUserId = this.providers.getGatewayStatus().bot_user?.id ?? null;
      const botRoleIds = guildId && this.providers.getBotRoleIds
        ? this.providers.getBotRoleIds(guildId)
        : [];
      const overwrites = computeLockdownOverwrites(
        ch.permission_overwrites ?? [],
        guildId,
        botUserId,
        botRoleIds,
      );
      await this.client.updateChannel(this.channelId, {
        topic: STATUS_CHANNEL_TOPIC,
        permissionOverwrites: overwrites,
      });
      this.log(`Locked down <#${this.channelId}> (${overwrites.length} permission overwrite(s))`);
    } catch (err) {
      this.log(
        `Failed to lock down <#${this.channelId}>: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async sweepAndEnsureMessage(): Promise<void> {
    const botUserId = this.providers.getGatewayStatus().bot_user?.id ?? null;
    const { filePaths, text } = this.readConfiguredBannerAssets();
    const expectedBannerCount = filePaths.length + (text.length > 0 ? 1 : 0);

    try {
      const page = await this.client.getMessages(this.channelId, { limit: 100 });
      const messages = page.messages ?? [];
      const byId = new Map(messages.map((m) => [m.id, m]));

      // Check whether persisted banner messages are intact and belong to the bot
      const existingBannerIds = this.bannerMessageIds.filter((id) => {
        const msg = byId.get(id);
        return Boolean(msg && (!botUserId || msg.author.id === botUserId));
      });
      const bannerIntact =
        expectedBannerCount === 0 || existingBannerIds.length === expectedBannerCount;

      // Keep our persisted status message if it still exists and belongs to the bot
      let keepStatusId: string | null = null;
      if (this.statusMessageId) {
        const match = byId.get(this.statusMessageId);
        if (match && (!botUserId || match.author.id === botUserId)) {
          keepStatusId = match.id;
        }
      }
      if (!keepStatusId && botUserId && bannerIntact) {
        const existingEmbedMsg = messages.find(
          (m) =>
            m.author.id === botUserId &&
            m.embed_count > 0 &&
            !m.content.trim() &&
            !existingBannerIds.includes(m.id),
        );
        if (existingEmbedMsg) {
          keepStatusId = existingEmbedMsg.id;
        }
      }

      // Ensure banner sits ABOVE the status embed; if banner needs to be posted fresh,
      // clear the old status message too so the banner always appears first at the top!
      const bannerAboveStatus =
        !keepStatusId ||
        existingBannerIds.every((bid) => {
          try {
            return BigInt(bid) < BigInt(keepStatusId!);
          } catch {
            return bid < keepStatusId!;
          }
        });

      const keepSet = new Set<string>();
      if (bannerIntact && bannerAboveStatus) {
        for (const id of existingBannerIds) keepSet.add(id);
        if (keepStatusId) keepSet.add(keepStatusId);
        this.bannerMessageIds = existingBannerIds;
        this.statusMessageId = keepStatusId;
      } else {
        // Rebuilding banner at the top -> sweep everything cleanly first
        this.bannerMessageIds = [];
        this.statusMessageId = null;
      }

      // Delete every message not in keepSet
      for (const m of messages) {
        if (keepSet.has(m.id)) continue;
        await this.client.deleteMessage(this.channelId, m.id).catch((err) => {
          this.log(
            `Sweep failed to delete message ${m.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }

      // Post full banner stack silently at the top if needed
      if (expectedBannerCount > 0 && this.bannerMessageIds.length !== expectedBannerCount) {
        const postedIds: string[] = [];
        this.postingOwnMessages = true;
        try {
          for (const bannerFilePath of filePaths) {
            const filename = path.basename(bannerFilePath);
            const data = readFileSync(bannerFilePath);
            const contentType = this.getBannerContentType(filename);
            const sent = await this.client.sendMessage(this.channelId, "", {
              silent: true,
              files: [{ filename, data, contentType }],
            });
            postedIds.push(sent.id);
          }
          if (text.length > 0) {
            const sent = await this.client.sendMessage(this.channelId, text, { silent: true });
            postedIds.push(sent.id);
          }
        } finally {
          this.postingOwnMessages = false;
        }
        this.bannerMessageIds = postedIds;
        this.log(`Posted full banner stack (${postedIds.length} msg(s)) at top of <#${this.channelId}>`);
      }

      this.persistState();
    } catch (err) {
      this.log(
        `Failed to sweep <#${this.channelId}>: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async collectCopilotUsage(
    window: RefreshWindow,
  ): Promise<CopilotUsageSnapshot & { isOutdated?: boolean }> {
    const userSessionIds = this.providers.getSessionsByUser();

    if (this.usageProvider) {
      const provider = this.usageProvider;
      const result = await window.read("Usage", () => provider(userSessionIds));
      return result.data ?? { local: null, quota: null };
    }

    const [local, quota] = await Promise.all([
      window.read("SQLite", (signal) => this.usageWorker.read({ userSessionIds }, signal)),
      this.collectQuota(window),
    ]);
    if (local.data) this.lastLocalUsage = local.data;
    if (local.data || !isThisMonth(this.lastLocalUsage)) return { local: local.data, quota };
    return { local: this.lastLocalUsage, quota, isOutdated: true };
  }

  private async collectQuota(window: RefreshWindow): Promise<GitHubCopilotQuota | null> {
    if (this.cachedQuota && Date.now() - this.cachedQuotaAtMs < QUOTA_CACHE_TTL_MS) {
      return this.cachedQuota;
    }
    const result = await window.read("GitHub quota", (_, timeoutMs) => this.quotaProvider({ timeoutMs }));
    this.cachedQuota = result.data;
    if (result.data) this.cachedQuotaAtMs = Date.now();
    return result.data;
  }

  private async collectModels(window: RefreshWindow): Promise<CopilotModel[] | null> {
    const { data } = await window.read("Copilot models", () => this.modelsProvider());
    if (data) this.modelCategories = new Map(data.flatMap((m) => (m.category ? [[m.id.toLowerCase(), m.category]] : [])));
    return data;
  }

  private async collectChart(window: RefreshWindow, usage: CopilotUsageSnapshot & { isOutdated?: boolean }) {
    const outdated = this.chart && { key: `outdated:${this.chart.key}`, png: this.chart.outdatedPng };
    const projection = usage.local && usage.quota && !usage.isOutdated && computeMonthlyProjection(usage);
    if (!projection) return outdated;
    // Bucket to the chart's visible granularity (1k AIC / 6h) so unchanged charts never re-upload.
    const key = JSON.stringify({
      s: projection.cycleStartIso.slice(0, 10),
      e: projection.cycleEndIso.slice(0, 10),
      t: Math.floor(projection.elapsedDays * 4),
      u: Math.round(projection.currentUsed / 1000),
      r: Math.round(projection.projectedEndRecent / 1000),
      q: projection.entitlement ?? 0,
      d: projection.dailyBars.length,
    });
    if (key === this.chart?.key) return { key, png: this.chart.png };
    const result = await window.read("Usage chart", async (_, timeoutMs) => {
      return (this.usageChartRenderer ?? renderCopilotUsageChart)(projection, { timeoutMs });
    });
    if (!result.data) return outdated;
    this.chart = { key, ...result.data };
    this.saveChart(result.data.outdatedPng);
    return { key, png: result.data.png };
  }

  private async collectSources(sessionIds: string[]) {
    const window = new RefreshWindow((message) => this.log(message));
    this.activeWindow = window;
    try {
      const [daemon, asr, tts, gpu, models, contexts, sandboxes, { usage, chart }] = await Promise.all([
        window.probe("ACP daemon", this.acpDaemonUrl && `${this.acpDaemonUrl}/health`, daemonHealth, (input, init) =>
          this.fetchFn(input, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${this.acpDaemonToken}` } })),
        window.probe("ASR", this.asrHealthUrl, asrHealth, this.fetchFn),
        window.probe("TTS", this.elvenreaderPingUrl, ttsHealth, this.fetchFn),
        window.probe(this.gpuLabel, this.gpuQueueStatusUrl, gpuHealth, this.fetchFn),
        this.collectModels(window),
        window.read("Context sizes", () => this.contextProvider(sessionIds)),
        Promise.all((this.providers.getSandboxes?.() ?? []).map(async (sandbox): Promise<SandboxReading> => ({
          userId: sandbox.userId,
          usage: await window.read(`Sandbox ${sandbox.userId}`, async (signal) => ({
            running: await sandbox.readUsage(signal),
          })),
        }))),
        this.collectCopilotUsage(window).then(async (usage) => ({
          usage,
          chart: await this.collectChart(window, usage),
        })),
      ]);
      return { daemon, asr, tts, gpu, models, contexts: contexts.data, sandboxes, usage, chart };
    } finally {
      window.close();
      this.activeWindow = null;
      const delayMs = this.loopDelay.max / 1e6;
      this.loopDelay.reset();
      if (delayMs > 250) this.log(`Main event-loop delay: ${Math.round(delayMs)}ms`);
    }
  }

  async buildEmbed(): Promise<{
    embed: DiscordEmbed;
    embeds: DiscordEmbed[];
    fingerprint: string;
    chartPng: Buffer | null;
    chartKey: string | null;
    needChartUpload: boolean;
  }> {
    const gw = this.providers.getGatewayStatus();
    const bridge = this.providers.getBridgeStatus();
    const voice = this.providers.getVoiceStatus();
    const threads = this.providers.getThreadSessions();
    const httpUptime = this.providers.getHttpUptimeSeconds();
    const mcpSessions = this.providers.getActiveMcpSessions();

    const sessionIds = [...bridge.users, ...threads].flatMap(({ session_id }) => (session_id ? [session_id] : []));
    const { daemon, asr, tts, gpu, models, contexts, sandboxes, usage, chart } = await this.collectSources(sessionIds);
    const contextOf = ({ session_id }: { session_id?: string | null }) => contexts?.get(session_id ?? "");
    const degraded = !gw.connected || daemon.state === "offline";
    const mediaDegraded = [asr, tts, gpu].some((probe) => probe.state === "offline");
    const unknown = [daemon, asr, tts, gpu].some((probe) => probe.state === "unknown");
    const activeTurnCount =
      daemon.data?.running_turns ??
      (bridge.busy ? bridge.users.filter((u) => u.busy).length : 0);

    const activeSuffix =
      activeTurnCount > 0
        ? ` · ⚡ ${activeTurnCount} active turn${activeTurnCount === 1 ? "" : "s"}`
        : "";
    const headline = degraded
      ? "🔴 Degraded"
      : mediaDegraded
        ? `🟡 Partial Degradation${activeSuffix}`
        : unknown
          ? `⚪ Some checks unknown${activeSuffix}`
          : activeTurnCount > 0
            ? `🟢 Operational${activeSuffix}`
            : "🟢 All Systems Operational";

    const color = degraded ? COLOR_DEGRADED : mediaDegraded ? COLOR_WARN : unknown ? COLOR_UNKNOWN : COLOR_OK;

    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Core Services field
    const coreLines: string[] = [
      `${gw.connected ? "🟢" : "🔴"} **HTTP / Gateway:** \`${gw.state}\` · up \`${formatDuration(httpUptime)}\` · MCP \`${mcpSessions}\` · reconnects \`${gw.reconnect_count}\``,
    ];
    if (this.acpDaemonUrl) {
      if (daemon.data) {
        const d = daemon.data;
        coreLines.push(
          `🟢 **ACP Daemon:** up \`${formatDuration(d.uptime_seconds)}\` · workers \`${d.connected_workers}/${d.worker_count}\` · active turns \`${d.running_turns}\``,
        );
      } else if (daemon.state === "unknown") {
        coreLines.push("⚪ **ACP Daemon:** unknown");
      } else {
        coreLines.push(`🔴 **ACP Daemon:** unreachable (\`${this.acpDaemonUrl}\`)`);
      }
    }

    // 2. Voice Services & 3. GPU Services
    const vcLine =
      voice.sessions.length > 0
        ? `🔊 **Voice Channel:** <#${voice.sessions[0].voice_channel_id}> (\`${voice.sessions[0].speaking ? "speaking" : voice.sessions[0].state}\`, \`${voice.sessions[0].utterances_transcribed}\` heard)`
        : `⚪ **Voice Channel:** idle (\`auto-join ready\`)`;
    const asrLine = this.asrHealthUrl
      ? asr.data
        ? `🟢 **Local ASR:** \`${asr.data.model ?? voice.asr_model}\`${asr.data.vram_allocated_mb ? ` · \`${(asr.data.vram_allocated_mb / 1024).toFixed(1)} GB\` VRAM` : ""}`
        : asr.state === "unknown" ? "⚪ **Local ASR:** unknown" : `🔴 **Local ASR:** offline (\`${voice.asr_model}\`)`
      : null;
    const ttsLine = this.elvenreaderPingUrl
      ? tts.data
        ? `🟢 **Local TTS:** ElvenReader VoxCPM2${tts.data.version ? ` \`v${tts.data.version}\`` : ""} · \`48 kHz streaming\``
        : tts.state === "unknown" ? "⚪ **Local TTS:** unknown" : "🔴 **Local TTS:** ElvenReader offline"
      : null;
    const voiceLines = [vcLine, asrLine, ttsLine].filter((x): x is string => Boolean(x));

    const runningModels = gpu.data?.upstream_running?.map((m) => m.model).filter(Boolean).join(", ");
    const queued = gpu.data?.scheduler.queued?.length ?? 0;
    const gpuLine = this.gpuQueueStatusUrl
      ? gpu.data
        ? runningModels
          ? `🔵 **${this.gpuLabel}:** \`${runningModels}\` · queued \`${queued}\``
          : `🟢 **${this.gpuLabel}:** idle · queued \`${queued}\``
        : gpu.state === "unknown" ? `⚪ **${this.gpuLabel}:** unknown` : `🔴 **${this.gpuLabel}:** unreachable`
      : null;
    const gpuLines = [gpuLine].filter((x): x is string => Boolean(x));

    // 3 & 4. Users & Active Threads (nested per user)
    const byUserMonth = usage.local?.byUserMonth ?? {};
    const activeThreads = threads
      .filter((t) => !t.archived || t.pinned || (this.providers.getThreadScheduleCount?.(t.thread_id) ?? 0) > 0)
      .sort((a, b) => {
        const aPinned = Boolean(a.pinned) || (this.providers.getThreadScheduleCount?.(a.thread_id) ?? 0) > 0;
        const bPinned = Boolean(b.pinned) || (this.providers.getThreadScheduleCount?.(b.thread_id) ?? 0) > 0;
        if (aPinned !== bPinned) return aPinned ? -1 : 1;
        return b.last_used_at.localeCompare(a.last_used_at);
      });

    const threadsByOwner = new Map<string, PersistedThreadSession[]>();
    for (const u of bridge.users) {
      threadsByOwner.set(u.user_id, []);
    }
    for (const t of activeThreads) {
      const list = threadsByOwner.get(t.owner_user_id) ?? [];
      list.push(t);
      threadsByOwner.set(t.owner_user_id, list);
    }

    const userThreadBlocks: string[] = [];
    const sandboxByUser = new Map(sandboxes.map(({ userId, usage }) => [userId, describeSandbox(usage, this.emojis)]));
    const listedModels = new Set((bridge.available_models ?? []).map((m) => m.toLowerCase()));
    const missingMark = (model: string | null | undefined) =>
      model && listedModels.size > 0 && !listedModels.has(model.toLowerCase()) ? " ⚠️" : "";
    for (const u of bridge.users) {
      const stateIcon = u.model_outage ? "🔴" : u.busy ? "⚡" : u.acp_connected ? "🟢" : "⚪";
      const modelBadge = formatModelBadge({
        model: u.model,
        reasoningEffort: u.reasoning_effort,
        contextTier: u.context_tier,
        emojiMap: this.emojis,
      });
      const userUsage = byUserMonth[u.user_id];
      const usageSuffix =
        userUsage && (userUsage.aiCredits > 0 || userUsage.apiCalls > 0)
          ? ` · \`${formatCompactNumber(userUsage.aiCredits)} AIC\``
          : "";
      const userMissing = u.model_outage ? " ⚠️" : missingMark(u.model);
      const headerLine = `${stateIcon} <@${u.user_id}> (\`${u.role}\`) — ${modelBadge}${userMissing}${usageSuffix}${contextOf(u) ? ` · ${describeContext(contextOf(u))}` : ""}`;

      const ownedThreads = threadsByOwner.get(u.user_id) ?? [];
      const ownerDefaultModel = u.model ?? null;
      const ownerDefaultEffort = u.reasoning_effort ?? null;
      const ownerDefaultContext = u.context_tier ?? null;
      const tLines = ownedThreads.slice(0, 8).map((t) => {
        const rt = this.providers.getThreadRuntimeStatus(t.thread_id);
        const icon = rt?.busy ? "⚡" : rt?.connected ? "🟢" : "⚪";
        const stateLabel = rt?.busy ? "working" : formatAge(t.last_used_at);
        const tModel = t.model !== undefined ? t.model : ownerDefaultModel;
        const tEffort = t.reasoning_effort !== undefined ? t.reasoning_effort : ownerDefaultEffort;
        const tContext = t.context_tier !== undefined ? t.context_tier : ownerDefaultContext;
        const hasCustom =
          tModel !== ownerDefaultModel ||
          tEffort !== ownerDefaultEffort ||
          tContext !== ownerDefaultContext;
        const customModelTag = hasCustom
          ? ` · ${formatModelBadge({
              model: tModel,
              reasoningEffort: tEffort,
              contextTier: tContext,
              emojiMap: this.emojis,
            })}${missingMark(tModel)}`
          : "";
        const schedCount = this.providers.getThreadScheduleCount?.(t.thread_id) ?? 0;
        const schedTag =
          schedCount > 0 ? ` · ${schedCount} scheduled task${schedCount === 1 ? "" : "s"}` : "";
        const context = contexts?.size ? `${describeContext(contextOf(t))} ` : "";
        return `\u2003${icon} ${context}<#${t.thread_id}>${customModelTag}${schedTag} · \`${stateLabel}\``;
      });
      if (ownedThreads.length > 8) {
        tLines.push(`\u2003…and ${ownedThreads.length - 8} more.`);
      }
      userThreadBlocks.push([headerLine, ...(sandboxByUser.get(u.user_id)?.lines ?? []), ...tLines].join("\n"));
    }
    if (userThreadBlocks.length === 0) userThreadBlocks.push("No users configured.");

    // 3. Usage & Quota card
    const usageLines: string[] = [];
    const quotaPctUsed =
      usage.quota && !usage.quota.unlimited
        ? Math.min(100, Math.max(0, 100 - usage.quota.percentRemaining))
        : 0;
    const usageKnown = Boolean(usage.local && usage.quota);
    const [dot, quotaColor]: [string, number] = !usageKnown
      ? ["⚪", COLOR_UNKNOWN]
      : quotaPctUsed >= 85
        ? ["🔴", COLOR_DEGRADED]
        : quotaPctUsed >= 60
          ? ["🟡", COLOR_WARN]
          : ["🟢", COLOR_OK];
    if (usage.quota) {
      const q = usage.quota;
      const unit = q.tokenBasedBilling ? "AIC" : "reqs";
      const resetUnix = q.resetDateUtc ? Math.floor(Date.parse(q.resetDateUtc) / 1000) : NaN;
      const resetSuffix = Number.isFinite(resetUnix)
        ? ` · resets <t:${resetUnix}:R>`
        : q.resetDate
          ? ` · resets \`${q.resetDate}\``
          : "";
      if (q.unlimited) {
        usageLines.push(`${dot} **Account Quota:** \`unlimited\`${resetSuffix}`);
      } else {
        const bar = renderUsageBar(quotaPctUsed, 10);
        const overageSuffix =
          q.overageCount > 0 ? ` · overage \`+${formatCompactNumber(q.overageCount)}\`` : "";
        usageLines.push(
          `${dot} **Account Quota:** \`${bar}\` **${quotaPctUsed.toFixed(1)}%** (\`${formatCompactNumber(q.creditsUsed)} / ${formatCompactNumber(q.entitlement)} ${unit}\` · \`${formatCompactNumber(q.remaining)}\` left${overageSuffix})${resetSuffix}`,
        );
        const tetoUsed = computeMonthlyProjection(usage)?.tetoUsed ?? null;
        if (tetoUsed !== null && q.creditsUsed > 0) {
          usageLines.push(
            `✦ **Teto:** **${((tetoUsed / q.creditsUsed) * 100).toFixed(1)}%** of total usage (\`${formatCompactNumber(tetoUsed)} / ${formatCompactNumber(q.creditsUsed)} ${unit}\`)`,
          );
        }
      }
    } else {
      usageLines.push("⚪ **Account Quota:** unknown");
    }
    if (usageKnown && !chart) usageLines[0] += " · Chart unknown";

    const chartPng = chart?.png ?? null;
    const chartKey = chart?.key ?? null;
    const canReuseUploadedChart = Boolean(
      chartPng &&
        chartKey &&
        this.statusMessageId &&
        this.uploadedChartUrl &&
        this.uploadedChartKey === chartKey &&
        Date.now() - this.uploadedChartAtMs < CHART_CDN_REFRESH_MS,
    );
    const needChartUpload = Boolean(chartPng && !canReuseUploadedChart);
    const chartImageUrl = chartPng ? "attachment://copilot-usage.png" : null;

    const threadsBusy = activeThreads.some((t) => this.providers.getThreadRuntimeStatus(t.thread_id)?.busy);
    const anyModelMissing = bridge.users.some((u) => Boolean(u.model_outage));
    const fullestSandbox = Math.max(0, ...[...sandboxByUser.values()].map(({ fullness }) => fullness));
    const usersThreadsColor = anyModelMissing || fullestSandbox >= 0.9
      ? COLOR_DEGRADED
      : fullestSandbox >= 0.75
        ? COLOR_WARN
        : bridge.users.some((u) => u.busy) || threadsBusy
          ? COLOR_ACTIVE
          : COLOR_OK;

    const statusFields = [
      {
        name: "Core Services",
        value: coreLines.join("\n").slice(0, 1024),
        inline: false,
      },
      {
        name: "Voice Services",
        value: voiceLines.join("\n").slice(0, 1024),
        inline: false,
      },
      ...(gpuLines.length > 0
        ? [
            {
              name: "GPU Services",
              value: gpuLines.join("\n").slice(0, 1024),
              inline: false,
            },
          ]
        : []),
    ];

    // Discord stops drawing a card after about 330 emojis, links and pieces of formatted text, so people get their own.
    // A message can have 10 cards, which leaves 6 for them.
    const userCards = [...userThreadBlocks.slice(0, 5), userThreadBlocks.slice(5).join("\n\n")].filter(Boolean);
    const sections: DiscordEmbed[] = [
      {
        title: "✦ MagicMaid Status",
        description: `${headline} · Updated <t:${nowSec}:R>`,
        color,
        fields: statusFields,
      },
      buildModelsCard(models, this.modelDisplay),
      { title: "Users & Threads", color: usersThreadsColor },
      ...userCards.map((card) => ({ description: card.slice(0, 4096), color: usersThreadsColor })),
      {
        title: "Usage & Quota",
        description: usageLines.join("\n").slice(0, 4096),
        color: quotaColor,
        ...(chartImageUrl ? { image: { url: chartImageUrl } } : {}),
      },
    ];
    // As a heading, because Discord shows real titles hardly bigger than text. It drops empty lines after headings, so
    // the space below needs an invisible character.
    const embeds = sections.map(({ title, ...card }): DiscordEmbed =>
      title ? { ...card, description: [`# ${title}`, card.description].filter(Boolean).join("\n\u200b\n").slice(0, 4096) } : card,
    );

    const fingerprint = JSON.stringify({
      headline,
      color,
      sections: sections.map((e, idx) => ({
        title: e.title,
        description: idx === 0 ? headline : e.description,
        color: e.color,
        fields: e.fields,
        hasImage: Boolean(e.image),
      })),
      chartKey: chartPng ? chartKey : null,
    });

    return { embed: sections[0], embeds, fingerprint, chartPng, chartKey, needChartUpload };
  }

  /**
   * Before posting a brand-new status embed, inspect `#status` so we never create a duplicate
   * (for example after a POST timeout where Discord actually accepted the previous message).
   * Returns `false` if the channel could not be inspected (network still down), signalling caller not to post blind.
   */
  private async reconcileBeforePost(): Promise<boolean> {
    const botUserId = this.providers.getGatewayStatus().bot_user?.id ?? null;
    try {
      const page = await this.client.getMessages(this.channelId, { limit: 25 });
      const messages = page.messages ?? [];
      const bannerSet = new Set(this.bannerMessageIds);
      const statusEmbeds = messages.filter(
        (m) =>
          (!botUserId || m.author.id === botUserId) &&
          m.embed_count > 0 &&
          !m.content.trim() &&
          !bannerSet.has(m.id),
      );
      if (statusEmbeds.length === 0) {
        return true;
      }

      // Discord returns newest first; keep the newest one that sits below all banner messages
      const isBelowBanner = (id: string): boolean =>
        this.bannerMessageIds.every((bid) => {
          try {
            return BigInt(bid) < BigInt(id);
          } catch {
            return bid < id;
          }
        });

      const keeper = statusEmbeds.find((m) => isBelowBanner(m.id)) ?? null;
      for (const m of statusEmbeds) {
        if (keeper && m.id === keeper.id) continue;
        await this.client.deleteMessage(this.channelId, m.id).catch((err) => {
          this.log(
            `Failed to delete duplicate status message ${m.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }

      if (keeper) {
        this.statusMessageId = keeper.id;
        this.persistState();
        this.log(`Adopted existing status message ${keeper.id} in <#${this.channelId}>`);
      }
      return true;
    } catch (err) {
      this.log(
        `Skipping status repost because <#${this.channelId}> could not be inspected: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  async refresh(force = false): Promise<void> {
    if (this.disposed) return;
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const run = (async () => {
      const { embeds, fingerprint, chartPng, chartKey, needChartUpload } = await this.buildEmbed();
      if (this.disposed) return;

      const elapsed = Date.now() - this.lastPublishedAtMs;
      if (
        !force &&
        this.statusMessageId &&
        this.lastFingerprint === fingerprint &&
        elapsed < HEARTBEAT_REFRESH_MS
      ) {
        return;
      }

      if (!this.statusMessageId) {
        const canProceed = await this.reconcileBeforePost();
        if (!canProceed || this.disposed) return;
      }

      const captureUploadedChartUrl = (msg: { embed_image_urls?: string[] }): void => {
        if (!chartKey) {
          this.uploadedChartUrl = null;
          this.uploadedChartKey = null;
          return;
        }
        if (!needChartUpload) return;
        const url = msg.embed_image_urls?.find((u) => /^https?:\/\//i.test(u)) ?? null;
        if (url) {
          this.uploadedChartUrl = url;
          this.uploadedChartKey = chartKey;
          this.uploadedChartAtMs = Date.now();
        }
      };

      // Only upload PNG bytes when the chart actually changed (or CDN URL needs refresh);
      // otherwise reuse the existing Discord CDN URL via JSON-only PATCH so clients never flash!
      const editChartFiles =
        needChartUpload && chartPng
          ? [{ filename: "copilot-usage.png", data: chartPng, contentType: "image/png" }]
          : undefined;
      const postChartFiles = chartPng
        ? [{ filename: "copilot-usage.png", data: chartPng, contentType: "image/png" }]
        : undefined;

      if (this.statusMessageId) {
        try {
          const updated = await this.client.editMessage(this.channelId, this.statusMessageId, "", {
            embeds,
            files: editChartFiles,
            replaceAttachments: !chartPng || needChartUpload,
            repliedUser: false,
          });
          captureUploadedChartUrl(updated);
          this.lastFingerprint = fingerprint;
          this.lastPublishedAtMs = Date.now();
          return;
        } catch (err) {
          if (!isUnknownMessageError(err)) {
            this.log(
              `Transient failure editing status message ${this.statusMessageId} (keeping ID, will retry): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            // Discord may have applied it anyway, so it's unknown which chart is shown.
            this.uploadedChartKey = null;
            this.lastFingerprint = null;
            return;
          }
          this.log(
            `Status message ${this.statusMessageId} no longer exists (will repost): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          this.statusMessageId = null;
          this.uploadedChartUrl = null;
          this.uploadedChartKey = null;
          this.persistState();
          const canProceed = await this.reconcileBeforePost();
          if (!canProceed || this.disposed) return;
          const repostEmbeds = embeds.map((e) =>
            e.image ? { ...e, image: { url: "attachment://copilot-usage.png" } } : e,
          );
          if (this.statusMessageId) {
            try {
              const updated = await this.client.editMessage(this.channelId, this.statusMessageId, "", {
                embeds: repostEmbeds,
                files: postChartFiles,
                replaceAttachments: true,
                repliedUser: false,
              });
              if (chartKey) {
                const url = updated.embed_image_urls?.find((u) => /^https?:\/\//i.test(u)) ?? null;
                if (url) {
                  this.uploadedChartUrl = url;
                  this.uploadedChartKey = chartKey;
                  this.uploadedChartAtMs = Date.now();
                }
              }
              this.lastFingerprint = fingerprint;
              this.lastPublishedAtMs = Date.now();
              return;
            } catch (retryErr) {
              this.log(
                `Failed editing adopted status message ${this.statusMessageId}: ${
                  retryErr instanceof Error ? retryErr.message : String(retryErr)
                }`,
              );
              return;
            }
          }
        }
      }

      const postEmbeds = embeds.map((e) =>
        e.image ? { ...e, image: { url: "attachment://copilot-usage.png" } } : e,
      );
      this.postingOwnMessages = true;
      try {
        const sent = await this.client.sendMessage(this.channelId, "", {
          silent: true,
          embeds: postEmbeds,
          files: postChartFiles,
          repliedUser: false,
        });
        this.statusMessageId = sent.id;
        if (chartKey) {
          const url = sent.embed_image_urls?.find((u) => /^https?:\/\//i.test(u)) ?? null;
          if (url) {
            this.uploadedChartUrl = url;
            this.uploadedChartKey = chartKey;
            this.uploadedChartAtMs = Date.now();
          }
        }
        this.lastFingerprint = fingerprint;
        this.lastPublishedAtMs = Date.now();
        this.persistState();
        this.log(`Posted live status message ${sent.id} in <#${this.channelId}>`);
      } catch (err) {
        this.log(
          `Failed to post status message in <#${this.channelId}>: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        this.postingOwnMessages = false;
      }
    })();

    this.refreshInFlight = run;
    try {
      await run;
    } finally {
      if (this.refreshInFlight === run) {
        this.refreshInFlight = null;
      }
    }
  }
}
