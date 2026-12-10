import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";

export const DEFAULT_SANDBOX_IMAGE = "discord-mcp-sandbox:latest";
export const DEFAULT_SANDBOX_NETWORK = "none";
export const DEFAULT_SANDBOX_MEMORY = "2g";
export const DEFAULT_SANDBOX_CPUS = "2";
export const DEFAULT_SANDBOX_PIDS_LIMIT = 256;
export const DEFAULT_SANDBOX_EXEC_TIMEOUT_MS = 30_000;
export const MAX_SANDBOX_EXEC_TIMEOUT_MS = 120_000;
export const MAX_SANDBOX_OUTPUT_BYTES = 64 * 1024;
export const MAX_SANDBOX_WRITE_BYTES = 512 * 1024;

export interface DockerRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export type DockerCommandRunner = (
  args: string[],
  options?: { input?: string; timeoutMs?: number },
) => Promise<DockerRunResult>;

export interface DockerSandboxOptions {
  userId: string;
  workspaceDir: string;
  image?: string;
  network?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  dockerRunner?: DockerCommandRunner;
}

export interface SandboxExecResult {
  exit_code: number | null;
  timed_out: boolean;
  workdir: string;
  stdout: string;
  stderr: string;
}

export interface SandboxInfo {
  container_name: string;
  running: boolean;
  image: string;
  network: string;
  memory: string;
  cpus: string;
  pids_limit: number;
  workspace: string;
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
}): string[] {
  return [
    "run",
    "-d",
    "--name",
    options.containerName,
    "--hostname",
    "sandbox",
    "--user",
    "1000:1000",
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
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=512m",
    "-v",
    `${options.workspaceDir}:/workspace:rw`,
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
  options: { input?: string; timeoutMs?: number } = {},
): Promise<DockerRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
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

    const timeoutMs = options.timeoutMs ?? DEFAULT_SANDBOX_EXEC_TIMEOUT_MS;
    const timeoutTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGTERM");
            } catch {
              // Ignore
            }
            killTimer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // Ignore
              }
            }, 2_000);
          }, timeoutMs)
        : null;

    const cleanup = () => {
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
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
  "real = os.path.realpath(os.path.dirname(p))",
  "ws = os.path.realpath('/workspace')",
  "if real != ws and not real.startswith(ws + '/'): sys.stderr.write('Path escapes /workspace\\n'); sys.exit(4)",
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
    this.dockerRunner = options.dockerRunner ?? spawnDockerCommand;
  }

  async ensureRunning(): Promise<void> {
    mkdirSync(this.workspaceDir, { recursive: true });

    const inspect = await this.dockerRunner(
      ["inspect", "--format", "{{.State.Running}}", this.containerName],
      { timeoutMs: 10_000 },
    );

    if (inspect.exitCode === 0) {
      if (inspect.stdout.trim().toLowerCase() === "true") {
        return;
      }
      const started = await this.dockerRunner(["start", this.containerName], { timeoutMs: 15_000 });
      if (started.exitCode === 0) {
        return;
      }
      // Broken stopped container — remove and recreate cleanly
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
      ["inspect", "--format", "{{.State.Running}}", this.containerName],
      { timeoutMs: 10_000 },
    );
    const running = inspect.exitCode === 0 && inspect.stdout.trim().toLowerCase() === "true";
    return {
      container_name: this.containerName,
      running,
      image: this.image,
      network: this.network,
      memory: this.memory,
      cpus: this.cpus,
      pids_limit: this.pidsLimit,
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

    const res = await this.dockerRunner(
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

    return {
      exit_code: res.exitCode,
      timed_out: res.timedOut,
      workdir,
      stdout: res.stdout,
      stderr: res.stderr,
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
    if (Buffer.byteLength(content, "utf8") > MAX_SANDBOX_WRITE_BYTES) {
      throw new Error(`File content exceeds ${MAX_SANDBOX_WRITE_BYTES} byte limit.`);
    }
    await this.ensureRunning();
    const target = assertInsideWorkspace(normalizeSandboxPath(filePath, "/workspace"));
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
    return { path: target, bytes: Number.isFinite(bytes) ? bytes : Buffer.byteLength(content, "utf8") };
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
