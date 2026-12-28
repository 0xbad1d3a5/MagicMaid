import { createHmac } from "node:crypto";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";

/** A program the desktop helper started. */
export interface DesktopProgram {
  id: string;
  name: string;
  program: string;
  args: string[];
  pid: number;
  started_at: string;
  running: boolean;
  /** Teto asked it to end. */
  stop_requested: boolean;
  /** Null while it runs, and when Windows gave none. */
  exit_code: number | null;
  ended_at: string | null;
}

export interface StartProgram {
  name?: string;
  program: string;
  args?: string[];
  cwd?: string;
  /** For console programs that shouldn't open a window. They end together with the helper. */
  hidden?: boolean;
  /** Written to the program's standard input, for secrets that don't belong in arguments. */
  input?: string;
}

export type HelperRequest =
  | ({ op: "start" } & StartProgram)
  | { op: "list" }
  | { op: "stop"; id: string; force?: boolean }
  /** Answered once the program has ended. */
  | { op: "watch"; id: string }
  /** Replaces the helper with the current build. */
  | { op: "reload" };

/** How to reach the running helper. The name and key are new every time it starts. */
export interface HelperAddress {
  pipe: string;
  key: string;
}

/** Only this Windows user, administrators and the system can read files in this folder. */
export function helperFolder(): string {
  return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "Teto");
}

export const helperAddressFile = () => path.join(helperFolder(), "desktop-helper.json");

/** Shows that `who` knows the key. The nonce comes from the other side, so an old answer can't be used again. */
export function proofOf(who: "helper" | "teto", { key }: HelperAddress, nonce: string): string {
  return createHmac("sha256", key).update(`${who}|${nonce}`).digest("base64url");
}

/** A socket that carries one JSON message per line. */
export class JsonConnection {
  private partial = "";
  private readonly received: string[] = [];
  private wake: () => void = () => {};
  private closed = false;

  constructor(readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      const lines = (this.partial + chunk).split("\n");
      this.partial = lines.pop()!;
      this.received.push(...lines);
      this.wake();
    });
    // "close" always follows.
    socket.on("error", () => {});
    socket.on("close", () => {
      this.closed = true;
      this.wake();
    });
  }

  send(message: object): void {
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  /** Null once the other side is gone. */
  async next(): Promise<Record<string, unknown> | null> {
    while (this.received.length === 0) {
      if (this.closed) return null;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
    return JSON.parse(this.received.shift()!) as Record<string, unknown>;
  }
}
