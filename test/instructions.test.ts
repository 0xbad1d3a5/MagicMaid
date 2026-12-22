import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startAcpDaemonServer } from "../dist/acp-daemon.js";
import type { AcpClientLike, AcpWorkerSpec } from "../dist/acp/acp-daemon-protocol.js";
import { buildCopilotAcpArgs } from "../dist/acp/copilot-acp.js";
import { InstructionStore, MAX_INSTRUCTIONS_BYTES } from "../dist/bridge/bridge-instructions.js";
import { CopilotBridge, type CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";

const BOT_ID = "999999999999999999";
const ADMIN = "111111111111111111";
const USER = "222222222222222222";
const GUILD_ID = "333333333333333333";
const CHANNEL_ID = "444444444444444444";
const USER_THREAD = "555555555555555555";
const NEW_THREAD = "555555555555555556";

async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Acts like Copilot: starts the worker's real MCP server and keeps the instructions it returns. */
class FakeCopilot implements AcpClientLike {
  connected = false;
  readonly pid = 1;
  currentSessionId: string | null = null;
  readonly currentConfigOptions = [];
  systemInstructions: string | undefined;
  tools: string[] = [];
  readonly events: string[] = [];
  release: (() => void) | null = null;

  readonly spec: AcpWorkerSpec;

  constructor(spec: AcpWorkerSpec) {
    this.spec = spec;
  }

  private async start(sessionId?: string | null): Promise<string> {
    const teto = this.spec.mcpServers?.find((s) => s.name === "teto");
    if (teto) {
      const client = new Client({ name: "fake-copilot", version: "1.0.0" });
      const env = Object.fromEntries(teto.env.map((e) => [e.name, e.value]));
      await client.connect(new StdioClientTransport({ command: teto.command, args: teto.args, env }));
      this.systemInstructions = client.getInstructions();
      this.tools = client.getServerCapabilities()?.tools ? (await client.listTools()).tools.map((t) => t.name) : [];
      await client.close();
    }
    this.connected = true;
    this.currentSessionId = sessionId ?? this.currentSessionId ?? "session-1";
    return this.currentSessionId;
  }

  getAvailableModels(): string[] {
    return [];
  }
  async ensureReady(sessionId?: string | null): Promise<string> {
    return this.connected ? this.currentSessionId! : this.start(sessionId);
  }
  async restart(sessionId?: string | null) {
    this.events.push(`restart:${sessionId}`);
    return { sessionId: await this.start(sessionId), availableModels: [] };
  }
  async prompt(text: string) {
    await this.ensureReady();
    const label = /TASK-\w+/.exec(text)?.[0] ?? "prompt";
    this.events.push(`start:${label}`);
    if (label === "TASK-HOLD") await new Promise<void>((resolve) => (this.release = resolve));
    this.events.push(`end:${label}`);
    return { text: `done ${label}`, stopReason: "end_turn", timedOut: false };
  }
  async applyModelSettings(): Promise<void> {}
  async resetSession(): Promise<string> {
    return this.start("session-2");
  }
  async switchSession(id: string): Promise<string> {
    return this.start(id);
  }
  stop(): void {
    this.connected = false;
  }
}

async function setup() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-instructions-"));
  // The sandbox folders live inside a repository, as they do in a real checkout.
  execFileSync("git", ["init", "-q", tmpDir]);
  const workers = new Map<string, FakeCopilot>();
  const daemon = await startAcpDaemonServer({
    host: "127.0.0.1",
    port: 0,
    onLog: () => {},
    workerClientFactory: (key, spec) => {
      const worker = new FakeCopilot(spec);
      workers.set(key, worker);
      return worker;
    },
  });
  const sent: Array<{ content: string; reply?: string; file?: string }> = [];
  const summary = (id: string, content: string) => ({
    id,
    channel_id: CHANNEL_ID,
    author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true },
    content,
    timestamp: "2026-01-01T00:00:00.000Z",
    edited_timestamp: null,
    reply_to_message_id: null,
    attachments: [],
    embed_count: 0,
    reactions: [],
  });
  const client: CopilotBridgeDiscordClient = {
    async sendMessage(_channelId, content, opts) {
      const file = opts?.files?.[0];
      sent.push({ content, reply: opts?.replyToMessageId, file: file && Buffer.from(file.data).toString("utf8") });
      return summary(`5000000000000${String(sent.length).padStart(5, "0")}`, content);
    },
    editMessage: async (_c, id, content) => summary(id, content ?? ""),
    deleteMessage: async (channelId, id) => ({ deleted: true, channel_id: channelId, message_id: id }),
    addReaction: async (channelId, id, emoji) => ({ added: true, channel_id: channelId, message_id: id, emoji }),
    triggerTyping: async () => {},
  };
  const files: Record<string, Uint8Array> = {};
  const instructionsDir = path.join(tmpDir, "instructions");
  const makeBridge = () => new CopilotBridge({
    client,
    baseEnv: { ...process.env, Copilot_Custom_Instructions_Dirs: "C:\\host-private" },
    fetchFn: async (input, init) => {
      const url = String(input);
      return url.startsWith("https://cdn.discordapp.com/") ? new Response(Buffer.from(files[url])) : fetch(input, init);
    },
    config: {
      enabled: true,
      mode: "acp",
      acpDaemonUrl: daemon.url,
      allowedUserIds: [ADMIN, USER],
      userRoles: { [ADMIN]: "admin", [USER]: "user" },
      channelIds: [CHANNEL_ID],
      mentionsOnly: true,
      sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
      settingsFilePath: path.join(tmpDir, "settings.json"),
      jobsEnabled: true,
      jobsFilePath: path.join(tmpDir, "jobs.json"),
      httpBaseUrl: "http://127.0.0.1:9",
      instructionsDir,
      adminInstructionsDir: "C:\\admin-only",
      cwd: tmpDir,
      allowAll: true,
      allowAllTools: true,
      timeoutMs: 0,
      progressIntervalMs: 0,
      maxQueueSize: 10,
    },
  });
  let bridge = makeBridge();
  bridge.handleThreadCreate({
    id: USER_THREAD,
    guildId: GUILD_ID,
    parentId: CHANNEL_ID,
    ownerId: USER,
    name: "thread",
    type: 11,
    archived: false,
    locked: false,
    autoArchiveDuration: 1440,
  });
  let seq = 0;
  const say = (userId: string, text: string, extra: Partial<DiscordEventRecord> = {}) => {
    const id = `6000000000000${String(++seq).padStart(5, "0")}`;
    bridge.handleEvent(
      {
        id,
        guild_id: GUILD_ID,
        channel_id: CHANNEL_ID,
        author: { id: userId, username: "tester", global_name: null, bot: false },
        content: `<@${BOT_ID}> ${text}`,
        timestamp: "2026-01-01T00:00:00.000Z",
        reply_to_message_id: null,
        mentions_bot: true,
        attachments: [],
        embed_count: 0,
        ...extra,
      },
      BOT_ID,
    );
    return id;
  };
  const answerTo = async (id: string) => {
    await waitFor(() => sent.some((m) => m.reply === id), `a reply to ${id}`);
    await bridge.waitForIdle();
    return sent.find((m) => m.reply === id)!;
  };
  const ask = (userId: string, text: string, extra?: Partial<DiscordEventRecord>) => answerTo(say(userId, text, extra));
  const cleanup = async () => {
    bridge.stop();
    await daemon.close();
    rmSync(tmpDir, { recursive: true, force: true });
  };
  /** http.js reload: the daemon and its workers stay up. */
  const reload = async () => {
    await bridge.gracefulStop();
    bridge = makeBridge();
    await bridge.reattachPendingTurns();
  };
  return { instructionsDir, workers, sent, files, get bridge() { return bridge; }, say, ask, answerTo, reload, cleanup };
}

const inThread = { channel_id: USER_THREAD };

describe("Instruction isolation", () => {
  it("gives the private instruction folder to admin workers only and fences sandbox folders off from the repo", async () => {
    const t = await setup();
    try {
      await t.bridge.warmUp();
      await t.ask(ADMIN, "hello");
      await t.ask(USER, "hello");
      await t.ask(USER, "hello", inThread);
      const dirs = (key: string) =>
        Object.entries(t.workers.get(key)!.spec.env)
          .filter(([name]) => name.toUpperCase() === "COPILOT_CUSTOM_INSTRUCTIONS_DIRS")
          .map(([, value]) => value);
      assert.deepEqual(dirs(`main:${ADMIN}`), ["C:\\admin-only"]);
      assert.deepEqual(dirs(`main:${USER}`), []);
      assert.deepEqual(dirs(`thread:${USER_THREAD}`), []);
      await waitFor(() => t.workers.has(`voice:${ADMIN}`), "the voice worker");
      assert.deepEqual(dirs(`voice:${ADMIN}`), []);

      const { cwd, ...spec } = t.workers.get(`main:${USER}`)!.spec;
      const root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
      assert.equal(realpathSync.native(root), realpathSync.native(cwd));

      const args = buildCopilotAcpArgs(spec);
      assert.ok(args.includes("--no-custom-instructions"));
      assert.ok(args.includes("--allow-all-mcp-server-instructions"));
    } finally {
      await t.cleanup();
    }
  });
});

describe("!instructions", () => {
  it("layers user and thread text, and restarts workers on the same session with the next message", async () => {
    const t = await setup();
    try {
      await t.ask(USER, "hello");
      await t.ask(USER, "hello", inThread);
      const main = t.workers.get(`main:${USER}`)!;
      const thread = t.workers.get(`thread:${USER_THREAD}`)!;
      assert.equal(main.systemInstructions, undefined);
      assert.ok(main.tools.includes("background_job_wait"));
      assert.equal(main.tools.includes("run_command"), false, "sandboxed users never get the host command tool");
      const session = thread.currentSessionId;

      await t.ask(USER, "!instructions set Answer in haiku. テト ✦");
      await t.ask(USER, "hello");
      await t.ask(USER, "hello", inThread);
      assert.match(main.systemInstructions!, /Answer in haiku\. テト ✦/);
      assert.match(thread.systemInstructions!, /Answer in haiku/, "main chat instructions reach the user's threads");

      await t.ask(USER, "!instructions set Answer in prose.", inThread);
      await t.ask(USER, "hello");
      await t.ask(USER, "hello", inThread);
      assert.doesNotMatch(main.systemInstructions!, /prose/);
      assert.match(thread.systemInstructions!, /haiku[\s\S]*## Thread preferences[\s\S]*prose/);
      assert.equal(thread.currentSessionId, session);

      const shown = await t.ask(USER, "!instructions", inThread);
      assert.match(shown.content, /haiku[\s\S]*prose/);

      await t.ask(USER, "!instructions clear");
      await t.ask(USER, "!instructions clear", inThread);
      await t.ask(USER, "hello");
      await t.ask(USER, "hello", inThread);
      assert.equal(main.systemInstructions, undefined);
      assert.equal(thread.systemInstructions, undefined);
    } finally {
      await t.cleanup();
    }
  });

  it("waits for the current turn and applies before queued messages, dropping nothing", async () => {
    const t = await setup();
    try {
      const held = t.say(USER, "TASK-HOLD");
      await waitFor(() => Boolean(t.workers.get(`main:${USER}`)?.release), "the turn to start");
      const queued = t.say(USER, "!queue TASK-NEXT");
      await waitFor(() => t.bridge.getStatus().queue_length === 1, "the message to queue");
      const set = t.say(USER, "!instructions set Be brief.");
      await waitFor(() => t.sent.some((m) => m.reply === set), "the confirmation");
      const worker = t.workers.get(`main:${USER}`)!;
      assert.deepEqual(worker.events, ["start:TASK-HOLD"]);
      worker.release!();
      assert.equal((await t.answerTo(held)).content, "done TASK-HOLD");
      assert.equal((await t.answerTo(queued)).content, "done TASK-NEXT");
      assert.deepEqual(worker.events, [
        "start:TASK-HOLD", "end:TASK-HOLD", "restart:session-1", "start:TASK-NEXT", "end:TASK-NEXT",
      ]);
      assert.match(worker.systemInstructions!, /Be brief\./);
    } finally {
      await t.cleanup();
    }
  });

  it("restarts only when needed, and still applies a change after an http.js reload", async () => {
    const t = await setup();
    try {
      await t.ask(USER, "!instructions set first");
      await t.ask(USER, "hello");
      const worker = t.workers.get(`main:${USER}`)!;
      const restarts = () => worker.events.filter((e) => e.startsWith("restart")).length;
      assert.match(worker.systemInstructions!, /first/);
      assert.equal(restarts(), 0, "a worker that started with the current text isn't restarted");

      await t.ask(USER, "!instructions set second");
      await t.reload();
      await t.ask(USER, "hello");
      await t.ask(USER, "hello");
      assert.match(worker.systemInstructions!, /second/);
      assert.equal(restarts(), 1);

      // !reset loads the newer text by itself; going back to the earlier text must still restart.
      await t.ask(USER, "!instructions set third");
      await t.ask(USER, "!reset");
      assert.match(worker.systemInstructions!, /third/);
      await t.ask(USER, "!instructions set second");
      await t.ask(USER, "hello");
      assert.match(worker.systemInstructions!, /second/);
      assert.equal(restarts(), 2);
    } finally {
      await t.cleanup();
    }
  });

  it("keeps users to their own chats while admins can manage anyone's", async () => {
    const t = await setup();
    try {
      await t.ask(ADMIN, "!instructions set admin text");
      for (const action of ["show", "set hijacked", "clear"]) {
        assert.match((await t.ask(USER, `!instructions user <@${ADMIN}> ${action}`)).content, /^⛔/);
      }
      assert.match((await t.ask(ADMIN, "!instructions")).content, /admin text/);

      await t.ask(ADMIN, `!instructions user <@${USER}> set for the user`);
      await t.ask(ADMIN, `!instructions thread <#${USER_THREAD}> set for the thread`);
      assert.match((await t.ask(USER, "!instructions", inThread)).content, /for the user[\s\S]*for the thread/);
      await t.ask(USER, "hello", inThread);
      assert.match(t.workers.get(`thread:${USER_THREAD}`)!.systemInstructions!, /for the user[\s\S]*for the thread/);
      assert.match((await t.ask(ADMIN, "!instructions user <@777777777777777777> set x")).content, /isn't set up/);
    } finally {
      await t.cleanup();
    }
  });

  it("accepts one UTF-8 text file and rejects oversized or invalid input without changing anything", async () => {
    const t = await setup();
    try {
      const attach = (filename: string, data: Uint8Array, url = `https://cdn.discordapp.com/${filename}`) => {
        t.files[url] = data;
        return { attachments: [{ id: "1", filename, url, content_type: null, size: data.byteLength }] };
      };
      const long = `- keep\n  - nested\n${"x".repeat(3_000)}`;
      await t.ask(USER, "!instructions set", attach("style.md", Buffer.from(long)));
      assert.ok((await t.ask(USER, "!instructions show")).file?.includes(long));

      const rejected: Array<[string, Partial<DiscordEventRecord>?]> = [
        ["!instructions set", attach("big.md", Buffer.alloc(MAX_INSTRUCTIONS_BYTES + 1, "a"))],
        ["!instructions set", attach("binary.txt", new Uint8Array([0xff, 0xfe, 0x00, 0x80]))],
        ["!instructions set", attach("image.png", Buffer.from("x"))],
        ["!instructions set", attach("evil.md", Buffer.from("x"), "https://example.com/evil.md")],
        ["!instructions set both", attach("style2.md", Buffer.from("x"))],
        [`!instructions set ${"é".repeat(MAX_INSTRUCTIONS_BYTES / 2 + 1)}`],
      ];
      for (const [text, extra] of rejected) assert.match((await t.ask(USER, text, extra)).content, /^❌/);
      assert.ok((await t.ask(USER, "!instructions show")).file?.includes(long));
    } finally {
      await t.cleanup();
    }
  });

  it("removes a deleted thread's text but carries it through !nuke in either event order", async () => {
    const t = await setup();
    try {
      await t.ask(USER, "!instructions set thread text", inThread);
      const file = path.join(t.instructionsDir, "threads", `${USER_THREAD}.md`);
      assert.ok(existsSync(file));
      t.bridge.handleThreadDelete({ id: USER_THREAD, guildId: GUILD_ID, parentId: CHANNEL_ID });
      assert.equal(existsSync(file), false);

      const store = new InstructionStore(t.instructionsDir);
      store.remapThread(USER_THREAD, NEW_THREAD);
      assert.equal(store.read({ kind: "thread", id: NEW_THREAD }), "thread text");
      store.remapThread(NEW_THREAD, USER_THREAD);
      store.removeThread(NEW_THREAD);
      assert.equal(store.read({ kind: "thread", id: USER_THREAD }), "thread text");
    } finally {
      await t.cleanup();
    }
  });
});
