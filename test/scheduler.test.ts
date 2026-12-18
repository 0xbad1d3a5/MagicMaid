import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridgeConfig, DiscordMcpConfig } from "../dist/config.js";
import {
  CopilotBridge,
  type CopilotBridgeDiscordClient,
  type CopilotCliRunRequest,
  type CopilotCliRunResult,
} from "../dist/bridge/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { startDiscordHttpServer } from "../dist/http.js";
import {
  computeNextRunIso,
  Scheduler,
  SchedulerPermissionError,
  SchedulerValidationError,
  type ScheduledTask,
} from "../dist/scheduler/scheduler.js";

const BOT_ID = "999999999999999999";
const ADMIN_ID = "111111111111111111";
const USER_ID = "222222222222222222";
const OTHER_USER_ID = "222222222222222223";
const GUILD_ID = "333333333333333333";
const CHANNEL_ID = "444444444444444444";
const NEW_CHANNEL_ID = "444444444444444499";
const THREAD_ID = "555555555555555551";
const NEW_THREAD_ID = "555555555555555599";
const USER_THREAD_ID = "555555555555555552";

function makeEvent(
  id: string,
  content: string,
  overrides: Partial<DiscordEventRecord> = {},
): DiscordEventRecord {
  return {
    id,
    guild_id: GUILD_ID,
    channel_id: CHANNEL_ID,
    author: {
      id: ADMIN_ID,
      username: "admin",
      global_name: "Admin",
      bot: false,
    },
    content,
    timestamp: new Date().toISOString(),
    reply_to_message_id: null,
    mentions_bot: true,
    attachments: [],
    embed_count: 0,
    ...overrides,
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createBridgeConfig(tmpDir: string, overrides: Partial<CopilotBridgeConfig> = {}): CopilotBridgeConfig {
  return {
    enabled: true,
    mode: "cli",
    allowedUserIds: [ADMIN_ID, USER_ID],
    userRoles: { [ADMIN_ID]: "admin", [USER_ID]: "user" },
    channelIds: [CHANNEL_ID],
    mentionsOnly: true,
    sessionIdFilePath: path.join(tmpDir, "session-id"),
    sessionsFilePath: path.join(tmpDir, "sessions.json"),
    activeProgressFilePath: path.join(tmpDir, "active-progress.json"),
    pendingNukesFilePath: path.join(tmpDir, "pending-nukes.json"),
    schedulesFilePath: path.join(tmpDir, "schedules.json"),
    sandboxRootDir: path.join(tmpDir, "sandboxes"),
    sandboxMode: "none",
    settingsFilePath: path.join(tmpDir, "settings.json"),
    cwd: tmpDir,
    allowAll: false,
    allowAllTools: true,
    timeoutMs: 0,
    progressIntervalMs: 0,
    maxQueueSize: 20,
    interruptOnNewMessage: true,
    ...overrides,
  };
}

describe("Scheduler core (one-shot, interval, cron, persistence, misfire, permissions)", () => {
  it("validates cron + IANA timezone and enforces minimum recurring interval", () => {
    const baseMs = Date.parse("2026-12-16T08:00:00.000Z");
    const nextIso = computeNextRunIso(
      { schedule_kind: "cron", cron: "30 9 * * 1-5", timezone: "America/Los_Angeles" },
      baseMs,
      60_000,
    );
    // 09:30 PST (UTC-8 in Dec) = 17:30 UTC on 2026-12-16 (Wednesday)
    assert.equal(nextIso, "2026-12-16T17:30:00.000Z");

    assert.throws(
      () =>
        computeNextRunIso(
          { schedule_kind: "cron", cron: "0 9 * * *", timezone: "Mars/Olympus" },
          baseMs,
          60_000,
        ),
      SchedulerValidationError,
    );

    assert.throws(
      () => computeNextRunIso({ schedule_kind: "interval", every_ms: 5_000 }, baseMs, 60_000),
      SchedulerValidationError,
    );
  });

  it("fires one-shot and interval tasks, auto-deletes one-shot on completion, and persists atomically", async () => {
    const tmpDir = makeTempDir("magic-maid-sched-");
    const storeFilePath = path.join(tmpDir, "schedules.json");
    const firedMessages: ScheduledTask[] = [];
    const threadCountEvents: Array<{ threadId: string; count: number }> = [];

    const scheduler = new Scheduler({
      storeFilePath,
      minIntervalMs: 40,
      getUserRole: (uid) => (uid === ADMIN_ID ? "admin" : uid === USER_ID ? "user" : null),
      isChannelAllowed: (cid) => cid === CHANNEL_ID || cid === THREAD_ID,
      resolveChannelInfo: async (cid) =>
        cid === THREAD_ID
          ? { guildId: GUILD_ID, isThread: true, parentChannelId: CHANNEL_ID, ownerUserId: ADMIN_ID }
          : { guildId: GUILD_ID, isThread: false, parentChannelId: null, ownerUserId: null },
      executeMessage: async (task) => {
        firedMessages.push(task);
      },
      executePrompt: async () => {},
      onThreadScheduleCountChanged: (threadId, count) => {
        threadCountEvents.push({ threadId, count });
      },
    });

    try {
      scheduler.start();

      const onceTask = await scheduler.createTask(
        {
          name: "Quick reminder",
          channel_id: THREAD_ID,
          action_kind: "message",
          payload: "Tea is ready!",
          schedule_kind: "once",
          run_at: new Date(Date.now() + 60).toISOString(),
        },
        { userId: ADMIN_ID, role: "admin" },
      );

      assert.equal(onceTask.thread_id, THREAD_ID);
      assert.equal(scheduler.hasActiveScheduleForThread(THREAD_ID), true);
      assert.deepEqual(threadCountEvents, [{ threadId: THREAD_ID, count: 1 }]);

      await new Promise((r) => setTimeout(r, 180));

      assert.equal(firedMessages.length, 1);
      assert.equal(firedMessages[0].payload, "Tea is ready!");
      // One-shot auto-deleted and thread count dropped to 0 (auto-unpin trigger!)
      assert.equal(scheduler.getTask(onceTask.id), null);
      assert.equal(scheduler.hasActiveScheduleForThread(THREAD_ID), false);
      assert.deepEqual(threadCountEvents, [
        { threadId: THREAD_ID, count: 1 },
        { threadId: THREAD_ID, count: 0 },
      ]);

      // Create an interval task and verify persistence on disk
      const recurring = await scheduler.createTask(
        {
          name: "Heartbeat",
          channel_id: CHANNEL_ID,
          action_kind: "message",
          payload: "Ping!",
          schedule_kind: "interval",
          every_ms: 80,
        },
        { userId: ADMIN_ID, role: "admin" },
      );

      const disk = JSON.parse(readFileSync(storeFilePath, "utf8")) as { tasks: ScheduledTask[] };
      assert.equal(disk.tasks.length, 1);
      assert.equal(disk.tasks[0].id, recurring.id);

      await new Promise((r) => setTimeout(r, 130));
      assert.ok(firedMessages.some((m) => m.id === recurring.id));
    } finally {
      scheduler.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles startup misfire policy: runs overdue run_once within grace and skips recurring/stale tasks", async () => {
    const tmpDir = makeTempDir("magic-maid-misfire-");
    const storeFilePath = path.join(tmpDir, "schedules.json");
    const nowMs = Date.parse("2026-12-16T12:00:00.000Z");

    const seedTasks: ScheduledTask[] = [
      {
        id: "sch_runonce1",
        name: "Recent missed reminder",
        owner_user_id: ADMIN_ID,
        guild_id: GUILD_ID,
        channel_id: CHANNEL_ID,
        thread_id: null,
        parent_channel_id: null,
        action_kind: "message",
        session_mode: "current",
        dm_owner: true,
        payload: "Catch up!",
        schedule_kind: "once",
        run_at: new Date(nowMs - 5 * 60_000).toISOString(),
        every_ms: null,
        cron: null,
        timezone: null,
        misfire_policy: "run_once",
        next_run_at: new Date(nowMs - 5 * 60_000).toISOString(),
        last_run_at: null,
        last_error: null,
        run_count: 0,
        created_at: new Date(nowMs - 10 * 60_000).toISOString(),
        updated_at: new Date(nowMs - 10 * 60_000).toISOString(),
      },
      {
        id: "sch_stale001",
        name: "Ancient expired reminder",
        owner_user_id: ADMIN_ID,
        guild_id: GUILD_ID,
        channel_id: CHANNEL_ID,
        thread_id: null,
        parent_channel_id: null,
        action_kind: "message",
        session_mode: "current",
        dm_owner: true,
        payload: "Too late!",
        schedule_kind: "once",
        run_at: new Date(nowMs - 48 * 60 * 60_000).toISOString(),
        every_ms: null,
        cron: null,
        timezone: null,
        misfire_policy: "run_once",
        next_run_at: new Date(nowMs - 48 * 60 * 60_000).toISOString(),
        last_run_at: null,
        last_error: null,
        run_count: 0,
        created_at: new Date(nowMs - 50 * 60 * 60_000).toISOString(),
        updated_at: new Date(nowMs - 50 * 60 * 60_000).toISOString(),
      },
      {
        id: "sch_recur001",
        name: "Skipped interval",
        owner_user_id: ADMIN_ID,
        guild_id: GUILD_ID,
        channel_id: CHANNEL_ID,
        thread_id: null,
        parent_channel_id: null,
        action_kind: "message",
        session_mode: "current",
        dm_owner: true,
        payload: "Periodic",
        schedule_kind: "interval",
        run_at: null,
        every_ms: 600_000,
        cron: null,
        timezone: null,
        misfire_policy: "skip",
        next_run_at: new Date(nowMs - 30 * 60_000).toISOString(),
        last_run_at: null,
        last_error: null,
        run_count: 0,
        created_at: new Date(nowMs - 60 * 60_000).toISOString(),
        updated_at: new Date(nowMs - 60 * 60_000).toISOString(),
      },
    ];
    writeFileSync(storeFilePath, JSON.stringify({ version: 1, tasks: seedTasks }, null, 2), "utf8");

    const fired: string[] = [];
    const scheduler = new Scheduler({
      storeFilePath,
      now: () => nowMs,
      misfireGraceMs: 24 * 60 * 60_000,
      getUserRole: (uid) => (uid === ADMIN_ID ? "admin" : null),
      isChannelAllowed: () => true,
      executeMessage: async (t) => {
        fired.push(t.id);
      },
      executePrompt: async () => {},
    });

    try {
      scheduler.start();
      await new Promise((r) => setTimeout(r, 30));

      assert.deepEqual(fired, ["sch_runonce1"]);
      assert.equal(scheduler.getTask("sch_runonce1"), null);
      assert.equal(scheduler.getTask("sch_stale001"), null);
      const recurring = scheduler.getTask("sch_recur001");
      assert.ok(recurring);
      assert.equal(recurring.next_run_at, new Date(nowMs + 600_000).toISOString());
    } finally {
      scheduler.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces non-admin role scoping: users only manage their own schedules, channels, and threads", async () => {
    const tmpDir = makeTempDir("magic-maid-perm-");
    const storeFilePath = path.join(tmpDir, "schedules.json");

    const scheduler = new Scheduler({
      storeFilePath,
      getUserRole: (uid) =>
        uid === ADMIN_ID ? "admin" : uid === USER_ID || uid === OTHER_USER_ID ? "user" : null,
      isChannelAllowed: (cid, parent) =>
        cid === CHANNEL_ID || parent === CHANNEL_ID,
      resolveChannelInfo: async (cid) => {
        if (cid === THREAD_ID) {
          return { guildId: GUILD_ID, isThread: true, parentChannelId: CHANNEL_ID, ownerUserId: ADMIN_ID };
        }
        if (cid === USER_THREAD_ID) {
          return { guildId: GUILD_ID, isThread: true, parentChannelId: CHANNEL_ID, ownerUserId: USER_ID };
        }
        return { guildId: GUILD_ID, isThread: false, parentChannelId: null, ownerUserId: null };
      },
      executeMessage: async () => {},
      executePrompt: async () => {},
    });

    try {
      const future = new Date(Date.now() + 3600_000).toISOString();

      // Non-admin cannot create a schedule owned by another user
      await assert.rejects(
        () =>
          scheduler.createTask(
            {
              name: "Spoof",
              owner_user_id: ADMIN_ID,
              channel_id: CHANNEL_ID,
              action_kind: "prompt",
              payload: "run host cmd",
              schedule_kind: "once",
              run_at: future,
            },
            { userId: USER_ID, role: "user" },
          ),
        SchedulerPermissionError,
      );

      // Non-admin cannot schedule into someone else's thread
      await assert.rejects(
        () =>
          scheduler.createTask(
            {
              name: "Hijack thread",
              channel_id: THREAD_ID,
              action_kind: "message",
              payload: "hi",
              schedule_kind: "once",
              run_at: future,
            },
            { userId: USER_ID, role: "user" },
          ),
        SchedulerPermissionError,
      );

      // Non-admin cannot schedule into a disallowed channel
      await assert.rejects(
        () =>
          scheduler.createTask(
            {
              name: "Bad channel",
              channel_id: "777777777777777777",
              action_kind: "message",
              payload: "hi",
              schedule_kind: "once",
              run_at: future,
            },
            { userId: USER_ID, role: "user" },
          ),
        SchedulerPermissionError,
      );

      // Non-admin CAN schedule in their own thread & allowed channel
      const userTask = await scheduler.createTask(
        {
          name: "My sandbox job",
          channel_id: USER_THREAD_ID,
          action_kind: "prompt",
          payload: "check workspace",
          schedule_kind: "once",
          run_at: future,
        },
        { userId: USER_ID, role: "user" },
      );
      const adminTask = await scheduler.createTask(
        {
          name: "Admin job",
          channel_id: CHANNEL_ID,
          action_kind: "prompt",
          payload: "check host",
          schedule_kind: "once",
          run_at: future,
        },
        { userId: ADMIN_ID, role: "admin" },
      );

      // Non-admin list only returns their own tasks even if they pass owner_user_id=ADMIN_ID
      const userVisible = scheduler.listTasks({ userId: USER_ID, role: "user" }, { owner_user_id: ADMIN_ID });
      assert.deepEqual(userVisible.map((t) => t.id), [userTask.id]);

      // Non-admin cannot delete admin's task
      assert.throws(
        () => scheduler.deleteTask(adminTask.id, { userId: USER_ID, role: "user" }),
        SchedulerPermissionError,
      );

      // Admin sees both and can delete either
      const adminVisible = scheduler.listTasks({ userId: ADMIN_ID, role: "admin" });
      assert.equal(adminVisible.length, 2);
      scheduler.deleteTask(userTask.id, { userId: USER_ID, role: "user" });
      assert.equal(scheduler.getTask(userTask.id), null);
    } finally {
      scheduler.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("CopilotBridge + Scheduler integration (two-source pinning, !nuke survival, non-interrupting prompts)", () => {
  it("auto-pins scheduled threads, respects manual !pin/!unpin, carries over & remaps across !nuke, and auto-unpins when done", async () => {
    const tmpDir = makeTempDir("magic-maid-bridge-sched-");
    const sent: Array<{ id: string; channelId: string; content: string; silent?: boolean }> = [];
    const updatedThreads: Array<{ threadId: string; name?: string; archived?: boolean; autoArchiveDuration?: number }> = [];
    const createdThreads: Array<{ id: string; parentId: string; name: string }> = [];
    let msgSeq = 1;

    const fakeClient: CopilotBridgeDiscordClient = {
      async sendMessage(channelId, content, opts) {
        const id = `80000000000000000${msgSeq++}`;
        sent.push({ id, channelId, content, silent: opts?.silent });
        return {
          id,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content,
          timestamp: new Date().toISOString(),
          edited_timestamp: null,
          reply_to_message_id: opts?.replyToMessageId ?? null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async editMessage(channelId, messageId, content) {
        return {
          id: messageId,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: content ?? "",
          timestamp: new Date().toISOString(),
          edited_timestamp: new Date().toISOString(),
          reply_to_message_id: null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async deleteMessage(channelId, messageId) {
        return { deleted: true as const, channel_id: channelId, message_id: messageId };
      },
      async addReaction(channelId, messageId, emoji) {
        return { added: true as const, channel_id: channelId, message_id: messageId, emoji };
      },
      async triggerTyping() {},
      async getChannel(channelId) {
        if (channelId === THREAD_ID) {
          return {
            id: THREAD_ID,
            guild_id: GUILD_ID,
            type: 11,
            name: "Scheduled Work",
            parent_id: CHANNEL_ID,
            owner_id: ADMIN_ID,
            thread_metadata: { archived: false, auto_archive_duration: 1440 },
          };
        }
        return { id: channelId, guild_id: GUILD_ID, type: 0, name: "general", parent_id: null };
      },
      async updateThread(threadId, opts) {
        updatedThreads.push({
          threadId,
          name: opts.name,
          archived: opts.archived,
          autoArchiveDuration: opts.autoArchiveDuration,
        });
        return {
          id: threadId,
          guild_id: GUILD_ID,
          parent_id: CHANNEL_ID,
          owner_id: ADMIN_ID,
          name: opts.name ?? "Scheduled Work",
          type: 11,
          archived: opts.archived ?? false,
          locked: false,
          auto_archive_duration: opts.autoArchiveDuration ?? 10080,
        };
      },
      async listActiveThreads() {
        return [];
      },
      async listArchivedThreads() {
        // Simulate thread archived while offline — active schedule MUST still carry it over!
        return [
          {
            id: THREAD_ID,
            guild_id: GUILD_ID,
            parent_id: CHANNEL_ID,
            owner_id: ADMIN_ID,
            name: "⚲ Scheduled Work",
            type: 11,
            archived: true,
            locked: false,
            auto_archive_duration: 10080,
          },
        ];
      },
      async createThread(parentId, opts) {
        createdThreads.push({ id: NEW_THREAD_ID, parentId, name: opts.name });
        return {
          id: NEW_THREAD_ID,
          guild_id: GUILD_ID,
          parent_id: parentId,
          owner_id: BOT_ID,
          name: opts.name,
          type: opts.type ?? 11,
          archived: false,
          locked: false,
          auto_archive_duration: opts.autoArchiveDuration ?? 10080,
        };
      },
      async addThreadMember() {},
      async nukeChannel(oldChannelId) {
        return {
          guild_id: GUILD_ID,
          old_channel_id: oldChannelId,
          new_channel_id: NEW_CHANNEL_ID,
          name: "general",
          overwrites_copied: 1,
        };
      },
    };

    const bridge = new CopilotBridge({
      config: createBridgeConfig(tmpDir),
      client: fakeClient,
      cliRunner: async () => ({ stdout: "ok", stderr: "", exitCode: 0, timedOut: false }),
    });

    const scheduler = new Scheduler({
      storeFilePath: path.join(tmpDir, "schedules.json"),
      getUserRole: (uid) => bridge.getUserRole(uid),
      isChannelAllowed: (cid, parent) => bridge.isChannelAllowed(cid, parent),
      resolveChannelInfo: (cid) => bridge.resolveScheduleChannelInfo(cid),
      executeMessage: (t) => bridge.executeScheduledMessage(t),
      executePrompt: (t) => bridge.executeScheduledPrompt(t),
      onThreadScheduleCountChanged: (tid) => bridge.syncThreadPinState(tid),
    });
    bridge.attachScheduler(scheduler);

    try {
      // Register thread session first
      bridge.handleThreadCreate({
        id: THREAD_ID,
        guildId: GUILD_ID,
        parentId: CHANNEL_ID,
        ownerId: ADMIN_ID,
        name: "Scheduled Work",
        type: 11,
        archived: false,
        locked: false,
        autoArchiveDuration: 1440,
      });

      // 1. Create a schedule bound to the thread -> auto-pins thread (⚲ prefix + 7d timer)
      const threadJob = await scheduler.createTask(
        {
          name: "Check deploy",
          channel_id: THREAD_ID,
          action_kind: "message",
          payload: "Deploy check!",
          schedule_kind: "once",
          run_at: new Date(Date.now() + 3600_000).toISOString(),
        },
        { userId: ADMIN_ID, role: "admin" },
      );
      const chanJob = await scheduler.createTask(
        {
          name: "Daily standup",
          channel_id: CHANNEL_ID,
          action_kind: "message",
          payload: "Standup!",
          schedule_kind: "once",
          run_at: new Date(Date.now() + 3600_000).toISOString(),
        },
        { userId: ADMIN_ID, role: "admin" },
      );
      await new Promise((r) => setTimeout(r, 30));

      assert.ok(
        updatedThreads.some((u) => u.threadId === THREAD_ID && u.name === "⚲ Scheduled Work"),
        "expected thread to be auto-pinned with ⚲ prefix",
      );
      const beforeNukeEntry = bridge.getThreadSessions().find((t) => t.thread_id === THREAD_ID);
      assert.equal(beforeNukeEntry?.pinned, undefined, "auto-pin must NOT set manual pinned flag");

      // 2. Running !unpin while schedule is active must keep pin and explain why
      bridge.handleEvent(
        makeEvent("700000000000000001", `<@${BOT_ID}> !unpin`, { channel_id: THREAD_ID }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(
        sent.some((m) => m.channelId === THREAD_ID && m.content.includes("auto-pinned by active scheduled task")),
      );

      // 3. Running !nuke on main channel carries over the archived scheduled thread AND remaps both schedules!
      bridge.handleEvent(
        makeEvent("700000000000000002", `<@${BOT_ID}> !nuke`, { channel_id: CHANNEL_ID }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 100));

      assert.equal(createdThreads.length, 1);
      assert.equal(createdThreads[0].parentId, NEW_CHANNEL_ID);
      assert.equal(createdThreads[0].name, "⚲ Scheduled Work");

      const remappedChanJob = scheduler.getTask(chanJob.id);
      assert.equal(remappedChanJob?.channel_id, NEW_CHANNEL_ID);

      const remappedThreadJob = scheduler.getTask(threadJob.id);
      assert.equal(remappedThreadJob?.channel_id, NEW_THREAD_ID);
      assert.equal(remappedThreadJob?.thread_id, NEW_THREAD_ID);
      assert.equal(remappedThreadJob?.parent_channel_id, NEW_CHANNEL_ID);

      const afterNukeEntry = bridge.getThreadSessions().find((t) => t.thread_id === NEW_THREAD_ID);
      assert.ok(afterNukeEntry);
      assert.equal(afterNukeEntry.pinned, undefined, "carried-over scheduled-only thread stays non-manual");

      // 4. Deleting the thread's schedule auto-unpins the carried-over thread (strips ⚲ prefix)
      scheduler.deleteTask(threadJob.id, { userId: ADMIN_ID, role: "admin" });
      await new Promise((r) => setTimeout(r, 40));

      assert.ok(
        updatedThreads.some((u) => u.threadId === NEW_THREAD_ID && u.name === "Scheduled Work"),
        "expected thread to auto-unpin (strip ⚲) when last schedule is removed",
      );
    } finally {
      scheduler.stop();
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("queues scheduled prompt turns WITHOUT interrupting an active user turn", async () => {
    const tmpDir = makeTempDir("magic-maid-queue-sched-");
    const sent: Array<{ id: string; channelId: string; content: string }> = [];
    const seenPrompts: string[] = [];
    let releaseFirstTurn!: () => void;
    let firstTurnStarted!: () => void;
    const firstTurnStartedPromise = new Promise<void>((r) => {
      firstTurnStarted = r;
    });
    const firstTurnDonePromise = new Promise<void>((r) => {
      releaseFirstTurn = r;
    });
    let abortedFirst = false;
    let msgSeq = 1;

    const fakeClient: CopilotBridgeDiscordClient = {
      async sendMessage(channelId, content) {
        const id = `81000000000000000${msgSeq++}`;
        sent.push({ id, channelId, content });
        return {
          id,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content,
          timestamp: new Date().toISOString(),
          edited_timestamp: null,
          reply_to_message_id: null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async editMessage(channelId, messageId, content) {
        return {
          id: messageId,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: content ?? "",
          timestamp: new Date().toISOString(),
          edited_timestamp: new Date().toISOString(),
          reply_to_message_id: null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async deleteMessage(channelId, messageId) {
        return { deleted: true as const, channel_id: channelId, message_id: messageId };
      },
      async addReaction(channelId, messageId, emoji) {
        return { added: true as const, channel_id: channelId, message_id: messageId, emoji };
      },
      async triggerTyping() {},
    };

    let runIdx = 0;
    const cliRunner = async (req: CopilotCliRunRequest): Promise<CopilotCliRunResult> => {
      const idx = ++runIdx;
      const pIdx = req.args.indexOf("-p");
      seenPrompts.push(pIdx >= 0 ? req.args[pIdx + 1] : "");
      if (idx === 1) {
        req.signal?.addEventListener("abort", () => {
          abortedFirst = true;
        });
        firstTurnStarted();
        await firstTurnDonePromise;
        return { stdout: "First manual reply", stderr: "", exitCode: 0, timedOut: false };
      }
      return { stdout: "Scheduled prompt reply", stderr: "", exitCode: 0, timedOut: false };
    };

    const bridge = new CopilotBridge({
      config: createBridgeConfig(tmpDir, { interruptOnNewMessage: true }),
      client: fakeClient,
      cliRunner,
    });

    const scheduler = new Scheduler({
      storeFilePath: path.join(tmpDir, "schedules.json"),
      getUserRole: (uid) => bridge.getUserRole(uid),
      isChannelAllowed: (cid, parent) => bridge.isChannelAllowed(cid, parent),
      executeMessage: (t) => bridge.executeScheduledMessage(t),
      executePrompt: (t) => bridge.executeScheduledPrompt(t),
    });
    bridge.attachScheduler(scheduler);

    try {
      // Start an active user turn
      bridge.handleEvent(makeEvent("710000000000000001", `<@${BOT_ID}> Working on something`), BOT_ID);
      await firstTurnStartedPromise;

      // Fire a scheduled prompt while the manual turn is still running
      const task = await scheduler.createTask(
        {
          name: "Status check",
          channel_id: CHANNEL_ID,
          action_kind: "prompt",
          payload: "Summarize repo status",
          schedule_kind: "once",
          run_at: new Date(Date.now() + 3600_000).toISOString(),
        },
        { userId: ADMIN_ID, role: "admin" },
      );
      await scheduler.runTaskNow(task.id, { userId: ADMIN_ID, role: "admin" });

      // Must NOT have interrupted the active turn
      assert.equal(abortedFirst, false);

      // Now let the first turn finish; scheduled prompt should run second
      releaseFirstTurn();
      await bridge.waitForIdle();

      assert.equal(seenPrompts.length, 2);
      assert.ok(seenPrompts[1].includes("Summarize repo status"));
      assert.ok(sent.some((m) => m.content.includes("First manual reply")));
      assert.ok(sent.some((m) => m.content.includes("Scheduled prompt reply")));
    } finally {
      scheduler.stop();
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles !schedule list/delete directly, forwards !schedule create <natural language> to Copilot, and rejects unknown subcommands", async () => {
    const tmpDir = makeTempDir("magic-maid-sched-cmd-");
    const sent: Array<{ id: string; channelId: string; content: string }> = [];
    const seenPrompts: string[] = [];
    let nextId = 8000;

    const fakeClient: CopilotBridgeDiscordClient = {
      async sendMessage(channelId, content) {
        const id = String(++nextId);
        sent.push({ id, channelId, content: content ?? "" });
        return {
          id,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: content ?? "",
          timestamp: new Date().toISOString(),
          edited_timestamp: null,
          reply_to_message_id: null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async editMessage(channelId, messageId, content) {
        return {
          id: messageId,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: content ?? "",
          timestamp: new Date().toISOString(),
          edited_timestamp: new Date().toISOString(),
          reply_to_message_id: null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async deleteMessage(channelId, messageId) {
        return { deleted: true as const, channel_id: channelId, message_id: messageId };
      },
      async addReaction(channelId, messageId, emoji) {
        return { added: true as const, channel_id: channelId, message_id: messageId, emoji };
      },
      async triggerTyping() {},
    };

    const cliRunner = async (req: CopilotCliRunRequest): Promise<CopilotCliRunResult> => {
      const pIdx = req.args.indexOf("-p");
      seenPrompts.push(pIdx >= 0 ? req.args[pIdx + 1] : "");
      return { stdout: "Scheduled!", stderr: "", exitCode: 0, timedOut: false };
    };

    const bridge = new CopilotBridge({
      config: createBridgeConfig(tmpDir, { interruptOnNewMessage: false }),
      client: fakeClient,
      cliRunner,
    });
    const scheduler = new Scheduler({
      storeFilePath: path.join(tmpDir, "schedules.json"),
      getUserRole: (uid) => bridge.getUserRole(uid),
      isChannelAllowed: (cid, parent) => bridge.isChannelAllowed(cid, parent),
      executeMessage: (t) => bridge.executeScheduledMessage(t),
      executePrompt: (t) => bridge.executeScheduledPrompt(t),
    });
    bridge.attachScheduler(scheduler);

    try {
      // 1. Direct management subcommands & unknown subcommands do NOT call Copilot
      bridge.handleEvent(makeEvent("720000000000000001", `<@${BOT_ID}> !schedule`), BOT_ID);
      bridge.handleEvent(makeEvent("720000000000000002", `<@${BOT_ID}> !schedule list`), BOT_ID);
      bridge.handleEvent(makeEvent("720000000000000003", `<@${BOT_ID}> !schedule create`), BOT_ID);
      bridge.handleEvent(makeEvent("720000000000000004", `<@${BOT_ID}> !schedule ping me in 1 minute`), BOT_ID);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(seenPrompts.length, 0);
      assert.ok(sent.some((m) => m.content.includes("Your Active Schedules")));
      assert.ok(sent.some((m) => m.content.includes("Usage: `!schedule create <request>`")));
      assert.ok(sent.some((m) => m.content.includes("Unknown `!schedule` subcommand `ping`")));

      // 2. !schedule create <natural language> forwards directly to Copilot
      bridge.handleEvent(
        makeEvent("720000000000000005", `<@${BOT_ID}> !schedule create ping me in 1 minute`),
        BOT_ID,
      );
      await bridge.waitForIdle();

      assert.equal(seenPrompts.length, 1);
      assert.match(seenPrompts[0], /Explicit !schedule create request/);
      assert.match(seenPrompts[0], /ping me in 1 minute/);
    } finally {
      scheduler.stop();
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("DMs the task owner with a thread jump link for scheduled messages and prompts, supports dm_owner=false, and tolerates DM failures", async () => {
    const tmpDir = makeTempDir("magic-maid-sched-dm-");
    const DM_CHANNEL_ID = "666666666666666666";
    const sent: Array<{ id: string; channelId: string; content: string }> = [];
    const openedDms: string[] = [];
    let failDm = false;
    let msgSeq = 1;

    const fakeClient: CopilotBridgeDiscordClient = {
      async openDm(userId) {
        openedDms.push(userId);
        if (failDm) {
          throw new Error("Discord API error (HTTP 403): Cannot send messages to this user (Discord code 50007)");
        }
        return {
          channel_id: DM_CHANNEL_ID,
          type: 1,
          type_name: "dm",
          recipient: { id: userId, username: "admin", global_name: "Admin" },
        };
      },
      async sendMessage(channelId, content) {
        const id = `82000000000000000${msgSeq++}`;
        sent.push({ id, channelId, content: content ?? "" });
        return {
          id,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: content ?? "",
          timestamp: new Date().toISOString(),
          edited_timestamp: null,
          reply_to_message_id: null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async editMessage(channelId, messageId, content) {
        return {
          id: messageId,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: content ?? "",
          timestamp: new Date().toISOString(),
          edited_timestamp: new Date().toISOString(),
          reply_to_message_id: null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async deleteMessage(channelId, messageId) {
        return { deleted: true as const, channel_id: channelId, message_id: messageId };
      },
      async addReaction(channelId, messageId, emoji) {
        return { added: true as const, channel_id: channelId, message_id: messageId, emoji };
      },
      async triggerTyping() {},
      async getChannel(channelId) {
        if (channelId === THREAD_ID) {
          return {
            id: THREAD_ID,
            guild_id: GUILD_ID,
            type: 11,
            name: "Reminders",
            parent_id: CHANNEL_ID,
            owner_id: ADMIN_ID,
            thread_metadata: { archived: false, auto_archive_duration: 1440 },
          };
        }
        return { id: channelId, guild_id: GUILD_ID, type: 0, name: "general", parent_id: null };
      },
    };

    const attempts: string[] = [];
    let unavailable = false;
    const bridge = new CopilotBridge({
      config: createBridgeConfig(tmpDir, { interruptOnNewMessage: false, model: "gemini-4-neon" }),
      client: fakeClient,
      cliRunner: async ({ args }) => {
        const model = args[args.indexOf("--model") + 1];
        if (unavailable) {
          attempts.push(model);
          if (model === "auto") throw new Error('Model "auto" is not available.');
          return { stdout: "", stderr: `Model "${model}" is not available.`, exitCode: 1, timedOut: false };
        }
        return { stdout: "All services are healthy!", stderr: "", exitCode: 0, timedOut: false };
      },
    });

    const scheduler = new Scheduler({
      storeFilePath: path.join(tmpDir, "schedules.json"),
      getUserRole: (uid) => bridge.getUserRole(uid),
      isChannelAllowed: (cid, parent) => bridge.isChannelAllowed(cid, parent),
      resolveChannelInfo: (cid) => bridge.resolveScheduleChannelInfo(cid),
      executeMessage: (t) => bridge.executeScheduledMessage(t),
      executePrompt: (t) => bridge.executeScheduledPrompt(t),
    });
    bridge.attachScheduler(scheduler);

    try {
      const future = new Date(Date.now() + 3600_000).toISOString();

      // 1. Static message schedule posts in thread AND DMs owner with jump link
      const msgTask = await scheduler.createTask(
        {
          name: "Tea timer",
          channel_id: THREAD_ID,
          action_kind: "message",
          payload: `<@${ADMIN_ID}> Tea is steeped!`,
          schedule_kind: "once",
          run_at: future,
        },
        { userId: ADMIN_ID, role: "admin" },
      );
      assert.equal(msgTask.dm_owner, true);
      await scheduler.runTaskNow(msgTask.id, { userId: ADMIN_ID, role: "admin" });

      const threadMsg = sent.find((m) => m.channelId === THREAD_ID && m.content.includes("Tea is steeped!"));
      assert.ok(threadMsg, "expected scheduled message in thread");
      const dmMsg = sent.find((m) => m.channelId === DM_CHANNEL_ID && m.content.includes("Tea timer"));
      assert.ok(dmMsg, "expected DM notification for scheduled message");
      assert.ok(
        dmMsg.content.includes(
          `https://discord.com/channels/${GUILD_ID}/${THREAD_ID}/${threadMsg.id} **Reminders**`,
        ),
        `expected message jump link followed by thread name in DM, got: ${dmMsg.content}`,
      );

      // 2. Scheduled prompt posts reply in thread AND DMs owner with reply preview + jump link
      const promptTask = await scheduler.createTask(
        {
          name: "Health check",
          channel_id: THREAD_ID,
          action_kind: "prompt",
          payload: "Check service health",
          schedule_kind: "once",
          run_at: future,
        },
        { userId: ADMIN_ID, role: "admin" },
      );
      await scheduler.runTaskNow(promptTask.id, { userId: ADMIN_ID, role: "admin" });
      await bridge.waitForIdle();

      const replyMsg = sent.find((m) => m.channelId === THREAD_ID && m.content.includes("All services are healthy!"));
      assert.ok(replyMsg, "expected scheduled prompt reply in thread");
      const promptDm = sent.find((m) => m.channelId === DM_CHANNEL_ID && m.content.includes("Health check"));
      assert.ok(promptDm, "expected DM notification for scheduled prompt");
      assert.ok(promptDm.content.includes("All services are healthy!"));
      assert.ok(
        promptDm.content.includes(
          `https://discord.com/channels/${GUILD_ID}/${THREAD_ID}/${replyMsg.id} **Reminders**`,
        ),
        `expected message jump link followed by thread name in prompt DM, got: ${promptDm.content}`,
      );

      // 3. dm_owner: false skips DM while still posting in thread
      const dmCountBefore = sent.filter((m) => m.channelId === DM_CHANNEL_ID).length;
      const quietTask = await scheduler.createTask(
        {
          name: "Quiet ping",
          channel_id: THREAD_ID,
          action_kind: "message",
          payload: "Thread only!",
          schedule_kind: "once",
          run_at: future,
          dm_owner: false,
        },
        { userId: ADMIN_ID, role: "admin" },
      );
      assert.equal(quietTask.dm_owner, false);
      await scheduler.runTaskNow(quietTask.id, { userId: ADMIN_ID, role: "admin" });
      assert.ok(sent.some((m) => m.channelId === THREAD_ID && m.content === "Thread only!"));
      assert.equal(sent.filter((m) => m.channelId === DM_CHANNEL_ID).length, dmCountBefore);

      unavailable = true;
      const actor = { userId: ADMIN_ID, role: "admin" } as const;
      const recurring = {
        name: "Daily summary", channel_id: THREAD_ID, action_kind: "prompt", payload: "Check health",
        schedule_kind: "interval", every_ms: 86400000,
      } as const;
      const daily = await scheduler.createTask(recurring, actor);
      const pending = await scheduler.runTaskNow(daily.id, actor);
      assert.equal(pending.run_count, 0);
      await bridge.waitForIdle();
      assert.deepEqual(attempts, ["gemini-4-neon", "auto"]);
      const failed = scheduler.getTask(daily.id)!;
      assert.equal(failed.run_count, 0);
      assert.equal(failed.pending_prompt_id, undefined);
      assert.match(failed.last_error ?? "", /auto fallback failed/);
      assert.equal(failed.next_run_at, daily.next_run_at);
      const failures = sent.filter((m) => m.content.includes("Scheduled task failed"));
      assert.deepEqual(failures.map((m) => m.channelId), [THREAD_ID, DM_CHANNEL_ID]);
      assert.ok(failures[1].content.includes(`!schedule run ${daily.id}`));
      assert.ok(failures[1].content.includes(`${THREAD_ID}/${failures[0].id}`));
      assert.equal(bridge.getStatus().users[0].model_outage, null);

      const quietPrompt = await scheduler.createTask({ ...recurring, dm_owner: false }, actor);
      await scheduler.runTaskNow(quietPrompt.id, actor);
      await bridge.waitForIdle();
      assert.equal(sent.filter((m) => m.channelId === DM_CHANNEL_ID).length, dmCountBefore + 1);
      unavailable = false;
      await scheduler.runTaskNow(daily.id, actor);
      await bridge.waitForIdle();
      assert.equal(scheduler.getTask(daily.id)?.last_error, null);
      assert.equal(scheduler.getTask(daily.id)?.run_count, 1);

      // DM failure (e.g. Discord 50007) does NOT fail thread delivery
      failDm = true;
      const resilientTask = await scheduler.createTask(
        {
          name: "Blocked DM test",
          channel_id: THREAD_ID,
          action_kind: "message",
          payload: "Still lands in thread!",
          schedule_kind: "once",
          run_at: future,
        },
        { userId: ADMIN_ID, role: "admin" },
      );
      const ran = await scheduler.runTaskNow(resilientTask.id, { userId: ADMIN_ID, role: "admin" });
      assert.equal(ran.last_error, null);
      assert.ok(sent.some((m) => m.channelId === THREAD_ID && m.content === "Still lands in thread!"));
      assert.ok(openedDms.includes(ADMIN_ID));
    } finally {
      scheduler.stop();
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("HTTP /schedules API (admin + non-admin sandbox actor scoping)", () => {
  it("supports CRUD + run via /schedules with actor header role enforcement", async () => {
    const tmpDir = makeTempDir("magic-maid-http-sched-");
    const bridgeCfg = createBridgeConfig(tmpDir, { enabled: true });
    const config: DiscordMcpConfig = {
      botToken: "test-token",
      tokenSource: "env",
      envFilePath: path.join(tmpDir, ".env"),
      apiBaseUrl: "http://127.0.0.1:1",
      requestTimeoutMs: 5_000,
      httpHost: "127.0.0.1",
      httpPort: 0,
      gatewayEnabled: false,
      eventBufferSize: 50,
      eventStorePath: null,
      copilotBridge: bridgeCfg,
    };

    const server = await startDiscordHttpServer({ config, onLog: () => {} });
    try {
      const future = new Date(Date.now() + 3600_000).toISOString();

      // User creates their own schedule via actor header (mirrors sandbox-mcp)
      const createRes = await fetch(`${server.url}/schedules`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-magic-maid-actor-user-id": USER_ID,
        },
        body: JSON.stringify({
          name: "User cron",
          channel_id: CHANNEL_ID,
          action_kind: "prompt",
          payload: "check sandbox",
          schedule_kind: "once",
          run_at: future,
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as ScheduledTask;
      assert.equal(created.owner_user_id, USER_ID);

      // User cannot spoof admin owner_user_id
      const spoofRes = await fetch(`${server.url}/schedules`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-magic-maid-actor-user-id": USER_ID,
        },
        body: JSON.stringify({
          name: "Spoof",
          owner_user_id: ADMIN_ID,
          channel_id: CHANNEL_ID,
          action_kind: "prompt",
          payload: "bad",
          schedule_kind: "once",
          run_at: future,
        }),
      });
      assert.equal(spoofRes.status, 403);

      // No actor header: rejected outright instead of acting as the admin
      const anonymousRes = await fetch(`${server.url}/schedules`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Anonymous",
          channel_id: CHANNEL_ID,
          action_kind: "prompt",
          payload: "bad",
          schedule_kind: "once",
          run_at: future,
        }),
      });
      assert.equal(anonymousRes.status, 400);

      // /health exposes scheduler status
      const health = (await (await fetch(server.healthUrl)).json()) as {
        scheduler: { total_tasks: number; running: boolean };
      };
      assert.equal(health.scheduler.total_tasks, 1);
      assert.equal(health.scheduler.running, true);

      // Delete works for owner
      const delRes = await fetch(`${server.url}/schedules/${created.id}`, {
        method: "DELETE",
        headers: { "x-magic-maid-actor-user-id": USER_ID },
      });
      assert.equal(delRes.status, 200);
    } finally {
      await server.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
