import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import { Rewinder } from "../dist/bridge/rewind.js";
import type { CopilotBridgeConfig } from "../dist/core/config.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { createTestBridge, removeTestDir, until } from "./support/fake-copilot.ts";
import { within } from "./support/timing.ts";

const BOT = "999999999999999999";
const USER = "111111111111111111";
const SOMEONE = "222222222222222222";
const GUILD = "333333333333333333";
const CHANNEL = "444444444444444444";
const LONG = `${"a".repeat(1_500)}\n\n${"b".repeat(1_500)}`;

let lastId = 0n;
/** A Discord ID for right now, which is where Discord keeps a message's time. */
function newId(): string {
  const id = (BigInt(Date.now()) - 1_420_070_400_000n) << 22n;
  return String((lastId = id > lastId ? id : lastId + 1n));
}

interface Shown {
  id: string;
  author: { id: string; username: string; global_name: null; bot: boolean };
  content: string;
  reply_to_message_id: string | null;
}

/** One chat whose Copilot saves its prompts like the real one does. */
async function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "teto-rewind-"));
  const eventsOf = (session: string) => path.join(dir, "session-state", session, "events.jsonl");
  const promptsIn = (session: string) =>
    readFileSync(eventsOf(session), "utf8").trim().split("\n").map((line) => /question \d/.exec(JSON.parse(line).data.content)![0]);
  const shown: Shown[] = [];
  const post = (author: string, content: string, replyTo: string | null = null) => {
    const message = {
      id: newId(), content, reply_to_message_id: replyTo,
      author: { id: author, username: author === BOT ? "teto" : "owner", global_name: null, bot: author === BOT },
    };
    shown.push(message);
    return message;
  };
  const client = {
    sendMessage: async (_channel: string, content: string, options: { replyToMessageId?: string } = {}) =>
      post(BOT, content, options.replyToMessageId),
    editMessage: async (_channel: string, id: string) => ({ id }),
    deleteMessage: async (_channel: string, id: string) => {
      shown.splice(shown.findIndex((m) => m.id === id), 1);
      return { deleted: true };
    },
    getMessages: async (_channel: string, { before, limit }: { before?: string; limit: number }) => ({
      messages: shown.filter((m) => !before || BigInt(m.id) < BigInt(before)).reverse().slice(0, before ? limit : undefined),
    }),
    addReaction: async () => {},
    triggerTyping: async () => {},
  } as unknown as CopilotBridgeDiscordClient;

  const state = { forkFails: false, session: "", aborted: [] as string[], release: () => {} };
  const bridge = await createTestBridge({
    client,
    baseEnv: { ...process.env, COPILOT_HOME: dir },
    config: {
      enabled: true, allowedUserIds: [USER], userRoles: { [USER]: "admin" }, channelIds: [CHANNEL], mentionsOnly: true,
      sessionIdFilePath: path.join(dir, "copilot-session-id"), settingsFilePath: path.join(dir, "settings.json"), cwd: dir,
      allowAll: true, allowAllTools: true, timeoutMs: 0, progressIntervalMs: 5_000, maxQueueSize: 10,
    } as unknown as CopilotBridgeConfig,
    copilot: async ({ prompt, sessionId, signal }) => {
      const n = /question (\d)/.exec(prompt)![1];
      state.session = sessionId;
      mkdirSync(path.dirname(eventsOf(sessionId)), { recursive: true });
      // This PC's clock is a little behind Discord's.
      const timestamp = new Date(Date.now() - 500).toISOString();
      appendFileSync(eventsOf(sessionId), `${JSON.stringify({ type: "user.message", data: { content: prompt }, id: randomUUID(), timestamp })}\n`);
      if (n === "3") {
        await new Promise<void>((resolve) => {
          state.release = resolve;
          signal!.addEventListener("abort", () => resolve(state.aborted.push(n) as never), { once: true });
        });
      }
      return n === "1" ? LONG : `answer ${n}`;
    },
    forkSession: async (session, toEventId) => {
      if (state.forkFails) throw new Error("no such method");
      const lines = readFileSync(eventsOf(session), "utf8").trim().split("\n");
      const copy = randomUUID();
      mkdirSync(path.dirname(eventsOf(copy)), { recursive: true });
      writeFileSync(eventsOf(copy), `${lines.slice(0, lines.findIndex((line) => line.includes(toEventId))).join("\n")}\n`);
      return copy;
    },
  });
  const say = (content: string, replyTo: string | null = null) => {
    const { id, author } = post(USER, content, replyTo);
    bridge.handleEvent(
      {
        id, author, guild_id: GUILD, channel_id: CHANNEL, content: `<@${BOT}> ${content}`, timestamp: new Date().toISOString(),
        reply_to_message_id: replyTo, mentions_bot: true, attachments: [], embed_count: 0,
      } as DiscordEventRecord,
      BOT,
    );
    return id;
  };
  const find = (start: string) => shown.filter((m) => m.author.id === BOT && m.content.startsWith(start)).at(-1);
  const answerTo = async (id: string) => {
    await until(() => shown.some((m) => m.author.id === BOT && m.reply_to_message_id === id), "a reply");
    return shown.filter((m) => m.reply_to_message_id === id).at(-1)!.content;
  };
  const close = async () => {
    bridge.stop();
    await removeTestDir(dir);
  };
  return { bridge, state, say, post, find, answerTo, promptsIn, close };
}

describe("!rewind", () => {
  it("goes back to an answer, and drops the running reply and queued messages that came after", async () => {
    const { bridge, state, say, find, answerTo, promptsIn, close } = await setup();
    try {
      say("question 1");
      // Starts right after the first answer, so by this PC's clock it even starts before that was posted.
      say("!queue question 2");
      await until(() => Boolean(find("answer 2")), "the second answer");
      say("question 3");
      say("!queue question 4");
      await until(() => promptsIn(state.session).length === 3, "the third question");
      const original = state.session;

      // Only the first part of a long answer is a reply to the question.
      const reply = await answerTo(say("!rewind", find("bbb")!.id));
      assert.match(reply, /^⏪ Back to \[this answer\][^]*Removed 1 queued message\./);
      assert.deepEqual(state.aborted, ["3"]);

      say("question 5");
      await until(() => Boolean(find("answer 5")), "the next answer");
      await bridge.waitForIdle();
      assert.notEqual(state.session, original);
      assert.deepEqual(promptsIn(state.session), ["question 1", "question 5"]);
      assert.deepEqual(promptsIn(original), ["question 1", "question 2", "question 3"], "the original is kept");
      assert.equal(find("answer 4"), undefined);

      const gone = await answerTo(say("!rewind", find("answer 2")!.id));
      assert.match(gone, /isn't an answer from this conversation/, "it was rewound away");
    } finally {
      await close();
    }
  });

  it("changes nothing when it can't go back, not even the running reply", async () => {
    const { bridge, state, say, post, find, answerTo, promptsIn, close } = await setup();
    try {
      const theirs = post(SOMEONE, "their question");
      const forThem = post(BOT, "their answer", theirs.id);
      say("question 1", theirs.id);
      await until(() => Boolean(find("bbb")), "the first answer");
      assert.match(await answerTo(say("!rewind", find("aaa")!.id)), /already my latest answer/);
      say("question 2");
      await until(() => Boolean(find("answer 2")), "the second answer");
      const session = state.session;

      const question = say("question 3");
      await until(() => promptsIn(session).length === 3, "the third question");
      say("!help");
      await until(() => Boolean(find("**✦")), "the help text");
      const refused = [say("!rewind"), say("!rewind", question), say("!rewind", find("**✦")!.id), say("!rewind", forThem.id)];
      state.forkFails = true;
      await within(100, () => {
        assert.deepEqual(state.aborted, []);
      });
      state.release();
      const replies = [];
      for (const id of refused) replies.push(await answerTo(id));
      assert.match(replies[0], /^Reply to one of my answers/);
      assert.match(replies[1], /isn't an answer from this conversation/);
      assert.match(replies[2], /isn't an answer from this conversation/);
      assert.match(replies[3], /isn't an answer from this conversation/, "their question is only quoted here");
      assert.ok(find("answer 3"));

      assert.match(await answerTo(say("!rewind", find("answer 2")!.id)), /couldn't go back/);
      say("question 5");
      await until(() => Boolean(find("answer 5")), "the next answer");
      await bridge.waitForIdle();
      assert.equal(state.session, session);
    } finally {
      await close();
    }
  });

  it("takes a wake-up right after the answer, and what it started, as coming after it", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-rewind-point-"));
    try {
      const question = newId();
      const askedAt = Date.now() - 60_000;
      const answer = { id: newId(), author: { id: BOT, bot: true }, content: "Waiting for the build.", reply_to_message_id: question };
      const save = (prompts: Array<[id: string, at: number]>) => {
        mkdirSync(path.join(dir, "session"), { recursive: true });
        const lines = prompts.map(([id, at]) =>
          JSON.stringify({ type: "user.message", data: { content: `<request-0a from="Owner" message_id="${question}">` }, id, timestamp: new Date(at).toISOString() }),
        );
        writeFileSync(path.join(dir, "session", "events.jsonl"), lines.join("\n"));
      };
      const calls: unknown[] = [];
      const chat = {
        key: "main", label: "[test]", sessionId: "session", thread: null, activeTurn: {}, starting: null as object | null,
        interrupt: () => calls.push("interrupt"),
        dropMessages: () => 0,
        useSession: () => {},
        touch: () => {},
        worker: { switchSession: async (id: string) => id },
      };
      const rewinder = new Rewinder({
        client: { getMessages: async () => ({ messages: [answer] }) } as never,
        outbox: { send: async () => null } as never,
        sessionStateDir: dir,
        jobs: () => ({ cancelLane: (_key: string, _reason: string, since: number) => (calls.push(["requests since", since]), []) }) as never,
        fork: async (_session, eventId) => (calls.push(["fork before", eventId]), "copy"),
        log: () => {},
      });
      const event = { id: newId(), guild_id: GUILD, channel_id: CHANNEL, reply_to_message_id: answer.id, timestamp: new Date().toISOString() } as never;

      save([["asked", askedAt], ["woken", Date.now() - 100]]);
      await rewinder.run(chat as never, event);
      assert.deepEqual(calls.splice(0), [["fork before", "woken"], ["requests since", askedAt]]);

      save([["asked", askedAt]]);
      await rewinder.interruptIfPossible(chat as never, event);
      assert.deepEqual(calls, [], "it's still working on that very request");
      chat.starting = {};
      await rewinder.interruptIfPossible(chat as never, event);
      assert.deepEqual(calls, ["interrupt"], "Copilot doesn't have the next message yet");
    } finally {
      await removeTestDir(dir);
    }
  });
});
