import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import type { CopilotBridgeConfig } from "../dist/core/config.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { StatusBoard, type Activity } from "../dist/replies/status-board.js";
import { createTestBridge, removeTestDir, until, type FakePrompt } from "./support/fake-copilot.ts";

const BOT = "999999999999999999";
const [YOU, FRIEND, STRANGER] = ["111111111111111111", "222222222222222222", "333333333333333330"];
const GUILD = "333333333333333333";
const [CHANNEL, THREAD] = ["444444444444444444", "555555555555555555"];

/** Discord with its messages in order, which can be made to fail. */
function fakeDiscord() {
  let seq = 0;
  const messages: Array<{ id: string; channel: string; author: string; content: string; timestamp: string; replyTo?: string }> = [];
  const state = { down: false, confirmationLost: false, refused: false };
  const nonces = new Map<string, string>();
  const check = () => {
    if (state.down) throw Object.assign(new Error("HTTP 503"), { status: 503 });
    if (state.refused) throw Object.assign(new Error("HTTP 403"), { status: 403 });
  };
  const post = (channel: string, author: string, content: string, replyTo?: string) => {
    const message = { id: `6000000000000${String(++seq).padStart(5, "0")}`, channel, author, content, timestamp: new Date().toISOString(), replyTo };
    messages.push(message);
    return message;
  };
  const find = (id: string) => {
    const message = messages.find((m) => m.id === id);
    if (!message) throw Object.assign(new Error("HTTP 404"), { status: 404 });
    return message;
  };
  const client = {
    sendMessage: async (channel: string, content: string, options: { replyToMessageId?: string; nonce?: string } = {}) => {
      check();
      const repeated = messages.find((m) => m.id === nonces.get(options.nonce ?? ""));
      const message = repeated ?? post(channel, BOT, content, options.replyToMessageId);
      if (options.nonce) nonces.set(options.nonce, message.id);
      if (state.confirmationLost) throw Object.assign(new Error("timed out"), { status: 0 });
      return message;
    },
    editMessage: async (_channel: string, id: string, content: string) => {
      check();
      find(id).content = content;
      return { id };
    },
    deleteMessage: async (_channel: string, id: string) => {
      check();
      messages.splice(messages.indexOf(find(id)), 1);
      return { deleted: true };
    },
    getMessages: async (channel: string, { before }: { before: string }) => ({
      messages: messages
        .filter((m) => m.channel === channel && m.id < before)
        .reverse()
        .map((m) => ({ ...m, author: { id: m.author, username: "x", global_name: null, bot: m.author === BOT }, attachments: [], reply_to_message_id: null })),
    }),
    addReaction: async () => {},
    triggerTyping: async () => {},
  } as unknown as CopilotBridgeDiscordClient;
  const inChannel = (channel = CHANNEL) => messages.filter((m) => m.channel === channel).map((m) => m.content);
  return { client, messages, post, inChannel, state };
}

function setup(discord = fakeDiscord(), saved: { messages: Record<string, string[]> } = { messages: {} }) {
  const doing: Activity[] = [];
  const logs: string[] = [];
  const board = new StatusBoard({
    client: discord.client,
    store: { readStatusMessages: () => structuredClone(saved.messages), saveStatusMessages: (messages) => void (saved.messages = structuredClone(messages)) },
    intervalMs: 60_000,
    moveDelayMs: 20,
    activities: () => doing,
    isThread: (id) => id === THREAD,
    log: (message) => void logs.push(message),
  });
  const changed = async () => {
    board.refresh();
    await board.settle();
  };
  const write = async (channel: string, author: string, content: string) => {
    board.noticed(channel, discord.post(channel, author, content).id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await board.settle();
  };
  return { ...discord, board, doing, logs, saved, changed, write };
}

const task = (userId: string, text: string, channelId = CHANNEL): Activity => ({
  channelId, userId, text, question: { guildId: null, messageId: "1" },
});

describe("The status message", () => {
  it("has a line per person, stays at the bottom, and goes when nobody is waiting", async () => {
    const t = setup();
    t.doing.push(task(YOU, "Running tests…"), task(THREAD, "Reading…", THREAD));
    await t.changed();
    assert.deepEqual([t.inChannel(), t.inChannel(THREAD)], [[`⏳ <@${YOU}> · Running tests…`], ["⏳ Reading…"]]);
    const [first] = t.messages;

    t.doing.push(task(FRIEND, "Thinking…"));
    await t.changed();
    const both = `⏳ <@${YOU}> · Running tests…\n⏳ <@${FRIEND}> · Thinking…`;
    assert.deepEqual(t.inChannel(), [both]);
    assert.equal(first.content, both, "it's edited while nobody writes");

    t.board.noticed(CHANNEL, t.post(CHANNEL, STRANGER, "hi").id);
    await t.write(CHANNEL, STRANGER, "hello?");
    assert.deepEqual(t.inChannel(), ["hi", "hello?", both]);
    assert.equal(t.messages.length, 4, "two messages in a row move it once");

    t.doing.splice(0, 1);
    await t.changed();
    assert.deepEqual(t.inChannel(), ["hi", "hello?", `⏳ <@${FRIEND}> · Thinking…`]);
    t.doing.length = 0;
    await t.changed();
    assert.deepEqual([t.inChannel(), t.inChannel(THREAD), t.saved.messages], [["hi", "hello?"], [], {}]);
    t.board.stop();
  });

  it("corrects itself after Discord had problems or someone deleted it", async () => {
    const t = setup();
    t.board.start();
    t.doing.push(task(YOU, "Working…"));
    await t.changed();
    t.messages.length = 0;
    t.doing[0] = task(YOU, "Still working…");
    await t.changed();
    assert.deepEqual(t.inChannel(), [`⏳ <@${YOU}> · Still working…`]);

    t.state.down = true;
    await t.write(CHANNEL, STRANGER, "hi");
    t.state.down = false;
    await t.changed();
    assert.deepEqual(t.inChannel(), ["hi", `⏳ <@${YOU}> · Still working…`], "it still moves down");

    t.state.down = true;
    t.doing.length = 0;
    await t.changed();
    assert.equal(t.saved.messages[CHANNEL].length, 1, "it isn't forgotten");
    t.state.down = false;
    await t.changed();
    assert.deepEqual([t.inChannel(), t.saved.messages], [["hi"], {}]);
    t.board.stop();
  });

  it("doesn't leave one behind that Discord posted without confirming it", async () => {
    const t = setup();
    t.board.start();
    for (const next of [[task(YOU, "Still working…")], []]) {
      t.doing.splice(0, 1, task(YOU, "Working…"));
      t.state.confirmationLost = true;
      await t.changed();
      assert.deepEqual([t.inChannel(), t.saved.messages], [[`⏳ <@${YOU}> · Working…`], {}]);
      t.state.confirmationLost = false;
      t.doing.splice(0, 1, ...next);
      await t.changed();
      assert.deepEqual(t.inChannel(), next.map(({ text }) => `⏳ <@${YOU}> · ${text}`));
      t.doing.length = 0;
      await t.changed();
      assert.deepEqual(t.inChannel(), []);
    }

    t.doing.push(task(YOU, "Working…"));
    t.board.refresh();
    await Promise.resolve();
    await t.board.stop();
    assert.deepEqual(t.inChannel(), [], "it was being posted when Teto stopped");
  });

  it("reports a channel it can't write in once", async () => {
    const t = setup();
    t.state.refused = true;
    t.doing.push(task(YOU, "Working…"));
    for (let i = 0; i < 3; i++) await t.changed();
    assert.equal(t.logs.length, 1);
    t.board.stop();
  });

  it("carries on with the same message after a restart, and removes it only once it's clear that nothing is running", async () => {
    const before = setup();
    before.doing.push(task(YOU, "Working…"), task(YOU, "Working…", THREAD));
    await before.changed();
    before.board.stop();
    const id = before.messages[0].id;

    const after = setup(before, before.saved);
    after.doing.push(task(YOU, "Still working…"));
    await after.changed();
    assert.deepEqual([after.inChannel(), after.inChannel(THREAD)], [[`⏳ <@${YOU}> · Still working…`], ["⏳ Working…"]]);
    assert.equal(after.messages[0].id, id);
    after.board.start();
    await after.board.settle();
    assert.deepEqual([after.inChannel().length, after.inChannel(THREAD)], [1, []]);
    after.board.stop();
  });
});

describe("The status message in a channel", () => {
  async function open() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-status-"));
    const discord = fakeDiscord();
    const asked: string[] = [];
    const waiting = new Map<string, (answer: string) => void>();
    const bridge = await createTestBridge({
      client: discord.client,
      statusMoveDelayMs: 20,
      config: {
        enabled: true, allowedUserIds: [YOU, FRIEND], userRoles: { [YOU]: "admin", [FRIEND]: "user" }, channelIds: [CHANNEL], mentionsOnly: true,
        sessionIdFilePath: path.join(dir, "copilot-session-id"), settingsFilePath: path.join(dir, "settings.json"), cwd: dir,
        allowAll: true, allowAllTools: true, timeoutMs: 0, progressIntervalMs: 5_000, maxQueueSize: 10,
      } as unknown as CopilotBridgeConfig,
      copilot: ({ prompt, signal }: FakePrompt) => {
        const name = /task \w/.exec(prompt)?.[0] ?? prompt;
        asked.push(name);
        return new Promise((resolve) => {
          waiting.set(name, resolve);
          signal?.addEventListener("abort", () => resolve(""), { once: true });
        });
      },
    });
    const say = (author: string, content: string, mention = true) => {
      const { id, timestamp } = discord.post(CHANNEL, author, mention ? `<@${BOT}> ${content}` : content);
      bridge.handleEvent(
        {
          id, timestamp, guild_id: GUILD, channel_id: CHANNEL, author: { id: author, username: "x", global_name: null, bot: false },
          content: mention ? `<@${BOT}> ${content}` : content, reply_to_message_id: null, mentions_bot: mention, attachments: [], embed_count: 0,
        } as DiscordEventRecord,
        BOT,
      );
      return id;
    };
    const status = () => discord.messages.filter((m) => m.author === BOT && m.content.startsWith("⏳"));
    const isLast = () => discord.messages.at(-1) === status().at(-1);
    const close = async () => {
      bridge.stop();
      await removeTestDir(dir);
    };
    return { ...discord, bridge, asked, waiting, say, status, isLast, close };
  }

  it("shows everyone's requests in one message, with links, `!ask` and queued messages", async () => {
    const t = await open();
    try {
      const yours = t.say(YOU, "task A");
      const theirs = t.say(FRIEND, "task B");
      const aside = t.say(YOU, "!ask task C");
      const queued = t.say(YOU, "!queue task D");
      await until(() => t.asked.length === 3 && t.status().length === 1 && t.isLast() && t.status()[0].content.includes("queued"), "one status message at the bottom");
      const link = (id: string) => `[💬](<https://discord.com/channels/${GUILD}/${CHANNEL}/${id}>)`;
      assert.deepEqual(t.status()[0].content.split("\n"), [
        `⏳ <@${YOU}> · Working… ${link(yours)}`,
        `-# 1 message queued ${link(queued)}`,
        `⏳ <@${FRIEND}> · Working… ${link(theirs)}`,
        `⏳ <@${YOU}> · Side question (0s) ${link(aside)}`,
      ]);

      t.waiting.get("task C")!("aside");
      await until(() => !t.status()[0]?.content.includes("Side question"), "the side question's line to go");
      t.waiting.get("task A")!("done A");
      await until(() => t.asked.length === 4, "the queued message");
      t.waiting.get("task B")!("done B");
      t.say(YOU, "!stop");
      await t.bridge.waitForIdle();
      assert.deepEqual(t.status(), [], "nothing is running, so nothing is shown");
      assert.deepEqual(t.messages.filter((m) => m.content.startsWith("done")).map((m) => m.replyTo), [yours, theirs]);
    } finally {
      await t.close();
    }
  });

  it("uses the latest version of a queued message, and drops deleted ones, but leaves started ones alone", async () => {
    const t = await open();
    try {
      const started = t.say(YOU, "task A");
      const [edited, deleted, renamed] = ["task B", "task C", "task D"].map((task) => t.say(YOU, `!queue ${task}`));
      await until(() => t.asked.length === 1 && Boolean(t.status()[0]?.content.includes("3 messages queued")), "the queue");
      const change = (id: string, content: string) =>
        t.bridge.handleMessageEdit(
          {
            id, content, guild_id: GUILD, channel_id: CHANNEL, author: { id: YOU, username: "x", global_name: null, bot: false },
            timestamp: "", reply_to_message_id: null, mentions_bot: true, attachments: [], embed_count: 0,
          },
          BOT,
        );
      change(started, `<@${BOT}> task X`);
      change(edited, `<@${BOT}> !queue task E`);
      change(renamed, `<@${BOT}> !stop`);
      change(renamed, `<@${BOT}>`);
      t.bridge.handleMessageDelete(new Set([started, deleted]));
      await until(() => Boolean(t.status()[0]?.content.includes("2 messages queued")), "the shorter queue");
      assert.deepEqual(t.asked, ["task A"], "nothing was stopped or started");
      for (const task of ["task A", "task E", "task D"]) {
        await until(() => t.waiting.has(task), task);
        t.waiting.get(task)!(`done ${task}`);
      }
      await t.bridge.waitForIdle();
      assert.deepEqual(t.asked, ["task A", "task E", "task D"]);
      assert.equal(t.messages.find((m) => m.content === "done task E")?.replyTo, edited);
    } finally {
      await t.close();
    }
  });

  it("isn't restarted by a bare mention after a message that already had one", async () => {
    const t = await open();
    try {
      t.say(YOU, "task A");
      await until(() => t.asked.length === 1, "the reply to start");
      const bare = t.say(YOU, "");
      await until(() => t.messages.some((m) => m.replyTo === bare), "an answer");
      assert.equal(t.messages.find((m) => m.replyTo === bare)!.content, "I already have your message above.");
      t.waiting.get("task A")!("done A");
      await t.bridge.waitForIdle();
      assert.ok(t.inChannel().includes("done A"));
      assert.equal(t.asked.length, 1);
    } finally {
      await t.close();
    }
  });

  it("doesn't get between your messages and a bare mention", async () => {
    const t = await open();
    try {
      t.say(FRIEND, "task A");
      await until(() => t.status().length === 1, "the status message");
      t.say(YOU, "please do task B", false);
      await until(() => t.isLast(), "the status message to move below it");
      t.say(YOU, "");
      await until(() => t.asked.length === 2, "the bare mention");
      assert.deepEqual(t.asked, ["task A", "task B"]);

      await until(() => t.isLast() && t.status().length === 1, "the status message to be at the bottom");
      const status = t.status()[0];
      t.state.confirmationLost = true;
      t.say(YOU, "and task C", false);
      await until(() => t.isLast() && t.status().at(-1) !== status, "it to move, without Discord having confirmed that");
      t.say(YOU, "");
      await until(() => t.asked.length === 3, "the bare mention");
      t.state.confirmationLost = false;
      assert.equal(t.asked[2], "task C");
    } finally {
      await t.close();
    }
  });
});
