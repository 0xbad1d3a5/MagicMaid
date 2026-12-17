import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";

export const DEFAULT_VISION_TUNNEL_TARGET = "user@192.0.2.10";
export const DEFAULT_VISION_TUNNEL_KEY = "C:\\keys\\web_ed25519";
export const DEFAULT_VISION_TUNNEL_KNOWN_HOSTS = "C:\\keys\\known_hosts";

export interface VisionSshTunnelOptions {
  target: string;
  keyPath: string;
  knownHostsPath: string;
  localPort: number;
  remotePort?: number;
  sshBinary?: string;
  onLog?: (message: string) => void;
}

/**
 * Maintains a host-initiated reverse SSH tunnel (`-R 127.0.0.1:<remote>:127.0.0.1:<local>`)
 * into the isolated web VM so VM nginx can proxy https://teto.example.com to MagicMaid's
 * loopback vision relay without opening any VM->host ACL or Windows Firewall ports.
 */
export class VisionSshTunnel {
  private readonly target: string;
  private readonly keyPath: string;
  private readonly knownHostsPath: string;
  private readonly localPort: number;
  private readonly remotePort: number;
  private readonly sshBinary: string;
  private readonly onLog?: (message: string) => void;

  private proc: ChildProcess | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private startedAtMs = 0;
  private backoffMs = 2_000;
  private running = false;
  private connected = false;

  constructor(options: VisionSshTunnelOptions) {
    this.target = options.target.trim();
    this.keyPath = options.keyPath.trim();
    this.knownHostsPath = options.knownHostsPath.trim();
    this.localPort = options.localPort;
    this.remotePort = options.remotePort ?? options.localPort;
    this.sshBinary = options.sshBinary?.trim() || (process.platform === "win32" ? "ssh.exe" : "ssh");
    this.onLog = options.onLog;
  }

  private log(msg: string): void {
    this.onLog?.(`[vision-tunnel] ${msg}`);
  }

  isConnected(): boolean {
    return this.running && this.connected && Boolean(this.proc && !this.proc.killed);
  }

  start(): boolean {
    if (this.running) return true;
    if (!this.target || !this.keyPath) {
      this.log("Skipped reverse SSH tunnel: target or keyPath not configured.");
      return false;
    }
    if (!existsSync(this.keyPath)) {
      this.log(`Skipped reverse SSH tunnel: key not found at ${this.keyPath}`);
      return false;
    }
    this.running = true;
    this.spawnOnce();
    return true;
  }

  stop(): void {
    this.running = false;
    this.connected = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const p = this.proc;
    this.proc = null;
    if (p && !p.killed) {
      try {
        p.kill();
      } catch {
        // Ignore kill errors
      }
    }
  }

  private spawnOnce(): void {
    if (!this.running) return;
    const args = [
      "-N",
      "-T",
      "-i",
      this.keyPath,
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `UserKnownHostsFile=${this.knownHostsPath}`,
      "-R",
      `127.0.0.1:${this.remotePort}:127.0.0.1:${this.localPort}`,
      this.target,
    ];

    this.startedAtMs = Date.now();
    const child = spawn(this.sshBinary, args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    this.proc = child;
    this.connected = true;
    this.log(
      `Started reverse SSH tunnel ${this.target} (VM 127.0.0.1:${this.remotePort} -> host 127.0.0.1:${this.localPort}, pid=${child.pid ?? "?"})`,
    );

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-400);
    });

    child.once("error", (err) => {
      this.connected = false;
      this.log(`SSH tunnel spawn error: ${err.message}`);
    });

    child.once("exit", (code, signal) => {
      if (this.proc === child) {
        this.proc = null;
      }
      this.connected = false;
      if (!this.running) return;

      const livedMs = Date.now() - this.startedAtMs;
      if (livedMs > 15_000) {
        this.backoffMs = 2_000;
      }
      const detail = stderrTail.trim().replace(/\s+/g, " ");
      this.log(
        `Reverse SSH tunnel exited (code=${code ?? "null"}, signal=${signal ?? "null"}${
          detail ? `, stderr="${detail}"` : ""
        }); reconnecting in ${Math.round(this.backoffMs / 1000)}s`,
      );
      const delay = this.backoffMs;
      this.backoffMs = Math.min(30_000, this.backoffMs * 2);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.spawnOnce();
      }, delay);
      this.restartTimer.unref();
    });
  }
}
