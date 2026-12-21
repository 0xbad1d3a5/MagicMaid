/**
 * Detached supervisor for one admin background job. Survives http.js restarts, captures the
 * command's real exit code into `exit.json`, and rotates logs so they stay bounded.
 *
 * Usage: node dist/jobs/job-runner.js <runDir>
 */
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";

const MAX_LOG_BYTES = 8 * 1024 * 1024;

interface RunnerSpec {
  exe: string;
  args: string[];
  cwd: string;
}

class RotatingLog {
  private fd: number;
  private bytes = 0;
  constructor(private readonly filePath: string) {
    this.fd = openSync(filePath, "a");
  }
  write(chunk: Buffer): void {
    if (this.bytes + chunk.length > MAX_LOG_BYTES) {
      closeSync(this.fd);
      try {
        renameSync(this.filePath, `${this.filePath}.1`);
      } catch {
        // Keep writing to the current file if rotation fails
      }
      this.fd = openSync(this.filePath, "a");
      this.bytes = 0;
    }
    writeSync(this.fd, chunk);
    this.bytes += chunk.length;
  }
  close(): void {
    try {
      closeSync(this.fd);
    } catch {
      // Ignore
    }
  }
}

function writeAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

function main(): void {
  const runDir = process.argv[2];
  if (!runDir) {
    process.exit(2);
  }
  const spec = JSON.parse(readFileSync(path.join(runDir, "spec.json"), "utf8")) as RunnerSpec;
  const stdoutLog = new RotatingLog(path.join(runDir, "stdout.log"));
  const stderrLog = new RotatingLog(path.join(runDir, "stderr.log"));

  const child = spawn(spec.exe, spec.args, {
    cwd: spec.cwd,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  writeAtomic(
    path.join(runDir, "pid.json"),
    JSON.stringify({ runnerPid: process.pid, childPid: child.pid ?? null, startedAt: new Date().toISOString() }),
  );
  child.stdout?.on("data", (chunk: Buffer) => stdoutLog.write(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderrLog.write(chunk));

  let finished = false;
  const finish = (code: number | null, signal: string | null, error?: string) => {
    if (finished) return;
    finished = true;
    stdoutLog.close();
    stderrLog.close();
    writeAtomic(
      path.join(runDir, "exit.json"),
      JSON.stringify({ code: code ?? (error ? 127 : 1), signal, error: error ?? null, finishedAt: new Date().toISOString() }),
    );
    process.exit(0);
  };
  child.once("error", (err) => finish(null, null, err.message));
  // Exit status comes from process exit, not pipe closure: detached grandchildren may keep pipes open.
  child.once("exit", (code, signal) => {
    const timer = setTimeout(() => finish(code, signal), 2_000);
    child.once("close", () => {
      clearTimeout(timer);
      finish(code, signal);
    });
  });
}

main();
