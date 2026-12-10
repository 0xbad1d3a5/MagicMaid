import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";

export const DEFAULT_SANDBOX_IMAGE = "discord-mcp-sandbox:latest";
export const DEFAULT_SANDBOX_NETWORK = "none";
export const DEFAULT_SANDBOX_MEMORY = "2g";
export const DEFAULT_SANDBOX_CPUS = "2";
export const DEFAULT_SANDBOX_PIDS_LIMIT = 256;
export const DEFAULT_SANDBOX_DISK_LIMIT_MB = 1024;
export const DEFAULT_SANDBOX_TMP_SIZE = "256m";
export const DEFAULT_SANDBOX_HOME_SIZE = "128m";
export const DEFAULT_SANDBOX_DOCKER_BACKEND = "desktop" as const;
export const DEFAULT_SANDBOX_WSL_DISTRO = "Ubuntu";
export const DEFAULT_SANDBOX_WSL_DOCKER_HOST = "unix:///run/discord-sandbox-docker.sock";
export const DEFAULT_SANDBOX_EXEC_TIMEOUT_MS = 30_000;
export const MAX_SANDBOX_EXEC_TIMEOUT_MS = 120_000;
export const MAX_SANDBOX_OUTPUT_BYTES = 64 * 1024;
export const MAX_SANDBOX_WRITE_BYTES = 512 * 1024;
const QUOTA_POLL_INTERVAL_MS = 400;

export type SandboxDockerBackendType = "desktop" | "wsl";

export interface DockerRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export type DockerCommandRunner = (
  args: string[],
  options?: { input?: string; timeoutMs?: number; signal?: AbortSignal },
) => Promise<DockerRunResult>;

export interface DockerSandboxOptions {
  userId: string;
  workspaceDir: string;
  image?: string;
  network?: string;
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
  memory: string;
  cpus: string;
  pids_limit: number;
  disk_used_mb: number;
  disk_limit_mb: number;
  workspace: string;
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
    return {
      command: "wsl.exe",
      args: ["-d", distro, "--", "docker", "-H", host, ...dockerArgs],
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

function bytesToMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

export function sanitizeSandboxUserId(userId: string): string {
  const cleaned = userId.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+/, "");
  return cleaned.slice(0, 48) || "user";
}

export function getSandboxContainerName(userId: string): string {
  return `discord-mcp-sandbox-${sanitizeSandboxUserId(userId)}`;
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
  image: string;
  network: string;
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
  const mountSource =
    options.dockerBackend === "wsl" ? toWslPath(options.workspaceDir) : options.workspaceDir;
  return [
    "run",
    "-d",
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
    `${mountSource}:/workspace:rw`,
    "-w",
    "/workspace",
    "--label",
    "managed-by=discord-mcp",
    "--label",
    `discord-mcp.user-id=${sanitizeSandboxUserId(options.userId)}`,
    options.image,
    "sleep",
    "infinity",
  ];
}

export function spawnDockerCommand(
  args: string[],
  options: {
    input?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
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
      if (stdoutBytes < MAX_SANDBOX_OUTPUT_BYTES) {
        const remaining = MAX_SANDBOX_OUTPUT_BYTES - stdoutBytes;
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
      let stdout = Buffer.concat(stdoutChunks).toString("utf8");
      let stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (stdoutTruncated) stdout += "\n...[stdout truncated at 64 KiB]";
      if (stderrTruncated) stderr += "\n...[stderr truncated at 64 KiB]";
      resolve({ stdout, stderr, exitCode: code, timedOut });
    });

    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input, "utf8");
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

export class DockerSandbox {
  readonly userId: string;
  readonly containerName: string;
  readonly workspaceDir: string;
  readonly image: string;
  readonly network: string;
  readonly memory: string;
  readonly cpus: string;
  readonly pidsLimit: number;
  readonly diskLimitMb: number;
  readonly diskLimitBytes: number;
  readonly dockerBackend: SandboxDockerBackendType;
  readonly wslDistro: string;
  readonly dockerHost?: string;
  private readonly dockerRunner: DockerCommandRunner;

  constructor(options: DockerSandboxOptions) {
    this.userId = options.userId;
    this.containerName = getSandboxContainerName(options.userId);
    this.workspaceDir = options.workspaceDir;
    this.image = options.image ?? DEFAULT_SANDBOX_IMAGE;
    this.network = options.network ?? DEFAULT_SANDBOX_NETWORK;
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
    return measureDirectoryBytes(this.workspaceDir);
  }

  async ensureRunning(): Promise<void> {
    mkdirSync(this.workspaceDir, { recursive: true });

    const inspect = await this.dockerRunner(
      ["inspect", "--format", "{{.State.Running}} {{.HostConfig.ReadonlyRootfs}}", this.containerName],
      { timeoutMs: 10_000 },
    );

    if (inspect.exitCode === 0) {
      const parts = inspect.stdout.trim().toLowerCase().split(/\s+/);
      const isRunning = parts[0] === "true";
      const isReadOnly = parts.length < 2 || parts[1] === "true";

      if (isReadOnly) {
        if (isRunning) {
          return;
        }
        const started = await this.dockerRunner(["start", this.containerName], { timeoutMs: 15_000 });
        if (started.exitCode === 0) {
          return;
        }
      }
      // Outdated non-read-only container or broken stopped container — recreate cleanly (preserves /workspace)
      await this.dockerRunner(["rm", "-f", this.containerName], { timeoutMs: 10_000 });
    }

    const runArgs = buildDockerRunArgs({
      containerName: this.containerName,
      userId: this.userId,
      workspaceDir: this.workspaceDir,
      image: this.image,
      network: this.network,
      memory: this.memory,
      cpus: this.cpus,
      pidsLimit: this.pidsLimit,
      diskLimitMb: this.diskLimitMb,
      dockerBackend: this.dockerBackend,
    });

    const created = await this.dockerRunner(runArgs, { timeoutMs: 30_000 });
    if (created.exitCode !== 0) {
      const detail = (created.stderr || created.stdout).trim();
      throw new Error(
        `Failed to start Docker sandbox container '${this.containerName}' (image: ${this.image}): ${detail || `exit ${created.exitCode}`}`,
      );
    }
  }

  async resetContainer(): Promise<void> {
    await this.dockerRunner(["rm", "-f", this.containerName], { timeoutMs: 15_000 });
    await this.ensureRunning();
  }

  async getInfo(): Promise<SandboxInfo> {
    const inspect = await this.dockerRunner(
      ["inspect", "--format", "{{.State.Running}} {{.HostConfig.ReadonlyRootfs}}", this.containerName],
      { timeoutMs: 10_000 },
    );
    const parts = inspect.stdout.trim().toLowerCase().split(/\s+/);
    const running = inspect.exitCode === 0 && parts[0] === "true";
    const readOnlyRootfs = inspect.exitCode === 0 && (parts.length < 2 || parts[1] === "true");
    const usedBytes = this.getWorkspaceUsageBytes();
    return {
      container_name: this.containerName,
      running,
      read_only_rootfs: readOnlyRootfs,
      docker_backend:
        this.dockerBackend === "wsl" ? `wsl:${this.wslDistro}` : "desktop",
      image: this.image,
      network: this.network,
      memory: this.memory,
      cpus: this.cpus,
      pids_limit: this.pidsLimit,
      disk_used_mb: bytesToMb(usedBytes),
      disk_limit_mb: this.diskLimitMb,
      workspace: "/workspace",
    };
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

    const beforeBytes = this.getWorkspaceUsageBytes();
    const abortController = new AbortController();
    let quotaExceeded = false;

    const watcher = setInterval(() => {
      const currentBytes = this.getWorkspaceUsageBytes();
      if (currentBytes > this.diskLimitBytes && currentBytes > beforeBytes) {
        quotaExceeded = true;
        abortController.abort();
      }
    }, QUOTA_POLL_INTERVAL_MS);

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
        { timeoutMs, signal: abortController.signal },
      );
    } finally {
      clearInterval(watcher);
    }

    const afterBytes = this.getWorkspaceUsageBytes();
    if (!quotaExceeded && afterBytes > this.diskLimitBytes && afterBytes > beforeBytes) {
      quotaExceeded = true;
    }

    if (quotaExceeded) {
      // Recycle container to ensure no backgrounded writer keeps filling /workspace
      await this.resetContainer().catch(() => {});
    }

    const usedMb = bytesToMb(afterBytes);
    let stderr = res.stderr;
    if (quotaExceeded) {
      const notice = `Workspace disk quota exceeded (${usedMb} MB / ${this.diskLimitMb} MB). Delete files in /workspace to free space.`;
      stderr = stderr ? `${stderr.trimEnd()}\n${notice}` : notice;
    }

    return {
      exit_code: quotaExceeded ? 1 : res.exitCode,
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

    const relFromWorkspace = path.posix.relative("/workspace", target);
    const hostTarget = path.join(this.workspaceDir, ...relFromWorkspace.split("/"));
    let existingBytes = 0;
    try {
      const st = lstatSync(hostTarget);
      if (st.isFile()) {
        existingBytes = st.size;
      }
    } catch {
      // File doesn't exist yet
    }

    const currentBytes = this.getWorkspaceUsageBytes();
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
