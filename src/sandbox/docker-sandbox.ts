import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_SANDBOX_IMAGE = "magic-maid-sandbox:latest";
export const DEFAULT_SANDBOX_NETWORK = "none";
export const DEFAULT_SANDBOX_MEMORY = "2g";
export const DEFAULT_SANDBOX_CPUS = "2";
export const DEFAULT_SANDBOX_PIDS_LIMIT = 256;
export const DEFAULT_SANDBOX_DISK_LIMIT_MB = 1024;
export const DEFAULT_SANDBOX_TMP_SIZE = "256m";
export const DEFAULT_SANDBOX_HOME_SIZE = "128m";
export const DEFAULT_SANDBOX_DOCKER_BACKEND = "desktop" as const;
export const DEFAULT_SANDBOX_WORKSPACE_MODE = "host" as const;
export const DEFAULT_SANDBOX_WSL_DISTRO = "Ubuntu";
export const DEFAULT_SANDBOX_WSL_DOCKER_HOST = "unix:///run/discord-sandbox-docker.sock";
export const DEFAULT_SANDBOX_EXEC_TIMEOUT_MS = 30_000;
export const MAX_SANDBOX_EXEC_TIMEOUT_MS = 120_000;
export const MAX_SANDBOX_OUTPUT_BYTES = 64 * 1024;
export const MAX_SANDBOX_WRITE_BYTES = 512 * 1024;
export const DISK_LIMIT_NOTICE = "Workspace disk quota exceeded";
const DISK_CHECK_INTERVAL_MS = 400;
const VOLUME_DISK_CHECK_INTERVAL_MS = 800;
/** Less than this doesn't count as filling the disk. Teto's own files for a command are smaller. */
const DISK_GROWTH_BYTES = 1024 * 1024;
/** The container is recreated if stopping writers this often didn't help, and the disk got this much fuller (as a share of its limit). */
const MAX_SEARCHES = 5;
const MAX_EXCESS = 0.1;
const EXCESS_FORGOTTEN_MS = 10 * 60_000;

export type SandboxDockerBackendType = "desktop" | "wsl";
export type SandboxWorkspaceModeType = "host" | "volume";

export interface DockerRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Set when `maxOutputBytes` was given. */
  rawStdout?: Buffer;
}

export interface DockerRunOptions {
  input?: string | Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** For output that isn't text. More than this is cut off. */
  maxOutputBytes?: number;
}

export type DockerCommandRunner = (args: string[], options?: DockerRunOptions) => Promise<DockerRunResult>;

export interface DockerSandboxOptions {
  userId: string;
  workspaceDir: string;
  workspaceMode?: SandboxWorkspaceModeType;
  image?: string;
  network?: string;
  dns?: string[];
  extraMounts?: string[];
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  diskLimitMb?: number;
  dockerBackend?: SandboxDockerBackendType;
  wslDistro?: string;
  dockerHost?: string;
  dockerRunner?: DockerCommandRunner;
}

export interface SandboxExecResult {
  exit_code: number | null;
  timed_out: boolean;
  quota_exceeded: boolean;
  workdir: string;
  stdout: string;
  stderr: string;
  disk_used_mb: number;
  disk_limit_mb: number;
}

export interface SandboxInfo {
  container_name: string;
  running: boolean;
  read_only_rootfs: boolean;
  docker_backend: string;
  image: string;
  network: string;
  dns?: string[];
  memory: string;
  cpus: string;
  pids_limit: number;
  disk_used_mb: number;
  disk_limit_mb: number;
  workspace: string;
  workspace_mode: SandboxWorkspaceModeType;
  workspace_volume?: string;
  extra_mounts?: string[];
}

export interface SandboxUsage {
  startedAt: string;
  diskBytes: number;
  diskLimitBytes: number;
  memoryBytes: number;
  /** null when unlimited, as with `processLimit`. */
  memoryLimitBytes: number | null;
  processes: number;
  processLimit: number | null;
}

export function toWslPath(hostPath: string): string {
  const trimmed = hostPath.trim();
  const driveMatch = /^([A-Za-z]):[\\/](.*)$/.exec(trimmed);
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase();
    const rest = driveMatch[2].replace(/\\/g, "/").replace(/^\/+/, "");
    return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
  }
  const driveRootMatch = /^([A-Za-z]):$/.exec(trimmed);
  if (driveRootMatch) {
    return `/mnt/${driveRootMatch[1].toLowerCase()}`;
  }
  return trimmed.replace(/\\/g, "/");
}

export function resolveDockerInvocation(
  dockerArgs: readonly string[],
  options: {
    dockerBackend?: SandboxDockerBackendType;
    wslDistro?: string;
    dockerHost?: string;
  } = {},
): { command: string; args: string[] } {
  const backend = options.dockerBackend ?? DEFAULT_SANDBOX_DOCKER_BACKEND;
  if (backend === "wsl") {
    const distro = options.wslDistro?.trim() || DEFAULT_SANDBOX_WSL_DISTRO;
    const host = options.dockerHost?.trim() || DEFAULT_SANDBOX_WSL_DOCKER_HOST;
    // --exec runs docker directly. With "--", wsl.exe hands the joined command line to the WSL
    // shell, which would expand $(...) and backticks from sandbox commands outside the container.
    return {
      command: "wsl.exe",
      args: ["-d", distro, "--exec", "docker", "-H", host, ...dockerArgs],
    };
  }

  const host = options.dockerHost?.trim();
  return {
    command: "docker",
    args: host ? ["-H", host, ...dockerArgs] : [...dockerArgs],
  };
}

export function measureDirectoryBytes(dirPath: string): number {
  if (!existsSync(dirPath)) {
    return 0;
  }
  let total = 0;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      try {
        const stat = lstatSync(fullPath);
        if (stat.isSymbolicLink()) {
          continue;
        }
        if (stat.isDirectory()) {
          stack.push(fullPath);
        } else if (stat.isFile()) {
          total += stat.size;
        }
      } catch {
        // File may have been deleted concurrently
      }
    }
  }
  return total;
}

export interface SandboxLimits {
  /** As Docker takes it, such as `2g`. */
  memory: string;
  cpus: string;
  pidsLimit: number;
  diskLimitMb: number;
}

/** For Copilot, because tools like `free` and `nproc` don't show these. */
export function describeSandboxLimits({ memory, cpus, pidsLimit, diskLimitMb }: SandboxLimits): string {
  const size = (docker: string) => {
    const [, amount, unit] = /^([\d.]+)([mg])b?$/i.exec(docker) ?? [];
    if (!amount) return docker;
    const mb = Number(amount) * (unit.toLowerCase() === "g" ? 1024 : 1);
    return mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${mb} MB`;
  };
  return (
    `Limits, shared by all of this user's chats: ${size(memory)} memory, ${cpus} CPU core${cpus === "1" ? "" : "s"}, ${pidsLimit} processes (threads count too), ` +
    `${size(`${diskLimitMb}m`)} disk in /workspace, ${size(DEFAULT_SANDBOX_TMP_SIZE)} in /tmp. \`free\` and \`nproc\` show the whole machine, so don't rely on them. ` +
    "If you can use another machine over SSH, run heavy work there."
  );
}

/** Tells Copilot where it is. */
export function describeSandbox(sandbox: SandboxLimits): string {
  return `(Environment note: You are running inside this user's isolated Linux Docker sandbox at /workspace with Python, Node.js, Git, and Bash via the sandbox-* tools. You do not have access to the host PC. ${describeSandboxLimits(sandbox)})`;
}

function bytesToMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

export function sanitizeSandboxUserId(userId: string): string {
  const cleaned = userId.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+/, "");
  return cleaned.slice(0, 48) || "user";
}

export function getSandboxContainerName(userId: string): string {
  return `magic-maid-sandbox-${sanitizeSandboxUserId(userId)}`;
}

export function getSandboxWorkspaceVolumeName(userId: string): string {
  return `magic-maid-sandbox-ws-${sanitizeSandboxUserId(userId)}`;
}

export function normalizeSandboxPath(inputPath: string | undefined, defaultPath = "/workspace"): string {
  const raw = (inputPath ?? "").trim();
  if (!raw) {
    return defaultPath;
  }
  if (raw.includes("\0")) {
    throw new Error("Path must not contain null bytes.");
  }
  const slashNormalized = raw.replace(/\\/g, "/");
  return slashNormalized.startsWith("/")
    ? path.posix.normalize(slashNormalized)
    : path.posix.resolve("/workspace", slashNormalized);
}

export function assertInsideWorkspace(posixPath: string): string {
  const resolved = path.posix.normalize(posixPath);
  if (resolved !== "/workspace" && !resolved.startsWith("/workspace/")) {
    throw new Error(`Write path must stay inside /workspace (got: ${resolved}).`);
  }
  return resolved;
}

export function buildDockerRunArgs(options: {
  containerName: string;
  userId: string;
  workspaceDir: string;
  workspaceMode?: SandboxWorkspaceModeType;
  image: string;
  network: string;
  dns?: string[];
  extraMounts?: string[];
  memory: string;
  cpus: string;
  pidsLimit: number;
  diskLimitMb?: number;
  dockerBackend?: SandboxDockerBackendType;
}): string[] {
  const diskLimitBytes = Math.max(
    1,
    Math.round((options.diskLimitMb ?? DEFAULT_SANDBOX_DISK_LIMIT_MB) * 1024 * 1024),
  );
  const workspaceMode = options.workspaceMode ?? DEFAULT_SANDBOX_WORKSPACE_MODE;
  const mountSource =
    options.dockerBackend === "wsl" ? toWslPath(options.workspaceDir) : options.workspaceDir;
  const workspaceMountSpec =
    workspaceMode === "volume"
      ? `${getSandboxWorkspaceVolumeName(options.userId)}:/workspace:rw`
      : `${mountSource}:/workspace:rw`;
  const dnsArgs: string[] = [];
  for (const server of options.dns ?? []) {
    const trimmed = server.trim();
    if (trimmed) {
      dnsArgs.push("--dns", trimmed);
    }
  }
  const extraMountArgs: string[] = [];
  for (const mountSpec of options.extraMounts ?? []) {
    const trimmed = mountSpec.trim();
    if (trimmed) {
      extraMountArgs.push("-v", trimmed);
    }
  }
  return [
    "run",
    "-d",
    // Cleans up orphaned processes that ended. Otherwise they stay and count toward the process limit.
    "--init",
    "--name",
    options.containerName,
    "--hostname",
    "sandbox",
    "--user",
    "1000:1000",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--network",
    options.network,
    ...dnsArgs,
    "--memory",
    options.memory,
    "--memory-swap",
    options.memory,
    "--cpus",
    options.cpus,
    "--pids-limit",
    String(options.pidsLimit),
    "--ulimit",
    `fsize=${diskLimitBytes}:${diskLimitBytes}`,
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,size=${DEFAULT_SANDBOX_TMP_SIZE}`,
    "--tmpfs",
    `/home/sandbox:rw,nosuid,nodev,uid=1000,gid=1000,size=${DEFAULT_SANDBOX_HOME_SIZE}`,
    "-v",
    workspaceMountSpec,
    ...extraMountArgs,
    "-w",
    "/workspace",
    "--label",
    "managed-by=magic-maid",
    "--label",
    `magic-maid.user-id=${sanitizeSandboxUserId(options.userId)}`,
    options.image,
    "sleep",
    "infinity",
  ];
}

export function spawnDockerCommand(
  args: string[],
  options: DockerRunOptions & {
    dockerBackend?: SandboxDockerBackendType;
    wslDistro?: string;
    dockerHost?: string;
  } = {},
): Promise<DockerRunResult> {
  return new Promise((resolve, reject) => {
    const invocation = resolveDockerInvocation(args, {
      dockerBackend: options.dockerBackend,
      wslDistro: options.wslDistro,
      dockerHost: options.dockerHost,
    });
    const child = spawn(invocation.command, invocation.args, {
      shell: false,
      windowsHide: true,
      stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const maxStdoutBytes = options.maxOutputBytes ?? MAX_SANDBOX_OUTPUT_BYTES;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
      if (killTimer === null) {
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }, 2_000);
      }
    };

    const timeoutMs = options.timeoutMs ?? DEFAULT_SANDBOX_EXEC_TIMEOUT_MS;
    const timeoutTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, timeoutMs)
        : null;

    const onAbort = () => {
      killChild();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const cleanup = () => {
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < maxStdoutBytes) {
        const remaining = maxStdoutBytes - stdoutBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
        if (chunk.length > remaining) stdoutTruncated = true;
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes < MAX_SANDBOX_OUTPUT_BYTES) {
        const remaining = MAX_SANDBOX_OUTPUT_BYTES - stderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.length;
        if (chunk.length > remaining) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const rawStdout = Buffer.concat(stdoutChunks);
      let stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (options.maxOutputBytes !== undefined) {
        resolve({ stdout: "", stderr, exitCode: code, timedOut, rawStdout });
        return;
      }
      let stdout = rawStdout.toString("utf8");
      if (stdoutTruncated) stdout += "\n...[stdout truncated at 64 KiB]";
      if (stderrTruncated) stderr += "\n...[stderr truncated at 64 KiB]";
      resolve({ stdout, stderr, exitCode: code, timedOut });
    });

    if (options.input !== undefined && child.stdin) {
      // It can end without reading everything. Its exit code says why.
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }
  });
}

const PY_READ_FILE = [
  "import sys, os",
  "p = sys.argv[1]",
  "s = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] else 1",
  "e = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else 0",
  "if not os.path.exists(p): sys.stderr.write(f'File not found: {p}\\n'); sys.exit(2)",
  "if os.path.isdir(p): sys.stderr.write(f'Path is a directory: {p}\\n'); sys.exit(3)",
  "with open(p, 'r', encoding='utf-8', errors='replace') as f: lines = f.readlines()",
  "total = len(lines)",
  "start_idx = max(0, s - 1)",
  "end_idx = total if e <= 0 else min(total, e)",
  "for idx in range(start_idx, end_idx): sys.stdout.write(f'{idx + 1}: {lines[idx]}')",
].join("\n");

const PY_WRITE_FILE = [
  "import sys, os",
  "p = sys.argv[1]",
  "ws = os.path.realpath('/workspace')",
  "if os.path.islink(p): sys.stderr.write('Refusing to write through symlink\\n'); sys.exit(4)",
  "real_parent = os.path.realpath(os.path.dirname(p))",
  "if real_parent != ws and not real_parent.startswith(ws + '/'): sys.stderr.write('Path escapes /workspace\\n'); sys.exit(4)",
  "real_target = os.path.realpath(p)",
  "if real_target == ws or not real_target.startswith(ws + '/'): sys.stderr.write('Path escapes /workspace\\n'); sys.exit(4)",
  "os.makedirs(os.path.dirname(p), exist_ok=True)",
  "data = sys.stdin.buffer.read()",
  "with open(p, 'wb') as f: f.write(data)",
  "print(len(data))",
].join("\n");

const PY_LIST_FILES = [
  "import sys, os",
  "root = sys.argv[1]",
  "max_depth = int(sys.argv[2]) if len(sys.argv) > 2 else 2",
  "if not os.path.exists(root): sys.stderr.write(f'Path not found: {root}\\n'); sys.exit(2)",
  "entries = []",
  "def walk(cur, depth):",
  "    if depth > max_depth or len(entries) >= 300: return",
  "    try: names = sorted(os.listdir(cur))",
  "    except OSError as exc: entries.append(f'! {cur}: {exc}'); return",
  "    for name in names:",
  "        full = os.path.join(cur, name)",
  "        rel = os.path.relpath(full, root)",
  "        if os.path.isdir(full) and not os.path.islink(full):",
  "            entries.append(rel + '/')",
  "            if depth < max_depth: walk(full, depth + 1)",
  "        else:",
  "            try: size = os.path.getsize(full)",
  "            except OSError: size = 0",
  "            entries.append(f'{rel} ({size} B)')",
  "walk(root, 1)",
  "sys.stdout.write('\\n'.join(entries) if entries else '(empty directory)')",
].join("\n");

const PY_MEASURE_WORKSPACE = [
  "import sys, os",
  "root = '/workspace'",
  "target = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else ''",
  "total = 0",
  "target_bytes = 0",
  "if os.path.exists(root):",
  "    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):",
  "        dirnames[:] = [d for d in dirnames if not os.path.islink(os.path.join(dirpath, d))]",
  "        for fn in filenames:",
  "            fp = os.path.join(dirpath, fn)",
  "            try:",
  "                st = os.lstat(fp)",
  "                if not os.path.islink(fp) and os.path.isfile(fp):",
  "                    total += st.st_size",
  "            except OSError:",
  "                pass",
  "if target:",
  "    try:",
  "        st = os.lstat(target)",
  "        if not os.path.islink(target) and os.path.isfile(target):",
  "            target_bytes = st.st_size",
  "    except OSError:",
  "        pass",
  "print(f'{total} {target_bytes}')",
].join("\n");

// Page cache the kernel can drop isn't counted as used memory, as in `docker stats`.
const PY_MEASURE_USAGE = [
  PY_MEASURE_WORKSPACE,
  "cg = lambda name: open('/sys/fs/cgroup/' + name).read()",
  "cache = dict(line.split() for line in cg('memory.stat').splitlines())['inactive_file']",
  "print(max(0, int(cg('memory.current')) - int(cache)), cg('memory.max').strip(), cg('pids.current').strip(), cg('pids.max').strip())",
].join("\n");

/**
 * Stops what keeps writing the most to disk. Linux counts that for each process. Everything a
 * command starts is in one session, unless it left it on purpose. A job is told why in its run directory.
 */
const PY_STOP_WRITER = [
  "import glob, os, signal, sys, time",
  "def sessions():",
  "    found = {}",
  "    for pid in filter(str.isdigit, os.listdir('/proc')):",
  "        try:",
  "            state, _, _, session = open(f'/proc/{pid}/stat', 'rb').read().rsplit(b')', 1)[1].split()[:4]",
  "            written = next(int(line.split()[1]) for line in open(f'/proc/{pid}/io', 'rb') if line.startswith(b'write_bytes'))",
  "        except (OSError, StopIteration, ValueError, IndexError):",
  "            continue",
  "        if state != b'Z' and int(session) not in (0, 1, os.getsid(0)):",
  "            entry = found.setdefault(int(session), [0, []])",
  "            entry[0] += written",
  "            entry[1].append(int(pid))",
  "    return found",
  "def writer():",
  "    last, total, times = sessions(), {}, {}",
  "    for _ in range(20):",
  "        time.sleep(0.5)",
  "        now = sessions()",
  "        for session, (written, _) in now.items():",
  "            more = written - last[session][0] if session in last else 0",
  "            if more > 0:",
  "                total[session] = total.get(session, 0) + more",
  "                times[session] = times.get(session, 0) + 1",
  "        last = now",
  "        # Once isn't enough: when a child ends, everything it ever wrote is added to its parent.",
  "        steady = [s for s in total if times[s] > 1 and total[s] >= 256 * 1024]",
  "        if steady: return max(steady, key=total.get)",
  "def end(sig):",
  "    for pid in rest():",
  "        try: os.kill(pid, sig)",
  "        except OSError: pass",
  "session = writer()",
  "if session is None: sys.exit()",
  "job = None",
  "for path in filter(os.path.isfile, glob.glob('/workspace/.teto-jobs/*/pid')):",
  "    if open(path, 'rb').read(20).strip() == str(session).encode(): job = os.path.dirname(path)",
  "if job: open(job + '/notice', 'w').write(sys.argv[1])",
  "# A job's first process ends by itself once the others are gone, and records the exit code.",
  "keep = [session] if job else []",
  "rest = lambda: [pid for pid in sessions().get(session, [0, []])[1] if pid not in keep]",
  "end(signal.SIGTERM)",
  "for _ in range(12):",
  "    if not rest(): break",
  "    time.sleep(0.25)",
  "end(signal.SIGKILL)",
  "if job: time.sleep(1)",
  "keep = []",
  "end(signal.SIGKILL)",
].join("\n");

interface ContainerState {
  running: boolean;
  readOnlyRootfs: boolean;
  network: string;
  mounts: string[];
  dns: string[];
}

const sameItems = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((item) => b.includes(item));

export class DockerSandbox {
  readonly userId: string;
  readonly containerName: string;
  readonly workspaceDir: string;
  readonly workspaceMode: SandboxWorkspaceModeType;
  readonly workspaceVolumeName: string;
  readonly image: string;
  readonly network: string;
  readonly dns: string[];
  readonly extraMounts: string[];
  readonly memory: string;
  readonly cpus: string;
  readonly pidsLimit: number;
  readonly diskLimitMb: number;
  readonly diskLimitBytes: number;
  readonly dockerBackend: SandboxDockerBackendType;
  readonly wslDistro: string;
  readonly dockerHost?: string;
  readonly dockerRunner: DockerCommandRunner;
  /** What was in the workspace at the last check. While it's over the limit, small growth isn't counted yet. */
  private lastDiskBytes: number | null = null;
  private excess = { searches: 0, bytes: 0, at: 0 };
  /** How often this has recreated the container, which stops everything in it. */
  resets = 0;
  private checkingDisk = false;

  constructor(options: DockerSandboxOptions) {
    this.userId = options.userId;
    this.containerName = getSandboxContainerName(options.userId);
    this.workspaceDir = options.workspaceDir;
    this.workspaceMode = options.workspaceMode ?? DEFAULT_SANDBOX_WORKSPACE_MODE;
    this.workspaceVolumeName = getSandboxWorkspaceVolumeName(options.userId);
    this.image = options.image ?? DEFAULT_SANDBOX_IMAGE;
    this.network = options.network ?? DEFAULT_SANDBOX_NETWORK;
    this.dns = (options.dns ?? []).map((d) => d.trim()).filter(Boolean);
    this.extraMounts = (options.extraMounts ?? []).map((m) => m.trim()).filter(Boolean);
    this.memory = options.memory ?? DEFAULT_SANDBOX_MEMORY;
    this.cpus = options.cpus ?? DEFAULT_SANDBOX_CPUS;
    this.pidsLimit = options.pidsLimit ?? DEFAULT_SANDBOX_PIDS_LIMIT;
    this.diskLimitMb = options.diskLimitMb ?? DEFAULT_SANDBOX_DISK_LIMIT_MB;
    this.diskLimitBytes = Math.max(1, Math.round(this.diskLimitMb * 1024 * 1024));
    this.dockerBackend = options.dockerBackend ?? DEFAULT_SANDBOX_DOCKER_BACKEND;
    this.wslDistro = options.wslDistro?.trim() || DEFAULT_SANDBOX_WSL_DISTRO;
    this.dockerHost =
      options.dockerHost?.trim() ||
      (this.dockerBackend === "wsl" ? DEFAULT_SANDBOX_WSL_DOCKER_HOST : undefined);
    this.dockerRunner =
      options.dockerRunner ??
      ((args, opts) =>
        spawnDockerCommand(args, {
          ...opts,
          dockerBackend: this.dockerBackend,
          wslDistro: this.wslDistro,
          dockerHost: this.dockerHost,
        }));
  }

  getWorkspaceUsageBytes(): number {
    if (this.workspaceMode === "volume") {
      return 0;
    }
    return measureDirectoryBytes(this.workspaceDir);
  }

  async measureWorkspaceUsage(
    targetContainerPath?: string,
  ): Promise<{ totalBytes: number; targetBytes: number }> {
    if (this.workspaceMode === "host") {
      let targetBytes = 0;
      if (targetContainerPath) {
        const relFromWorkspace = path.posix.relative("/workspace", targetContainerPath);
        if (relFromWorkspace && !relFromWorkspace.startsWith("..")) {
          const hostTarget = path.join(this.workspaceDir, ...relFromWorkspace.split("/"));
          try {
            const st = lstatSync(hostTarget);
            if (st.isFile()) {
              targetBytes = st.size;
            }
          } catch {
            // File doesn't exist yet
          }
        }
      }
      return { totalBytes: measureDirectoryBytes(this.workspaceDir), targetBytes };
    }

    const args = [
      "exec",
      "-u",
      "1000:1000",
      "-w",
      "/workspace",
      this.containerName,
      "python3",
      "-c",
      PY_MEASURE_WORKSPACE,
    ];
    if (targetContainerPath) {
      args.push(targetContainerPath);
    }
    const res = await this.dockerRunner(args, { timeoutMs: 10_000 });
    if (res.exitCode !== 0) {
      throw new Error(`The workspace couldn't be measured: ${res.stderr.trim().slice(0, 300) || `exit ${res.exitCode}`}`);
    }
    const [rawTotal, rawTarget] = res.stdout.trim().split(/\s+/);
    const totalBytes = Number.parseInt(rawTotal ?? "", 10);
    const targetBytes = Number.parseInt(rawTarget ?? "", 10);
    return {
      totalBytes: Number.isFinite(totalBytes) && totalBytes >= 0 ? totalBytes : 0,
      targetBytes: Number.isFinite(targetBytes) && targetBytes >= 0 ? targetBytes : 0,
    };
  }

  /** The container as Docker has it, or null if there isn't one. */
  private async inspectContainer(): Promise<ContainerState | null> {
    const { exitCode, stdout } = await this.dockerRunner(
      ["inspect", "--format", "{{.State.Running}} {{json .HostConfig}}", this.containerName],
      { timeoutMs: 10_000 },
    );
    if (exitCode !== 0) return null;
    const output = stdout.trim();
    const split = output.indexOf(" ");
    const config = JSON.parse(output.slice(split + 1)) as {
      ReadonlyRootfs: boolean;
      NetworkMode: string;
      Binds: string[] | null;
      Dns: string[] | null;
    };
    return {
      running: output.slice(0, split) === "true",
      readOnlyRootfs: config.ReadonlyRootfs,
      network: config.NetworkMode,
      mounts: config.Binds ?? [],
      dns: config.Dns ?? [],
    };
  }

  private matchesSettings({ readOnlyRootfs, network, mounts, dns }: ContainerState): boolean {
    const hasVolume = mounts.includes(`${this.workspaceVolumeName}:/workspace:rw`);
    const extraMounts = mounts.filter((mount) => !/:\/workspace(:[^:]*)?$/.test(mount));
    return (
      readOnlyRootfs &&
      network === this.network &&
      hasVolume === (this.workspaceMode === "volume") &&
      sameItems(extraMounts, this.extraMounts) &&
      dns.join() === this.dns.join()
    );
  }

  async ensureRunning(): Promise<void> {
    if (this.workspaceMode === "host") {
      mkdirSync(this.workspaceDir, { recursive: true });
    }

    const container = await this.inspectContainer();
    if (container) {
      if (this.matchesSettings(container)) {
        if (container.running) return;
        const started = await this.dockerRunner(["start", this.containerName], { timeoutMs: 15_000 });
        if (started.exitCode === 0) return;
      }
      // Outdated container config or broken stopped container — recreate cleanly (preserves /workspace)
      await this.dockerRunner(["rm", "-f", this.containerName], { timeoutMs: 10_000 });
    }

    const runArgs = buildDockerRunArgs({
      containerName: this.containerName,
      userId: this.userId,
      workspaceDir: this.workspaceDir,
      workspaceMode: this.workspaceMode,
      image: this.image,
      network: this.network,
      dns: this.dns,
      extraMounts: this.extraMounts,
      memory: this.memory,
      cpus: this.cpus,
      pidsLimit: this.pidsLimit,
      diskLimitMb: this.diskLimitMb,
      dockerBackend: this.dockerBackend,
    });

    const created = await this.dockerRunner(runArgs, { timeoutMs: 30_000 });
    if (created.exitCode !== 0) {
      const detail = (created.stderr || created.stdout).trim();
      // Another command is creating it at the same moment.
      for (let i = 0; i < 10 && /name .* already in use/i.test(detail); i++) {
        await sleep(500);
        const other = await this.inspectContainer();
        if (other?.running && this.matchesSettings(other)) return;
      }
      throw new Error(
        `Failed to start Docker sandbox container '${this.containerName}' (image: ${this.image}): ${detail || `exit ${created.exitCode}`}`,
      );
    }
  }

  async resetContainer(): Promise<void> {
    this.resets += 1;
    await this.dockerRunner(["rm", "-f", this.containerName], { timeoutMs: 15_000 });
    await this.ensureRunning();
  }

  async getInfo(): Promise<SandboxInfo> {
    const container = await this.inspectContainer();
    const running = container?.running ?? false;
    const usedBytes =
      running || this.workspaceMode === "host"
        ? (await this.measureWorkspaceUsage().catch(() => ({ totalBytes: 0, targetBytes: 0 })))
            .totalBytes
        : 0;
    return {
      container_name: this.containerName,
      running,
      read_only_rootfs: container?.readOnlyRootfs ?? false,
      docker_backend:
        this.dockerBackend === "wsl" ? `wsl:${this.wslDistro}` : "desktop",
      image: this.image,
      network: this.network,
      ...(this.dns.length > 0 ? { dns: [...this.dns] } : {}),
      memory: this.memory,
      cpus: this.cpus,
      pids_limit: this.pidsLimit,
      disk_used_mb: bytesToMb(usedBytes),
      disk_limit_mb: this.diskLimitMb,
      workspace: "/workspace",
      workspace_mode: this.workspaceMode,
      ...(this.workspaceMode === "volume" ? { workspace_volume: this.workspaceVolumeName } : {}),
      ...(this.extraMounts.length > 0 ? { extra_mounts: [...this.extraMounts] } : {}),
    };
  }

  /** What the container is using, or null if it isn't running. Never starts or creates it. */
  async readUsage(signal?: AbortSignal): Promise<SandboxUsage | null> {
    const options = { timeoutMs: 10_000, signal };
    const state = await this.dockerRunner(
      ["inspect", "--format", "{{.State.Running}} {{.State.StartedAt}}", this.containerName],
      options,
    );
    if (state.exitCode !== 0) {
      if (/no such (object|container)/i.test(state.stderr)) return null;
      throw new Error(`Docker couldn't be read: ${state.stderr.trim() || `exit ${state.exitCode}`}`);
    }
    const [running, startedAt] = state.stdout.trim().split(" ");
    if (running !== "true") return null;

    const res = await this.dockerRunner(
      ["exec", "-u", "1000:1000", this.containerName, "python3", "-c", PY_MEASURE_USAGE],
      options,
    );
    const values = res.stdout.trim().split(/\s+/);
    if (res.exitCode !== 0 || values.length !== 6) {
      throw new Error(`Sandbox usage couldn't be read: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
    }
    const [disk, , memory, memoryLimit, processes, processLimit] = values;
    const limit = (value: string) => (value === "max" ? null : Number(value));
    return {
      startedAt,
      diskBytes: Number(disk),
      diskLimitBytes: this.diskLimitBytes,
      memoryBytes: Number(memory),
      memoryLimitBytes: limit(memoryLimit),
      processes: Number(processes),
      processLimit: limit(processLimit),
    };
  }

  async collectScheduledText(helper: string, input: string, signal: AbortSignal): Promise<string> {
    await this.ensureRunning();
    signal.throwIfAborted();
    const result = await this.dockerRunner([
      "exec", "-i", "-u", "1000:1000", "-w", "/workspace", this.containerName,
      "timeout", "20", "python3", "-I", "-S", "-X", "utf8", "-c", helper,
    ], { input, signal, timeoutMs: 25_000 });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(`Sandbox collector ${result.timedOut ? "timed out" : `failed (exit ${result.exitCode})`}.`);
    }
    return result.stdout;
  }

  /** Runs a bash script (stdin) as UID 1000 with positional args; used by background job tracking. */
  async execScript(
    script: string,
    args: readonly string[],
    options: { workdir?: string; timeoutMs: number; signal?: AbortSignal; ensureRunning?: boolean },
  ): Promise<DockerRunResult> {
    if (options.ensureRunning !== false) {
      await this.ensureRunning();
    }
    const workdir = normalizeSandboxPath(options.workdir, "/workspace");
    return this.dockerRunner(
      ["exec", "-i", "-u", "1000:1000", "-w", workdir, this.containerName, "bash", "-s", "--", ...args],
      { input: script, timeoutMs: options.timeoutMs, signal: options.signal },
    );
  }

  /** Runs an argv command as UID 1000 inside the container without (re)creating it. */
  async execArgv(
    argv: readonly string[],
    options: { workdir?: string; timeoutMs: number; signal?: AbortSignal },
  ): Promise<DockerRunResult> {
    const workdir = normalizeSandboxPath(options.workdir, "/workspace");
    return this.dockerRunner(
      ["exec", "-u", "1000:1000", "-w", workdir, this.containerName, ...argv],
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
  }

  /** Starts an argv command as UID 1000 detached from this client (`docker exec -d`); the shim reaps it. */
  async execDetached(
    argv: readonly string[],
    options: { workdir?: string; timeoutMs: number },
  ): Promise<DockerRunResult> {
    await this.ensureRunning();
    const workdir = normalizeSandboxPath(options.workdir, "/workspace");
    return this.dockerRunner(
      ["exec", "-d", "-u", "1000:1000", "-w", workdir, this.containerName, ...argv],
      { timeoutMs: options.timeoutMs },
    );
  }

  /** Checks the disk limit while a command runs. Returns a function that ends it. */
  watchDisk(): () => void {
    const intervalMs = this.workspaceMode === "volume" ? VOLUME_DISK_CHECK_INTERVAL_MS : DISK_CHECK_INTERVAL_MS;
    const timer = setInterval(() => void this.enforceDiskLimit().catch(() => {}), intervalMs);
    return () => clearInterval(timer);
  }

  /**
   * Over the limit, whatever is still filling the workspace is stopped. Everyone's chats share it, so the rest of what
   * runs there goes on, and so do commands that don't write much, such as the ones that delete files.
   */
  async enforceDiskLimit(): Promise<void> {
    if (this.checkingDisk) return;
    this.checkingDisk = true;
    try {
      const { totalBytes } = await this.measureWorkspaceUsage();
      const growth = this.lastDiskBytes === null ? 0 : totalBytes - this.lastDiskBytes;
      if (totalBytes <= this.diskLimitBytes) this.excess.searches = this.excess.bytes = 0;
      else if (this.lastDiskBytes !== null && growth >= 0 && growth < DISK_GROWTH_BYTES) return;
      else if (growth >= DISK_GROWTH_BYTES) return await this.stopWriter(totalBytes);
      this.lastDiskBytes = totalBytes;
    } finally {
      this.checkingDisk = false;
    }
  }

  private async stopWriter(totalBytes: number): Promise<void> {
    const before = this.lastDiskBytes ?? totalBytes;
    const command = ["timeout", "-k", "2", "25", "python3", "-c", PY_STOP_WRITER, this.diskLimitNotice(totalBytes)];
    await this.execArgv(command, { timeoutMs: 30_000 });
    this.lastDiskBytes = (await this.measureWorkspaceUsage()).totalBytes;

    // If it keeps filling up, the writer is hidden or always started again. Only a new container surely stops that.
    if (Date.now() - this.excess.at > EXCESS_FORGOTTEN_MS) this.excess = { searches: 0, bytes: 0, at: 0 };
    this.excess.searches += 1;
    this.excess.bytes += Math.max(0, this.lastDiskBytes - before);
    this.excess.at = Date.now();
    if (this.excess.searches < MAX_SEARCHES || this.excess.bytes < this.diskLimitBytes * MAX_EXCESS) return;
    this.excess = { searches: 0, bytes: 0, at: 0 };
    await this.resetContainer();
  }

  /** For whoever just ran a command, if the last check found the workspace over its limit and it still is. */
  async overDiskLimitNotice(): Promise<string | null> {
    const lastBytes = this.lastDiskBytes ?? 0;
    if (lastBytes <= this.diskLimitBytes) return null;
    // It can't be measured while the container is being recreated because of that.
    const { totalBytes } = await this.measureWorkspaceUsage().catch(() => ({ totalBytes: lastBytes }));
    return totalBytes > this.diskLimitBytes ? this.diskLimitNotice(totalBytes) : null;
  }

  private diskLimitNotice(usedBytes: number): string {
    return `${DISK_LIMIT_NOTICE} (${bytesToMb(usedBytes)} MB / ${this.diskLimitMb} MB). Delete files in /workspace to free space.`;
  }

  async exec(
    command: string,
    options: { workdir?: string; timeoutSeconds?: number } = {},
  ): Promise<SandboxExecResult> {
    await this.ensureRunning();
    const workdir = normalizeSandboxPath(options.workdir, "/workspace");
    const rawTimeoutMs =
      options.timeoutSeconds !== undefined
        ? Math.round(options.timeoutSeconds * 1000)
        : DEFAULT_SANDBOX_EXEC_TIMEOUT_MS;
    const timeoutMs = Math.max(1_000, Math.min(MAX_SANDBOX_EXEC_TIMEOUT_MS, rawTimeoutMs));

    const stopWatching = this.watchDisk();

    let res: DockerRunResult;
    try {
      res = await this.dockerRunner(
        [
          "exec",
          "-u",
          "1000:1000",
          "-w",
          workdir,
          this.containerName,
          "bash",
          "-lc",
          command,
        ],
        { timeoutMs },
      );
    } finally {
      stopWatching();
    }

    const { totalBytes: afterBytes } = await this.measureWorkspaceUsage().catch(() => ({ totalBytes: this.lastDiskBytes ?? 0 }));
    const quotaExceeded = afterBytes > this.diskLimitBytes;
    const usedMb = bytesToMb(afterBytes);
    let stderr = res.stderr;
    if (quotaExceeded) {
      const notice = this.diskLimitNotice(afterBytes);
      stderr = stderr ? `${stderr.trimEnd()}\n${notice}` : notice;
    }

    return {
      exit_code: res.exitCode,
      timed_out: res.timedOut,
      quota_exceeded: quotaExceeded,
      workdir,
      stdout: res.stdout,
      stderr,
      disk_used_mb: usedMb,
      disk_limit_mb: this.diskLimitMb,
    };
  }

  async readFile(
    filePath: string,
    options: { startLine?: number; endLine?: number } = {},
  ): Promise<{ path: string; content: string }> {
    await this.ensureRunning();
    const target = normalizeSandboxPath(filePath, "/workspace");
    const res = await this.dockerRunner(
      [
        "exec",
        "-u",
        "1000:1000",
        "-w",
        "/workspace",
        this.containerName,
        "python3",
        "-c",
        PY_READ_FILE,
        target,
        String(options.startLine ?? 1),
        String(options.endLine ?? 0),
      ],
      { timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout || `Failed to read ${target}`).trim());
    }
    return { path: target, content: res.stdout };
  }

  /** A file as it is, unlike `readFile`, which is for text. */
  async readBytes(filePath: string, maxBytes: number): Promise<Buffer> {
    await this.ensureRunning();
    const target = normalizeSandboxPath(filePath, "/workspace");
    const res = await this.dockerRunner(
      ["exec", "-u", "1000:1000", "-w", "/workspace", this.containerName, "timeout", "10", "head", "-c", String(maxBytes + 1), "--", target],
      { timeoutMs: 15_000, maxOutputBytes: maxBytes + 1 },
    );
    if (res.timedOut) throw new Error(`Reading ${target} took too long.`);
    if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `Failed to read ${target}`);
    const bytes = res.rawStdout ?? Buffer.alloc(0);
    if (bytes.length > maxBytes) throw new Error(`${target} is larger than ${bytesToMb(maxBytes)} MB.`);
    return bytes;
  }

  async writeFile(filePath: string, content: string): Promise<{ path: string; bytes: number }> {
    const newBytes = Buffer.byteLength(content, "utf8");
    if (newBytes > MAX_SANDBOX_WRITE_BYTES) {
      throw new Error(`File content exceeds ${MAX_SANDBOX_WRITE_BYTES} byte limit.`);
    }
    await this.ensureRunning();
    const target = assertInsideWorkspace(normalizeSandboxPath(filePath, "/workspace"));
    if (target === "/workspace") {
      throw new Error("Write path must be a file inside /workspace, not /workspace itself.");
    }

    const { totalBytes: currentBytes, targetBytes: existingBytes } =
      await this.measureWorkspaceUsage(target);
    const projectedBytes = Math.max(0, currentBytes - existingBytes) + newBytes;
    if (projectedBytes > this.diskLimitBytes) {
      throw new Error(
        `Workspace disk quota exceeded (${bytesToMb(projectedBytes)} MB / ${this.diskLimitMb} MB). Delete files in /workspace to free space.`,
      );
    }

    const res = await this.dockerRunner(
      [
        "exec",
        "-i",
        "-u",
        "1000:1000",
        "-w",
        "/workspace",
        this.containerName,
        "python3",
        "-c",
        PY_WRITE_FILE,
        target,
      ],
      { input: content, timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout || `Failed to write ${target}`).trim());
    }
    const bytes = Number.parseInt(res.stdout.trim(), 10);
    return { path: target, bytes: Number.isFinite(bytes) ? bytes : newBytes };
  }

  async listFiles(
    dirPath?: string,
    options: { maxDepth?: number } = {},
  ): Promise<{ path: string; entries: string }> {
    await this.ensureRunning();
    const target = normalizeSandboxPath(dirPath, "/workspace");
    const depth = Math.max(1, Math.min(5, options.maxDepth ?? 2));
    const res = await this.dockerRunner(
      [
        "exec",
        "-u",
        "1000:1000",
        "-w",
        "/workspace",
        this.containerName,
        "python3",
        "-c",
        PY_LIST_FILES,
        target,
        String(depth),
      ],
      { timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout || `Failed to list ${target}`).trim());
    }
    return { path: target, entries: res.stdout };
  }
}
