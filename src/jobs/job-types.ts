export type JobExecutorKind = "docker" | "powershell";

/** A background job is a tracked process (launched by Teto) or a check command the model registered. */
export type JobKind = "process" | "check";

export type JobState =
  | "running"
  | "succeeded"
  | "failed"
  | "lost"
  | "stopped"
  | "released";

export type JobRequestState =
  | "working"
  | "waiting"
  | "wake_pending"
  | "paused"
  | "done"
  | "cancelled";

export type WakePolicy = "all" | "any";

export interface JobCheckSpec {
  command: string;
  timeoutSec: number;
  maxIntervalSec: number | null;
}

export interface JobRecord {
  id: string;
  kind: JobKind;
  executor: JobExecutorKind;
  ownerUserId: string;
  laneKey: string;
  requestId: string | null;
  label: string;
  state: JobState;
  /** True once the model or a user explicitly stopped waiting for this job. */
  released: boolean;
  /** True once a wake prompt has included this job's final outcome. */
  reported: boolean;
  createdAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  outcomeNote: string | null;
  /** Process jobs */
  command?: string;
  workdir?: string;
  runDir?: string;
  pid?: number | null;
  promoted?: boolean;
  leftoverProcesses?: number | null;
  /** Check jobs */
  check?: JobCheckSpec;
  backoffAnchorAt: string;
  nextCheckAt: string | null;
  lastCheckAt: string | null;
  lastCheckResult: "pending" | "done" | "error" | null;
  lastCheckOutput: string | null;
  lastProgress: string | null;
  checkErrorSince: string | null;
  consecutiveCheckErrors: number;
  checkErrorReported: boolean;
}

export interface JobRequestEventInfo {
  messageId: string;
  channelId: string;
  guildId: string;
  /** The author really wrote it in that channel. False for voice. */
  writtenHere?: boolean;
  authorId: string;
  authorUsername: string;
  authorGlobalName: string | null;
}

export interface JobRequestRecord {
  id: string;
  ownerUserId: string;
  laneKey: string;
  state: JobRequestState;
  channelId: string;
  guildId: string;
  trigger: JobRequestEventInfo;
  summary: string;
  /** The message it replied to. Older records don't have it. */
  quote?: { from: string; text: string } | null;
  statusText: string | null;
  note: string | null;
  wakePolicy: WakePolicy;
  wakeAt: string | null;
  deadlineAt: string | null;
  wakeReason: string | null;
  wakeCount: number;
  /** How often a restart cut off Copilot while it worked on this. */
  cutOffs?: number;
  /** Background work or a timed check-in has woken Copilot up for this. */
  followedUp?: boolean;
  createdAt: string;
  updatedAt: string;
  lastProgressText: string | null;
}

export interface JobStoreData {
  version: 1;
  requests: JobRequestRecord[];
  jobs: JobRecord[];
}

export const MAX_WAKES_PER_REQUEST = 20;
/** The work itself may be what causes the restarts. */
export const MAX_CUT_OFFS_PER_REQUEST = 3;
export const DEFAULT_DEADLINE_HOURS = 12;
export const MAX_DEADLINE_HOURS = 72;
export const DEFAULT_PROMOTE_AFTER_SECONDS = 120;
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 60;
export const MAX_CHECK_TIMEOUT_SECONDS = 30 * 60;
export const MAX_RUNNING_JOBS_PER_USER = 8;
export const MAX_CONCURRENT_CHECKS = 4;
export const MAX_CONCURRENT_CHECKS_PER_USER = 2;
export const CHECK_ERROR_WAKE_AFTER_MS = 15 * 60_000;
export const CHECK_ERROR_WAKE_MIN_ATTEMPTS = 3;
export const FINISHED_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const SANDBOX_RUN_DIR_RETENTION_MS = 24 * 60 * 60_000;
export const MAX_CHECK_OUTPUT_CHARS = 2_000;

/** Elapsed → next interval table agreed for checks that genuinely need polling. */
const BACKOFF_TABLE: ReadonlyArray<readonly [number, number]> = [
  [15_000, 1_000],
  [60_000, 3_000],
  [2 * 60_000, 5_000],
  [5 * 60_000, 15_000],
  [15 * 60_000, 60_000],
  [30 * 60_000, 2 * 60_000],
  [60 * 60_000, 5 * 60_000],
  [2 * 60 * 60_000, 10 * 60_000],
  [4 * 60 * 60_000, 15 * 60_000],
  [8 * 60 * 60_000, 20 * 60_000],
];
const BACKOFF_TAIL_MS = 30 * 60_000;

export function backoffIntervalMs(elapsedMs: number, maxIntervalSec?: number | null): number {
  let interval = BACKOFF_TAIL_MS;
  for (const [upTo, every] of BACKOFF_TABLE) {
    if (elapsedMs < upTo) {
      interval = every;
      break;
    }
  }
  if (maxIntervalSec && maxIntervalSec > 0) {
    interval = Math.min(interval, Math.max(1_000, maxIntervalSec * 1_000));
  }
  return interval;
}

export type CheckOutcome =
  | { kind: "done"; exitCode: number; progress: string | null }
  | { kind: "pending"; progress: string | null }
  | { kind: "error"; message: string };

/**
 * Parses the check protocol: `TETO_DONE exit=<n>` (finished), `TETO_PENDING [progress]` (not yet),
 * anything else is "couldn't check". The last marker line wins.
 */
export function parseCheckOutput(
  stdout: string,
  stderr: string,
  processExitCode: number | null,
  timedOut: boolean,
): CheckOutcome {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const done = /^TETO_DONE\s+exit=(-?\d+)\b\s*(.*)$/i.exec(lines[i]);
    if (done) {
      const progress = done[2]?.trim() || null;
      return { kind: "done", exitCode: Number.parseInt(done[1], 10), progress };
    }
    const pending = /^TETO_PENDING\b\s*(.*)$/i.exec(lines[i]);
    if (pending) {
      return { kind: "pending", progress: pending[1]?.trim() || null };
    }
  }
  if (timedOut) {
    return { kind: "error", message: "Check timed out before printing TETO_DONE or TETO_PENDING." };
  }
  const tail = (stderr.trim() || stdout.trim()).split(/\r?\n/).slice(-3).join(" | ").slice(0, 300);
  return {
    kind: "error",
    message: `Check exited ${processExitCode ?? "?"} without TETO_DONE/TETO_PENDING${tail ? `: ${tail}` : "."}`,
  };
}

export function isOpenRequestState(state: JobRequestState): boolean {
  return state === "working" || state === "waiting" || state === "wake_pending";
}

export function laneKeyForMain(userId: string): string {
  return `main:${userId}`;
}

export function laneKeyForThread(threadId: string): string {
  return `thread:${threadId}`;
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) {
    const sec = totalSec % 60;
    return sec && totalMin < 10 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
  }
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return min ? `${hours}h ${min}m` : `${hours}h`;
}

export function clampText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function tailText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…${text.slice(text.length - maxChars + 1)}`;
}
