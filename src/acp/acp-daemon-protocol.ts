import type {
  AcpConfigOption,
  AcpImageAttachment,
  AcpHttpMcpServerSpec,
  AcpMcpServerSpec,
  AcpModelSettings,
  AcpProgressUpdate,
  AcpPromptResult,
  CopilotAcpRestrictionOptions,
} from "./copilot-acp.js";
import type { ContextTier, ReasoningEffort } from "../core/config.js";
import type { ScheduledRun } from "../scheduler/automation.js";

export interface AcpScheduledContext {
  taskId: string;
  taskName: string;
  ownerUserId: string;
  guildId: string | null;
  dmOwner: boolean;
  run?: ScheduledRun;
  fallbackFrom?: string;
  previousModel?: string;
}

export interface AcpTurnMetadata {
  userId: string;
  guildId?: string | null;
  channelId: string;
  /** Who wrote the message in that channel. Missing if nobody did, such as for schedules and voice. */
  authorId?: string;
  triggerMessageId: string;
  threadId?: string | null;
  voiceOnly?: boolean;
  voiceContext?: {
    guildId: string;
    voiceChannelId: string;
    durationSeconds: number;
    language: string | null;
  } | null;
  scheduledContext?: AcpScheduledContext | null;
  /** A small line for under the answer. */
  footnote?: string;
  /** Background-job request the turn belongs to (lets a restarted http.js resume it). */
  jobRequestId?: string | null;
  /** The request text, so a request first persisted mid-turn can be rebuilt after a restart. */
  jobSummary?: string | null;
  /** An `!ask`, which runs in its own temporary worker instead of the chat's. */
  sideQuestion?: boolean;
}

export interface AcpPromptOptions {
  preferredSessionId?: string | null;
  timeoutMs: number;
  signal?: AbortSignal;
  images?: readonly AcpImageAttachment[];
  onProgress?: (update: AcpProgressUpdate) => void;
  /** Optional metadata stored on the ACP daemon so turns survive an http.js restart. */
  turnMetadata?: AcpTurnMetadata;
  /** Invoked once the daemon assigns a durable turnId (remote mode only). */
  onTurnStarted?: (turnId: string) => void;
}

/**
 * Common interface implemented by both in-process `CopilotAcpClient` and
 * out-of-process `RemoteAcpClient` (backed by `dist/acp-daemon.js`).
 */
export interface AcpClientLike {
  readonly connected: boolean;
  readonly pid: number | null;
  readonly currentSessionId: string | null;
  readonly currentConfigOptions: AcpConfigOption[];
  getAvailableModels(): string[];
  restart(preferredSessionId?: string | null): Promise<{ sessionId: string; availableModels: string[] }>;
  ensureReady(preferredSessionId?: string | null): Promise<string>;
  prompt(text: string, options: AcpPromptOptions): Promise<AcpPromptResult>;
  applyModelSettings(settings: AcpModelSettings): Promise<void>;
  resetSession(): Promise<string>;
  switchSession(targetSessionId: string): Promise<string>;
  /**
   * Detaches local state on `http.js` shutdown.
   * For in-process `CopilotAcpClient`, stops the child process;
   * for `RemoteAcpClient`, leaves the daemon worker alive so in-flight turns survive restart!
   */
  stop(): void;
  /**
   * Permanently terminates the underlying ACP child process (used on thread delete,
   * archive, nuke, or idle reap). Falls back to `stop()` for in-process clients.
   */
  destroy?(): Promise<void> | void;
}

export interface AcpWorkerSpec extends CopilotAcpRestrictionOptions {
  command: string;
  prefixArgs: string[];
  cwd: string;
  env: Record<string, string>;
  allowAll: boolean;
  allowAllTools: boolean;
  autoApprovePermissions?: boolean;
  mcpServers?: Array<AcpMcpServerSpec | AcpHttpMcpServerSpec>;
  initialModel?: string | null;
  initialReasoningEffort?: ReasoningEffort | null;
  initialContextTier?: ContextTier | null;
  rpcTimeoutMs?: number;
  sessionLoadTimeoutMs?: number;
  cancelGraceMs?: number;
  logLabel?: string;
}

export interface AcpWorkerState {
  workerKey: string;
  connected: boolean;
  pid: number | null;
  sessionId: string | null;
  configOptions: AcpConfigOption[];
  availableModels: string[];
  busy: boolean;
  activeTurnId: string | null;
}

export type AcpTurnStatus = "running" | "completed" | "failed" | "cancelled";

export interface AcpTurnSummary {
  turnId: string;
  workerKey: string;
  status: AcpTurnStatus;
  acked: boolean;
  startedAt: string;
  startedAtMs: number;
  finishedAt: string | null;
  sessionId: string | null;
  metadata: AcpTurnMetadata | null;
  progressCount: number;
  result: AcpPromptResult | null;
  error: string | null;
}

export type AcpTurnStreamEvent =
  | { type: "progress"; index: number; update: AcpProgressUpdate }
  | { type: "heartbeat" }
  | { type: "done"; result: AcpPromptResult; sessionId: string | null }
  | { type: "error"; error: string; sessionId: string | null };

export interface AcpDaemonHealth {
  status: "ok";
  pid: number;
  uptime_seconds: number;
  worker_count: number;
  connected_workers: number;
  running_turns: number;
  pending_turns: number;
  workers: AcpWorkerState[];
}
