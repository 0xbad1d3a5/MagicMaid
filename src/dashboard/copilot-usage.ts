import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { resolvePythonExecutable, resolvePythonHelperPath } from "../core/paths.js";

const execFileAsync = promisify(execFile);

export interface DailyUsagePoint {
  date: string; // YYYY-MM-DD (UTC)
  aiCredits: number;
  apiCalls: number;
}

export interface LocalCopilotUsage {
  dailyMonth: DailyUsagePoint[];
  byUserMonth: Record<string, { aiCredits: number; apiCalls: number }>;
}

/** GitHub's list price for one AI credit. */
const USD_PER_AI_CREDIT = 0.01;

export interface MonthlyUsageProjection {
  cycleStartIso: string;
  cycleEndIso: string;
  nowIso: string;
  totalDays: number;
  elapsedDays: number;
  remainingDays: number;
  unit: string;
  entitlement: number | null;
  unlimited: boolean;
  currentUsed: number;
  /** The part used through Teto, scaled like the rest to what GitHub counted. Null without local records. */
  tetoUsed: number | null;
  /** Null when usage isn't counted in AI credits. */
  usdPerUnit: number | null;
  mtdDailyRate: number;
  recentDailyRate: number;
  projectedEndMtd: number;
  projectedEndRecent: number;
  dailyBudgetRemaining: number | null;
  projectedExhaustionDay: number | null; // 0-based fractional day from cycleStartIso if > entitlement
  dailyBars: Array<{ dayIndex: number; date: string; value: number; isPartial: boolean }>;
  cumulativeActual: Array<{ day: number; value: number }>;
}

export interface GitHubCopilotQuota {
  ok: true;
  plan: string;
  sku: string | null;
  resetDate: string | null;
  resetDateUtc: string | null;
  tokenBasedBilling: boolean;
  unlimited: boolean;
  entitlement: number;
  creditsUsed: number;
  remaining: number;
  percentRemaining: number;
  overageCount: number;
  overagePermitted: boolean;
}

export interface CopilotUsageSnapshot {
  local: LocalCopilotUsage | null;
  quota: GitHubCopilotQuota | null;
}

interface SqliteStatementLike {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

type SqliteModuleLike = {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabaseLike;
};

let cachedSqliteModule: SqliteModuleLike | null | undefined;

async function loadNodeSqlite(): Promise<SqliteModuleLike | null> {
  if (cachedSqliteModule !== undefined) {
    return cachedSqliteModule;
  }
  try {
    // Dynamic import avoids @types/node version issues while using Node's built-in node:sqlite
    const mod = (await import("node:sqlite" as string)) as unknown as SqliteModuleLike;
    cachedSqliteModule = typeof mod?.DatabaseSync === "function" ? mod : null;
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

export function resolveSessionStoreDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const copilotHome = env.COPILOT_HOME?.trim();
  if (copilotHome) {
    return path.join(copilotHome, "session-store.db");
  }
  return path.join(os.homedir(), ".copilot", "session-store.db");
}

export async function readTurnCredits(
  sessionId: string, started: number, ended: number, dbPath = resolveSessionStoreDbPath(),
): Promise<number | null> {
  if (!existsSync(dbPath)) return null;
  const sqlite = await loadNodeSqlite();
  if (!sqlite) return null;
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare(
      `SELECT CASE WHEN count(*) = count(total_nano_aiu) THEN sum(total_nano_aiu) / 1e9 END AS credits
       FROM assistant_usage_events WHERE session_id = ? AND created_at BETWEEN ? AND ?`,
    ).get(sessionId, new Date(started).toISOString(), new Date(ended).toISOString());
    return typeof row?.credits === "number" ? row.credits : null;
  } finally {
    db.close();
  }
}

export async function readLocalCopilotUsage(options: {
  dbPath?: string;
  userSessionIds?: Record<string, readonly string[]>;
  now?: Date;
} = {}): Promise<LocalCopilotUsage | null> {
  const dbPath = options.dbPath ?? resolveSessionStoreDbPath();
  if (!existsSync(dbPath)) {
    return null;
  }
  const sqlite = await loadNodeSqlite();
  if (!sqlite) {
    return null;
  }

  const now = options.now ?? new Date();
  const monthPrefix = now.toISOString().slice(0, 7); // YYYY-MM UTC (matches GitHub reset cycle)

  let db: SqliteDatabaseLike | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });

    const dailyRows = db
      .prepare(
        `SELECT
           substr(created_at, 1, 10) AS day,
           count(*) AS api_calls,
           sum(COALESCE(total_nano_aiu, 0)) / 1000000000.0 AS aic
         FROM assistant_usage_events
         WHERE substr(created_at, 1, 7) = ?
         GROUP BY day
         ORDER BY day ASC`,
      )
      .all(monthPrefix);

    const dailyMonth: DailyUsagePoint[] = dailyRows
      .filter((r) => typeof r.day === "string" && r.day.length === 10)
      .map((r) => ({
        date: String(r.day),
        aiCredits: Number(r.aic ?? 0) || 0,
        apiCalls: Number(r.api_calls ?? 0) || 0,
      }));

    const byUserMonth: Record<string, { aiCredits: number; apiCalls: number }> = {};
    if (options.userSessionIds) {
      for (const [userId, sids] of Object.entries(options.userSessionIds)) {
        const unique = Array.from(new Set(sids.filter((s) => Boolean(s && s.trim()))));
        if (unique.length === 0) continue;
        const placeholders = unique.map(() => "?").join(",");
        const uRow = db
          .prepare(
            `SELECT
               count(*) AS api_calls,
               sum(COALESCE(total_nano_aiu, 0)) / 1000000000.0 AS aic
             FROM assistant_usage_events
             WHERE substr(created_at, 1, 7) = ? AND session_id IN (${placeholders})`,
          )
          .get(monthPrefix, ...unique);
        byUserMonth[userId] = {
          aiCredits: Number(uRow?.aic ?? 0) || 0,
          apiCalls: Number(uRow?.api_calls ?? 0) || 0,
        };
      }
    }

    return { dailyMonth, byUserMonth };
  } finally {
    db?.close();
  }
}

/** One outstanding read per dashboard. A timed-out worker cannot answer a later request. */
export class CopilotUsageWorker {
  private worker: Worker | null = null;
  private terminating: Promise<number | void> | null = null;
  private pending: {
    resolve: (result: LocalCopilotUsage | null) => void;
    reject: (err: Error) => void;
  } | null = null;

  constructor(private readonly log: (message: string) => void) {}

  private start(): Worker {
    const worker = new Worker(new URL("./copilot-usage-worker.js", import.meta.url));
    worker.on("message", (usage: LocalCopilotUsage | Error | null) => {
      if (worker !== this.worker) return;
      if (usage instanceof Error) this.pending?.reject(usage);
      else this.pending?.resolve(usage);
      this.pending = null;
    });
    worker.on("error", (err) => {
      if (worker !== this.worker) return;
      this.log(`SQLite worker error: ${err.message}`);
      this.pending?.reject(err);
      this.pending = null;
    });
    worker.on("exit", (code) => {
      if (worker !== this.worker) return;
      this.worker = null;
      this.pending?.reject(new Error(`SQLite worker exited (${code})`));
      this.pending = null;
      this.log(`SQLite worker exited (${code}); restarting on next refresh`);
    });
    return worker;
  }

  async read(
    options: Parameters<typeof readLocalCopilotUsage>[0],
    signal: AbortSignal,
  ): Promise<LocalCopilotUsage | null> {
    if (this.terminating) await this.terminating;
    signal.throwIfAborted();
    if (this.pending) throw new Error("SQLite query already in progress");
    const worker = (this.worker ??= this.start());
    worker.ref();
    const abort = () => this.stop();
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<LocalCopilotUsage | null>((resolve, reject) => {
        worker.postMessage(options);
        this.pending = { resolve, reject };
      });
    } finally {
      signal.removeEventListener("abort", abort);
      worker.unref();
    }
  }

  stop(): void {
    const worker = this.worker;
    this.worker = null;
    this.pending?.reject(new Error("SQLite worker stopped"));
    this.pending = null;
    if (worker) {
      this.terminating = worker.terminate()
        .catch((err: Error) => this.log(`Failed to terminate SQLite worker: ${err.message}`))
        .finally(() => {
          this.terminating = null;
        });
    }
  }
}

export function resolveQuotaScriptPath(): string {
  return resolvePythonHelperPath("fetch-copilot-quota.py");
}

export interface CopilotModel {
  id: string;
  /** Copilot capability type: chat, image, embeddings, completion, decisions, ... */
  type: string;
  /** Listed in Copilot's model picker (what `!model` can switch to). */
  picker: boolean;
  /** Copilot's own rating: powerful, versatile or lightweight. */
  category?: string;
  /** Reasoning efforts the model supports. */
  efforts?: string[];
}

/** Every model Copilot's API offers this account; null when they couldn't be listed. */
export async function fetchCopilotModels(options: { timeoutMs?: number } = {}): Promise<CopilotModel[] | null> {
  const scriptPath = resolvePythonHelperPath("fetch-copilot-models.py");
  if (!existsSync(scriptPath)) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(resolvePythonExecutable(), [scriptPath], {
      timeout: options.timeoutMs ?? 8_000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    const parsed = JSON.parse(stdout.trim()) as { ok?: unknown; models?: unknown };
    if (parsed?.ok !== true || !Array.isArray(parsed.models)) {
      return null;
    }
    const models = parsed.models.filter((m: unknown): m is CopilotModel => {
      const r = m as Partial<CopilotModel> | null;
      return (
        typeof r?.id === "string" &&
        r.id.trim() !== "" &&
        typeof r.type === "string" &&
        typeof r.picker === "boolean"
      );
    });
    return models.length > 0 ? models : null;
  } catch {
    return null;
  }
}

export async function fetchGitHubCopilotQuota(options: {
  scriptPath?: string;
  pythonCommand?: string;
  timeoutMs?: number;
} = {}): Promise<GitHubCopilotQuota | null> {
  const scriptPath = options.scriptPath ?? resolveQuotaScriptPath();
  if (!existsSync(scriptPath)) {
    return null;
  }

  const pyCmd = options.pythonCommand ?? resolvePythonExecutable();
  try {
    const { stdout } = await execFileAsync(pyCmd, [scriptPath], {
      timeout: options.timeoutMs ?? 8_000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
    if (!parsed || parsed.ok !== true) {
      return null;
    }
    return {
      ok: true,
      plan: typeof parsed.plan === "string" ? parsed.plan : "copilot",
      sku: typeof parsed.sku === "string" ? parsed.sku : null,
      resetDate: typeof parsed.reset_date === "string" ? parsed.reset_date : null,
      resetDateUtc: typeof parsed.reset_date_utc === "string" ? parsed.reset_date_utc : null,
      tokenBasedBilling: parsed.token_based_billing === true,
      unlimited: parsed.unlimited === true,
      entitlement: Number(parsed.entitlement ?? 0) || 0,
      creditsUsed: Number(parsed.credits_used ?? 0) || 0,
      remaining: Number(parsed.remaining ?? 0) || 0,
      percentRemaining: Number(parsed.percent_remaining ?? 100),
      overageCount: Number(parsed.overage_count ?? 0) || 0,
      overagePermitted: parsed.overage_permitted === true,
    };
  } catch {
    return null;
  }
}

export function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
  if (abs >= 100) return `${Math.round(n)}`;
  if (abs >= 10) return n.toFixed(1);
  return n.toFixed(2).replace(/\.00$/, "");
}

export function renderUsageBar(percentUsed: number, width = 10): string {
  const clamped = Math.min(100, Math.max(0, percentUsed));
  const filled = Math.round((clamped / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

const MS_PER_DAY = 86_400_000;

export function computeMonthlyProjection(
  usage: CopilotUsageSnapshot,
  now: Date = new Date(),
): MonthlyUsageProjection | null {
  const { local, quota } = usage;
  if (!local && !quota) {
    return null;
  }

  let cycleEnd: Date;
  let cycleStart: Date;
  const parsedReset = quota?.resetDateUtc ? Date.parse(quota.resetDateUtc) : NaN;
  if (Number.isFinite(parsedReset) && parsedReset > now.getTime() - 2 * MS_PER_DAY) {
    cycleEnd = new Date(parsedReset);
    cycleStart = new Date(
      Date.UTC(
        cycleEnd.getUTCFullYear(),
        cycleEnd.getUTCMonth() - 1,
        cycleEnd.getUTCDate(),
        cycleEnd.getUTCHours(),
        cycleEnd.getUTCMinutes(),
        cycleEnd.getUTCSeconds(),
      ),
    );
  } else {
    cycleStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0));
    cycleEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0));
  }

  const totalDays = Math.max(1, (cycleEnd.getTime() - cycleStart.getTime()) / MS_PER_DAY);
  const rawElapsed = (now.getTime() - cycleStart.getTime()) / MS_PER_DAY;
  const elapsedDays = Math.min(totalDays, Math.max(0.05, rawElapsed));
  const remainingDays = Math.max(0, totalDays - elapsedDays);

  const dailyMap = new Map<string, number>();
  for (const pt of local?.dailyMonth ?? []) {
    dailyMap.set(pt.date, (dailyMap.get(pt.date) ?? 0) + Math.max(0, pt.aiCredits));
  }

  const todayIndex = Math.min(Math.ceil(totalDays) - 1, Math.floor(elapsedDays));
  const dailyBars: Array<{ dayIndex: number; date: string; value: number; isPartial: boolean }> = [];
  let localSum = 0;
  for (let i = 0; i <= todayIndex; i++) {
    const dayDate = new Date(cycleStart.getTime() + i * MS_PER_DAY).toISOString().slice(0, 10);
    const val = dailyMap.get(dayDate) ?? 0;
    localSum += val;
    dailyBars.push({
      dayIndex: i,
      date: dayDate,
      value: val,
      isPartial: i === todayIndex && elapsedDays < totalDays,
    });
  }

  const currentUsed = Math.max(0, quota ? quota.creditsUsed : localSum);
  const scale = localSum > 0 ? currentUsed / localSum : 1;
  const tetoLocal = Object.values(local?.byUserMonth ?? {}).reduce((sum, u) => sum + u.aiCredits, 0);
  const tetoUsed = localSum > 0 ? Math.min(currentUsed, tetoLocal * scale) : null;

  const cumulativeActual: Array<{ day: number; value: number }> = [{ day: 0, value: 0 }];
  if (localSum > 0) {
    let running = 0;
    for (let i = 0; i < dailyBars.length; i++) {
      running += dailyBars[i].value;
      const isLast = i === dailyBars.length - 1;
      const dayX = isLast ? elapsedDays : i + 1;
      const valY = isLast ? currentUsed : Math.min(currentUsed, running * scale);
      cumulativeActual.push({ day: dayX, value: valY });
    }
  } else {
    cumulativeActual.push({ day: elapsedDays, value: currentUsed });
  }

  const mtdDailyRate = currentUsed / Math.max(elapsedDays, 0.25);
  let recentDailyRate = mtdDailyRate;
  if (localSum > 0 && dailyBars.length > 0) {
    const firstActiveIdx = dailyBars.findIndex((b) => b.value > 0);
    const winStart = Math.max(firstActiveIdx >= 0 ? firstActiveIdx : 0, todayIndex - 7);
    const todayFrac = Math.max(0, elapsedDays - todayIndex);
    const windowDays = Math.max(0.25, todayIndex - winStart + todayFrac);
    let windowRaw = 0;
    for (let i = winStart; i <= todayIndex; i++) {
      windowRaw += dailyBars[i]?.value ?? 0;
    }
    recentDailyRate = (windowRaw * scale) / windowDays;
  }

  const projectedEndMtd = currentUsed + mtdDailyRate * remainingDays;
  const projectedEndRecent = currentUsed + recentDailyRate * remainingDays;

  const unlimited = quota?.unlimited === true;
  const entitlement = quota && !unlimited && quota.entitlement > 0 ? quota.entitlement : null;
  const dailyBudgetRemaining =
    entitlement !== null && remainingDays > 0
      ? Math.max(0, entitlement - currentUsed) / remainingDays
      : null;

  let projectedExhaustionDay: number | null = null;
  if (
    entitlement !== null &&
    currentUsed < entitlement &&
    recentDailyRate > 0 &&
    projectedEndRecent > entitlement
  ) {
    projectedExhaustionDay = elapsedDays + (entitlement - currentUsed) / recentDailyRate;
  }

  return {
    cycleStartIso: cycleStart.toISOString(),
    cycleEndIso: cycleEnd.toISOString(),
    nowIso: now.toISOString(),
    totalDays,
    elapsedDays,
    remainingDays,
    unit: quota ? (quota.tokenBasedBilling ? "AIC" : "reqs") : "AIC",
    entitlement,
    unlimited,
    currentUsed,
    tetoUsed,
    usdPerUnit: !quota || quota.tokenBasedBilling ? USD_PER_AI_CREDIT : null,
    mtdDailyRate,
    recentDailyRate,
    projectedEndMtd,
    projectedEndRecent,
    dailyBudgetRemaining,
    projectedExhaustionDay,
    dailyBars,
    cumulativeActual,
  };
}

export function resolveUsageChartScriptPath(): string {
  return resolvePythonHelperPath("render-usage-chart.py");
}

export async function renderCopilotUsageChart(
  projection: MonthlyUsageProjection,
  options: {
    scriptPath?: string;
    pythonCommand?: string;
    timeoutMs?: number;
  } = {},
): Promise<Buffer | null> {
  const scriptPath = options.scriptPath ?? resolveUsageChartScriptPath();
  if (!existsSync(scriptPath)) {
    return null;
  }

  const pyCmd = options.pythonCommand ?? resolvePythonExecutable();
  const timeoutMs = options.timeoutMs ?? 12_000;
  const payload = JSON.stringify(projection);

  return await new Promise<Buffer | null>((resolve) => {
    let settled = false;
    const done = (result: Buffer | null): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const child = spawn(pyCmd, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      done(null);
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.on("error", () => {
      clearTimeout(timer);
      done(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        done(null);
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(stdoutChunks).toString("utf8")) as {
          png?: unknown;
        };
        if (typeof parsed?.png === "string" && parsed.png.length > 0) {
          done(Buffer.from(parsed.png, "base64"));
          return;
        }
      } catch {
        // ignore parse errors
      }
      done(null);
    });

    child.stdin.on("error", () => {});
    child.stdin.end(payload, "utf8");
  });
}
