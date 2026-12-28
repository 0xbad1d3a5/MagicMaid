import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AccessDeniedError, can, execute, ItemNotFoundError, POLICY, type Action, type Actor } from "../dist/access/policy.js";
import { ChatTokens } from "../dist/access/chat-tokens.js";
import { LOCAL_ROUTES, refuseRoute, type ApiCaller } from "../dist/access/local-api.js";
import { CommandRegistry, createCommands, type CommandCall, type CommandHost } from "../dist/commands/commands.js";
import type { BridgeVoiceGateway, CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { Scheduler } from "../dist/scheduler/scheduler.js";
import { createTestBridge, type FakePrompt, offering } from "./support/fake-copilot.ts";

const BOT_ID = "999999999999999999";
const ADMIN = "111111111111111111";
const USER = "222222222222222222";
const GUILD_ID = "333333333333333333";
const CHANNEL_ID = "444444444444444444";
const THREAD_ID = "555555555555555555";

const admin: Actor = { userId: ADMIN, role: "admin" };
const user: Actor = { userId: USER, role: "user" };

/** Allowed for: a user on their own things, a user on someone else's, an admin on someone else's. */
const EXPECTED: Record<Action, [own: boolean, others: boolean, adminOthers: boolean]> = {
  "help.view": [true, true, true],
  "thread.use": [true, false, false],
  "thread.open": [true, false, false],
  "thread.delete": [true, false, false],
  "thread.manage": [false, false, true],
  "thread.pin": [true, false, false],
  "thread.nuke": [true, false, false],
  "thread.handoff": [true, false, true],
  "channel.nuke": [false, false, true],
  "chat.send": [true, false, false],
  "chat.say": [false, false, true],
  "chat.ask": [true, false, false],
  "chat.queue": [true, false, false],
  "queue.view": [true, false, true],
  "queue.clear": [true, false, true],
  "chat.reset": [true, false, false],
  "chat.rewind": [true, false, false],
  "chat.stop": [true, false, true],
  "sandbox.open": [true, false, false],
  "sandbox.reset": [true, false, false],
  "model.view": [true, false, true],
  "model.change": [true, false, true],
  "instructions.view": [true, false, true],
  "instructions.change": [true, false, true],
  "jobs.view": [true, false, true],
  "jobs.viewAll": [false, false, true],
  "jobs.release": [true, false, true],
  "jobs.stop": [true, false, true],
  "schedule.create": [true, false, true],
  "schedule.view": [true, false, true],
  "schedule.viewAll": [false, false, true],
  "schedule.run": [true, false, true],
  "schedule.delete": [true, false, true],
  "voice.speak": [true, true, true],
  "voice.mute": [true, true, true],
  "voice.say": [true, true, true],
  "camera.status": [true, true, true],
  "camera.pair": [true, true, true],
  "camera.disconnect": [true, false, true],
  "teto.restart": [false, false, true],
  "teto.api": [false, false, true],
};

function fakeHost(ran: string[]): CommandHost {
  const owners: Record<string, string> = { jadmin1: ADMIN, juser01: USER, sch_admin: ADMIN, sch_user: USER };
  const log = (name: string) => () => void ran.push(name);
  const later = (name: string) => async () => void ran.push(name);
  return {
    help: log("help"), model: log("model"), stop: log("stop"), reset: log("reset"), rewind: log("rewind"), resetSandbox: log("resetSandbox"),
    openThread: later("openThread"), deleteThread: later("deleteThread"), openSandbox: later("openSandbox"),
    ask: log("ask"), say: later("say"), queueMessage: log("queueMessage"), createSchedule: log("createSchedule"),
    instructions: async (_c, action) => void ran.push(`instructions:${action}`),
    manageQueue: async (_c, clear) => void ran.push(clear ? "queue:clear" : "queue:list"),
    listJobs: async (_c, scope) => void ran.push(`jobs:${scope}`),
    listSchedules: async (_c, scope) => void ran.push(`schedules:${scope}`),
    jobLog: later("jobLog"), releaseJob: later("releaseJob"), stopJob: later("stopJob"),
    inspectSchedule: later("inspectSchedule"), deleteSchedule: later("deleteSchedule"),
    runSchedule: async (_c, optimize) => void ran.push(optimize ? "optimize" : "run"),
    pin: async (_c, pin) => void ran.push(pin ? "pin" : "unpin"),
    nuke: async (c) => void ran.push(c.threadEntry ? "nuke:thread" : "nuke:channel"),
    restart: async (c, mode) => void ran.push(`restart:${mode}${c.args && `:${c.args}`}`),
    voice: async (_c, command) => void ran.push(command),
    threadOwner: (id) => (id === THREAD_ID ? USER : null),
    jobOwner: (id) => owners[id] ?? null,
    scheduleOwner: (id) => owners[id] ?? null,
    cameraOwner: () => ADMIN,
  };
}

/** Runs a command the way the bridge does and says what happened. */
function attempt(actor: Actor, text: string, thread = false): string {
  const ran: string[] = [];
  const match = new CommandRegistry(createCommands(fakeHost(ran))).match(text, thread);
  if (!match) return "message";
  if (!match.route) return "usage";
  const call = {
    actor,
    event: { guild_id: GUILD_ID },
    threadEntry: thread ? { owner_user_id: actor.userId } : null,
    args: match.args,
    targetUserId: match.targetUserId ?? actor.userId,
    targeted: match.targetUserId !== null,
  } as unknown as CommandCall;
  try {
    void execute(actor, match.route, call);
    return ran[0];
  } catch (err) {
    if (err instanceof AccessDeniedError) return "denied";
    if (err instanceof ItemNotFoundError) return "not found";
    throw err;
  }
}

describe("Permission policy", () => {
  it("gives every action the expected result for owners, other users and admins", () => {
    assert.deepEqual(Object.keys(EXPECTED).sort(), Object.keys(POLICY).sort());
    for (const [action, expected] of Object.entries(EXPECTED) as Array<[Action, boolean[]]>) {
      const actual = [can(user, action, USER), can(user, action, ADMIN), can(admin, action, USER)];
      assert.deepEqual(actual, expected, action);
    }
    assert.equal(can(user, "jobs.stop", null), false, "an unknown owner is never the caller");
  });

  it("rejects forged, altered and foreign tokens, and keeps chats and programs apart", () => {
    const key = randomBytes(32);
    const tokens = new ChatTokens(key);
    const token = tokens.issue(`main:${USER}`, USER);
    assert.deepEqual(new ChatTokens(key).verify(token), { laneKey: `main:${USER}`, ownerUserId: USER });
    const tracker = tokens.issueService("lol-tracker");
    for (const bad of [undefined, "", USER, token.replace(USER, ADMIN), `${token}x`, new ChatTokens().issue(`main:${USER}`, USER), tracker]) {
      assert.equal(tokens.verify(bad), null);
    }
    assert.ok(tokens.verifyService("lol-tracker", tracker));
    for (const bad of [undefined, "", token, tokens.issueService("manager"), new ChatTokens().issueService("lol-tracker")]) {
      assert.equal(tokens.verifyService("lol-tracker", bad), false);
    }
  });

  it("opens each local API route only to the callers it names, and nothing it doesn't", () => {
    const callers: Array<ApiCaller | null> = [null, { kind: "chat", actor: user, laneKey: "" }, { kind: "chat", actor: admin, laneKey: "" }, { kind: "lol-tracker" }];
    const statuses = (route: string) => callers.map((c) => refuseRoute(route, c)?.status ?? 200);
    const expected: Record<string, number[]> = {
      "/health": [200, 200, 200, 200],
      "/mcp": [401, 403, 200, 403],
      "/jobs/": [401, 200, 200, 403],
      "/schedules": [401, 200, 200, 403],
      "/schedules/": [401, 200, 200, 403],
      "/voice/speak": [401, 403, 200, 200],
      "/voice/prewarm": [401, 403, 200, 200],
      "/messages/send": [401, 403, 200, 200],
    };
    assert.deepEqual(Object.keys(LOCAL_ROUTES).sort(), Object.keys(expected).sort());
    for (const [route, want] of Object.entries(expected)) assert.deepEqual(statuses(route), want, route);
    assert.deepEqual(statuses("/schedules/x/run"), [401, 200, 200, 403]);
    for (const unknown of ["/", "/mcp/", "/admin/shutdown", "/bridge/handoff", "/constructor", "/voice/"]) {
      assert.deepEqual(statuses(unknown), [404, 404, 404, 404], unknown);
    }
  });
});

describe("Commands", () => {
  it("applies the policy to every command, on your own things and on someone else's", () => {
    const cases: Array<[text: string, asUser: string, asAdmin: string, thread?: boolean]> = [
      ["!help", "help", "help"],
      ["!model", "model", "model"],
      ["!MODEL opus high", "model", "model"],
      ["!instructions set Be brief", "instructions:set", "instructions:set"],
      ["!stop", "stop", "stop"],
      ["!reset", "reset", "reset"],
      ["!rewind", "rewind", "rewind"],
      ["!rewind the tape", "message", "message"],
      ["!reset sandbox", "resetSandbox", "resetSandbox"],
      ["!sandbox reset", "resetSandbox", "resetSandbox"],
      ["!thread plans with <@ID>", "openThread", "openThread"],
      ["!thread", "usage", "usage"],
      ["!thread delete", "usage", "usage"],
      ["!thread delete old files", "openThread", "openThread"],
      [`!thread delete <#${THREAD_ID}>`, "deleteThread", "denied"],
      [`!thread delete <#${GUILD_ID}>`, "denied", "denied"],
      [`!thread delete <#${THREAD_ID}> please`, "usage", "usage"],
      ["!sandbox reset the counters", "openSandbox", "openSandbox"],
      ["!sandbox", "usage", "usage"],
      ["!ask what is this?", "ask", "ask"],
      ["!queue next task", "queueMessage", "queueMessage"],
      ["!queue list", "queue:list", "queue:list"],
      ["!queue clear", "queue:clear", "queue:clear"],
      ["!pin", "pin", "pin", true],
      ["!unpin", "unpin", "unpin", true],
      ["!nuke keep the logs", "nuke:thread", "nuke:thread", true],
      ["!nuke", "denied", "nuke:channel"],
      ["!restart", "denied", "restart:quick"],
      ["!restart full", "denied", "restart:full"],
      ["!restart fuller charts", "denied", "restart:quick:fuller charts"],
      ["!restart full new voice settings", "denied", "restart:full:new voice settings"],
      ["!mute", "!mute", "!mute"],
      ["!say hello there", "!say hello there", "!say hello there"],
      ["!say hello there", "denied", "say", true],
      [`!say <#${THREAD_ID}> hello`, "denied", "say"],
      ["!camera", "!camera", "!camera"],
      ["!camera stop", "denied", "!camera stop"],
      ["!jobs", "jobs:own", "jobs:own"],
      ["!jobs here", "jobs:here", "jobs:here"],
      ["!jobs all", "denied", "jobs:all"],
      ["!jobs list all", "denied", "jobs:all"],
      ["!schedule", "schedules:own", "schedules:own"],
      ["!schedule list here", "schedules:here", "schedules:here"],
      ["!schedule list all", "denied", "schedules:all"],
      ["!schedule create ping me", "createSchedule", "createSchedule"],
    ];
    for (const [text, asUser, asAdmin, thread] of cases) {
      assert.deepEqual([attempt(user, text, thread), attempt(admin, text, thread)], [asUser, asAdmin], text);
    }

    const aimed: Array<[text: string, asAdmin: string]> = [
      ["!model user <@ID> opus", "model"],
      ["!stop user <@!ID>", "stop"],
      ["!queue user <@ID>", "queue:list"],
      ["!queue user <@ID> list", "queue:list"],
      ["!queue user <@ID> clear", "queue:clear"],
      ["!instructions user <@ID> clear", "instructions:clear"],
      ["!jobs user <@ID>", "jobs:own"],
      ["!schedule user <@ID> list", "schedules:own"],
      ["!schedule user <@ID> create ping them", "createSchedule"],
      ["!say user <@ID> hello", "say"],
      ["!reset user <@ID>", "denied"],
      ["!sandbox user <@ID> reset", "denied"],
      ["!thread <@ID> plans", "denied"],
    ];
    for (const [spelled, asAdmin] of aimed) {
      for (const text of [spelled, spelled.replace("user ", "")]) {
        assert.equal(attempt(user, text.replace("ID", ADMIN)), "denied", text);
        assert.equal(attempt(admin, text.replace("ID", USER)), asAdmin, text);
      }
    }

    for (const [prefix, ran] of [
      ["!jobs log", "jobLog"], ["!jobs release", "releaseJob"], ["!jobs stop", "stopJob"],
      ["!schedule inspect", "inspectSchedule"], ["!schedule run", "run"], ["!schedule optimize", "optimize"], ["!schedule delete", "deleteSchedule"],
    ]) {
      const [mine, theirs] = prefix.startsWith("!jobs") ? ["juser01", "jadmin1"] : ["sch_user", "sch_admin"];
      assert.equal(attempt(user, `${prefix} ${mine}`), ran);
      assert.equal(attempt(user, `${prefix} ${theirs}`), "not found", "someone else's item looks nonexistent");
      assert.equal(attempt(user, `${prefix} missing`), "not found");
      assert.equal(attempt(admin, `${prefix} ${mine}`), ran);
      assert.equal(attempt(user, prefix), "usage");
    }
  });

  it("leaves ordinary messages alone", () => {
    for (const text of ["!stop doing that", "!mute the alerts in my script", "!unknown", "!queue, later", "please !stop", "!constructor"]) {
      assert.equal(attempt(user, text), "message", text);
    }
    assert.equal(attempt(user, "!queue list the files"), "queueMessage");
    assert.equal(attempt(user, `!ask user <@${ADMIN}> what?`), "ask", "free text may start with a mention");
    for (const text of [`!queue ask <@${ADMIN}> about this`, `!queue tell <@${ADMIN}>`]) assert.equal(attempt(user, text), "queueMessage", text);
    assert.equal(attempt(user, `!schedule create remind <@${ADMIN}>`), "createSchedule");
    assert.equal(attempt(user, `!instructions set my boss is <@${ADMIN}>`), "instructions:set");
    for (const text of [`!stop pinging <@${ADMIN}>`, `!mute <@${ADMIN}>`, `!mute user <@${ADMIN}>`, `!pin user <@${ADMIN}>`]) assert.equal(attempt(user, text, true), "message", text);
  });

  it("reads everything after !say aloud in the voice channel's chat, mentions included", () => {
    const registry = new CommandRegistry(createCommands(fakeHost([])));
    for (const text of ["hello", `<@${ADMIN}> hello`, `<#${THREAD_ID}> hello`, `hello <@${ADMIN}>`]) {
      const match = registry.match(`!say ${text}`, false, true)!;
      assert.deepEqual([match.route?.action, match.args, match.targetUserId], ["voice.say", text, null]);
    }
  });

  it("runs nothing when text is left over or the target is misplaced", () => {
    for (const text of [
      "!instructions clear the second rule", `!instructions set user <@${USER}> hi`, `!instructions set <@${USER}> hi`,
      `!queue <@${USER}> do this next`, `!queue clear <@${USER}>`, `!queue list <@${USER}>`, `!instructions clear <@${USER}>`,
      `!jobs list <@${USER}>`, `!jobs stop <@${USER}>`, `!model opus <@${USER}>`, `!schedule create <@${USER}> ping them`, `!reset now <@${USER}>`, "!jobs stop juser01 and restart", "!schedule list tomorrow", "!camera stop later", "!jobs constructor",
    ]) {
      assert.equal(attempt(admin, text), "usage", text);
    }
  });

  it("shows each role only what it can use, in one Discord message", () => {
    const registry = new CommandRegistry(createCommands(fakeHost([])));
    const [forUser, forAdmin] = [registry.help(user), registry.help(admin)];
    for (const text of [forUser, forAdmin]) assert.ok(text.length <= 2_000, `${text.length} characters`);
    assert.doesNotMatch(forUser, /admin|@name|!jobs all/i);
    assert.match(forAdmin, /`@name`[\s\S]*!jobs all/);
  });
});

describe("Permissions in the bridge", () => {
  async function setup() {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-access-"));
    const sent: Array<{ channel: string; content: string; reply?: string; pinged: boolean }> = [];
    const nuked: string[] = [];
    const message = (content: string) => ({
      id: `5000000000000${String(sent.length).padStart(5, "0")}`,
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
    const client = {
      sendMessage: async (channel: string, content: string, opts?: { replyToMessageId?: string; repliedUser?: boolean }) => {
        sent.push({ channel, content, reply: opts?.replyToMessageId, pinged: opts?.repliedUser !== false });
        return message(content);
      },
      editMessage: async (_c: string, _id: string, content: string) => message(content),
      deleteMessage: async () => ({ deleted: true }),
      addReaction: async () => ({ added: true }),
      triggerTyping: async () => {},
      nukeChannel: async (id: string) => {
        nuked.push(id);
        throw new Error("stop here");
      },
    } as unknown as CopilotBridgeDiscordClient;
    const runs: Array<{ prompt: string; model: string | null; restricted: boolean; aborted: boolean }> = [];
    const bridge = await createTestBridge({
    fetchModels: offering("default-model", "other-model"),
      client,
      voiceGateway: { getKnownUserLabel: () => ({ username: "boss", global_name: "Boss" }) } as unknown as BridgeVoiceGateway,
      copilot: async (req: FakePrompt) => {
        const run = { prompt: req.prompt, model: req.model, restricted: Boolean(req.spec.restricted), aborted: false };
        runs.push(run);
        if (run.prompt.includes("HOLD")) {
          await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
          run.aborted = true;
        }
        return "done";
      },
      config: {
        enabled: true,
        allowedUserIds: [ADMIN, USER],
        userRoles: { [ADMIN]: "admin", [USER]: "user" },
        sandboxMode: "none",
        channelIds: [CHANNEL_ID],
        mentionsOnly: true,
        sessionIdFilePath: path.join(tmpDir, "session-id"),
        settingsFilePath: path.join(tmpDir, "settings.json"),
        cwd: tmpDir,
        model: "default-model",
        allowAll: false,
        allowAllTools: true,
        timeoutMs: 0,
        progressIntervalMs: 0,
        maxQueueSize: 10,
      },
    });
    const scheduler = new Scheduler({
      storeFilePath: path.join(tmpDir, "schedules.json"),
      getUserRole: (id) => bridge.getUserRole(id),
      isChannelAllowed: () => true,
      executeMessage: async () => {},
      executePrompt: async () => ({ queuedPromptId: "p" }),
    });
    bridge.attachScheduler(scheduler);
    bridge.handleThreadCreate({
      id: THREAD_ID, guildId: GUILD_ID, parentId: CHANNEL_ID, ownerId: USER, name: "thread", type: 11,
      archived: false, locked: false, autoArchiveDuration: 1440,
    });
    let seq = 0;
    const say = (userId: string, text: string, extra: Partial<DiscordEventRecord> = {}) => {
      const id = `6000000000000${String(++seq).padStart(5, "0")}`;
      bridge.handleEvent({
        id, guild_id: GUILD_ID, channel_id: CHANNEL_ID,
        author: { id: userId, username: "tester", global_name: null, bot: false },
        content: `<@${BOT_ID}> ${text}`, timestamp: "2026-01-01T00:00:00.000Z", reply_to_message_id: null,
        mentions_bot: true, attachments: [], embed_count: 0, ...extra,
      }, BOT_ID);
      return id;
    };
    const until = async (done: () => boolean) => {
      for (let i = 0; !done(); i++) {
        if (i > 500) throw new Error("timed out");
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const ask = async (userId: string, text: string, extra?: Partial<DiscordEventRecord>) => {
      const id = say(userId, text, extra);
      await until(() => sent.some((m) => m.reply === id));
      return sent.find((m) => m.reply === id)!;
    };
    const cleanup = () => {
      scheduler.stop();
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    };
    return { bridge, scheduler, sent, nuked, runs, say, ask, until, cleanup };
  }

  it("keeps the main channel safe from a user's !nuke and other people's threads closed", async () => {
    const t = await setup();
    try {
      assert.equal((await t.ask(USER, "!nuke")).content, "⛔ Only admins can do that.");
      assert.deepEqual(t.nuked, []);
      t.say(ADMIN, "!nuke");
      await t.until(() => t.nuked.length === 1);
      for (const text of ["!stop", "!queue do this", "hello"]) {
        assert.match((await t.ask(ADMIN, text, { channel_id: THREAD_ID })).content, /Only the thread creator.*!queue @name/, text);
      }
      assert.deepEqual(t.runs, []);
    } finally {
      t.cleanup();
    }
  });

  it("lets admins write in anyone's chat with !say, with that chat's access and without interrupting it", async () => {
    const t = await setup();
    const replyTo = (id: string) => t.sent.find((m) => m.reply === id && m.content.endsWith("done"));
    try {
      const inThread = t.say(ADMIN, "!say what's going on here?", { channel_id: THREAD_ID });
      await t.until(() => Boolean(replyTo(inThread)));
      assert.equal(replyTo(inThread)!.channel, THREAD_ID);
      assert.equal(t.runs[0].restricted, true);
      assert.match(t.runs[0].prompt, new RegExp(`from an admin[^\\n]*user_id ${USER}[\\s\\S]*user_id="${ADMIN}" role="user"[^\\n]*\\nwhat's going on here\\?`));

      t.say(USER, "HOLD this", { channel_id: THREAD_ID });
      await t.until(() => t.runs.length === 2);
      assert.doesNotMatch(t.runs[1].prompt, /from an admin/);
      const notice = await t.ask(ADMIN, `!say <#${THREAD_ID}> check the logs @everyone`);
      assert.match(notice.content, new RegExp(`Sent to <#${THREAD_ID}>.*after`));
      const anchor = t.sent.find((m) => m.channel === THREAD_ID && m.content.includes("check the logs"))!;
      assert.deepEqual([anchor.pinged, anchor.content.startsWith(`💬 <@${ADMIN}>\n`)], [false, true]);
      assert.deepEqual([t.runs.length, t.runs[1].aborted], [2, false], "the owner's reply keeps running");
      t.say(ADMIN, `!stop <@${USER}>`);
      await t.until(() => t.runs.length === 3);
      assert.match(t.runs[2].prompt, /check the logs/);
      assert.match(t.runs[2].prompt, new RegExp(`channel_id="${THREAD_ID}"`));

      const main = t.say(ADMIN, `!say <@${USER}> hello`);
      await t.until(() => Boolean(replyTo(main)));
      assert.deepEqual([replyTo(main)!.channel, t.runs[3].restricted], [CHANNEL_ID, true]);

      assert.match((await t.ask(ADMIN, `!say <#${GUILD_ID}> hello`)).content, /don't have a chat in/);
      assert.match((await t.ask(ADMIN, `!say <#${THREAD_ID}>`)).content, /^Usage/);
      assert.equal((await t.ask(USER, `!say <@${ADMIN}> hello`)).content, "⛔ Only admins can do that.");
      assert.equal(t.runs.length, 4);
    } finally {
      t.cleanup();
    }
  });

  it("pings everyone in the main channel when a full restart has to wait, and says how it ended", async () => {
    const t = await setup();
    try {
      const [everyone, since, reason] = [`<@${ADMIN}> <@${USER}>`, Date.now() - 9.2 * 3_600_000, "New voice\nsettings for @everyone"];
      await t.bridge.announceRestart({ kind: "waiting", until: 1_800_000_000_000, reason, channelId: THREAD_ID });
      await t.bridge.announceRestart({ kind: "cancelled", cause: "Chats stayed busy", reason });
      await t.bridge.announceRestart({ kind: "done", mode: "full", reason });
      await t.bridge.announceRestart({ kind: "done", mode: "quick" });
      assert.equal(await t.bridge.announceRestart({ kind: "back", since }), true);
      assert.deepEqual(t.sent.map((m) => m.channel), Array(5).fill(CHANNEL_ID));
      assert.ok(t.sent.every((m) => m.pinged));
      const reasonLine = "Reason: New voice settings for @\u200beveryone";
      assert.deepEqual(t.sent.map((m) => m.content.replace(/<t:\d+:T>/, "<now>")), [
        `🔄 **Full restart waiting** · ${everyone}\n${reasonLine}\n-# Please hold off on new requests until it's done. Cancels at <t:1800000000:t> if chats are still busy`,
        `⚠️ **Full restart cancelled**\n${reasonLine}\n-# Chats stayed busy`,
        `✅ **Full restart done**\n${reasonLine}\n-# Messages sent around <now> may be lost`,
        "✅ **Teto quick restarted**\n-# Messages sent around <now> may be lost",
        `🔌 **Teto is back online** · ${everyone}\n-# Offline for about 9 hours, since <t:${Math.floor(since / 1000)}:f>. If a message didn't get an answer, please send it again`,
      ]);
    } finally {
      t.cleanup();
    }
  });

  it("holds only queued messages for a full restart, and still answers direct ones", async () => {
    const t = await setup();
    try {
      t.say(USER, "HOLD running");
      await t.until(() => t.runs.length === 1);
      t.say(USER, "!queue later");
      t.bridge.setHolding(true);
      assert.equal(t.bridge.canRestartFully(), false);
      assert.match((await t.ask(USER, "direct")).content, /done/);
      assert.equal(t.runs[0].aborted, true, "a direct message interrupts as usual");
      assert.match((await t.ask(ADMIN, "another chat")).content, /done/);
      await t.until(() => t.bridge.canRestartFully());
      assert.equal(t.runs.length, 3, "the queued message waits");

      t.bridge.setHolding(false);
      await t.until(() => t.runs.length === 4);
      assert.match(t.runs[3].prompt, /later/);
    } finally {
      t.cleanup();
    }
  });

  it("runs a user's thread with the user's access, even when an admin hands work to it", async () => {
    const t = await setup();
    try {
      await t.bridge.handoffToThread({ ownerUserId: ADMIN, threadId: THREAD_ID, prompt: "from admin" });
      await t.bridge.waitForIdle();
      await t.ask(ADMIN, "own chat");
      assert.deepEqual(t.runs.map((r) => r.restricted), [true, false]);
      assert.match(t.runs[0].prompt, new RegExp(`from an admin[^\\n]*user_id ${USER}[\\s\\S]*from="Boss \\(@boss\\)" user_id="${ADMIN}"`));
      assert.doesNotMatch(t.runs[1].prompt, /from an admin/);
    } finally {
      t.cleanup();
    }
  });

  it("doesn't count a chat with a side question as ready for a full restart", async () => {
    const t = await setup();
    try {
      assert.equal(t.bridge.canRestartFully(), true);
      t.say(USER, "!ask HOLD this");
      assert.equal(t.bridge.canRestartFully(), false);
    } finally {
      t.cleanup();
    }
  });

  it("lets an admin change a user's model and stop their replies everywhere, but not the reverse", async () => {
    const t = await setup();
    try {
      const changed = await t.ask(ADMIN, `!model user <@${USER}> other-model`);
      assert.match(changed.content, new RegExp(`<@${USER}>'s main chat[\\s\\S]*other-model`));
      assert.equal(changed.pinged, false);
      assert.match((await t.ask(USER, `!model user <@${ADMIN}> other-model`)).content, /^⛔/);

      // Inside the user's thread it's about that thread. For someone else, it's still their main chat.
      const inThread = { channel_id: THREAD_ID };
      const shown = await t.ask(ADMIN, `!model <@${USER}>`, inThread);
      assert.match(shown.content, new RegExp(`<@${USER}>'s thread[\\s\\S]*this thread[\\s\\S]*Model: \`default-model\``));
      assert.match((await t.ask(ADMIN, `!model <@${USER}> other-model`, inThread)).content, /'s thread[\s\S]*other-model/);
      assert.match((await t.ask(USER, "!model", inThread)).content, /Model: `other-model`/);
      assert.match((await t.ask(ADMIN, `!model <@${USER}> default-model`, inThread)).content, /'s thread/);
      assert.match((await t.ask(USER, "!model")).content, /Model: `other-model`/, "the main chat keeps its own model");
      assert.match((await t.ask(ADMIN, `!model <@${ADMIN}>`, inThread)).content, /'s main chat/);

      t.say(USER, "HOLD main");
      t.say(USER, "HOLD thread", { channel_id: THREAD_ID });
      t.say(ADMIN, "HOLD admin");
      await t.until(() => t.runs.length === 3);
      const runs = ["HOLD main", "HOLD thread", "HOLD admin"].map((text) => t.runs.find((r) => r.prompt.includes(text))!);
      assert.deepEqual(runs.map((r) => r.model), ["other-model", "default-model", "default-model"], "threads keep their own model");

      assert.match((await t.ask(USER, `!stop user <@${ADMIN}>`)).content, /^⛔/);
      assert.match((await t.ask(ADMIN, `!stop user <@${USER}>`)).content, /Stopped 2 replies/);
      await t.until(() => t.runs.filter((r) => r.aborted).length === 2);
      assert.deepEqual(runs.map((r) => r.aborted), [true, true, false]);
      assert.match((await t.ask(ADMIN, "!stop user <@777777777777777777>")).content, /isn't set up in Teto/);
    } finally {
      t.cleanup();
    }
  });

  it("lets an admin see and clear a user's queue from inside the user's thread, but not the reverse", async () => {
    const t = await setup();
    try {
      const inThread = { channel_id: THREAD_ID };
      t.say(USER, "HOLD thread", inThread);
      t.say(USER, "HOLD main");
      t.say(ADMIN, "HOLD admin");
      await t.until(() => t.runs.length === 3);
      t.say(USER, "!queue thread task", inThread);
      t.say(USER, "!queue main task");
      t.say(ADMIN, "!queue admin task");

      const here = await t.ask(ADMIN, `!queue <@${USER}>`, inThread);
      assert.match(here.content, /\(1\)\*\*\n1\. `thread task`/, "inside their thread it's only about that thread");
      const list = await t.ask(ADMIN, `!queue user <@${USER}>`);
      for (const part of [`Queued messages from <@${USER}> (2)`, `main task\` in <#${CHANNEL_ID}>`, `thread task\` in <#${THREAD_ID}>`]) assert.ok(list.content.includes(part), part);
      assert.equal(list.pinged, false);
      assert.match((await t.ask(USER, `!queue user <@${ADMIN}>`)).content, /^⛔/);
      assert.match((await t.ask(USER, `!queue user <@${ADMIN}> clear`)).content, /^⛔/);

      assert.match((await t.ask(ADMIN, `!queue <@${USER}> clear`, inThread)).content, /Cleared 1 queued message /);
      assert.match((await t.ask(USER, "!queue list", inThread)).content, /empty/);
      assert.match((await t.ask(USER, "!queue list")).content, /main task/);
      assert.match((await t.ask(ADMIN, `!queue <@${USER}> clear`)).content, /Cleared 1 queued message /);
      assert.match((await t.ask(ADMIN, "!queue list")).content, /admin task/);
      const holds = (text: string) => t.runs.find((r) => r.prompt.includes(text))!;
      assert.match((await t.ask(ADMIN, `!stop <@${USER}>`, inThread)).content, /^⏹ Stopped\./);
      await t.until(() => holds("HOLD thread").aborted);
      assert.equal(holds("HOLD main").aborted, false);
      assert.match((await t.ask(ADMIN, `!stop <@${USER}>`, inThread)).content, /Nothing is currently running in this thread/);
      assert.match((await t.ask(ADMIN, `!stop <@${USER}>`)).content, /Stopped 1 reply/);
      assert.equal(t.runs.length, 3, "nothing cleared ever runs");
    } finally {
      t.cleanup();
    }
  });

  it("never reveals another person's schedule, while admins can list and delete it", async () => {
    const t = await setup();
    try {
      const create = (actor: Actor) =>
        t.scheduler.createTask({
          name: `task of ${actor.role}`, channel_id: CHANNEL_ID, action_kind: "message", payload: "hi",
          schedule_kind: "once", run_at: new Date(Date.now() + 3_600_000).toISOString(),
        }, actor);
      const [adminTask, userTask] = [await create(admin), await create(user)];
      const refused = await t.ask(USER, `!schedule delete ${adminTask.id}`);
      assert.equal(refused.content, (await t.ask(USER, "!schedule delete sch_missing")).content);
      const own = (await t.ask(USER, "!schedule")).content;
      assert.ok(own.includes(userTask.id) && !own.includes(adminTask.id));
      const all = await t.ask(ADMIN, "!schedule all");
      assert.ok(all.content.includes(userTask.id) && all.content.includes(adminTask.id));
      assert.equal(all.pinged, false, "listing other people doesn't ping them");
      assert.match((await t.ask(ADMIN, `!schedule delete ${userTask.id}`)).content, /Deleted schedule/);
      assert.equal(t.scheduler.getTask(userTask.id), null);
    } finally {
      t.cleanup();
    }
  });
});
