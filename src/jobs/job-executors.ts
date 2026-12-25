import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DockerSandbox } from "../sandbox/docker-sandbox.js";
import { resolveDistEntrypoint } from "../core/paths.js";
import type { JobExecutorKind, JobRecord } from "./job-types.js";

export interface ManagedLaunchResult {
  state: "completed" | "running";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  pid: number | null;
  runDir: string;
  leftoverProcesses: number | null;
  notice?: string;
}

export type ManagedWaitResult =
  | { state: "done"; exitCode: number | null; leftoverProcesses: number | null }
  | { state: "running" }
  | { state: "lost"; message: string }
  | { state: "error"; message: string };

export interface CheckRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface JobExecutor {
  readonly kind: JobExecutorKind;
  /** Deterministic run directory, recorded before launch so a restart mid-launch can still find the job. */
  runDirFor(jobId: string): string;
  launch(
    job: { id: string; command: string; workdir?: string },
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<ManagedLaunchResult>;
  waitForExit(job: JobRecord, maxWaitMs: number, signal: AbortSignal): Promise<ManagedWaitResult>;
  readOutput(job: JobRecord, tailBytes: number): Promise<{ stdout: string; stderr: string }>;
  stop(job: JobRecord): Promise<string>;
  runCheck(command: string, timeoutMs: number, signal: AbortSignal): Promise<CheckRunResult>;
  removeRunDir(job: JobRecord): Promise<void>;
  checkQuota?(): Promise<{ over: boolean; usedMb: number; limitMb: number }>;
}

const OUTPUT_TAIL_BYTES = 30_000;

function splitNonceSections(stdout: string, nonce: string): Map<string, string> {
  const sections = new Map<string, string>();
  const re = new RegExp(`^${nonce} ([A-Z]+)(?: (.*))?$`, "gm");
  const marks: Array<{ name: string; arg: string; start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(stdout))) {
    marks.push({ name: m[1], arg: m[2] ?? "", start: m.index, end: m.index + m[0].length });
  }
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i];
    sections.set(`${mark.name}:arg`, mark.arg);
    const bodyStart = mark.end + 1;
    const bodyEnd = i + 1 < marks.length ? marks[i + 1].start : stdout.length;
    let body = bodyStart <= bodyEnd ? stdout.slice(bodyStart, bodyEnd) : "";
    if (body.endsWith("\n")) body = body.slice(0, -1);
    sections.set(mark.name, body);
  }
  return sections;
}

function withTruncationNote(text: string, totalBytes: number): string {
  if (!Number.isFinite(totalBytes) || totalBytes <= OUTPUT_TAIL_BYTES) return text;
  return `...[${totalBytes - OUTPUT_TAIL_BYTES} earlier bytes truncated]\n${text}`;
}

const SANDBOX_JOBS_ROOT = "/workspace/.teto-jobs";

function sandboxRunDir(jobId: string): string {
  if (!/^[a-z0-9_-]{4,40}$/i.test(jobId)) throw new Error(`Invalid job id: ${jobId}`);
  return `${SANDBOX_JOBS_ROOT}/${jobId}`;
}

// Zombies (exited but unreaped) are not alive. Containers from before `--init` never reap orphans.
const SANDBOX_HELPERS = String.raw`
alive() {
  [ -r "/proc/$pg/stat" ] && [ -f "$d/start" ] || return 1
  set -- $(cut -d" " -f3,22 "/proc/$pg/stat" 2>/dev/null)
  [ "$1" != "Z" ] && [ "$2" = "$(cat "$d/start" 2>/dev/null)" ]
}
leftover() {
  ps -e -o pid=,pgid=,stat= 2>/dev/null | awk -v pg="$pg" '$2==pg && $1!=pg && $3 !~ /^Z/' | wc -l
}
`;

/**
 * Runs as the `docker exec -d` main process (so containerd reaps it): records identity, runs the
 * command with its own process group, and writes the real exit code atomically.
 */
const SANDBOX_RUN_SCRIPT = String.raw`
d="$1"
umask 077
mkdir -p "$d" || exit 90
printf '%s' "$2" > "$d/cmd"
cut -d" " -f22 /proc/$$/stat > "$d/start"
echo "$$" > "$d/pid.tmp" && mv -f "$d/pid.tmp" "$d/pid"
bash -lc "$2" > "$d/stdout" 2> "$d/stderr" < /dev/null
code=$?
printf '%s' "$code" > "$d/exit.tmp" && mv -f "$d/exit.tmp" "$d/exit"
`;

const SANDBOX_INITIAL_WAIT_SCRIPT = String.raw`
d="$1"; wait_s="$2"; nonce="$3"
${SANDBOX_HELPERS}
start=@{EPOCHREALTIME/./}
limit=$(( wait_s * 1000000 ))
i=0
while [ ! -f "$d/pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$(( i + 1 )); done
[ -f "$d/pid" ] || { echo "$nonce STATUS launch_failed"; exit 0; }
pg=$(cat "$d/pid")
pause=0.05
while [ ! -f "$d/exit" ]; do
  now=@{EPOCHREALTIME/./}
  [ $(( now - start )) -ge "$limit" ] && break
  [ $(( now - start )) -ge 2000000 ] && pause=0.25
  if ! alive; then sleep 0.2; [ -f "$d/exit" ] || { echo "$nonce STATUS lost $pg"; break; }; fi
  sleep "$pause"
done
if [ -f "$d/exit" ]; then
  sleep 0.05
  echo "$nonce STATUS done $(cat "$d/exit") $(leftover) $pg"
elif alive; then
  echo "$nonce STATUS running $pg"
fi
echo "$nonce SIZES $(stat -c %s "$d/stdout" 2>/dev/null || echo 0) $(stat -c %s "$d/stderr" 2>/dev/null || echo 0)"
echo "$nonce STDOUT"
tail -c ${OUTPUT_TAIL_BYTES} "$d/stdout" 2>/dev/null
echo
echo "$nonce STDERR"
tail -c ${OUTPUT_TAIL_BYTES} "$d/stderr" 2>/dev/null
echo
echo "$nonce END"
if [ -f "$d/exit" ]; then rm -rf "$d"; fi
`.replace(/@\{/g, "${");

const SANDBOX_WAIT_SCRIPT = String.raw`
d="$1"; pg="$2"; max="$3"
${SANDBOX_HELPERS}
[ -d "$d" ] || { echo "TETO_WAIT lost run directory missing"; exit 0; }
[ -n "$pg" ] || pg=$(cat "$d/pid" 2>/dev/null)
[ -n "$pg" ] || { [ -f "$d/exit" ] && echo "TETO_WAIT done $(cat "$d/exit") 0" || echo "TETO_WAIT lost no process identity was recorded"; exit 0; }
begin=$SECONDS
while [ ! -f "$d/exit" ]; do
  if ! alive; then
    sleep 1
    [ -f "$d/exit" ] && break
    echo "TETO_WAIT lost process exited without recording a status"
    exit 0
  fi
  [ $(( SECONDS - begin )) -ge "$max" ] && { echo "TETO_WAIT running"; exit 0; }
  sleep 1
done
echo "TETO_WAIT done $(cat "$d/exit") $(leftover)"
`;

const SANDBOX_STOP_SCRIPT = String.raw`
d="$1"; pg="$2"
${SANDBOX_HELPERS}
members() { ps -e -o pid=,pgid=,stat= 2>/dev/null | awk -v pg="$pg" '$2==pg && $1!=pg && $3 !~ /^Z/ {print $1}'; }
if alive; then
  # Stop the leader's children first so the leader reaps them and records the exit (no zombies).
  m=$(members); [ -n "$m" ] && kill -TERM $m 2>/dev/null
  for i in 1 2 3 4 5 6 7 8 9 10; do [ -z "$(members)" ] && break; sleep 0.5; done
  m=$(members); [ -n "$m" ] && kill -KILL $m 2>/dev/null
  for i in 1 2 3 4; do alive || break; sleep 0.5; done
  alive && kill -KILL "$pg" 2>/dev/null
  echo "stopped"
elif [ -f "$d/exit" ]; then
  echo "already finished"
else
  echo "not running"
fi
`;

const SANDBOX_OUTPUT_SCRIPT = String.raw`
d="$1"; n="$2"; nonce="$3"
echo "$nonce SIZES $(stat -c %s "$d/stdout" 2>/dev/null || echo 0) $(stat -c %s "$d/stderr" 2>/dev/null || echo 0)"
echo "$nonce STDOUT"
tail -c "$n" "$d/stdout" 2>/dev/null
echo
echo "$nonce STDERR"
tail -c "$n" "$d/stderr" 2>/dev/null
echo
echo "$nonce END"
`;

/** Runs managed jobs and checks inside the user's Docker sandbox as UID 1000. */
export class DockerJobExecutor implements JobExecutor {
  readonly kind = "docker" as const;

  constructor(private readonly sandbox: DockerSandbox) {}

  runDirFor(jobId: string): string {
    return sandboxRunDir(jobId);
  }

  async launch(
    job: { id: string; command: string; workdir?: string },
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<ManagedLaunchResult> {
    const runDir = sandboxRunDir(job.id);
    const nonce = `TETO_${randomBytes(6).toString("hex")}`;
    const waitSec = Math.max(1, Math.round(waitMs / 1000));
    const beforeBytes = (await this.sandbox.measureWorkspaceUsage().catch(() => ({ totalBytes: 0 }))).totalBytes;

    const abort = new AbortController();
    const onOuterAbort = () => abort.abort();
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    let quotaExceeded = false;
    let pollInFlight = false;
    const watcher = setInterval(() => {
      if (pollInFlight || quotaExceeded) return;
      pollInFlight = true;
      void this.sandbox
        .measureWorkspaceUsage()
        .then(({ totalBytes }) => {
          if (totalBytes > this.sandbox.diskLimitBytes && totalBytes > beforeBytes) {
            quotaExceeded = true;
            abort.abort();
          }
        })
        .catch(() => {})
        .finally(() => {
          pollInFlight = false;
        });
    }, this.sandbox.quotaPollIntervalMs);

    let res;
    try {
      const started = await this.sandbox.execDetached(
        ["setsid", "-w", "bash", "-c", SANDBOX_RUN_SCRIPT, "teto-job", runDir, job.command],
        { workdir: job.workdir, timeoutMs: 30_000 },
      );
      if (started.exitCode !== 0) {
        const detail = (started.stderr || started.stdout).trim().slice(0, 500);
        throw new Error(`Failed to start sandbox command: ${detail || `docker exec exited ${started.exitCode}`}`);
      }
      res = await this.sandbox.execScript(SANDBOX_INITIAL_WAIT_SCRIPT, [runDir, String(waitSec), nonce], {
        timeoutMs: waitMs + 30_000,
        signal: abort.signal,
        ensureRunning: false,
      });
    } finally {
      clearInterval(watcher);
      signal?.removeEventListener("abort", onOuterAbort);
    }

    const sections = splitNonceSections(res.stdout, nonce);
    const status = (sections.get("STATUS:arg") ?? "").split(/\s+/);
    const sizes = (sections.get("SIZES:arg") ?? "0 0").split(/\s+/).map((n) => Number.parseInt(n, 10));
    const stdout = withTruncationNote(sections.get("STDOUT") ?? "", sizes[0] ?? 0);
    const stderrBody = withTruncationNote(sections.get("STDERR") ?? "", sizes[1] ?? 0);

    if (quotaExceeded) {
      let pg = Number.parseInt((status[0] === "running" ? status[1] : status[3]) ?? "", 10);
      if (!Number.isFinite(pg) || pg <= 0) {
        const pidRes = await this.sandbox.execArgv(["cat", `${runDir}/pid`], { timeoutMs: 10_000 }).catch(() => null);
        pg = Number.parseInt(pidRes?.stdout.trim() ?? "", 10);
      }
      if (Number.isFinite(pg) && pg > 0) {
        await this.stopPgid(runDir, pg).catch(() => "");
      }
      const after = await this.sandbox.measureWorkspaceUsage().catch(() => ({ totalBytes: 0 }));
      if (after.totalBytes > this.sandbox.diskLimitBytes && after.totalBytes > beforeBytes) {
        // A writer escaped the job's process group: recycle the container like a plain command would.
        await this.sandbox.resetContainer().catch(() => {});
      }
      const usedMb = Math.round((after.totalBytes / (1024 * 1024)) * 100) / 100;
      const notice = `Workspace disk quota exceeded (${usedMb} MB / ${this.sandbox.diskLimitMb} MB). Delete files in /workspace to free space.`;
      return {
        state: "completed",
        exitCode: 1,
        stdout,
        stderr: stderrBody ? `${stderrBody.trimEnd()}\n${notice}` : notice,
        pid: null,
        runDir,
        leftoverProcesses: null,
        notice,
      };
    }

    if (status[0] === "done") {
      return {
        state: "completed",
        exitCode: Number.parseInt(status[1] ?? "", 10),
        stdout,
        stderr: stderrBody,
        pid: Number.parseInt(status[3] ?? "", 10) || null,
        runDir,
        leftoverProcesses: Number.parseInt(status[2] ?? "0", 10) || 0,
      };
    }
    if (status[0] === "running") {
      return {
        state: "running",
        exitCode: null,
        stdout,
        stderr: stderrBody,
        pid: Number.parseInt(status[1] ?? "", 10) || null,
        runDir,
        leftoverProcesses: null,
      };
    }
    if (status[0] === "lost") {
      const notice = "The command's process disappeared without recording an exit status (killed or out of memory?).";
      return {
        state: "completed",
        exitCode: null,
        stdout,
        stderr: stderrBody ? `${stderrBody.trimEnd()}\n${notice}` : notice,
        pid: null,
        runDir,
        leftoverProcesses: null,
        notice,
      };
    }
    const detail = (res.stderr || res.stdout).trim().slice(0, 500);
    throw new Error(`Failed to launch sandbox command${res.timedOut ? " (docker exec timed out)" : ""}: ${detail || `exit ${res.exitCode}`}`);
  }

  async waitForExit(job: JobRecord, maxWaitMs: number, signal: AbortSignal): Promise<ManagedWaitResult> {
    if (!job.runDir) return { state: "lost", message: "No run directory was recorded." };
    const maxSec = Math.max(1, Math.round(maxWaitMs / 1000));
    let res;
    try {
      res = await this.sandbox.execScript(SANDBOX_WAIT_SCRIPT, [job.runDir, job.pid ? String(job.pid) : "", String(maxSec)], {
        timeoutMs: maxWaitMs + 20_000,
        signal,
        ensureRunning: false,
      });
    } catch (err) {
      return { state: "error", message: err instanceof Error ? err.message : String(err) };
    }
    const line = res.stdout.split(/\r?\n/).reverse().find((l) => l.startsWith("TETO_WAIT "));
    if (!line) {
      return {
        state: "error",
        message: (res.stderr || res.stdout).trim().slice(0, 300) || `docker exec exited ${res.exitCode}`,
      };
    }
    const parts = line.slice("TETO_WAIT ".length).split(/\s+/);
    if (parts[0] === "done") {
      return {
        state: "done",
        exitCode: Number.parseInt(parts[1] ?? "", 10),
        leftoverProcesses: Number.parseInt(parts[2] ?? "0", 10) || 0,
      };
    }
    if (parts[0] === "lost") return { state: "lost", message: parts.slice(1).join(" ") };
    return { state: "running" };
  }

  async readOutput(job: JobRecord, tailBytes: number): Promise<{ stdout: string; stderr: string }> {
    if (!job.runDir) return { stdout: "", stderr: "" };
    const nonce = `TETO_${randomBytes(6).toString("hex")}`;
    const n = Math.max(256, Math.min(OUTPUT_TAIL_BYTES, tailBytes));
    const res = await this.sandbox.execScript(SANDBOX_OUTPUT_SCRIPT, [job.runDir, String(n), nonce], {
      timeoutMs: 20_000,
      ensureRunning: false,
    });
    const sections = splitNonceSections(res.stdout, nonce);
    const sizes = (sections.get("SIZES:arg") ?? "0 0").split(/\s+/).map((v) => Number.parseInt(v, 10));
    const note = (body: string, total: number) =>
      Number.isFinite(total) && total > n ? `...[${total - n} earlier bytes truncated]\n${body}` : body;
    return { stdout: note(sections.get("STDOUT") ?? "", sizes[0] ?? 0), stderr: note(sections.get("STDERR") ?? "", sizes[1] ?? 0) };
  }

  private async stopPgid(runDir: string, pg: number): Promise<string> {
    const res = await this.sandbox.execScript(SANDBOX_STOP_SCRIPT, [runDir, String(pg)], {
      timeoutMs: 30_000,
      ensureRunning: false,
    });
    return res.stdout.trim() || res.stderr.trim();
  }

  async stop(job: JobRecord): Promise<string> {
    if (!job.runDir) return "not running";
    let pg = job.pid ?? null;
    if (!pg) {
      const pidRes = await this.sandbox.execArgv(["cat", `${job.runDir}/pid`], { timeoutMs: 10_000 }).catch(() => null);
      pg = Number.parseInt(pidRes?.stdout.trim() ?? "", 10) || null;
    }
    if (!pg) return "not running";
    return this.stopPgid(job.runDir, pg);
  }

  async runCheck(command: string, timeoutMs: number, signal: AbortSignal): Promise<CheckRunResult> {
    const sec = Math.max(1, Math.round(timeoutMs / 1000));
    const res = await this.sandbox.execArgv(
      ["timeout", "--kill-after=5", String(sec), "bash", "-lc", command],
      { timeoutMs: timeoutMs + 15_000, signal },
    );
    return { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode, timedOut: res.timedOut || res.exitCode === 124 };
  }

  async removeRunDir(job: JobRecord): Promise<void> {
    if (!job.runDir || !job.runDir.startsWith(`${SANDBOX_JOBS_ROOT}/`)) return;
    await this.sandbox.execArgv(["rm", "-rf", "--", job.runDir], { timeoutMs: 20_000 }).catch(() => {});
  }

  async checkQuota(): Promise<{ over: boolean; usedMb: number; limitMb: number }> {
    const { totalBytes } = await this.sandbox.measureWorkspaceUsage();
    return {
      over: totalBytes > this.sandbox.diskLimitBytes,
      usedMb: Math.round((totalBytes / (1024 * 1024)) * 100) / 100,
      limitMb: this.sandbox.diskLimitMb,
    };
  }
}

function readTail(filePath: string, maxBytes: number): { text: string; total: number } {
  if (!existsSync(filePath)) return { text: "", total: 0 };
  const fd = openSync(filePath, "r");
  try {
    const total = fstatSync(fd).size;
    const len = Math.min(total, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, total - len);
    return { text: buf.toString("utf8"), total };
  } finally {
    closeSync(fd);
  }
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const POWERSHELL_PROLOGUE = [
  "$ProgressPreference = 'SilentlyContinue'",
  "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
  "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
].join("\n");

function buildPowerShellScript(command: string): string {
  return [
    POWERSHELL_PROLOGUE,
    "$global:LASTEXITCODE = 0",
    "& {",
    command,
    "}",
    "$__tetoOk = $?",
    "if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "if (-not $__tetoOk) { exit 1 }",
    "exit 0",
    "",
  ].join("\r\n");
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
  });
}

function processCommandLine(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ],
      { windowsHide: true, timeout: 15_000 },
      (err, stdout) => resolve(err ? null : stdout.trim() || null),
    );
  });
}

/** Runs managed jobs and checks on the Windows host with PowerShell (admin only). */
export class PowerShellJobExecutor implements JobExecutor {
  readonly kind = "powershell" as const;

  constructor(
    private readonly options: {
      runsRoot: string;
      cwd: string;
      powershellPath?: string;
      runnerPath?: string;
    },
  ) {}

  private get exe(): string {
    return this.options.powershellPath?.trim() || "powershell.exe";
  }

  runDirFor(jobId: string): string {
    if (!/^[a-z0-9_-]{4,40}$/i.test(jobId)) throw new Error(`Invalid job id: ${jobId}`);
    return path.join(this.options.runsRoot, jobId);
  }

  private readExit(runDir: string): { code: number | null; error: string | null } | null {
    const exitPath = path.join(runDir, "exit.json");
    if (!existsSync(exitPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(exitPath, "utf8")) as { code?: number | null; error?: string | null };
      return { code: typeof parsed.code === "number" ? parsed.code : null, error: parsed.error ?? null };
    } catch {
      return null;
    }
  }

  private readPids(runDir: string): { runnerPid: number | null; childPid: number | null } {
    try {
      const parsed = JSON.parse(readFileSync(path.join(runDir, "pid.json"), "utf8")) as {
        runnerPid?: number;
        childPid?: number | null;
      };
      return { runnerPid: parsed.runnerPid ?? null, childPid: parsed.childPid ?? null };
    } catch {
      return { runnerPid: null, childPid: null };
    }
  }

  private outputs(runDir: string, tailBytes: number): { stdout: string; stderr: string } {
    const out = readTail(path.join(runDir, "stdout.log"), tailBytes);
    const err = readTail(path.join(runDir, "stderr.log"), tailBytes);
    const rotated = (p: string) => existsSync(`${p}.1`);
    const note = (t: { text: string; total: number }, file: string) =>
      t.total > tailBytes || rotated(file) ? `...[earlier output truncated]\n${t.text}` : t.text;
    return {
      stdout: note(out, path.join(runDir, "stdout.log")),
      stderr: note(err, path.join(runDir, "stderr.log")),
    };
  }

  async launch(
    job: { id: string; command: string; workdir?: string },
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<ManagedLaunchResult> {
    const runDir = this.runDirFor(job.id);
    mkdirSync(runDir, { recursive: true });
    const cwd = job.workdir?.trim() || this.options.cwd;
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }
    // UTF-8 with BOM so Windows PowerShell 5.1 reads non-ASCII text correctly.
    writeFileSync(path.join(runDir, "cmd.ps1"), `\uFEFF${buildPowerShellScript(job.command)}`, "utf8");
    writeFileSync(
      path.join(runDir, "spec.json"),
      JSON.stringify({
        exe: this.exe,
        args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(runDir, "cmd.ps1")],
        cwd,
      }),
      "utf8",
    );
    const runner = spawn(process.execPath, [this.options.runnerPath ?? resolveDistEntrypoint("jobs/job-runner.js"), runDir], {
      cwd,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    const runnerPid = runner.pid ?? null;
    runner.unref();

    const deadline = Date.now() + waitMs;
    let pause = 50;
    while (Date.now() < deadline && !signal?.aborted) {
      const exit = this.readExit(runDir);
      if (exit) {
        const { stdout, stderr } = this.outputs(runDir, OUTPUT_TAIL_BYTES);
        rmSync(runDir, { recursive: true, force: true });
        return {
          state: "completed",
          exitCode: exit.code,
          stdout,
          stderr: exit.error ? `${stderr}\n${exit.error}`.trim() : stderr,
          pid: runnerPid,
          runDir,
          leftoverProcesses: null,
        };
      }
      await new Promise((r) => setTimeout(r, pause));
      if (Date.now() + waitMs - deadline > 2_000) pause = 250;
    }
    const { stdout, stderr } = this.outputs(runDir, OUTPUT_TAIL_BYTES);
    return { state: "running", exitCode: null, stdout, stderr, pid: runnerPid, runDir, leftoverProcesses: null };
  }

  async waitForExit(job: JobRecord, maxWaitMs: number, signal: AbortSignal): Promise<ManagedWaitResult> {
    if (!job.runDir) return { state: "lost", message: "No run directory was recorded." };
    const deadline = Date.now() + maxWaitMs;
    let deadStreak = 0;
    while (!signal.aborted) {
      const exit = this.readExit(job.runDir);
      if (exit) return { state: "done", exitCode: exit.code, leftoverProcesses: null };
      const { runnerPid } = this.readPids(job.runDir);
      if (!isPidAlive(runnerPid ?? job.pid ?? null)) {
        deadStreak += 1;
        if (deadStreak >= 3) {
          return { state: "lost", message: "The job's supervisor exited without recording a status." };
        }
      } else {
        deadStreak = 0;
      }
      if (Date.now() >= deadline) return { state: "running" };
      await new Promise((r) => setTimeout(r, 1_000));
    }
    return { state: "running" };
  }

  async readOutput(job: JobRecord, tailBytes: number): Promise<{ stdout: string; stderr: string }> {
    if (!job.runDir || !existsSync(job.runDir)) return { stdout: "", stderr: "" };
    return this.outputs(job.runDir, Math.max(256, Math.min(OUTPUT_TAIL_BYTES, tailBytes)));
  }

  async stop(job: JobRecord): Promise<string> {
    if (!job.runDir) return "not running";
    if (this.readExit(job.runDir)) return "already finished";
    const { runnerPid } = this.readPids(job.runDir);
    const pid = runnerPid ?? job.pid ?? null;
    if (!pid || !isPidAlive(pid)) return "not running";
    // Verify the PID still belongs to this job's runner before terminating its process tree.
    const commandLine = await processCommandLine(pid);
    if (!commandLine || !commandLine.toLowerCase().includes(job.runDir.toLowerCase())) {
      return "not running (process identity changed)";
    }
    await killProcessTree(pid);
    return "stopped";
  }

  async runCheck(command: string, timeoutMs: number, signal: AbortSignal): Promise<CheckRunResult> {
    const script = `${POWERSHELL_PROLOGUE}\n${command}`;
    return new Promise((resolve) => {
      const child = spawn(
        this.exe,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePowerShellCommand(script)],
        { cwd: this.options.cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      const cap = 64 * 1024;
      child.stdout?.on("data", (c: Buffer) => {
        if (outBytes < cap) {
          out.push(c);
          outBytes += c.length;
        }
      });
      child.stderr?.on("data", (c: Buffer) => {
        if (errBytes < cap) {
          err.push(c);
          errBytes += c.length;
        }
      });
      let timedOut = false;
      const kill = () => {
        if (child.pid) void killProcessTree(child.pid);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      const onAbort = () => kill();
      signal.addEventListener("abort", onAbort, { once: true });
      let settled = false;
      const finish = (code: number | null, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const stderr = Buffer.concat(err).toString("utf8");
        resolve({
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: error ? `${stderr}\n${error}`.trim() : stderr,
          exitCode: code,
          timedOut,
        });
      };
      child.once("error", (e) => finish(null, e.message));
      child.once("exit", (code) => {
        const t = setTimeout(() => finish(code), 1_000);
        child.once("close", () => {
          clearTimeout(t);
          finish(code);
        });
      });
    });
  }

  async removeRunDir(job: JobRecord): Promise<void> {
    if (!job.runDir) return;
    const resolved = path.resolve(job.runDir);
    if (!resolved.startsWith(path.resolve(this.options.runsRoot) + path.sep)) return;
    rmSync(resolved, { recursive: true, force: true });
  }
}
