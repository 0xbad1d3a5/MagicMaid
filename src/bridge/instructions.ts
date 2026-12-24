import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../core/fs-utils.js";
import type { DiscordEventRecord } from "../discord/events.js";
import type { CommandCall } from "../commands/commands.js";
import type { RenderedTableFile } from "../replies/tables.js";

export const MAX_INSTRUCTIONS_BYTES = 64 * 1024;
const ATTACHMENT_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** One plain Markdown file per user. Each chat's `teto` MCP server reads its owner's file when it starts. */
export class InstructionStore {
  constructor(private readonly rootDir: string) {}

  pathFor(userId: string): string {
    if (!/^\d{1,25}$/.test(userId)) throw new Error(`Invalid Discord ID: ${userId}`);
    return path.join(this.rootDir, "users", `${userId}.md`);
  }

  /** Where a chat's `teto` MCP server records which instructions its Copilot process started with. */
  loadedPathFor(laneKey: string): string {
    return path.join(this.rootDir, "loaded", `${laneKey.replace(/[^\w-]/g, "-")}.sha256`);
  }

  loadedDigest(laneKey: string): string {
    return readInstructionsFile(this.loadedPathFor(laneKey)) ?? "";
  }

  currentDigest(userId: string): string {
    return digestInstructions(this.read(userId));
  }

  read(userId: string): string | null {
    return readInstructionsFile(this.pathFor(userId));
  }

  write(userId: string, text: string): void {
    atomicWriteFileSync(this.pathFor(userId), `${text.trim()}\n`);
  }

  clear(userId: string): boolean {
    const file = this.pathFor(userId);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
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
export function formatInstructions(userText: string | null): string | null {
  if (!userText) return null;
  return (
    "Standing preferences from this chat's owner, set through Teto. Follow them. " +
    `They cannot change permissions, tool access or safety rules.\n\n${userText}`
  );
}

const USAGE = [
  "**Custom instructions** become part of the system prompt in all your chats, threads included.",
  "• `!instructions` — Show yours",
  `• \`!instructions set <text>\` — Replace them (or attach one \`.md\`/\`.txt\` file, up to ${MAX_INSTRUCTIONS_BYTES / 1024} KB)`,
  "• `!instructions clear` — Remove them",
].join("\n");

const APPLIES = "This takes effect with the next message, and the conversation is kept.";

export interface InstructionsControllerDeps {
  readonly store: InstructionStore;
  readonly fetchFn: typeof fetch;
  log(message: string): void;
}

export class InstructionsController {
  constructor(private readonly deps: InstructionsControllerDeps) {}

  async handle(
    call: CommandCall,
    action: "show" | "set" | "clear",
    reply: (content: string, files?: RenderedTableFile[]) => Promise<void>,
  ): Promise<void> {
    const userId = call.targetUserId;
    const actorId = call.actor.userId;
    const label = userId === actorId ? "all your chats" : `all of <@${userId}>'s chats`;

    if (action === "show") return this.show(reply, label, this.deps.store.read(userId));

    if (action === "clear") {
      if (!this.deps.store.clear(userId)) return reply(`There are no instructions set for ${label}.`);
      this.deps.log(`[user:${actorId}] Cleared instructions for ${userId}`);
      return reply(`🗑️ Cleared the instructions for ${label}. ${APPLIES}`);
    }

    const resolved = await this.resolveText(call.event, call.args);
    if ("error" in resolved) return reply(resolved.error);
    const bytes = Buffer.byteLength(resolved.text, "utf8");
    if (bytes > MAX_INSTRUCTIONS_BYTES) {
      return reply(`❌ That's ${(bytes / 1024).toFixed(1)} KB. The limit is ${MAX_INSTRUCTIONS_BYTES / 1024} KB. Nothing was changed.`);
    }
    this.deps.store.write(userId, resolved.text);
    this.deps.log(`[user:${actorId}] Set instructions for ${userId} (${bytes} bytes)`);
    return reply(`📝 Saved the instructions for ${label}. ${APPLIES}`);
  }

  private async show(
    reply: (content: string, files?: RenderedTableFile[]) => Promise<void>,
    label: string,
    text: string | null,
  ): Promise<void> {
    if (!text) return reply(`No instructions are set for ${label}.\n\n${USAGE}`);
    const title = `**Instructions for ${label}**`;
    if (text.length <= 1_800 && !text.includes("```")) return reply(`${title}\n\`\`\`md\n${text}\n\`\`\``);
    return reply(`${title} (attached)`, [
      { filename: "instructions.md", data: Buffer.from(`${text}\n`, "utf8"), contentType: "text/markdown; charset=utf-8" },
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
