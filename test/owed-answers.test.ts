import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridge, CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import type { CopilotBridgeConfig } from "../dist/core/config.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { OwedAnswers, type OwedAnswer } from "../dist/replies/owed-answers.js";
import { createTestBridge, removeTestDir, until } from "./support/fake-copilot.ts";

const BOT = "999999999999999999";
const USER = "111111111111111111";
const GUILD = "333333333333333333";
const CHANNEL = "444444444444444444";
const NEW_CHANNEL = "444444444444444499";
const QUESTION = "600000000000000001";
const WORKING = "500000000000000900";

const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

/** Discord with the messages that are visible, which can be made to fail. */
function fakeDiscord() {
  let seq = 0;
  const shown = new Map<string, { channel: string; content: string; replyTo?: string }>();
  const byNonce = new Map<string, string>();
  const state = {
    shown,
    /** Called before every request. Throw to make it fail. */
    before: (_what: "send" | "edit" | "delete", _content: string) => {},
    /** Called after Discord did it. Throw to lose the confirmation. */
    after: (_content: string) => {},
    texts: () => [...shown.values()].map((m) => m.content),
  };
  const client = {
    async sendMessage(channel: string, content: string, options: { nonce?: string; replyToMessageId?: string } = {}) {
      state.before("send", content);
      const known = options.nonce && byNonce.get(options.nonce);
      const id = known || `50000000000000${String(++seq).padStart(4, "0")}`;
      if (!known) shown.set(id, { channel, content, replyTo: options.replyToMessageId });
      if (options.nonce) byNonce.set(options.nonce, id);
      state.after(content);
      return { id };
    },
    async editMessage(_channel: string, id: string, content = "") {
      state.before("edit", content);
      const message = shown.get(id);
      if (!message) throw http(404);
      message.content = content;
      return { id };
    },
    async deleteMessage(_channel: string, id: string) {
      state.before("delete", id);
      if (!shown.delete(id)) throw http(404);
      return { deleted: true };
    },
    async addReaction() {},
    async triggerTyping() {},
  } as unknown as CopilotBridgeDiscordClient;
  return { client, state };
}

function owedAnswers(client: CopilotBridgeDiscordClient, saved: { entries: OwedAnswer[] }, log: string[] = [], recorded: unknown[] = []) {
  return new OwedAnswers({
    client,
    store: {
      readOwedAnswers: () => structuredClone(saved.entries),
      saveOwedAnswers: (entries) => void (saved.entries = structuredClone(entries)),
    },
    retryDelaysMs: [5],
    schedules: {
      pending: (schedule) => void recorded.push(["pending", schedule.prompt_id]),
      record: async (schedule, { messageId }) => {
        recorded.push(["recorded", schedule.prompt_id, messageId]);
        throw new Error("the DM failed");
      },
    },
    log: (message) => log.push(message),
  });
}

const twoParts = `${"a".repeat(1_500)}\n\n${"b".repeat(1_500)}`;

describe("Answers Teto still owes", () => {
  it("keeps Working… until all of an answer is there, and posts nothing twice when a confirmation gets lost", async () => {
    const { client, state } = fakeDiscord();
    const saved = { entries: [] as OwedAnswer[] };
    const owed = owedAnswers(client, saved);
    state.shown.set(WORKING, { channel: CHANNEL, content: "Working…" });
    owed.track(WORKING, { channelId: CHANNEL, userId: USER, replyTo: QUESTION });

    let failures = 3;
    const problems: string[][] = [];
    state.after = (content) => {
      if (content.startsWith("b") && failures-- > 0) {
        problems.push(state.texts().map((t) => t[0]));
        throw http(503);
      }
    };
    const delivery = owed.post({ id: "turn-1", channelId: CHANNEL, replyTo: QUESTION, temporaryMessageId: WORKING, text: twoParts });
    await delivery.tried;
    assert.equal(saved.entries[0].answer?.posted, 1, "it's waiting, and the first part is ticked off");
    assert.ok(state.shown.has(WORKING));
    assert.equal(owed.unpostedIn((id) => id === CHANNEL), CHANNEL);

    const firstId = await delivery.posted;
    assert.equal(problems.length, 3);
    assert.deepEqual(state.texts().map((t) => t[0]), ["a", "b"]);
    assert.equal(state.shown.get(firstId!)?.replyTo, QUESTION);
    assert.deepEqual(saved.entries, []);
  });

  it("posts only what's missing after a restart, also if the manager hands over the same answer again", async () => {
    const { client, state } = fakeDiscord();
    const saved = { entries: [] as OwedAnswer[] };
    const before = owedAnswers(client, saved);
    const schedule = { context: { taskId: "sch_1", taskName: "Check", ownerUserId: USER, guildId: GUILD, dmOwner: true }, prompt_id: "run-1", error: null };
    const answer = { id: "turn-1", channelId: CHANNEL, replyTo: QUESTION, text: twoParts, schedule };
    const recorded: unknown[] = [];
    state.before = (_what, content) => {
      if (content.startsWith("b")) throw http(503);
    };
    await before.post(answer).tried;
    before.stop();
    assert.deepEqual(state.texts().map((t) => t[0]), ["a"]);

    state.before = () => {};
    const after = owedAnswers(client, saved, [], recorded);
    await Promise.all([after.resume(() => false), after.post(answer).posted]);
    await until(() => after.idle);
    assert.deepEqual(state.texts().map((t) => t[0]), ["a", "b"]);
    assert.deepEqual(recorded, [["pending", "run-1"], ["recorded", "run-1", [...state.shown.keys()][0]]]);
    assert.deepEqual(saved.entries, []);
  });

  it("says what was interrupted by a crash, unless it's answered anyway", async () => {
    const { client, state } = fakeDiscord();
    const [queued, running, report, old] = ["1", "2", "3", "4"].map((n) => `50000000000000090${n}`);
    const [queuedQuestion, runningQuestion] = ["600000000000000002", "600000000000000003"];
    for (const id of [WORKING, queued, running, report, old]) state.shown.set(id, { channel: CHANNEL, content: id });
    const entry = { channel_id: CHANNEL, user_id: USER, started_at: "" };
    const saved = {
      entries: [
        { ...entry, message_id: WORKING, reply_to: QUESTION },
        { ...entry, message_id: queued, reply_to: queuedQuestion },
        { ...entry, message_id: running, reply_to: runningQuestion },
        { ...entry, message_id: report, edit: true },
        { ...entry, message_id: old },
      ] as OwedAnswer[],
    };
    const owed = owedAnswers(client, saved);
    owed.track(running, { channelId: CHANNEL, userId: USER, replyTo: runningQuestion });
    const outdated = await owed.resume((id) => id === queuedQuestion);
    await until(() => owed.idle);

    assert.deepEqual(outdated.map((e) => e.message_id), [queued, old]);
    assert.equal(state.shown.has(WORKING), false);
    const notice = [...state.shown.values()].filter((m) => m.replyTo);
    assert.deepEqual(notice.map((m) => m.replyTo), [QUESTION]);
    assert.match(notice[0].content, /interrupted and may have done part/);
    assert.match(state.shown.get(report)!.content, /interrupted while writing this report/);
    assert.equal(state.shown.get(running)!.content, running);
  });

  it("stops when Discord refuses an answer, and lets the next one through", async () => {
    const { client, state } = fakeDiscord();
    const saved = { entries: [] as OwedAnswer[] };
    const log: string[] = [];
    const owed = owedAnswers(client, saved, log);
    state.before = (what, content) => {
      if (what === "send" && content === "refused") throw http(400);
    };
    const results = ["refused", "fine"].map((text) => owed.post({ channelId: CHANNEL, text }).posted);
    assert.equal(await results[0], null);
    assert.ok(await results[1]);
    assert.deepEqual(state.texts(), ["fine"]);
    assert.equal(log.length, 1);
    assert.deepEqual(saved.entries, []);
  });

  it("fills a placeholder in place, or posts a new message if it's gone", async () => {
    const { client, state } = fakeDiscord();
    const owed = owedAnswers(client, { entries: [] });
    state.shown.set(WORKING, { channel: CHANNEL, content: "Preparing…" });
    owed.track(WORKING, { channelId: CHANNEL, userId: USER, edit: true });
    assert.equal(await owed.post({ channelId: CHANNEL, temporaryMessageId: WORKING, text: "Report" }).posted, WORKING);
    assert.deepEqual(state.texts(), ["Report"]);

    const gone = "500000000000000901";
    owed.track(gone, { channelId: CHANNEL, userId: USER, edit: true });
    assert.notEqual(await owed.post({ channelId: CHANNEL, temporaryMessageId: gone, text: "Late report" }).posted, gone);
    assert.deepEqual(state.texts(), ["Report", "Late report"]);
  });
});

describe("Answers during an outage, end to end", () => {
  const bridges: CopilotBridge[] = [];
  const open = async (options: Parameters<typeof createTestBridge>[0]) => {
    const bridge = await createTestBridge(options);
    bridges.push(bridge);
    return bridge;
  };
  const cleanUp = async (dir: string) => {
    for (const bridge of bridges.splice(0)) bridge.stop();
    await removeTestDir(dir);
  };
  const config = (dir: string) =>
    ({
      enabled: true,
      allowedUserIds: [USER],
      userRoles: { [USER]: "admin" },
      channelIds: [CHANNEL],
      mentionsOnly: true,
      sessionIdFilePath: path.join(dir, "copilot-session-id"),
      settingsFilePath: path.join(dir, "settings.json"),
      cwd: dir,
      allowAll: true,
      allowAllTools: true,
      timeoutMs: 0,
      progressIntervalMs: 5_000,
      maxQueueSize: 10,
      nukeSummaryEnabled: false,
      interruptOnNewMessage: false,
    }) as unknown as CopilotBridgeConfig;
  const message = (id: string, content: string): DiscordEventRecord => ({
    id,
    guild_id: GUILD,
    channel_id: CHANNEL,
    author: { id: USER, username: "owner", global_name: "Owner", bot: false },
    content: `<@${BOT}> ${content}`,
    timestamp: new Date().toISOString(),
    reply_to_message_id: null,
    mentions_bot: true,
    attachments: [],
    embed_count: 0,
  });

  it("lets the chat go on, survives a restart, and holds back !nuke", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-owed-"));
    const file = path.join(dir, "owed-answers.json");
    const { client, state } = fakeDiscord();
    let nuked = 0;
    client.nukeChannel = async () => {
      nuked += 1;
      throw new Error("not reached");
    };
    const answered: string[] = [];
    const start = () =>
      open({
        config: config(dir),
        client,
        answerRetryDelaysMs: [10],
        copilot: async ({ prompt }) => {
          const n = /question (\d)/.exec(prompt)![1];
          answered.push(n);
          return `answer ${n}`;
        },
      });
    try {
      const bridge = await start();
      state.before = (_what, content) => {
        if (content.startsWith("answer")) throw http(503);
      };
      bridge.handleEvent(message("600000000000000011", "question 1"), BOT);
      bridge.handleEvent(message("600000000000000012", "question 2"), BOT);
      await until(() => answered.length === 2 && existsSync(file) && readFileSync(file, "utf8").includes("answer 2"), "both answers");
      assert.deepEqual(state.texts().filter((t) => t.startsWith("answer")), []);
      assert.equal(bridge.canRestartFully(), true, "waiting for Discord doesn't hold up a restart");
      bridge.handleEvent(message("600000000000000013", "!nuke"), BOT);
      await until(() => state.texts().some((t) => t.includes("still being posted")));
      assert.equal(nuked, 0);
      bridge.stop();

      state.before = () => {};
      const next = await start();
      await next.warmUp();
      await next.waitForIdle();
      assert.deepEqual(
        [...state.shown.values()].filter((m) => !m.content.includes("still being posted")).map((m) => [m.content, m.replyTo]),
        [["answer 1", "600000000000000011"], ["answer 2", "600000000000000012"]],
      );
      assert.equal(answered.length, 2, "Copilot isn't asked again");
      assert.equal(existsSync(file), false);
    } finally {
      await cleanUp(dir);
    }
  });

  it("doesn't let !nuke delete anything it was asked to keep but couldn't", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-keep-"));
    const { client, state } = fakeDiscord();
    let deleted = 0;
    client.getMessages = async () => ({
      channel_id: CHANNEL,
      count: 1,
      messages: [{
        id: "600000000000000020",
        channel_id: CHANNEL,
        author: { id: USER, username: "owner", global_name: "Owner", bot: false },
        content: "the deploy command",
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        reply_to_message_id: null,
        attachments: [],
        embed_count: 0,
        reactions: [],
      }],
    });
    client.nukeChannel = async (_id, options) => {
      const created = { old_channel_id: CHANNEL, new_channel_id: NEW_CHANNEL, name: "maid", guild_id: GUILD, overwrites_copied: 0 };
      await options?.beforeDelete?.(created);
      deleted += 1;
      return created;
    };
    let selection: string | Error = "";
    const copilot = async () => {
      if (selection instanceof Error) throw selection;
      return selection;
    };
    const bridge = await open({ config: config(dir), client, copilot });
    try {
      const refusal = async (id: string) => {
        bridge.handleEvent(message(id, "!nuke keep the deploy command"), BOT);
        await until(() => [...state.shown.values()].some((m) => m.replyTo === id && m.content.startsWith("⚠️")), "a refusal");
        return [...state.shown.values()].find((m) => m.replyTo === id && m.content.startsWith("⚠️"))!.content;
      };
      const refused: Array<[string | Error, RegExp]> = [
        ['{"items":[],"notes":""}', /couldn't find what you asked to keep, so nothing was deleted/],
        ['{"items":[{"index":1,"keep_text":true}],"missing":"the logo"}', /so nothing was deleted: the logo/],
        ['{"items":[{"index":1,"keep_text":true},{"index":9,"keep_text":true}]}', /nothing was deleted/],
        ["Sure, I'll keep that!", /couldn't work out what to keep, so nothing was deleted/],
        ["", /couldn't work out what to keep, so nothing was deleted/],
        ['{"items":[],"missing":"none"}', /couldn't find what you asked to keep/],
        [new Error("Copilot broke"), /couldn't work out what to keep, so nothing was deleted/],
      ];
      for (const [i, [answer, expected]] of refused.entries()) {
        selection = answer;
        assert.match(await refusal(`60000000000000003${i}`), expected);
      }
      const readMessages = client.getMessages;
      client.getMessages = async () => { throw http(503); };
      assert.match(await refusal("600000000000000021"), /couldn't read any messages here to keep, so nothing was deleted/);
      client.getMessages = readMessages;

      // Without flags everything in the message is kept, not just a heading.
      selection = '{"items":[{"index":1}],"notes":""}';
      state.before = (_what, content) => {
        if (content.includes("the deploy command")) throw http(400);
      };
      assert.match(await refusal("600000000000000022"), /couldn't post what you asked to keep, so nothing was deleted/);
      assert.equal(deleted, 0);

      state.before = () => {};
      bridge.handleEvent(message("600000000000000023", "!nuke keep the deploy command"), BOT);
      await until(() => deleted === 1);
      assert.ok([...state.shown.values()].some((m) => m.channel === NEW_CHANNEL && m.content.includes("the deploy command")));
    } finally {
      await cleanUp(dir);
    }
  });

  it("doesn't run a schedule again when a restart catches its result waiting for Discord", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-schedule-"));
    const { client, state } = fakeDiscord();
    const task = { id: "sch_1", name: "Check", owner_user_id: USER, channel_id: CHANNEL, payload: "check", schedule_kind: "cron" };
    let checks = 0;
    const finished: unknown[][] = [];
    const scheduler = {
      // The target changed, so it fails before Copilot is asked.
      getTask: () => (checks++, { ...task, channel_id: NEW_CHANNEL, next_run_at: new Date().toISOString() }),
      finishPrompt: (...args: unknown[]) => void finished.push(args),
      resumePrompt: () => {},
      hasActiveScheduleForThread: () => false,
    } as never;
    const start = async () => {
      const bridge = await open({ config: config(dir), client, answerRetryDelaysMs: [10] });
      bridge.attachScheduler(scheduler);
      return bridge;
    };
    try {
      const bridge = await start();
      state.before = (_what, content) => {
        if (content.includes("Scheduled task failed")) throw http(503);
      };
      await bridge.executeScheduledPrompt({ ...task, dm_owner: false } as never);
      await until(() => existsSync(path.join(dir, "owed-answers.json")), "the saved result");
      const ranFor = checks;
      const paused = Date.now();
      await bridge.pauseQueues();
      assert.ok(Date.now() - paused < 1_000, "a restart doesn't wait for it");
      bridge.stop();
      assert.deepEqual([existsSync(path.join(dir, "queued-messages.json")), finished], [false, []]);

      state.before = () => {};
      const next = await start();
      await next.warmUp();
      await next.waitForIdle();
      assert.equal(state.texts().filter((t) => t.includes("Scheduled task failed")).length, 1);
      assert.equal(checks, ranFor);
      assert.equal(finished.length, 1, "recorded by the process that posted it");
      assert.match(String(finished[0][2]), /target changed/);
    } finally {
      await cleanUp(dir);
    }
  });

  it("doesn't call a stopped or still running answer interrupted after a restart", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-stopped-"));
    const { client, state } = fakeDiscord();
    let asked = 0;
    const start = () =>
      open({
        config: config(dir),
        client,
        copilot: ({ signal }) => {
          asked += 1;
          return new Promise((resolve) => signal!.addEventListener("abort", () => resolve("stopped"), { once: true }));
        },
      });
    try {
      const bridge = await start();
      bridge.handleEvent(message("600000000000000041", "wait"), BOT);
      await until(() => asked === 1 && state.shown.size === 1);
      // Teto restarts while Discord is still deleting "Working…".
      let deleting!: () => void;
      const slow = new Promise<void>((resolve) => (deleting = resolve));
      const remove = client.deleteMessage!;
      client.deleteMessage = async (...args) => {
        await slow;
        return remove(...args);
      };
      bridge.handleEvent(message("600000000000000042", "!stop"), BOT);
      // Long enough for the manager to confirm that it's cancelled.
      await new Promise((resolve) => setTimeout(resolve, 100));
      bridge.stop();
      deleting();
      await new Promise((resolve) => setTimeout(resolve, 50));
      client.deleteMessage = remove;
      const next = await start();
      await next.warmUp();
      await next.waitForIdle();
      assert.deepEqual(state.texts().filter((t) => !t.includes("Stopped")), []);
    } finally {
      await cleanUp(dir);
    }
  });

  it("carries on with !queue messages after a crash, but not with the one that was running", async () => {
    const [dir, afterCrash] = ["teto-crashing-", "teto-crashed-"].map((name) => mkdtempSync(path.join(os.tmpdir(), name)));
    const { client, state } = fakeDiscord();
    const files = ["queued-messages.json", "owed-answers.json"];
    const start = (where: string, answer: (n: string, signal?: AbortSignal) => Promise<string>) =>
      open({ config: config(where), client, copilot: ({ prompt, signal }) => answer(/question (\d)/.exec(prompt)![1], signal) });
    try {
      const asked: string[] = [];
      const bridge = await start(dir, async (n, signal) => {
        asked.push(n);
        return new Promise((resolve) => signal!.addEventListener("abort", () => resolve(""), { once: true }));
      });
      const queued = () => (existsSync(path.join(dir, files[0])) ? JSON.parse(readFileSync(path.join(dir, files[0]), "utf8")).chats[0].items.length : 0);
      bridge.handleEvent(message("600000000000000051", "question 1"), BOT);
      await until(() => asked.length === 1 && queued() === 0 && state.shown.size === 1);
      bridge.handleEvent(message("600000000000000059", "!queue question 9"), BOT);
      await until(() => queued() === 1);
      bridge.handleEvent(message("600000000000000058", "!queue clear"), BOT);
      await until(() => queued() === 0);
      bridge.handleEvent(message("600000000000000052", "!queue question 2"), BOT);
      bridge.handleEvent(message("600000000000000053", "!queue question 3"), BOT);
      await until(() => queued() === 2);
      // What's on disk at this moment is all that a crash leaves.
      for (const file of files) copyFileSync(path.join(dir, file), path.join(afterCrash, file));
      const askedAgain: string[] = [];
      const next = await start(afterCrash, async (n) => (askedAgain.push(n), `answer ${n}`));
      await next.warmUp();
      await next.waitForIdle();
      assert.deepEqual(askedAgain, ["2", "3"]);
      const replies = [...state.shown.values()].filter((m) => /^answer|interrupted/.test(m.content));
      assert.deepEqual(replies.map((m) => m.replyTo).sort(), ["51", "52", "53"].map((n) => `6000000000000000${n}`));
      assert.match(replies.find((m) => m.replyTo?.endsWith("51"))!.content, /interrupted/);
      for (const file of files) assert.equal(existsSync(path.join(afterCrash, file)), false, file);
    } finally {
      await cleanUp(dir);
      await removeTestDir(afterCrash);
    }
  });

  it("tells you after a crash that your message was interrupted", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-crash-"));
    const { client, state } = fakeDiscord();
    state.shown.set(WORKING, { channel: CHANNEL, content: "Working…" });
    writeFileSync(
      path.join(dir, "owed-answers.json"),
      JSON.stringify({ entries: [{ channel_id: CHANNEL, message_id: WORKING, user_id: USER, started_at: "", reply_to: QUESTION }] }),
    );
    const bridge = await open({ config: config(dir), client });
    try {
      await bridge.warmUp();
      await bridge.waitForIdle();
      assert.deepEqual([...state.shown.values()].map((m) => m.replyTo), [QUESTION]);
      assert.match(state.texts()[0], /I was interrupted/);
    } finally {
      await cleanUp(dir);
    }
  });
});
