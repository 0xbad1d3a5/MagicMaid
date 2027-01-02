import type { CopilotModel } from "../models/model-catalog.js";
import type { ChatTokens } from "../access/chat-tokens.js";
import path from "node:path";
import type { DiscordGatewayAdapterCreator } from "@discordjs/voice";
import type { AcpClientLike, AcpScheduledContext } from "../acp/acp-daemon-protocol.js";
import type { TablePngRenderer } from "../replies/tables.js";
import type {
  DiscordVoiceManager,
  VoiceDebugRecording,
  VoiceSessionStatus,
} from "../voice/voice-manager.js";
import type { VisionRelayManager } from "../vision/vision-relay.js";
import type {
  ContextTier,
  CopilotBridgeConfig,
  ReasoningEffort,
  UserRole,
} from "../core/config.js";
import type { AcpImageAttachment } from "../acp/copilot-acp.js";
import type { DiscordClient } from "../discord/rest-client.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { GatewayThreadInfo } from "../discord/gateway.js";
import type { JobManagerDeps } from "../jobs/job-manager.js";
import type { RewindDeps } from "./rewind.js";

export const DEFAULT_TYPING_INTERVAL_MS = 8_000;
export const MAX_ACP_IMAGES_PER_PROMPT = 4;
export const MAX_ACP_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB per Discord image attachment
export const ACP_IMAGE_FETCH_TIMEOUT_MS = 15_000;
export const ALLOWED_DISCORD_IMAGE_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
export const SUPPORTED_ACP_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
export const THREAD_PIN_EMOJI = "⚲";
export const THREAD_PIN_PREFIX = `${THREAD_PIN_EMOJI} `;

export function stripThreadPinPrefix(name: string): string {
  return name.replace(/^(?:(?:⚲|📍|📌)\s*)+/u, "").trim() || name.trim();
}

export function withThreadPinPrefix(name: string): string {
  const base = stripThreadPinPrefix(name);
  return `${THREAD_PIN_PREFIX}${base}`.slice(0, 100);
}

export function decodeSnowflakeTimestampMs(id: string): number | null {
  if (!/^\d{17,22}$/.test(id)) {
    return null;
  }
  try {
    const DISCORD_EPOCH = 1420070400000n;
    return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
  } catch {
    return null;
  }
}

/** For jobs that go on after the chat that waited for them moved on. */
export function stoppedWaitingNote(jobIds: readonly string[]): string {
  const jobs = `${jobIds.length} background job${jobIds.length === 1 ? "" : "s"}`;
  return `-# Stopped waiting for ${jobs} (${jobIds.map((id) => `\`${id}\``).join(", ")}). Still running, \`!jobs stop <id>\` ends one.`;
}

export const MAX_NUKE_CARRY_OVER_FILE_BYTES = 24 * 1024 * 1024; // 24 MiB per attachment
export const DEFAULT_THREAD_ACP_IDLE_TIMEOUT_MS = 20 * 60 * 1000; // 20 minutes
export const DEFAULT_THREAD_BANNER_OPENING_WAIT_MS = 2_000;
export const REPOSTER_WEBHOOK_NAME = "Teto Thread Reposter";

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
  model_outage: {
    favored_model: string;
    reason: string;
    available_models: string[];
  } | null;
}

export interface CopilotBridgeStatus {
  enabled: boolean;
  /** Copilot's current model list as seen by the running workers (empty when unknown). */
  available_models?: string[];
  acp_daemon: { url: string };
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
  background_jobs?: { waiting_requests: number; running_jobs: number };
}

/** One prompt outside any chat. */
export interface OneOffRequest {
  prompt: string;
  model: string;
  timeoutMs: number;
}

export interface CopilotBridgeDiscordClient {
  sendMessage: DiscordClient["sendMessage"];
  openDm?: DiscordClient["openDm"];
  forwardMessage?: DiscordClient["forwardMessage"];
  editMessage: DiscordClient["editMessage"];
  deleteMessage?: DiscordClient["deleteMessage"];
  deleteChannel?: DiscordClient["deleteChannel"];
  getChannel?: DiscordClient["getChannel"];
  getGuildMember?: DiscordClient["getGuildMember"];
  listChannelWebhooks?: DiscordClient["listChannelWebhooks"];
  createWebhook?: DiscordClient["createWebhook"];
  executeWebhook?: DiscordClient["executeWebhook"];
  listChannels?: DiscordClient["listChannels"];
  listActiveThreads?: DiscordClient["listActiveThreads"];
  listArchivedThreads?: DiscordClient["listArchivedThreads"];
  createThread?: DiscordClient["createThread"];
  addThreadMember?: DiscordClient["addThreadMember"];
  updateThread?: DiscordClient["updateThread"];
  getMessages?: DiscordClient["getMessages"];
  nukeChannel?: DiscordClient["nukeChannel"];
  addReaction: DiscordClient["addReaction"];
  triggerTyping: DiscordClient["triggerTyping"];
}

export interface BridgeThreadGateway {
  getThreadInfo(threadId: string): GatewayThreadInfo | null;
}

export interface BridgeVoiceGateway {
  getUserVoiceChannelId(guildId: string, userId: string): string | null;
  getVoiceChannelMembers(guildId: string, channelId: string): string[];
  getKnownUserLabel(userId: string): { username: string; global_name: string | null } | null;
  getVoiceAdapterCreator(guildId: string): DiscordGatewayAdapterCreator;
}

export interface BridgeVoiceController {
  warmUpBeforeJoin?(): Promise<void>;
  join(options: {
    guildId: string;
    channelId: string;
    textChannelId: string;
    adapterCreator: DiscordGatewayAdapterCreator;
  }): Promise<VoiceSessionStatus>;
  leave(guildId: string): boolean;
  speak(
    guildId: string,
    rawText: string,
    options?: { force?: boolean; interrupt?: boolean; onStage?: (stage: "generating" | "speaking" | "done") => void },
  ): Promise<boolean>;
  stopSpeaking(guildId?: string): void;
  setSpeakReplies(guildId: string, enabled: boolean): boolean;
  setVoiceId?(voiceId: string): string;
  getRecentRecordings?(limit?: number): VoiceDebugRecording[];
  getSessionStatus(guildId: string): VoiceSessionStatus | null;
  dispose(): void;
}

export interface CopilotBridgeOptions {
  config: CopilotBridgeConfig;
  client: CopilotBridgeDiscordClient;
  tokenProvider?: () => string | undefined;
  voiceAcpClientFactory?: (
    userId: string,
    model: string,
    reasoningEffort: ReasoningEffort,
  ) => AcpClientLike;
  typingIntervalMs?: number;
  clearNoticeAutoDeleteMs?: number;
  threadBannerOpeningWaitMs?: number;
  threadAcpIdleTimeoutMs?: number;
  /** How long the status message waits before it moves below a new message. */
  statusMoveDelayMs?: number;
  /** Waits between tries to post an answer while Discord has problems. */
  answerRetryDelaysMs?: readonly number[];
  /** Lists Copilot's models. Without it, chats only know what their Copilot process says. */
  fetchModels?: () => Promise<CopilotModel[] | null>;
  /** Copilot CLI cache dir cleared by `!model refresh` (null disables clearing). */
  copilotCacheDir?: string | null;
  baseEnv?: NodeJS.ProcessEnv;
  /** Main Teto's signing key. Defaults to a new random one. */
  tokens?: ChatTokens;
  fetchFn?: typeof fetch;
  tablePngRenderer?: TablePngRenderer;
  /** Tests: replaces Copilot's database of sessions. */
  sessionStorePath?: string;
  /** Tests: replaces copying a Copilot session with the real CLI. */
  forkSession?: RewindDeps["fork"];
  voiceManager?: BridgeVoiceController | DiscordVoiceManager;
  voiceGateway?: BridgeVoiceGateway;
  threadGateway?: BridgeThreadGateway;
  visionRelay?: VisionRelayManager;
  onLog?: (message: string) => void;
  /** Tests: replaces the Docker/PowerShell background job executors. */
  jobExecutorFactory?: JobManagerDeps["executorFactory"];
  jobTickIntervalMs?: number;
}

export interface PromptVoiceContext {
  guildId: string;
  voiceChannelId: string;
  durationSeconds: number;
  language: string | null;
  /** True when the fast voice session delegated/handed off this task to the receiving chat/thread. */
  delegatedToMain?: boolean;
  /** Display label of the session answering (e.g. "main" or a thread name like "ElvenReader"). */
  targetLabel?: string;
}

export type PromptScheduledContext = AcpScheduledContext;

export function isVideoBannerFilename(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return ext === ".mp4" || ext === ".webm" || ext === ".mov";
}

export function getBannerContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return ext === ".mp4"
    ? "video/mp4"
    : ext === ".webm"
      ? "video/webm"
      : ext === ".mov"
        ? "video/quicktime"
        : ext === ".gif"
          ? "image/gif"
          : ext === ".png"
            ? "image/png"
            : ext === ".jpg" || ext === ".jpeg"
              ? "image/jpeg"
              : ext === ".webp"
                ? "image/webp"
                : "application/octet-stream";
}

export async function downloadDiscordImagesForAcp(
  event: DiscordEventRecord,
  fetchFn: typeof fetch,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<AcpImageAttachment[]> {
  const allAttachments = [
    ...(event.attachments ?? []),
    ...(event.referenced_message?.attachments ?? []),
    ...[...(event.referenced_message?.forwarded ?? []), ...(event.forwarded ?? [])].flatMap((forward) => forward.attachments),
  ];
  if (allAttachments.length === 0) {
    return [];
  }

  const resolveImageMime = (
    contentType: string | null | undefined,
    filename: string,
  ): string | null => {
    const normalized = (contentType ?? "").split(";")[0].trim().toLowerCase();
    if (normalized === "image/jpg") return "image/jpeg";
    if (SUPPORTED_ACP_IMAGE_MIMES.has(normalized)) return normalized;
    const ext = path.extname(filename).toLowerCase();
    if (ext === ".png") return "image/png";
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".webp") return "image/webp";
    if (ext === ".gif") return "image/gif";
    return null;
  };

  const images: AcpImageAttachment[] = [];
  for (const att of allAttachments) {
    if (images.length >= MAX_ACP_IMAGES_PER_PROMPT) {
      break;
    }
    if (signal?.aborted) {
      break;
    }
    const mimeType = resolveImageMime(att.content_type, att.filename);
    if (!mimeType) {
      continue;
    }
    if (typeof att.size === "number" && att.size > MAX_ACP_IMAGE_BYTES) {
      log(
        `Skipping oversized Discord image attachment ${att.filename} (${att.size} bytes > ${MAX_ACP_IMAGE_BYTES})`,
      );
      continue;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(att.url);
    } catch {
      continue;
    }
    if (
      parsedUrl.protocol !== "https:" ||
      !ALLOWED_DISCORD_IMAGE_HOSTS.has(parsedUrl.hostname.toLowerCase())
    ) {
      continue;
    }

    const fetchController = new AbortController();
    const timeout = setTimeout(() => fetchController.abort(), ACP_IMAGE_FETCH_TIMEOUT_MS);
    const forwardAbort = () => fetchController.abort();
    signal?.addEventListener("abort", forwardAbort, { once: true });

    try {
      const res = await fetchFn(parsedUrl.toString(), {
        signal: fetchController.signal,
      });
      if (!res.ok) {
        log(`Failed to fetch Discord image ${att.filename}: HTTP ${res.status}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_ACP_IMAGE_BYTES) {
        continue;
      }
      const responseMime = resolveImageMime(res.headers.get("content-type"), att.filename);
      images.push({
        data: buf.toString("base64"),
        mimeType: responseMime ?? mimeType,
      });
    } catch (err) {
      if (!signal?.aborted) {
        log(
          `Failed to fetch Discord image ${att.filename}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", forwardAbort);
    }
  }

  return images;
}

export async function downloadDiscordAttachmentBytes(
  att: { filename: string; url: string; content_type: string | null; size: number },
  fetchFn: typeof fetch,
  log: (message: string) => void,
): Promise<{ filename: string; data: Uint8Array; contentType?: string } | null> {
  if (typeof att.size === "number" && att.size > MAX_NUKE_CARRY_OVER_FILE_BYTES) {
    log(
      `Skipping oversized carry-over attachment ${att.filename} (${att.size} bytes > ${MAX_NUKE_CARRY_OVER_FILE_BYTES})`,
    );
    return null;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(att.url);
  } catch {
    return null;
  }
  if (
    parsedUrl.protocol !== "https:" ||
    !ALLOWED_DISCORD_IMAGE_HOSTS.has(parsedUrl.hostname.toLowerCase())
  ) {
    return null;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ACP_IMAGE_FETCH_TIMEOUT_MS);
  try {
    const res = await fetchFn(parsedUrl.toString(), { signal: controller.signal });
    if (!res.ok) {
      log(`Failed to download carry-over attachment ${att.filename}: HTTP ${res.status}`);
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_NUKE_CARRY_OVER_FILE_BYTES) {
      return null;
    }
    const contentType =
      (res.headers.get("content-type") ?? att.content_type ?? "").split(";")[0].trim() ||
      undefined;
    return {
      filename: att.filename,
      data: new Uint8Array(buf),
      contentType,
    };
  } catch (err) {
    log(
      `Failed to download carry-over attachment ${att.filename}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
