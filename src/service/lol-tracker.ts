import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { sameSecret, type ChatTokens } from "../access/chat-tokens.js";
import { getProjectRoot } from "../core/paths.js";

const TASK_NAME = "MagicMaid-LoL-Tracker";
const CLAIM_WINDOW_MS = 30_000;

/** Runs the tracker's Windows task, whose arguments end in `--claim-code $(Arg0)`, on the signed-in desktop. */
async function runTrackerTask(code: string): Promise<void> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$s = New-Object -ComObject Schedule.Service",
    "$s.Connect()",
    `$found = Get-ScheduledTask -TaskName '${TASK_NAME}'`,
    "$t = $s.GetFolder('\\').GetTask($found.TaskPath + $found.TaskName)",
    "if ($t.State -eq 4) { throw 'The tracker is already running.' }",
    `[void]$t.Run('${code}')`,
  ].join("; ");
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: 20_000,
  }).catch((err: { stderr?: string; message: string }) => {
    throw new Error((err.stderr || err.message).trim().split(/\r?\n/)[0]);
  });
}

/**
 * The tracker needs the game window, so it can't be a child of Teto, which runs in the background.
 * Teto starts it with a code that works once and expires quickly, and the tracker swaps it for a token.
 */
export class LolTracker {
  private pending: { code: string; channelId: string | null; expiresAt: number; claimed: () => void } | null = null;

  constructor(
    private readonly tokens: ChatTokens,
    private readonly run: (code: string) => Promise<void> = runTrackerTask,
    private readonly claimWindowMs = CLAIM_WINDOW_MS,
  ) {}

  /** `channelId` is where the tracker posts its callouts. */
  async start(channelId: string | null): Promise<{ started: true; channel_id: string | null }> {
    if (this.pending) throw new Error("The tracker is already starting.");
    const code = randomBytes(24).toString("hex");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const claimed = new Promise<void>((resolve, reject) => {
        this.pending = { code, channelId, expiresAt: Date.now() + this.claimWindowMs, claimed: resolve };
        timer = setTimeout(() => reject(new Error("The tracker didn't start. Is someone signed in to Windows? Check tracker.log.")), this.claimWindowMs);
      });
      await Promise.all([claimed, this.run(code)]);
      return { started: true, channel_id: channelId };
    } finally {
      clearTimeout(timer);
      this.pending = null;
    }
  }

  claim(code: unknown): { token: string; channel_id: string | null } | null {
    const pending = this.pending;
    if (!pending || typeof code !== "string" || Date.now() > pending.expiresAt || !sameSecret(code, pending.code)) return null;
    pending.code = randomBytes(24).toString("hex");
    pending.claimed();
    return { token: this.tokens.issueService("lol-tracker"), channel_id: pending.channelId };
  }

  stop(): { stopping: true } {
    const dir = path.join(getProjectRoot(), "plugins", "lol-tracker", ".data", "lol-tracker");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "STOP"), "");
    return { stopping: true };
  }
}
