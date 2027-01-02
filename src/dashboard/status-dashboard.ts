import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { PersistedThreadSession } from "../bridge/store.js";
import type { CopilotModel } from "../models/model-catalog.js";
import type { ModelDisplay } from "../models/model-controller.js";
import { atomicWriteFileSync } from "../core/fs-utils.js";
import type { VoiceManagerStatus } from "../voice/voice-manager.js";
import type { CopilotBridgeStatus } from "../bridge/copilot-bridge.js";
import {
  computeMonthlyProjection,
  fetchGitHubCopilotQuota,
  CopilotUsageWorker,
  renderCopilotUsageChart,
  type CopilotUsageSnapshot,
  type GitHubCopilotQuota,
  type LocalCopilotUsage,
  type MonthlyUsageProjection,
  type UsageChart,
} from "./copilot-usage.js";
import type { DiscordClient, DiscordEmbed, MessageSummary } from "../discord/rest-client.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { GatewayStatus, GatewayThreadInfo } from "../discord/gateway.js";
import { syncAppEmojis } from "../models/model-badges.js";
import type { DockerSandbox } from "../sandbox/docker-sandbox.js";
import { CardMessages, compareIds, type CardMessage } from "./card-messages.js";
import { toEmbeds } from "./cards/card.js";
import { buildModelsCard } from "./cards/models-card.js";
import { asrHealth, buildServicesCard, daemonHealth, gpuHealth, ttsHealth } from "./cards/services-card.js";
import { buildUsageCard, CHART_FILENAME } from "./cards/usage-card.js";
import { buildUsersCards, type SandboxReading } from "./cards/users-cards.js";
import { RefreshWindow } from "./refresh-window.js";
import { readSessionContexts } from "./session-context.js";

const isThisMonth = (usage: LocalCopilotUsage | null) =>
  usage?.dailyMonth[0]?.date.slice(0, 7) === new Date().toISOString().slice(0, 7);

const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
const QUOTA_CACHE_TTL_MS = 5 * 60 * 1000; // Poll GitHub account quota at most every 5m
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
  hasBackgroundJobs?: (threadId: string) => boolean;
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
  private readonly cards: CardMessages;
  private emojis = new Map<string, string>();
  private postingBanner = false;
  private cachedQuota: GitHubCopilotQuota | null = null;
  private cachedQuotaAtMs = 0;
  private lastLocalUsage: LocalCopilotUsage | null = null;
  /** Kept when a later read fails, so the order in `!model` doesn't change. */
  private modelCategories = new Map<string, string>();
  /** The newest chart. While no current one can be made, its outdated version is shown. */
  private chart: (UsageChart & { key: string }) | null = null;
  private readonly usageWorker = new CopilotUsageWorker((message) => this.log(message));
  private readonly loopDelay = monitorEventLoopDelay({ resolution: 20 });
  private activeWindow: RefreshWindow | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private preparation: Promise<void> | null = null;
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
    this.cards = new CardMessages({
      channelId: this.channelId,
      client: this.client,
      isCardMessage: (message) => this.isCardMessage(message),
      isInPlace: (id) => this.bannerMessageIds.every((bannerId) => compareIds(bannerId, id) < 0),
      isStopped: () => this.disposed,
      log: (message) => this.log(message),
    });

    this.loadPersistedState();
  }

  private isCardMessage(message: MessageSummary): boolean {
    const botUserId = this.providers.getGatewayStatus().bot_user?.id ?? null;
    return (
      (!botUserId || message.author.id === botUserId) &&
      message.embed_count > 0 &&
      !message.content.trim() &&
      !this.bannerMessageIds.includes(message.id)
    );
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
        banner_message_ids?: unknown;
      };
      if (raw?.channel_id === this.channelId) {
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
    if (this.cards.owns(event.id) || this.bannerMessageIds.includes(event.id)) {
      return true;
    }
    // Avoid racing our own in-flight sendMessage(): Discord pushes MESSAGE_CREATE on the
    // Gateway before the REST POST response returns `sent.id`.
    const botUserId = this.providers.getGatewayStatus().bot_user?.id ?? null;
    if (botUserId && event.author.id === botUserId) {
      if (this.cards.isPosting) return true;
      if (this.postingBanner) {
        this.bannerMessageIds.push(event.id);
        this.persistState();
        return true;
      }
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
    // Discord can reconnect during this, and the cards have to wait for the banner above them.
    this.preparation ??= this.prepare();
    await this.preparation;
    await this.refresh(true);

    if (!this.disposed && !this.refreshTimer) {
      this.refreshTimer = setInterval(() => {
        void this.refresh(false);
      }, this.refreshIntervalMs);
      this.refreshTimer.unref();
    }
  }

  private async prepare(): Promise<void> {
    this.loopDelay.enable();
    await this.syncEmojis();
    await this.lockdownChannel();
    await this.sweepAndEnsureBanner();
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

  /** Deletes everything except an intact banner and the cards below it. */
  async sweepAndEnsureBanner(): Promise<void> {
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

      // The banner has to be at the top, so posting it again means starting over.
      this.bannerMessageIds = bannerIntact ? existingBannerIds : [];
      const keepSet = new Set(this.bannerMessageIds);
      if (bannerIntact) for (const m of messages) if (this.isCardMessage(m)) keepSet.add(m.id);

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
        this.postingBanner = true;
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
          this.postingBanner = false;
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

  /** What each message shows, from top to bottom. */
  async buildMessages(): Promise<CardMessage[]> {
    const { providers } = this;
    const bridge = providers.getBridgeStatus();
    const threads = providers.getThreadSessions();
    const sessionIds = [...bridge.users, ...threads].flatMap(({ session_id }) => (session_id ? [session_id] : []));
    const { daemon, asr, tts, gpu, models, contexts, sandboxes, usage, chart } = await this.collectSources(sessionIds);

    const services = buildServicesCard({
      gateway: providers.getGatewayStatus(),
      bridge,
      voice: providers.getVoiceStatus(),
      httpUptimeSeconds: providers.getHttpUptimeSeconds(),
      mcpSessions: providers.getActiveMcpSessions(),
      daemon,
      asr,
      tts,
      gpu,
      daemonUrl: this.acpDaemonUrl,
      gpuLabel: this.gpuLabel,
    });
    const message = (cards: DiscordEmbed[], image?: CardMessage["image"]): CardMessage => ({
      embeds: cards.flatMap(toEmbeds),
      fingerprint: JSON.stringify([cards, image?.key]),
      ...(image ? { image } : {}),
    });
    return [
      // Without the time of the update, which always changes.
      { ...message([services.card]), fingerprint: JSON.stringify([services.headline, services.card.fields]) },
      message([buildModelsCard(models, this.modelDisplay)]),
      message(
        buildUsersCards({
          users: bridge.users,
          availableModels: bridge.available_models ?? [],
          threads,
          runtimeOf: (id) => providers.getThreadRuntimeStatus(id),
          isScheduled: (id) => (providers.getThreadScheduleCount?.(id) ?? 0) > 0,
          hasBackgroundJobs: (id) => providers.hasBackgroundJobs?.(id) ?? false,
          sandboxes,
          contexts,
          usageByUser: usage.local?.byUserMonth ?? {},
          creditsBySession: usage.local?.bySessionMonth ?? null,
          emojis: this.emojis,
        }),
      ),
      message([buildUsageCard(usage, Boolean(chart))], chart ? { key: chart.key, filename: CHART_FILENAME, data: chart.png } : undefined),
    ];
  }

  async refresh(force = false): Promise<void> {
    if (this.disposed) return;
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    // It runs on a timer, where an error would end all of Teto.
    const run = (async () => {
      const messages = await this.buildMessages();
      if (!this.disposed) await this.cards.publish(messages, force);
    })().catch((err: unknown) => {
      this.log(`Failed to refresh, trying again later: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    });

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
