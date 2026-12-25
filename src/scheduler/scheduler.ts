import { can, type Action, type Actor } from "../access/policy.js";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Cron } from "croner";
import type { UserRole } from "../core/config.js";
import { atomicWriteFileSync } from "../core/fs-utils.js";
import {
  automationFor, automationMode, automationSchema, recordRun, reviewDue,
  type Automation, type RunMetric, type ScheduledRun,
} from "./automation.js";

const SNOWFLAKE_RE = /^\d{17,22}$/;
const MAX_TIMER_DELAY_MS = 2_147_483_647; // 2^31 - 1 (~24.8 days) to prevent Node 32-bit timer overflow
const DEFAULT_MIN_INTERVAL_MS = 60_000; // 1 minute minimum for recurring jobs
const DEFAULT_MISFIRE_GRACE_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_MAX_TASKS_PER_USER = 25;
const DEFAULT_MAX_TASKS_PER_ADMIN = 100;
const MAX_NAME_LENGTH = 100;
const MAX_PAYLOAD_LENGTH = 4_000;
const MAX_MESSAGE_PAYLOAD_LENGTH = 2_000;

export type ScheduleKind = "once" | "interval" | "cron";
export type ScheduleActionKind = "message" | "prompt";
export type ScheduleMisfirePolicy = "skip" | "run_once";

export interface ScheduledTask {
  id: string;
  name: string;
  owner_user_id: string;
  guild_id: string | null;
  channel_id: string;
  thread_id: string | null;
  parent_channel_id: string | null;
  action_kind: ScheduleActionKind;
  dm_owner: boolean;
  payload: string;
  schedule_kind: ScheduleKind;
  run_at: string | null;
  every_ms: number | null;
  cron: string | null;
  timezone: string | null;
  misfire_policy: ScheduleMisfirePolicy;
  next_run_at: string;
  last_run_at: string | null;
  last_error: string | null;
  pending_prompt_id?: string;
  automation?: Automation;
  run_count: number;
  created_at: string;
  updated_at: string;
}

export interface PromptDispatch extends ScheduledTask {
  review?: boolean;
  scheduledAt?: number;
}

export interface CreateScheduleInput {
  name: string;
  owner_user_id?: string;
  guild_id?: string | null;
  channel_id: string;
  action_kind: ScheduleActionKind;
  dm_owner?: boolean;
  payload: string;
  schedule_kind: ScheduleKind;
  run_at?: string;
  every_ms?: number;
  cron?: string;
  timezone?: string;
  misfire_policy?: ScheduleMisfirePolicy;
}

export type ScheduleActor = Actor;

export interface ScheduleChannelResolution {
  guildId: string | null;
  isThread: boolean;
  parentChannelId: string | null;
  ownerUserId: string | null;
}

export interface SchedulerStatus {
  enabled: boolean;
  running: boolean;
  total_tasks: number;
  next_run_at: string | null;
  tasks_by_kind: {
    once: number;
    interval: number;
    cron: number;
  };
  thread_bound_tasks: number;
  in_flight_count: number;
}

export class SchedulerValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchedulerValidationError";
  }
}

export class SchedulerPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchedulerPermissionError";
  }
}

export class SchedulerNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchedulerNotFoundError";
  }
}

export interface SchedulerOptions {
  storeFilePath: string;
  defaultTimezone?: string;
  minIntervalMs?: number;
  misfireGraceMs?: number;
  maxTasksPerUser?: number;
  maxTasksPerAdmin?: number;
  now?: () => number;
  getUserRole: (userId: string) => UserRole | null;
  /** The access Copilot has when it works for someone in a channel or thread. Defaults to their own role. */
  roleIn?: (userId: string, channelId: string) => UserRole | null;
  isChannelAllowed: (channelId: string, parentChannelId?: string | null) => boolean;
  resolveChannelInfo?: (channelId: string) => Promise<ScheduleChannelResolution | null>;
  executeMessage: (task: ScheduledTask) => Promise<void>;
  executePrompt: (task: PromptDispatch) => Promise<void | { queuedPromptId: string }>;
  onThreadScheduleCountChanged?: (threadId: string, activeCount: number) => void | Promise<void>;
  onLog?: (message: string) => void;
}

function getSystemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function computeNextRunIso(
  spec: {
    schedule_kind: ScheduleKind;
    run_at?: string | null;
    every_ms?: number | null;
    cron?: string | null;
    timezone?: string | null;
  },
  afterMs: number,
  minIntervalMs: number,
): string {
  if (spec.schedule_kind === "once") {
    if (!spec.run_at || typeof spec.run_at !== "string") {
      throw new SchedulerValidationError("`run_at` (ISO 8601 timestamp) is required for one-shot schedules.");
    }
    const parsed = Date.parse(spec.run_at);
    if (!Number.isFinite(parsed)) {
      throw new SchedulerValidationError(`Invalid \`run_at\` timestamp: "${spec.run_at}".`);
    }
    return new Date(parsed).toISOString();
  }

  if (spec.schedule_kind === "interval") {
    const everyMs = spec.every_ms;
    if (typeof everyMs !== "number" || !Number.isFinite(everyMs) || !Number.isInteger(everyMs)) {
      throw new SchedulerValidationError("`every_ms` (positive integer milliseconds) is required for interval schedules.");
    }
    if (everyMs < minIntervalMs) {
      throw new SchedulerValidationError(
        `Interval \`every_ms\` must be at least ${minIntervalMs} ms (${Math.round(minIntervalMs / 1000)}s).`,
      );
    }
    return new Date(afterMs + everyMs).toISOString();
  }

  if (spec.schedule_kind === "cron") {
    const expr = spec.cron?.trim();
    if (!expr) {
      throw new SchedulerValidationError("`cron` (5-field expression, e.g. '0 9 * * 1-5') is required for cron schedules.");
    }
    const tz = spec.timezone?.trim() || getSystemTimezone();
    if (!isValidTimezone(tz)) {
      throw new SchedulerValidationError(`Invalid IANA timezone: "${tz}".`);
    }
    let job: Cron;
    try {
      job = new Cron(expr, { timezone: tz, paused: true, mode: "5-part" });
    } catch (err) {
      throw new SchedulerValidationError(
        `Invalid 5-field cron expression "${expr}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const next = job.nextRun(new Date(afterMs));
    if (!next) {
      throw new SchedulerValidationError(`Cron expression "${expr}" has no upcoming run time.`);
    }
    const upcoming = job.nextRuns(2, new Date(afterMs));
    if (upcoming.length === 2) {
      const gap = upcoming[1].getTime() - upcoming[0].getTime();
      if (gap < minIntervalMs) {
        throw new SchedulerValidationError(
          `Cron expression "${expr}" fires more frequently than the minimum interval of ${Math.round(minIntervalMs / 1000)}s.`,
        );
      }
    }
    return next.toISOString();
  }

  throw new SchedulerValidationError(`Unsupported schedule_kind: "${String(spec.schedule_kind)}".`);
}

function generateScheduleId(existing: ReadonlyMap<string, ScheduledTask>): string {
  for (let i = 0; i < 16; i++) {
    const candidate = `sch_${randomBytes(4).toString("hex")}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  return `sch_${randomBytes(8).toString("hex")}`;
}

export class Scheduler {
  private readonly storeFilePath: string;
  private readonly defaultTimezone: string;
  private readonly minIntervalMs: number;
  private readonly misfireGraceMs: number;
  private readonly maxTasksPerUser: number;
  private readonly maxTasksPerAdmin: number;
  private readonly nowFn: () => number;
  private readonly getUserRole: (userId: string) => UserRole | null;
  private readonly roleIn: (userId: string, channelId: string) => UserRole | null;
  private readonly isChannelAllowed: (channelId: string, parentChannelId?: string | null) => boolean;
  private readonly resolveChannelInfo?: (channelId: string) => Promise<ScheduleChannelResolution | null>;
  private readonly executeMessage: (task: ScheduledTask) => Promise<void>;
  private readonly executePrompt: SchedulerOptions["executePrompt"];
  private readonly onThreadScheduleCountChanged?: (
    threadId: string,
    activeCount: number,
  ) => void | Promise<void>;
  private readonly log: (message: string) => void;

  private readonly tasks = new Map<string, ScheduledTask>();
  private readonly inFlightIds = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private stopped = false;

  constructor(options: SchedulerOptions) {
    this.storeFilePath = options.storeFilePath;
    this.defaultTimezone = options.defaultTimezone?.trim() || getSystemTimezone();
    this.minIntervalMs = Math.max(10, options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS);
    this.misfireGraceMs = Math.max(0, options.misfireGraceMs ?? DEFAULT_MISFIRE_GRACE_MS);
    this.maxTasksPerUser = Math.max(1, options.maxTasksPerUser ?? DEFAULT_MAX_TASKS_PER_USER);
    this.maxTasksPerAdmin = Math.max(1, options.maxTasksPerAdmin ?? DEFAULT_MAX_TASKS_PER_ADMIN);
    this.nowFn = options.now ?? (() => Date.now());
    this.getUserRole = options.getUserRole;
    this.roleIn = options.roleIn ?? options.getUserRole;
    this.isChannelAllowed = options.isChannelAllowed;
    this.resolveChannelInfo = options.resolveChannelInfo;
    this.executeMessage = options.executeMessage;
    this.executePrompt = options.executePrompt;
    this.onThreadScheduleCountChanged = options.onThreadScheduleCountChanged;
    this.log = options.onLog ?? (() => {});

    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!existsSync(this.storeFilePath)) {
        return;
      }
      const raw = readFileSync(this.storeFilePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const list: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { tasks?: unknown }).tasks)
          ? (parsed as { tasks: unknown[] }).tasks
          : [];
      for (const item of list) {
        const normalized = this.normalizePersistedTask(item);
        if (normalized) {
          this.tasks.set(normalized.id, normalized);
        }
      }
    } catch (err) {
      this.log(
        `Failed to load schedules from ${this.storeFilePath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private normalizePersistedTask(raw: unknown): ScheduledTask | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    const r = raw as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const owner = typeof r.owner_user_id === "string" ? r.owner_user_id.trim() : "";
    const channelId = typeof r.channel_id === "string" ? r.channel_id.trim() : "";
    const payload = typeof r.payload === "string" ? r.payload : "";
    const actionKind = r.action_kind === "message" || r.action_kind === "prompt" ? r.action_kind : null;
    const scheduleKind =
      r.schedule_kind === "once" || r.schedule_kind === "interval" || r.schedule_kind === "cron"
        ? r.schedule_kind
        : null;
    const nextRunAt = typeof r.next_run_at === "string" && Number.isFinite(Date.parse(r.next_run_at))
      ? new Date(Date.parse(r.next_run_at)).toISOString()
      : null;

    if (!id || !name || !SNOWFLAKE_RE.test(owner) || !SNOWFLAKE_RE.test(channelId) || !actionKind || !scheduleKind || !nextRunAt) {
      return null;
    }

    const task: ScheduledTask = {
      id,
      name: name.slice(0, MAX_NAME_LENGTH),
      owner_user_id: owner,
      guild_id: typeof r.guild_id === "string" && SNOWFLAKE_RE.test(r.guild_id) ? r.guild_id : null,
      channel_id: channelId,
      thread_id: typeof r.thread_id === "string" && SNOWFLAKE_RE.test(r.thread_id) ? r.thread_id : null,
      parent_channel_id:
        typeof r.parent_channel_id === "string" && SNOWFLAKE_RE.test(r.parent_channel_id)
          ? r.parent_channel_id
          : null,
      action_kind: actionKind,
      dm_owner: r.dm_owner !== false,
      payload,
      schedule_kind: scheduleKind,
      run_at: typeof r.run_at === "string" ? r.run_at : null,
      every_ms: typeof r.every_ms === "number" && Number.isFinite(r.every_ms) ? r.every_ms : null,
      cron: typeof r.cron === "string" ? r.cron : null,
      timezone: typeof r.timezone === "string" ? r.timezone : null,
      misfire_policy: r.misfire_policy === "run_once" ? "run_once" : "skip",
      next_run_at: nextRunAt,
      last_run_at: typeof r.last_run_at === "string" ? r.last_run_at : null,
      last_error: typeof r.last_error === "string" ? r.last_error : null,
      ...(typeof r.pending_prompt_id === "string" ? { pending_prompt_id: r.pending_prompt_id } : {}),
      run_count: typeof r.run_count === "number" && Number.isFinite(r.run_count) ? r.run_count : 0,
      created_at: typeof r.created_at === "string" ? r.created_at : nextRunAt,
      updated_at: typeof r.updated_at === "string" ? r.updated_at : nextRunAt,
    };
    if (r.automation && actionKind === "prompt" && scheduleKind !== "once") {
      const parsed = automationSchema.safeParse(r.automation);
      if (parsed.success) {
        task.automation = parsed.data;
        task.automation = automationFor(task);
      } else {
        this.log(`Invalid automation for ${id}; reverting to model execution.`);
        task.last_error = "Invalid automation state; model execution required.";
      }
    }
    return task;
  }

  private persist(): void {
    try {
      const serialized = JSON.stringify(
        {
          version: 1,
          tasks: Array.from(this.tasks.values()).sort((a, b) =>
            a.next_run_at.localeCompare(b.next_run_at),
          ),
        },
        null,
        2,
      );
      atomicWriteFileSync(this.storeFilePath, `${serialized}\n`);
    } catch (err) {
      this.log(
        `Failed to persist schedules to ${this.storeFilePath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  start(): void {
    if (this.stopped) {
      return;
    }
    if (this.started) {
      this.armNextTimer();
      return;
    }
    this.started = true;
    this.reconcileOverdueOnStartup();
    this.armNextTimer();
    this.log(`Scheduler started with ${this.tasks.size} active schedule(s).`);
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private reconcileOverdueOnStartup(): void {
    const nowMs = this.nowFn();
    let changed = false;
    const dueToFire: ScheduledTask[] = [];
    const affectedThreads = new Set<string>();

    for (const task of Array.from(this.tasks.values())) {
      const nextMs = Date.parse(task.next_run_at);
      if (!Number.isFinite(nextMs) || nextMs > nowMs) {
        continue;
      }

      const overdueMs = nowMs - nextMs;
      const shouldRunOnce = task.misfire_policy === "run_once" && overdueMs <= this.misfireGraceMs;

      if (shouldRunOnce) {
        dueToFire.push(task);
        continue;
      }

      // Skip missed run(s)
      if (task.schedule_kind === "once") {
        this.tasks.delete(task.id);
        changed = true;
        if (task.thread_id) {
          affectedThreads.add(task.thread_id);
        }
        this.log(
          `Expired missed one-shot schedule "${task.name}" (${task.id}, overdue by ${Math.round(overdueMs / 1000)}s).`,
        );
      } else {
        try {
          task.next_run_at = computeNextRunIso(task, nowMs, this.minIntervalMs);
          task.updated_at = new Date(nowMs).toISOString();
          changed = true;
          this.log(
            `Skipped missed recurring schedule "${task.name}" (${task.id}); next run at ${task.next_run_at}.`,
          );
        } catch (err) {
          this.tasks.delete(task.id);
          changed = true;
          if (task.thread_id) {
            affectedThreads.add(task.thread_id);
          }
          this.log(
            `Removed invalid schedule "${task.name}" (${task.id}) during startup: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    if (changed) {
      this.persist();
      for (const tid of affectedThreads) {
        this.notifyThreadScheduleCount(tid);
      }
    }

    for (const task of dueToFire) {
      void this.fireTask(task.id, { manual: false });
    }
  }

  private armNextTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.started || this.stopped || this.tasks.size === 0) {
      return;
    }

    let earliestMs = Infinity;
    for (const task of this.tasks.values()) {
      if (this.inFlightIds.has(task.id)) {
        continue;
      }
      const nextMs = Date.parse(task.next_run_at);
      if (Number.isFinite(nextMs) && nextMs < earliestMs) {
        earliestMs = nextMs;
      }
    }

    if (!Number.isFinite(earliestMs)) {
      return;
    }

    const delayMs = Math.max(0, Math.min(earliestMs - this.nowFn(), MAX_TIMER_DELAY_MS));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.onTimerTick();
    }, delayMs);
    this.timer.unref();
  }

  private onTimerTick(): void {
    if (!this.started || this.stopped) {
      return;
    }
    const nowMs = this.nowFn();
    const dueIds: string[] = [];

    for (const task of this.tasks.values()) {
      if (this.inFlightIds.has(task.id)) {
        continue;
      }
      const nextMs = Date.parse(task.next_run_at);
      if (Number.isFinite(nextMs) && nextMs <= nowMs + 50) {
        dueIds.push(task.id);
      }
    }

    for (const id of dueIds) {
      void this.fireTask(id, { manual: false });
    }

    this.armNextTimer();
  }

  private notifyThreadScheduleCount(threadId: string): void {
    if (!this.onThreadScheduleCountChanged) {
      return;
    }
    const count = this.countActiveSchedulesForThread(threadId);
    try {
      const res = this.onThreadScheduleCountChanged(threadId, count);
      if (res && typeof (res as Promise<void>).catch === "function") {
        void (res as Promise<void>).catch((err) => {
          this.log(
            `Thread pin sync callback failed for ${threadId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }
    } catch (err) {
      this.log(
        `Thread pin sync callback threw for ${threadId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  countActiveSchedulesForThread(threadId: string): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.thread_id === threadId) {
        count += 1;
      }
    }
    return count;
  }

  hasActiveScheduleForThread(threadId: string): boolean {
    for (const task of this.tasks.values()) {
      if (task.thread_id === threadId) {
        return true;
      }
    }
    return false;
  }

  getActiveScheduledThreadIds(): string[] {
    const ids = new Set<string>();
    for (const task of this.tasks.values()) {
      if (task.thread_id) {
        ids.add(task.thread_id);
      }
    }
    return Array.from(ids);
  }

  private verify({ userId, role }: ScheduleActor): Actor {
    const ownRole = this.getUserRole(userId);
    if (!ownRole) throw new SchedulerPermissionError(`User ${userId} is not allowlisted for MagicMaid.`);
    // Copilot in a sandbox has less access than the person it works for.
    return { userId, role: role === "admin" ? ownRole : "user" };
  }

  /** Nobody can use a schedule that runs with more access than they have themselves. */
  private canUse(actor: Actor, action: Action, ownerId: string, channelId: string): boolean {
    return can(actor, action, ownerId) && (actor.role === "admin" || this.roleIn(ownerId, channelId) === "user");
  }

  async createTask(input: CreateScheduleInput, actor: ScheduleActor): Promise<ScheduledTask> {
    const verified = this.verify(actor);
    const requestedOwner = input.owner_user_id?.trim() || actor.userId;
    if (!SNOWFLAKE_RE.test(requestedOwner)) {
      throw new SchedulerValidationError("`owner_user_id` must be a valid Discord snowflake ID.");
    }
    if (!can(verified, "schedule.create", requestedOwner)) {
      throw new SchedulerPermissionError("You can only create schedules for yourself.");
    }
    const ownerRole = this.getUserRole(requestedOwner);
    if (!ownerRole) {
      throw new SchedulerValidationError(
        `Target owner_user_id ${requestedOwner} is not an allowlisted MagicMaid user.`,
      );
    }

    const name = input.name?.trim();
    if (!name || name.length > MAX_NAME_LENGTH) {
      throw new SchedulerValidationError(
        `\`name\` is required and must be 1-${MAX_NAME_LENGTH} characters.`,
      );
    }

    const channelId = input.channel_id?.trim();
    if (!channelId || !SNOWFLAKE_RE.test(channelId)) {
      throw new SchedulerValidationError("`channel_id` must be a valid Discord snowflake ID.");
    }

    const actionKind = input.action_kind;
    if (actionKind !== "message" && actionKind !== "prompt") {
      throw new SchedulerValidationError("`action_kind` must be 'message' or 'prompt'.");
    }

    const payload = input.payload?.trim();
    if (!payload) {
      throw new SchedulerValidationError("`payload` must not be empty.");
    }
    const maxLen = actionKind === "message" ? MAX_MESSAGE_PAYLOAD_LENGTH : MAX_PAYLOAD_LENGTH;
    if (payload.length > maxLen) {
      throw new SchedulerValidationError(
        `\`payload\` exceeds maximum length of ${maxLen} characters for '${actionKind}'.`,
      );
    }

    // Enforce per-user quota
    let existingForOwner = 0;
    for (const t of this.tasks.values()) {
      if (t.owner_user_id === requestedOwner) {
        existingForOwner += 1;
      }
    }
    const cap = ownerRole === "admin" ? this.maxTasksPerAdmin : this.maxTasksPerUser;
    if (existingForOwner >= cap) {
      throw new SchedulerValidationError(
        `Schedule limit reached (${cap} active schedules for user ${requestedOwner}). Delete an existing schedule first.`,
      );
    }

    // Resolve channel/thread metadata & enforce channel/thread access permissions
    const channelInfo = this.resolveChannelInfo ? await this.resolveChannelInfo(channelId) : null;
    const isThread = Boolean(channelInfo?.isThread);
    const parentChannelId = isThread ? channelInfo?.parentChannelId ?? null : null;
    const guildId = input.guild_id?.trim() || channelInfo?.guildId || null;

    if (!this.isChannelAllowed(channelId, parentChannelId)) {
      throw new SchedulerPermissionError(
        `Channel ${channelId} is not in MagicMaid's allowed channel list.`,
      );
    }
    if (!this.canUse(verified, "schedule.create", requestedOwner, channelId)) {
      throw new SchedulerPermissionError("From a sandbox, you can only create schedules in sandbox threads.");
    }
    if (isThread && channelInfo?.ownerUserId && channelInfo.ownerUserId !== requestedOwner) {
      if (!can(verified, "schedule.create", channelInfo.ownerUserId)) {
        throw new SchedulerPermissionError(
          `Thread ${channelId} is owned by another user and cannot be scheduled by ${actor.userId}.`,
        );
      }
    }

    const nowMs = this.nowFn();
    const timezone =
      input.schedule_kind === "cron" ? input.timezone?.trim() || this.defaultTimezone : null;
    const nextRunAt = computeNextRunIso(
      {
        schedule_kind: input.schedule_kind,
        run_at: input.run_at ?? null,
        every_ms: input.every_ms ?? null,
        cron: input.cron ?? null,
        timezone,
      },
      nowMs,
      this.minIntervalMs,
    );

    if (input.schedule_kind === "once" && Date.parse(nextRunAt) <= nowMs) {
      throw new SchedulerValidationError(
        "`run_at` must be in the future for a one-shot schedule.",
      );
    }

    const misfirePolicy: ScheduleMisfirePolicy =
      input.misfire_policy === "skip" || input.misfire_policy === "run_once"
        ? input.misfire_policy
        : input.schedule_kind === "once"
          ? "run_once"
          : "skip";

    const nowIso = new Date(nowMs).toISOString();
    const task: ScheduledTask = {
      id: generateScheduleId(this.tasks),
      name,
      owner_user_id: requestedOwner,
      guild_id: guildId,
      channel_id: channelId,
      thread_id: isThread ? channelId : null,
      parent_channel_id: parentChannelId,
      action_kind: actionKind,
      dm_owner: input.dm_owner !== false,
      payload,
      schedule_kind: input.schedule_kind,
      run_at: input.schedule_kind === "once" ? nextRunAt : null,
      every_ms: input.schedule_kind === "interval" ? (input.every_ms ?? null) : null,
      cron: input.schedule_kind === "cron" ? (input.cron?.trim() ?? null) : null,
      timezone,
      misfire_policy: misfirePolicy,
      next_run_at: nextRunAt,
      last_run_at: null,
      last_error: null,
      run_count: 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    this.tasks.set(task.id, task);
    this.persist();
    this.armNextTimer();

    if (task.thread_id) {
      this.notifyThreadScheduleCount(task.thread_id);
    }

    this.log(
      `[user:${task.owner_user_id}] Created ${task.schedule_kind}/${task.action_kind} schedule "${task.name}" (${task.id}) -> channel=${task.channel_id}${task.thread_id ? " (thread)" : ""}, next=${task.next_run_at}`,
    );

    return { ...task };
  }

  listTasks(
    actor: ScheduleActor,
    filter: { owner_user_id?: string; channel_id?: string } = {},
  ): ScheduledTask[] {
    const verified = this.verify(actor);

    const effectiveOwnerFilter =
      can(verified, "schedule.viewAll") ? filter.owner_user_id?.trim() || undefined : actor.userId;
    const channelFilter = filter.channel_id?.trim() || undefined;

    const results: ScheduledTask[] = [];
    for (const task of this.tasks.values()) {
      if (effectiveOwnerFilter && task.owner_user_id !== effectiveOwnerFilter) {
        continue;
      }
      if (!this.canUse(verified, "schedule.view", task.owner_user_id, task.channel_id)) {
        continue;
      }
      if (channelFilter && task.channel_id !== channelFilter && task.thread_id !== channelFilter) {
        continue;
      }
      results.push({ ...task });
    }
    results.sort((a, b) => a.next_run_at.localeCompare(b.next_run_at));
    return results;
  }

  getTask(id: string): ScheduledTask | null {
    const found = this.tasks.get(id.trim());
    return found ? { ...found } : null;
  }

  deleteTask(id: string, actor: ScheduleActor): ScheduledTask {
    const verified = this.verify(actor);

    const task = this.tasks.get(id.trim());
    if (!task || !this.canUse(verified, "schedule.delete", task.owner_user_id, task.channel_id)) {
      throw new SchedulerNotFoundError(`Schedule "${id}" not found.`);
    }

    this.tasks.delete(task.id);
    this.inFlightIds.delete(task.id);
    this.persist();
    this.armNextTimer();

    if (task.thread_id) {
      this.notifyThreadScheduleCount(task.thread_id);
    }

    this.log(`[user:${actor.userId}] Deleted schedule "${task.name}" (${task.id})`);
    return { ...task };
  }

  async runTaskNow(id: string, actor: ScheduleActor, optimize = false): Promise<ScheduledTask> {
    const verified = this.verify(actor);

    const task = this.tasks.get(id.trim());
    if (!task || !this.canUse(verified, "schedule.run", task.owner_user_id, task.channel_id)) {
      throw new SchedulerNotFoundError(`Schedule "${id}" not found.`);
    }

    if (this.inFlightIds.has(task.id)) {
      throw new SchedulerValidationError(`Schedule "${task.name}" is already running.`);
    }
    if (optimize && (task.action_kind !== "prompt" || task.schedule_kind === "once")) {
      throw new SchedulerValidationError("Only recurring prompts can be optimized.");
    }
    await this.fireTask(task.id, { manual: true, optimize });
    return this.getTask(task.id) ?? { ...task };
  }

  resumePrompt(id: string, promptId: string): void {
    if (this.tasks.get(id)?.pending_prompt_id === promptId) {
      this.inFlightIds.add(id);
      this.armNextTimer();
    }
  }

  // A prompt can be queued behind the very turn that triggered it. Never block dispatch on it.
  finishPrompt(
    id: string, promptId: string, error: string | null,
    execution?: { run: ScheduledRun; metric: RunMetric },
  ): string | undefined {
    const task = this.tasks.get(id);
    if (!task || task.pending_prompt_id !== promptId) return;
    let notice: string | undefined;
    if (execution && task.schedule_kind !== "once") {
      const next = Date.parse(task.next_run_at);
      const cadence = task.every_ms ?? Date.parse(computeNextRunIso(task, next, this.minIntervalMs)) - next;
      const result = recordRun(task, execution.run, execution.metric, cadence);
      task.automation = result.automation;
      notice = result.notice;
    }
    delete task.pending_prompt_id;
    task.last_error = error;
    if (error === null) task.run_count += 1;
    task.updated_at = new Date(this.nowFn()).toISOString();
    this.inFlightIds.delete(id);
    if (!error && execution?.run.observation?.action === "complete") {
      this.tasks.delete(id);
      if (task.thread_id) this.notifyThreadScheduleCount(task.thread_id);
    }
    this.persist();
    this.armNextTimer();
    return notice;
  }

  private async fireTask(id: string, options: { manual: boolean; optimize?: boolean }): Promise<void> {
    const task = this.tasks.get(id);
    if (!task) {
      return;
    }
    if (this.inFlightIds.has(id)) {
      this.log(`Skipping overlapping trigger for schedule "${task.name}" (${id}).`);
      return;
    }

    // Fail-closed re-verification at fire time
    const ownerRole = this.getUserRole(task.owner_user_id);
    if (!ownerRole) {
      this.log(
        `Removing schedule "${task.name}" (${id}) because owner ${task.owner_user_id} is no longer allowlisted.`,
      );
      this.tasks.delete(id);
      this.persist();
      if (task.thread_id) {
        this.notifyThreadScheduleCount(task.thread_id);
      }
      this.armNextTimer();
      return;
    }

    if (!this.isChannelAllowed(task.channel_id, task.parent_channel_id)) {
      this.log(
        `Skipping schedule "${task.name}" (${id}): channel ${task.channel_id} is no longer allowlisted.`,
      );
      if (task.schedule_kind === "once") {
        this.tasks.delete(id);
        this.persist();
        if (task.thread_id) {
          this.notifyThreadScheduleCount(task.thread_id);
        }
      }
      this.armNextTimer();
      return;
    }

    this.inFlightIds.add(id);
    const snapshot: ScheduledTask = { ...task };
    const startedMs = this.nowFn();
    const startedIso = new Date(startedMs).toISOString();

    try {
      this.log(
        `[user:${snapshot.owner_user_id}] Firing ${options.manual ? "(manual) " : ""}${snapshot.action_kind} schedule "${snapshot.name}" (${snapshot.id}) -> channel=${snapshot.channel_id}`,
      );
      const dispatch = snapshot.action_kind === "message"
        ? await this.executeMessage(snapshot)
        : await this.executePrompt({
            ...snapshot,
            scheduledAt: options.manual ? startedMs : Date.parse(snapshot.next_run_at),
            review: snapshot.schedule_kind !== "once" && (options.optimize || reviewDue(snapshot, startedMs)),
          });

      const current = this.tasks.get(id);
      if (current) {
        current.last_run_at = startedIso;
        if (dispatch) {
          current.pending_prompt_id = dispatch.queuedPromptId;
        } else {
          current.last_error = null;
          current.run_count += 1;
        }
        current.updated_at = new Date(this.nowFn()).toISOString();

        if (current.schedule_kind === "once") {
          this.tasks.delete(id);
          this.persist();
          if (current.thread_id) {
            this.notifyThreadScheduleCount(current.thread_id);
          }
        } else if (!options.manual) {
          const advanceFrom = Math.max(this.nowFn(), Date.parse(current.next_run_at));
          current.next_run_at = computeNextRunIso(current, advanceFrom, this.minIntervalMs);
          this.persist();
        } else {
          this.persist();
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Schedule "${snapshot.name}" (${snapshot.id}) execution failed: ${msg}`);
      const current = this.tasks.get(id);
      if (current) {
        current.last_run_at = startedIso;
        delete current.pending_prompt_id;
        current.last_error = msg;
        if (current.automation) {
          current.automation.streak = 0;
          delete current.automation.reviewMs;
          delete current.automation.reviewAt;
        }
        current.updated_at = new Date(this.nowFn()).toISOString();
        if (current.schedule_kind === "once") {
          this.tasks.delete(id);
          this.persist();
          if (current.thread_id) {
            this.notifyThreadScheduleCount(current.thread_id);
          }
        } else if (!options.manual) {
          const advanceFrom = Math.max(this.nowFn(), Date.parse(current.next_run_at));
          try {
            current.next_run_at = computeNextRunIso(current, advanceFrom, this.minIntervalMs);
          } catch {
            // Keep existing next_run_at if recompute fails
          }
          this.persist();
        } else {
          this.persist();
        }
      }
    } finally {
      if (!this.tasks.get(id)?.pending_prompt_id) this.inFlightIds.delete(id);
      this.armNextTimer();
    }
  }

  remapChannel(oldChannelId: string, newChannelId: string): number {
    if (!oldChannelId || !newChannelId || oldChannelId === newChannelId) {
      return 0;
    }
    let updated = 0;
    const nowIso = new Date(this.nowFn()).toISOString();
    for (const task of this.tasks.values()) {
      let touched = false;
      if (task.channel_id === oldChannelId && !task.thread_id) {
        task.channel_id = newChannelId;
        touched = true;
      }
      if (task.parent_channel_id === oldChannelId) {
        task.parent_channel_id = newChannelId;
        touched = true;
      }
      if (touched) {
        task.updated_at = nowIso;
        updated += 1;
      }
    }
    if (updated > 0) {
      this.persist();
      this.log(`Remapped ${updated} schedule(s) across channel !nuke (${oldChannelId} -> ${newChannelId}).`);
    }
    return updated;
  }

  remapThread(oldThreadId: string, newThreadId: string, newParentChannelId?: string): number {
    if (!oldThreadId || !newThreadId || oldThreadId === newThreadId) {
      return 0;
    }
    let updated = 0;
    const nowIso = new Date(this.nowFn()).toISOString();
    for (const task of this.tasks.values()) {
      if (task.thread_id === oldThreadId || task.channel_id === oldThreadId) {
        task.thread_id = newThreadId;
        task.channel_id = newThreadId;
        if (newParentChannelId) {
          task.parent_channel_id = newParentChannelId;
        }
        task.updated_at = nowIso;
        updated += 1;
      }
    }
    if (updated > 0) {
      this.persist();
      this.log(`Remapped ${updated} schedule(s) across thread carry-over (${oldThreadId} -> ${newThreadId}).`);
    }
    return updated;
  }

  handleThreadDeleted(threadId: string): number {
    let removed = 0;
    for (const [id, task] of Array.from(this.tasks.entries())) {
      if (task.thread_id === threadId) {
        this.tasks.delete(id);
        this.inFlightIds.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.persist();
      this.armNextTimer();
      this.log(`Removed ${removed} schedule(s) targeting deleted thread ${threadId}.`);
    }
    return removed;
  }

  getStatus(): SchedulerStatus {
    let earliest: string | null = null;
    let once = 0;
    let interval = 0;
    let cron = 0;
    let threadBound = 0;

    for (const task of this.tasks.values()) {
      if (!earliest || task.next_run_at < earliest) {
        earliest = task.next_run_at;
      }
      if (task.schedule_kind === "once") once += 1;
      else if (task.schedule_kind === "interval") interval += 1;
      else if (task.schedule_kind === "cron") cron += 1;
      if (task.thread_id) threadBound += 1;
    }

    return {
      enabled: true,
      running: this.started && !this.stopped,
      total_tasks: this.tasks.size,
      next_run_at: earliest,
      tasks_by_kind: { once, interval, cron },
      thread_bound_tasks: threadBound,
      in_flight_count: this.inFlightIds.size,
    };
  }
}

export function formatScheduleCadence(task: ScheduledTask): string {
  if (task.schedule_kind === "once") {
    return "once";
  }
  if (task.schedule_kind === "interval" && task.every_ms) {
    const mins = task.every_ms / 60_000;
    if (mins >= 60 && mins % 60 === 0) {
      const hrs = mins / 60;
      return `every ${hrs}h`;
    }
    if (Number.isInteger(mins)) {
      return `every ${mins}m`;
    }
    return `every ${Math.round(task.every_ms / 1000)}s`;
  }
  if (task.schedule_kind === "cron" && task.cron) {
    return `cron \`${task.cron}\` (${task.timezone ?? "UTC"})`;
  }
  return task.schedule_kind;
}

export function formatSchedulesListForDiscord(
  tasks: ScheduledTask[],
  options: { heading?: string; includeOwner?: boolean } = {},
): string {
  const heading = options.heading ?? "**⏰ Active Schedules**";
  if (tasks.length === 0) {
    return `${heading}\n*(No active schedules. Mention me in natural language to schedule one, e.g. "remind me tomorrow at 9am…" or "every weekday at 8am…")*`;
  }

  const lines = [heading];
  for (const task of tasks) {
    const nextUnix = Math.floor(Date.parse(task.next_run_at) / 1000);
    const timePart = Number.isFinite(nextUnix) ? `<t:${nextUnix}:f> (<t:${nextUnix}:R>)` : task.next_run_at;
    const kindIcon = task.action_kind === "prompt" ? "🤖" : "💬";
    const ownerPart = options.includeOwner ? ` · <@${task.owner_user_id}>` : "";
    const dmPart = task.dm_owner === false ? " · no DM" : "";
    const preview = task.payload.replace(/\s+/g, " ").slice(0, 70);
    const ellipsis = task.payload.length > 70 ? "…" : "";
    lines.push(
      `• \`${task.id}\` ${kindIcon} **${task.name}** — ${formatScheduleCadence(task)} · next ${timePart} · <#${task.channel_id}>${dmPart}${ownerPart}`,
    );
    const mode = task.automation ? ` · ${automationMode(task.automation.program)}` : "";
    lines.push(`  ↳ *${preview}${ellipsis}*${mode}`);
    if (task.pending_prompt_id) {
      lines.push("  ⏳ Waiting for the scheduled reply.");
    } else if (task.last_error) {
      lines.push(`  ❌ Last run failed: ${task.last_error.replace(/\s+/g, " ").slice(0, 180)}`);
    }
  }
  lines.push("", "*Commands:* `!schedule delete <id>` · `!schedule run <id>` · `!schedule inspect <id>` · `!schedule optimize <id>`");
  return lines.join("\n");
}
