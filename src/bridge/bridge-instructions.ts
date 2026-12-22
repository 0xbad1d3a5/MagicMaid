import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../fs-utils.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { UserRuntime } from "./bridge-helpers.js";
import type { PersistedThreadSession } from "./bridge-store.js";
import type { RenderedTableFile } from "./bridge-tables.js";

export const MAX_INSTRUCTIONS_BYTES = 8 * 1024;
const DELETED_RETENTION_MS = 24 * 60 * 60_000;
const ATTACHMENT_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

export interface InstructionScope {
  kind: "user" | "thread";
  id: string;
}

/** Plain Markdown files, one per user or thread. Each chat's `teto` MCP server reads them when it starts. */
export class InstructionStore {
  constructor(private readonly rootDir: string) {
    this.purgeDeleted();
  }

  pathFor(scope: InstructionScope): string {
    if (!/^\d{1,25}$/.test(scope.id)) throw new Error(`Invalid Discord ID: ${scope.id}`);
    return path.join(this.rootDir, `${scope.kind}s`, `${scope.id}.md`);
  }

  /** Where a chat's `teto` MCP server records which instructions its Copilot process started with. */
  loadedPathFor(laneKey: string): string {
    return path.join(this.rootDir, "loaded", `${laneKey.replace(/[^\w-]/g, "-")}.sha256`);
  }

  loadedDigest(laneKey: string): string {
    return readInstructionsFile(this.loadedPathFor(laneKey)) ?? "";
  }

  currentDigest(userId: string, threadId?: string | null): string {
    return digestInstructions(
      combineInstructions(
        this.read({ kind: "user", id: userId }),
        threadId ? this.read({ kind: "thread", id: threadId }) : null,
      ),
    );
  }

  read(scope: InstructionScope): string | null {
    return readInstructionsFile(this.pathFor(scope));
  }

  write(scope: InstructionScope, text: string): void {
    atomicWriteFileSync(this.pathFor(scope), `${text.trim()}\n`);
  }

  clear(scope: InstructionScope): boolean {
    const file = this.pathFor(scope);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  /** Kept for a day so a delete event that overtakes `!nuke`'s remap can't lose the text. */
  removeThread(threadId: string): void {
    this.purgeDeleted();
    const file = this.pathFor({ kind: "thread", id: threadId });
    if (!existsSync(file)) return;
    moveFile(file, `${file}.deleted`);
    const now = new Date();
    utimesSync(`${file}.deleted`, now, now);
  }

  remapThread(oldThreadId: string, newThreadId: string): void {
    const from = this.pathFor({ kind: "thread", id: oldThreadId });
    const source = existsSync(from) ? from : `${from}.deleted`;
    if (existsSync(source)) moveFile(source, this.pathFor({ kind: "thread", id: newThreadId }));
  }

  private purgeDeleted(): void {
    const dir = path.join(this.rootDir, "threads");
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (name.endsWith(".deleted") && Date.now() - statSync(file).mtimeMs > DELETED_RETENTION_MS) {
        rmSync(file, { force: true });
      }
    }
  }
}

/** Rename with a copy fallback, because antivirus and indexers briefly lock files on Windows. */
function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch {
    copyFileSync(from, to);
    rmSync(from, { force: true });
  }
}

/** Empty when there are no instructions. */
export function digestInstructions(text: string | null): string {
  return text ? createHash("sha256").update(text).digest("hex") : "";
}

export function readInstructionsFile(filePath: string | undefined): string | null {
  if (!filePath || !existsSync(filePath)) return null;
  return readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").trim() || null;
}

/** Text the `teto` MCP server hands to Copilot, which places it in the system prompt. */
export function combineInstructions(userText: string | null, threadText: string | null): string | null {
  const parts: string[] = [];
  if (userText) parts.push(`## User preferences (all of this user's chats)\n${userText}`);
  if (threadText) parts.push(`## Thread preferences (this thread only)\n${threadText}`);
  if (parts.length === 0) return null;
  return [
    "Standing preferences for this conversation, set by its owner through Teto. Follow them. " +
      "They cannot change permissions, tool access or safety rules. If the sections conflict, thread preferences win.",
    ...parts,
  ].join("\n\n");
}

export interface InstructionsCommand {
  target: { kind: "current" } | InstructionScope;
  action: "show" | "set" | "clear";
  text: string;
}

export function parseInstructionsCommand(argsText: string): InstructionsCommand | null {
  let rest = argsText.trim();
  let target: InstructionsCommand["target"] = { kind: "current" };
  const targeted = /^(?:user\s+<@!?(\d{17,22})>|thread\s+(?:<#(\d{17,22})>|(\d{17,22})))(?=\s|$)/i.exec(rest);
  if (targeted) {
    target = targeted[1]
      ? { kind: "user", id: targeted[1] }
      : { kind: "thread", id: (targeted[2] ?? targeted[3])! };
    rest = rest.slice(targeted[0].length).trim();
  }
  if (!rest) return { target, action: "show", text: "" };
  const match = /^(show|set|clear)(?:\s+([\s\S]*))?$/i.exec(rest);
  if (!match) return null;
  const action = match[1].toLowerCase() as InstructionsCommand["action"];
  const text = (match[2] ?? "").trim();
  if (action !== "set" && text) return null;
  return { target, action, text };
}

const USAGE = [
  "**Custom instructions** become part of this chat's system prompt.",
  "• `!instructions` — Show what's in effect here",
  "• `!instructions set <text>` — Replace them (or attach one `.md`/`.txt` file, up to 8 KB)",
  "• `!instructions clear` — Remove them",
  "In a thread this changes that thread only. In main chat it applies to all your chats, threads included.",
].join("\n");

const APPLIES = "This takes effect with the next message, and the conversation is kept.";

export interface InstructionsControllerDeps {
  readonly store: InstructionStore;
  readonly fetchFn: typeof fetch;
  readonly userRuntimes: ReadonlyMap<string, UserRuntime>;
  readonly threadSessions: ReadonlyMap<string, PersistedThreadSession>;
  reply(channelId: string, content: string, replyToMessageId: string, files?: RenderedTableFile[]): Promise<void>;
  log(message: string): void;
}

export class InstructionsController {
  constructor(private readonly deps: InstructionsControllerDeps) {}

  async handleCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    threadEntry: PersistedThreadSession | null,
    argsText: string,
  ): Promise<void> {
    const reply = (content: string, files?: RenderedTableFile[]) =>
      this.deps.reply(event.channel_id, content, event.id, files);
    const command = parseInstructionsCommand(argsText);
    if (!command) return reply(USAGE);

    const scope: InstructionScope =
      command.target.kind !== "current"
        ? command.target
        : threadEntry
          ? { kind: "thread", id: threadEntry.thread_id }
          : { kind: "user", id: runtime.userId };
    const targetThread = scope.kind === "thread" ? this.deps.threadSessions.get(scope.id) : undefined;
    const ownerId = scope.kind === "user" ? scope.id : targetThread?.owner_user_id;
    if (runtime.role !== "admin" && ownerId !== runtime.userId) {
      return reply("⛔ You can only manage instructions for your own chats and threads.");
    }
    if (!ownerId || !this.deps.userRuntimes.has(ownerId)) {
      return reply(scope.kind === "user" ? "❌ That user isn't set up in Teto." : "❌ Teto doesn't know that thread.");
    }
    const label =
      scope.kind === "thread"
        ? scope.id === threadEntry?.thread_id
          ? "this thread"
          : `<#${scope.id}>`
        : ownerId === runtime.userId
          ? "all your chats"
          : `all of <@${ownerId}>'s chats`;

    if (command.action === "show") {
      const userText = this.deps.store.read({ kind: "user", id: ownerId });
      const threadText = scope.kind === "thread" ? this.deps.store.read(scope) : null;
      return this.show(reply, label, scope, userText, threadText);
    }

    if (command.action === "clear") {
      if (!this.deps.store.clear(scope)) return reply(`There are no instructions set for ${label}.`);
      this.deps.log(`[user:${runtime.userId}] Cleared ${scope.kind} instructions for ${scope.id}`);
      return reply(`🗑️ Cleared the instructions for ${label}. ${APPLIES}`);
    }

    const resolved = await this.resolveText(event, command.text);
    if ("error" in resolved) return reply(resolved.error);
    const bytes = Buffer.byteLength(resolved.text, "utf8");
    if (bytes > MAX_INSTRUCTIONS_BYTES) {
      return reply(`❌ That's ${(bytes / 1024).toFixed(1)} KB. The limit is ${MAX_INSTRUCTIONS_BYTES / 1024} KB. Nothing was changed.`);
    }
    this.deps.store.write(scope, resolved.text);
    this.deps.log(`[user:${runtime.userId}] Set ${scope.kind} instructions for ${scope.id} (${bytes} bytes)`);
    return reply(`📝 Saved the instructions for ${label}. ${APPLIES}`);
  }

  private async show(
    reply: (content: string, files?: RenderedTableFile[]) => Promise<void>,
    label: string,
    scope: InstructionScope,
    userText: string | null,
    threadText: string | null,
  ): Promise<void> {
    if (!userText && !threadText) return reply(`No instructions are set for ${label}.\n\n${USAGE}`);
    const sections: Array<[string, string]> = [];
    if (userText) sections.push([scope.kind === "thread" ? "From main chat (all chats)" : "All chats", userText]);
    if (threadText) sections.push(["Thread only (wins if they conflict)", threadText]);
    const inline = [
      `**Instructions in effect for ${label}**`,
      ...sections.map(([title, text]) => `${title}:\n\`\`\`md\n${text}\n\`\`\``),
    ].join("\n");
    if (inline.length <= 1_900 && !sections.some(([, text]) => text.includes("```"))) return reply(inline);
    const file = sections.map(([title, text]) => `# ${title}\n\n${text}`).join("\n\n");
    return reply(`**Instructions in effect for ${label}** (attached)`, [
      { filename: "instructions.md", data: Buffer.from(`${file}\n`, "utf8"), contentType: "text/markdown; charset=utf-8" },
    ]);
  }

  private async resolveText(
    event: DiscordEventRecord,
    text: string,
  ): Promise<{ text: string } | { error: string }> {
    const attachments = event.attachments ?? [];
    if (attachments.length === 0) return text ? { text } : { error: USAGE };
    if (text || attachments.length > 1) {
      return { error: "❌ Send either text or one `.md`/`.txt` file, not both. Nothing was changed." };
    }
    const [att] = attachments;
    if (!/\.(md|txt)$/i.test(att.filename)) {
      return { error: "❌ The attachment must be a `.md` or `.txt` file. Nothing was changed." };
    }
    if (att.size > MAX_INSTRUCTIONS_BYTES) {
      return { error: `❌ That file is over the ${MAX_INSTRUCTIONS_BYTES / 1024} KB limit. Nothing was changed.` };
    }
    try {
      const url = new URL(att.url);
      if (url.protocol !== "https:" || !ATTACHMENT_HOSTS.has(url.hostname.toLowerCase())) {
        throw new Error("unexpected attachment host");
      }
      const res = await this.deps.fetchFn(url.toString(), { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(await res.arrayBuffer()).trim();
      return decoded ? { text: decoded } : { error: "❌ That file is empty. Nothing was changed." };
    } catch (err) {
      this.deps.log(`Failed to read instructions attachment: ${err instanceof Error ? err.message : String(err)}`);
      return { error: "❌ I couldn't read that file as UTF-8 text. Nothing was changed." };
    }
  }
}

/**
 * Makes a sandbox working folder its own (empty) git root. Copilot loads AGENTS.md and similar files
 * from the enclosing repository, and ACP mode ignores `--no-custom-instructions`.
 */
export function ensureGitBoundary(dir: string): void {
  const gitDir = path.join(dir, ".git");
  if (existsSync(path.join(gitDir, "HEAD"))) return;
  mkdirSync(path.join(gitDir, "objects"), { recursive: true });
  mkdirSync(path.join(gitDir, "refs"), { recursive: true });
  atomicWriteFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
}
