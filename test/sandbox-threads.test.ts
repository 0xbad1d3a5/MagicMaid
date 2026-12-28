import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridge, CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import type { CopilotBridgeConfig } from "../dist/core/config.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { Scheduler } from "../dist/scheduler/scheduler.js";
import { createTestBridge, removeTestDir, until, type FakePrompt } from "./support/fake-copilot.ts";

const BOT = "999999999999999999";
const ADMIN = "111111111111111111";
const GUILD = "333333333333333333";
const CHANNEL = "444444444444444444";
const ADMIN_THREAD = "555555555555555555";

/** An admin with a normal thread, and Teto with real access rules around a fake Copilot. */
async function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "teto-sandbox-threads-"));
  let seq = 0;
  const newId = () => `70000000000000${String(++seq).padStart(4, "0")}`;
  const sent: Array<{ id: string; channel: string; content: string; replyTo?: string }> = [];
  const threads: Array<{ id: string; parent: string; name: string }> = [];
  const deleted: string[] = [];
  const client = {
    sendMessage: async (channel: string, content: string, options: { replyToMessageId?: string } = {}) => {
      const message = { id: newId(), channel, content, replyTo: options.replyToMessageId };
      sent.push(message);
      return message;
    },
    editMessage: async (_channel: string, id: string) => ({ id }),
    deleteMessage: async () => ({ deleted: true }),
    createThread: async (parent: string, { name }: { name: string }) => {
      threads.push({ id: newId(), parent, name });
      return threads.at(-1)!;
    },
    deleteChannel: async (id: string) => void deleted.push(id),
    getMessages: async () => ({ messages: [] }),
    addReaction: async () => {},
    triggerTyping: async () => {},
  } as unknown as CopilotBridgeDiscordClient;
  const runs: FakePrompt[] = [];
  const jobAccess: string[] = [];
  const start = async () => {
    const bridge = await createTestBridge({
      client,
      config: {
        enabled: true, allowedUserIds: [ADMIN], userRoles: { [ADMIN]: "admin" }, channelIds: [CHANNEL], mentionsOnly: true,
        sessionIdFilePath: path.join(dir, "copilot-session-id"), settingsFilePath: path.join(dir, "settings.json"), cwd: dir,
        allowAll: true, allowAllTools: true, timeoutMs: 0, progressIntervalMs: 5_000, maxQueueSize: 10, jobsEnabled: true,
        adminInstructionsDir: path.join(dir, "private"), httpBaseUrl: "http://127.0.0.1:1", nukeSummaryEnabled: false,
        sandboxMemory: "1536m", sandboxCpus: "1", sandboxPidsLimit: 300, sandboxDiskLimitMb: 500,
      } as unknown as CopilotBridgeConfig,
      copilot: (request) => (runs.push(request), `done ${runs.length}`),
      jobExecutorFactory: (_userId, owner) => {
        jobAccess.push(owner.permissions.sandboxMode);
        return {
          kind: owner.role === "user" ? "docker" : "powershell",
          runDirFor: (id: string) => id,
          launch: async () => ({ state: "running", runDir: "", pid: 1, stdout: "", stderr: "", exitCode: null }),
          stop: async () => "",
        } as never;
      },
    });
    const scheduler = new Scheduler({
      storeFilePath: path.join(dir, "schedules.json"),
      getUserRole: (id) => bridge.getUserRole(id),
      roleIn: (id, channel) => bridge.roleIn(id, channel),
      resolveChannelInfo: (id) => bridge.resolveScheduleChannelInfo(id),
      isChannelAllowed: () => true,
      executeMessage: async () => {},
      executePrompt: (task) => bridge.executeScheduledPrompt(task),
    });
    bridge.attachScheduler(scheduler);
    return { bridge, scheduler };
  };
  const say = (bridge: CopilotBridge, content: string, channel = CHANNEL) =>
    bridge.handleEvent(
      {
        id: newId(), guild_id: GUILD, channel_id: channel, author: { id: ADMIN, username: "owner", global_name: null, bot: false },
        content: `<@${BOT}> ${content}`, timestamp: new Date().toISOString(), reply_to_message_id: null, mentions_bot: true, attachments: [], embed_count: 0,
      } as DiscordEventRecord,
      BOT,
    );
  const first = await start();
  first.bridge.handleThreadCreate({
    id: ADMIN_THREAD, guildId: GUILD, parentId: CHANNEL, ownerId: ADMIN, name: "work", type: 11,
    archived: false, locked: false, autoArchiveDuration: 1440,
  });
  return { ...first, dir, sent, threads, deleted, runs, jobAccess, start, say };
}

function assertSandboxed({ spec }: FakePrompt): void {
  assert.equal(spec.restricted, true);
  assert.deepEqual([spec.allowAll, spec.allowAllTools, spec.autoApprovePermissions], [false, false, false]);
  assert.ok(spec.availableTools!.length > 0 && !spec.availableTools!.some((tool) => /shell|discord/.test(tool)), "only sandbox tools");
  assert.deepEqual(spec.mcpServers!.map((server) => server.name).sort(), ["sandbox", "teto"]);
  assert.equal(spec.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS, undefined);
}

describe("!thread", () => {
  it("opens a normal thread for whoever asked, next to the one it's used in", async () => {
    const t = await setup();
    const { bridge } = t;
    try {
      t.say(bridge, "!thread  Trip to\nJapan", ADMIN_THREAD);
      await until(() => t.sent.some((m) => m.channel === ADMIN_THREAD && m.content.includes(`<#${t.threads[0]?.id}>`)), "the link");
      const [thread] = t.threads;
      assert.deepEqual([thread.parent, thread.name], [CHANNEL, "Trip to Japan"]);
      const entry = bridge.getThreadSessions().find((s) => s.thread_id === thread.id)!;
      assert.deepEqual([entry.owner_user_id, entry.sandboxed, t.runs.length], [ADMIN, undefined, 0]);

      t.say(bridge, "hello", thread.id);
      await until(() => t.runs.length === 1, "the first request in it");
      assert.equal(t.runs[0].workerKey, `thread:${thread.id}`);
      assert.equal(t.runs[0].spec.allowAll, true);
    } finally {
      bridge.stop();
      await removeTestDir(t.dir);
    }
  });
});

describe("!thread delete", () => {
  it("deletes the thread it's in or the one that's named, but keeps pinned and scheduled ones", async () => {
    const t = await setup();
    const { bridge, scheduler } = t;
    const answer = async (command: string, channel?: string) => {
      const before = t.sent.length;
      t.say(bridge, command, channel);
      await until(() => t.sent.length > before, `an answer to ${command}`);
      return t.sent.at(-1)!.content;
    };
    try {
      await answer("!pin", ADMIN_THREAD);
      assert.match(await answer("!thread delete", ADMIN_THREAD), /pinned/);
      await answer("!unpin", ADMIN_THREAD);
      const owner = bridge.chatForToken(bridge.chatTokenFor(`thread:${ADMIN_THREAD}`, ADMIN)!)!.actor;
      const task = await scheduler.createTask(
        { name: "task", channel_id: ADMIN_THREAD, action_kind: "message", schedule_kind: "interval", every_ms: 86_400_000, payload: "hi" }, owner,
      );
      assert.match(await answer(`!thread delete <#${ADMIN_THREAD}>`), /scheduled tasks/);
      assert.deepEqual(t.deleted, []);

      scheduler.deleteTask(task.id, owner);
      assert.match(await answer(`!thread delete <#${ADMIN_THREAD}>`), /Deleted \*\*work\*\*/);
      t.say(bridge, "!thread delete", ADMIN_THREAD);
      await until(() => t.deleted.length === 2, "the second delete");
      assert.deepEqual(t.deleted, [ADMIN_THREAD, ADMIN_THREAD]);
    } finally {
      scheduler.stop();
      bridge.stop();
      await removeTestDir(t.dir);
    }
  });
});

describe("!sandbox", () => {
  it("opens a thread that stays in the sandbox, also after a restart and !nuke, and leaves other chats alone", async () => {
    const t = await setup();
    let { bridge } = t;
    try {
      assert.deepEqual(bridge.getSandboxes().map((sandbox) => sandbox.userId), [ADMIN], "it's permanent, so it's always in the status");
      t.say(bridge, "!sandbox what does this repo do?", ADMIN_THREAD);
      await until(() => t.runs.length === 1, "the sandboxed request");
      await bridge.waitForIdle();
      const [thread] = t.threads;
      assert.deepEqual([thread.parent, thread.name], [CHANNEL, "❒ what does this repo do?"]);
      const anchor = t.sent.find((m) => m.channel === thread.id)!;
      assert.match(anchor.content, /what does this repo do\?/);
      assert.ok(t.sent.some((m) => m.channel === thread.id && m.content.endsWith("done 1") && m.replyTo === anchor.id));
      assert.ok(t.sent.some((m) => m.channel === ADMIN_THREAD && m.content.includes(`<#${thread.id}>`)));
      assert.equal(t.runs[0].workerKey, `thread:${thread.id}`);
      assertSandboxed(t.runs[0]);
      assert.match(t.runs[0].prompt, /isolated Linux Docker sandbox.*Limits.*: 1\.5 GB memory, 1 CPU core, 300 processes.*, 500 MB disk in \/workspace, 256 MB in \/tmp/);

      bridge.stop();
      ({ bridge } = await t.start());
      t.say(bridge, "and now?", thread.id);
      await until(() => t.runs.length === 2, "the follow-up");
      await bridge.waitForIdle();
      assert.equal(bridge.roleIn(ADMIN, thread.id), "user");

      t.say(bridge, "!nuke", thread.id);
      await until(() => t.threads.length === 2 && bridge.getThreadSessions().some((s) => s.thread_id === t.threads[1].id), "the fresh thread");
      t.say(bridge, "still there?", t.threads[1].id);
      await until(() => t.runs.length === 3, "the request after !nuke");
      assertSandboxed(t.runs[2]);

      for (const channel of [CHANNEL, ADMIN_THREAD]) t.say(bridge, "normal work", channel);
      await until(() => t.runs.length === 5, "the normal requests");
      for (const { spec, prompt } of t.runs.slice(3)) {
        assert.doesNotMatch(prompt, /Environment note/);
        assert.equal(spec.allowAll, true);
        assert.ok(spec.mcpServers!.some((server) => "url" in server), "it still has the Discord tools");
      }
    } finally {
      bridge.stop();
      await removeTestDir(t.dir);
    }
  });

  it("keeps a sandboxed Copilot away from everything that runs with full access", async () => {
    const t = await setup();
    const { bridge, scheduler } = t;
    try {
      t.say(bridge, "!sandbox look around");
      await until(() => t.runs.length === 1, "the sandboxed request");
      await bridge.waitForIdle();
      const thread = t.threads[0].id;
      const { actor } = bridge.chatForToken(bridge.chatTokenFor(`thread:${thread}`, ADMIN)!)!;
      assert.deepEqual(actor, { userId: ADMIN, role: "user" });
      const owner = bridge.chatForToken(bridge.chatTokenFor(`thread:${ADMIN_THREAD}`, ADMIN)!)!.actor;
      assert.equal(owner.role, "admin");

      const task = (channel_id: string) =>
        ({ name: "task", channel_id, action_kind: "prompt", schedule_kind: "interval", every_ms: 86_400_000, payload: "do it" }) as const;
      const mine = await scheduler.createTask(task(ADMIN_THREAD), owner);
      const main = await scheduler.createTask(task(CHANNEL), owner);
      for (const channel of [ADMIN_THREAD, CHANNEL]) await assert.rejects(scheduler.createTask(task(channel), actor), /sandbox threads/);
      const own = await scheduler.createTask(task(thread), actor);
      assert.deepEqual(scheduler.listTasks(actor).map((s) => s.id), [own.id]);
      for (const { id } of [mine, main]) {
        assert.throws(() => scheduler.deleteTask(id, actor), /not found/);
        await assert.rejects(scheduler.runTaskNow(id, actor), /not found/);
      }
      assert.equal(scheduler.listTasks(owner).length, 3, "the owner still sees all of them");
      await scheduler.runTaskNow(own.id, owner);
      await until(() => t.runs.length === 2, "the scheduled run");
      assertSandboxed(t.runs[1]);

      const run = (lane: string, job_id: string) =>
        bridge.handleJobsApi(bridge.chatTokenFor(`thread:${lane}`, ADMIN)!, "run", { command: "secret command", job_id });
      assert.equal((await run(thread, "jsandbox1")).status, 200);
      assert.equal((await run(ADMIN_THREAD, "jadmin001")).status, 200);
      assert.deepEqual(t.jobAccess, ["docker", "none"], "commands run where the chat's Copilot may work");
      const guessed = await run(thread, "jadmin001");
      assert.equal(guessed.status, 409);
      assert.doesNotMatch(JSON.stringify(guessed.body), /secret command/);
    } finally {
      scheduler.stop();
      bridge.stop();
      await removeTestDir(t.dir);
    }
  });

  it("refuses to run a schedule in a thread Teto no longer knows", async () => {
    const t = await setup();
    try {
      t.say(t.bridge, "!sandbox look around");
      await until(() => t.runs.length === 1, "the sandboxed request");
      await t.bridge.waitForIdle();
      const channel_id = t.threads[0].id;
      const task = await t.scheduler.createTask(
        { name: "task", channel_id, action_kind: "prompt", schedule_kind: "interval", every_ms: 86_400_000, payload: "do it" },
        { userId: ADMIN, role: "admin" },
      );
      t.scheduler.stop();
      t.bridge.stop();
      const file = path.join(t.dir, "copilot-thread-sessions.json");
      const saved = JSON.parse(readFileSync(file, "utf8"));
      delete saved.threads[channel_id];
      writeFileSync(file, JSON.stringify(saved));
      const next = await t.start();
      await next.scheduler.runTaskNow(task.id, { userId: ADMIN, role: "admin" }).catch(() => {});
      await next.bridge.waitForIdle();
      assert.equal(t.runs.length, 1);
      assert.match(next.scheduler.getTask(task.id)?.last_error ?? "", /no longer know this thread/);
      next.scheduler.stop();
      next.bridge.stop();
    } finally {
      await removeTestDir(t.dir);
    }
  });
});
