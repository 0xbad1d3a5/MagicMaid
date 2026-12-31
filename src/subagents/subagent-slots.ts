import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Writing one takes milliseconds. After this long, an unreadable one was cut off by a crash or a full disk. */
const BROKEN_AFTER_MS = 60_000;

interface Slot {
  chat?: string;
  callId?: string;
}

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException).code ?? "";

/**
 * The subagents one person has running, as one file each. Copilot asks from a new process every time, so this can't be
 * kept in memory, and only one process can create a file that doesn't exist yet.
 */
export class SubagentSlots {
  constructor(private readonly folder: string) {}

  /** False if all of them are taken. */
  take(limit: number, chat: string, callId: string): boolean {
    mkdirSync(this.folder, { recursive: true });
    for (let i = 1; i <= limit; i++) {
      try {
        writeFileSync(path.join(this.folder, `${i}.json`), JSON.stringify({ chat, callId }), { flag: "wx" });
        return true;
      } catch (err) {
        // Windows says EPERM while a file is being deleted.
        if (!["EEXIST", "EPERM"].includes(errorCode(err))) throw err;
      }
    }
    return false;
  }

  /** Frees the one that this call took. Without a call, frees any one of the chat's. */
  release(chat: string, callId?: string): void {
    this.free((slot) => slot.chat === chat && (!callId || slot.callId === callId), 1);
  }

  releaseChat(chat: string): void {
    this.free((slot) => slot.chat === chat);
  }

  releaseExcept(chats: ReadonlySet<string>): void {
    this.free((slot) => !chats.has(slot.chat ?? ""));
  }

  private free(matches: (slot: Slot) => boolean, count = Infinity): void {
    for (const name of this.files()) {
      if (count <= 0) return;
      const file = path.join(this.folder, name);
      try {
        const slot = this.read(file);
        if (!slot && Date.now() - statSync(file).mtimeMs < BROKEN_AFTER_MS) continue;
        if (slot && !matches(slot)) continue;
        rmSync(file);
        if (slot) count--;
      } catch (err) {
        // Someone else freed it first.
        if (!["ENOENT", "EPERM", "EBUSY"].includes(errorCode(err))) throw err;
      }
    }
  }

  /** Null if it isn't complete. */
  private read(file: string): Slot | null {
    const content = readFileSync(file, "utf8");
    try {
      return JSON.parse(content) as Slot;
    } catch {
      return null;
    }
  }

  private files(): string[] {
    try {
      return readdirSync(this.folder);
    } catch (err) {
      if (errorCode(err) === "ENOENT") return [];
      throw err;
    }
  }
}

/** After a crash, frees what belongs to chats that aren't answering anything anymore. */
export function releaseStaleSubagents(root: string, runningChats: ReadonlySet<string>): void {
  let people: string[] = [];
  try {
    people = readdirSync(root);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  for (const userId of people) new SubagentSlots(path.join(root, userId)).releaseExcept(runningChats);
}
