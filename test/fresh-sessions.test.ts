import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import { FreshSessions } from "../dist/bridge/fresh-sessions.js";
import { BridgeStore } from "../dist/bridge/store.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { DiscordTextMarker } from "../dist/replies/discord-text.js";
import { formatBridgePrompt } from "../dist/replies/format.js";
import { createTestBridge, type FakePrompt, offering, removeTestDir } from "./support/fake-copilot.ts";
import { until } from "./support/timing.ts";

const BOT_ID = "999999999999999999";
const ADMIN = "111111111111111111";
const USER = "222222222222222222";
const GUILD_ID = "333333333333333333";
const CHANNEL_ID = "444444444444444444";
const ADMIN_CHANNEL = "444444444444444445";
const THREAD_ID = "555555555555555555";

const makeEvent = (id: string, userId: string, content: string, extra: Partial<DiscordEventRecord> = {}): DiscordEventRecord => ({
  id, guild_id: GUILD_ID, channel_id: CHANNEL_ID,
  author: { id: userId, username: "tester", global_name: null, bot: false },
  content, timestamp: "2026-01-01T00:00:00.000Z", reply_to_message_id: null,
  mentions_bot: true, attachments: [], embed_count: 0, ...extra,
});

/** Copilot's records, with just the parts that are read. */
function createRecords(dir: string) {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const dbPath = path.join(dir, "session-store.db");
  const open = <T>(use: (db: InstanceType<typeof sqlite.DatabaseSync>) => T): T => {
    const db = new sqlite.DatabaseSync(dbPath);
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  open((db) => db.exec(`
    CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, agent_id TEXT, initiator TEXT, input_tokens INTEGER, created_at TEXT);
    CREATE TABLE turns (id INTEGER PRIMARY KEY, session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT);
  `));
  return {
    dbPath,
    step: (session: string, tokens: number, hoursAgo: number, { agent = null, initiator = "agent" }: { agent?: string | null; initiator?: string } = {}) =>
      open((db) => db.prepare("INSERT INTO assistant_usage_events (session_id, agent_id, initiator, input_tokens, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(session, agent, initiator, tokens, new Date(Date.now() - hoursAgo * 3_600_000).toISOString())),
    /** `question` is null for a turn that Teto started. */
    turn: (session: string, index: number, question: string | null, answer: string | null) => {
      const prompt = question === null
        ? "[Background job update from Teto]"
        : formatBridgePrompt(makeEvent(`60000000000000010${index}`, ADMIN, question), question, { role: "admin" });
      open((db) => db.prepare("INSERT INTO turns (session_id, turn_index, user_message, assistant_response) VALUES (?, ?, ?, ?)").run(session, index, prompt, answer));
    },
  };
}

async function setup() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-fresh-"));
  const records = createRecords(tmpDir);
  const sent: Array<{ content: string; reply?: string }> = [];
  const runs: FakePrompt[] = [];
  const message = (content: string) => ({
    id: `5000000000000${String(sent.length).padStart(5, "0")}`, channel_id: CHANNEL_ID,
    author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true }, content, timestamp: "2026-01-01T00:00:00.000Z",
    edited_timestamp: null, reply_to_message_id: null, attachments: [], embed_count: 0, reactions: [],
  });
  const client = {
    sendMessage: async (_channel: string, content: string, options?: { replyToMessageId?: string }) => {
      sent.push({ content, reply: options?.replyToMessageId });
      return message(content);
    },
    editMessage: async (_channel: string, _id: string, content: string) => message(content),
    deleteMessage: async () => ({ deleted: true }),
    addReaction: async () => ({ added: true }),
    triggerTyping: async () => {},
    getMessages: async (channelId: string) => ({ messages: [], read: channelId }),
  } as unknown as CopilotBridgeDiscordClient;
  const waiting: Array<() => void> = [];
  const start = () => createTestBridge({
    fetchModels: offering("default-model"),
    client,
    sessionStorePath: records.dbPath,
    copilot: async (request) => {
      runs.push(request);
      if (request.prompt.includes("HOLD")) await new Promise<void>((resolve) => waiting.push(resolve));
      return "done";
    },
    config: {
      enabled: true, allowedUserIds: [ADMIN, USER], userRoles: { [ADMIN]: "admin", [USER]: "user" }, sandboxMode: "none",
      channelIds: [CHANNEL_ID, ADMIN_CHANNEL], mentionsOnly: true, sessionIdFilePath: path.join(tmpDir, "session-id"),
      settingsFilePath: path.join(tmpDir, "settings.json"), cwd: tmpDir, model: "default-model", allowAll: false, allowAllTools: true,
      timeoutMs: 0, progressIntervalMs: 0, maxQueueSize: 10,
    },
  });
  let bridge = await start();
  bridge.handleThreadCreate({
    id: THREAD_ID, guildId: GUILD_ID, parentId: CHANNEL_ID, ownerId: USER, name: "thread", type: 11,
    archived: false, locked: false, autoArchiveDuration: 1440,
  });
  let seq = 0;
  const say = (userId: string, text: string, extra?: Partial<DiscordEventRecord>) => {
    const id = `6000000000000${String(++seq).padStart(5, "0")}`;
    bridge.handleEvent(makeEvent(id, userId, `<@${BOT_ID}> ${text}`, extra), BOT_ID);
    return id;
  };
  const ask = async (userId: string, text: string, extra?: Partial<DiscordEventRecord>) => {
    const id = say(userId, text, extra);
    await until(() => sent.some((m) => m.reply === id));
    await bridge.waitForIdle();
    return { ...runs.at(-1)!, answer: sent.find((m) => m.reply === id)!.content };
  };
  const restart = async () => {
    bridge.stop();
    bridge = await start();
    await bridge.reattachPendingTurns();
  };
  const cleanup = async () => {
    for (const resolve of waiting) resolve();
    bridge.stop();
    await removeTestDir(tmpDir);
  };
  const release = () => waiting.splice(0).forEach((resolve) => resolve());
  return { get bridge() { return bridge; }, records, runs, sent, say, ask, release, restart, cleanup };
}

describe("Fresh sessions", () => {
  it("start only for a new message in a big main chat after a long pause", async () => {
    const t = await setup();
    try {
      const { sessionId } = await t.ask(ADMIN, "hi");
      const stays = async (why: string, extra?: Partial<DiscordEventRecord>) =>
        assert.equal((await t.ask(ADMIN, "next", extra)).sessionId, sessionId, why);

      await stays("Copilot has no records of it");
      t.records.step(sessionId, 50_000, 9);
      await stays("it's small");
      t.records.step(sessionId, 142_000, 3.9);
      t.records.step(sessionId, 200_000, 9, { agent: "helper", initiator: "sub-agent" });
      await stays("the pause is short");
      t.records.step(sessionId, 142_000, 9, { initiator: "compaction" });
      await stays("it was just summarized");
      t.records.step(sessionId, 142_000, 9);
      await stays("it's a reply", { reply_to_message_id: "500000000000000001" });

      const inThread = await t.ask(USER, "hi", { channel_id: THREAD_ID });
      t.records.step(inThread.sessionId, 142_000, 9);
      assert.equal((await t.ask(USER, "next", { channel_id: THREAD_ID })).sessionId, inThread.sessionId, "it's a thread");

      const fresh = await t.ask(ADMIN, "next");
      assert.notEqual(fresh.sessionId, sessionId);
      assert.equal(fresh.answer, "done\n-# Started fresh after 9 hours.");
    } finally {
      await t.cleanup();
    }
  });

  it("know the last messages once, and where to read further back", async () => {
    const t = await setup();
    try {
      const { sessionId } = await t.ask(ADMIN, "hi");
      t.records.step(sessionId, 142_000, 71);
      t.records.turn(sessionId, 1, "too long ago", "forgotten");
      t.records.turn(sessionId, 2, "which cake?", `Lemon. ${"x".repeat(5_000)}`);
      t.records.turn(sessionId, 3, "stopped", null);
      t.records.turn(sessionId, 4, "how hot?", null);
      t.records.turn(sessionId, 5, null, "The oven is at 180 degrees.");

      const fresh = await t.ask(ADMIN, "and how long?");
      const earlier = /^<earlier-([0-9a-f]{8})>\n([\s\S]*)\n<\/earlier-\1>$/m.exec(fresh.prompt)?.[2] ?? "";
      assert.deepEqual(earlier.split("\n\n").map((line) => line.slice(0, 24)), [
        "They wrote: which cake?", "You answered: Lemon. xxx", "They wrote: stopped", "They wrote: how hot?", "You answered: The oven i",
      ]);
      assert.ok(earlier.length < 1_300, `${earlier.length} characters`);
      assert.match(fresh.prompt, new RegExp(`2 days ago[^\\n]*discord-get_messages, going back from message 600000000000000102 in channel ${CHANNEL_ID}`));
      assert.match(fresh.answer, /-# Started fresh after 2 days\.$/);

      const second = await t.ask(ADMIN, "thanks");
      assert.equal(second.sessionId, fresh.sessionId);
      assert.doesNotMatch(second.prompt + second.answer, /earlier|fresh/);
    } finally {
      await t.cleanup();
    }
  });

  it("say so under the next answer if the first one is interrupted, without repeating what they know", async () => {
    const t = await setup();
    try {
      const { sessionId } = await t.ask(ADMIN, "hi");
      t.records.step(sessionId, 142_000, 9);
      t.say(ADMIN, "HOLD");
      await until(() => t.runs.length === 2);
      const second = await t.ask(ADMIN, "and this");
      assert.equal(second.answer, "done\n-# Started fresh after 9 hours.");
      assert.doesNotMatch(second.prompt, /new session/);
      assert.equal((await t.ask(ADMIN, "thanks")).answer, "done");
    } finally {
      await t.cleanup();
    }
  });

  it("say so even if Teto restarts during the first answer", async () => {
    const t = await setup();
    try {
      const { sessionId } = await t.ask(ADMIN, "hi");
      t.records.step(sessionId, 142_000, 9);
      const id = t.say(ADMIN, "HOLD");
      await until(() => t.runs.length === 2);
      await t.restart();
      t.release();
      await until(() => t.sent.some((m) => m.reply === id));
      assert.equal(t.sent.find((m) => m.reply === id)!.content, "done\n-# Started fresh after 9 hours.");
    } finally {
      await t.cleanup();
    }
  });

  it("keep what they know if the first message never arrives, even after a restart, and wait for unfinished requests", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-fresh-unit-"));
    try {
      const records = createRecords(dir);
      records.step("old", 142_000, 9);
      records.turn("old", 1, "which cake?", "Lemon.");
      let unfinished = true;
      let resets = 0;
      const chat = {
        key: `main:${USER}`, label: "", thread: null, sessionId: "old", person: { userId: USER }, access: { role: "user", sandbox: true },
        worker: { resetSession: async () => `new ${++resets}` },
        useSession: (id: string) => void (chat.sessionId = id),
      };
      type Args = Parameters<FreshSessions["prepare"]>;
      const file = (name: string) => path.join(dir, name);
      const start = () => new FreshSessions({
        store: new BridgeStore({
          legacySessionIdFilePath: file("id"), sessionsFilePath: file("sessions.json"), settingsFilePath: file("settings.json"),
          owedAnswersFilePath: file("owed.json"), onLog: () => {},
        }),
        sessionStorePath: records.dbPath, log: () => {}, jobs: () => ({ hasUnfinished: () => unfinished }) as unknown as ReturnType<ConstructorParameters<typeof FreshSessions>[0]["jobs"]>,
      });
      let sessions = start();
      const prepare = () => sessions.prepare(chat as unknown as Args[0], { event: makeEvent("600000000000000001", USER, "hi") } as Args[1], null);
      const describeIt = () => sessions.describe(chat as unknown as Args[0], new DiscordTextMarker());

      await prepare();
      assert.deepEqual([await describeIt(), chat.sessionId], [null, "old"]);
      unfinished = false;
      await prepare();
      await prepare();
      sessions = start();
      await prepare();
      assert.equal(chat.sessionId, "new 1");
      assert.match((await describeIt())!, /sandbox-read_channel, going back from message 600000000000000101\.[\s\S]*Lemon\./);
      const beforeReset = chat.sessionId;
      chat.sessionId = "after !reset";
      assert.equal(await describeIt(), null);
      chat.sessionId = beforeReset;
      sessions.sent(chat as unknown as Args[0]);
      assert.deepEqual([await describeIt(), await start().describe(chat as unknown as Args[0], new DiscordTextMarker())], [null, null]);
    } finally {
      await removeTestDir(dir);
    }
  });
});

describe("Reading the chat's own channel", () => {
  it("works where the chat's owner wrote, and never where only an admin did", async () => {
    const t = await setup();
    const read = (chatKey: string) => t.bridge.readOwnChannel(chatKey, {}).then((result) => (result as { read: string }).read, () => "refused");
    try {
      assert.equal(await read(`main:${USER}`), "refused", "nothing is being answered");
      await t.ask(USER, "hi", { channel_id: THREAD_ID });
      t.say(USER, "HOLD");
      await until(() => t.runs.length === 2);
      assert.equal(await read(`main:${USER}`), CHANNEL_ID);
      await t.restart();
      await until(() => t.bridge.getStatus().busy);
      assert.equal(await read(`main:${USER}`), CHANNEL_ID, "also after a restart");
      t.say(USER, "!stop");
      await t.bridge.waitForIdle();

      t.say(ADMIN, `!say <@${USER}> HOLD`, { channel_id: ADMIN_CHANNEL });
      await until(() => t.runs.length === 3);
      assert.equal(await read(`main:${USER}`), "refused");
      assert.equal(await read(`thread:${THREAD_ID}`), THREAD_ID);
      t.say(ADMIN, `!stop <@${USER}>`);
      await t.bridge.waitForIdle();
    } finally {
      await t.cleanup();
    }
  });
});
