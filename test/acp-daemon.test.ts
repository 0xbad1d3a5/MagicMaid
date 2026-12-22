import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startAcpDaemonServer } from "../dist/acp-daemon.js";
import { AcpDaemonClient } from "../dist/acp/remote-acp-client.js";
import type { CopilotBridgeConfig } from "../dist/config.js";
import { CopilotBridge, type CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";

const GUILD_ID = "300000000000000001";
const CHANNEL_ID = "1581922000000000065";
const THREAD_ID = "950000000000000001";
const ALLOWED_USER = "200000000000000001";
const BOT_ID = "1580397000000000002";

function writeMockAcpScript(tmpDir: string): string {
  const jsPath = path.join(tmpDir, "mock-daemon-acp.mjs");
  const script = `
import readline from "node:readline";
import { randomUUID } from "node:crypto";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Set();
let pendingTimer = null;
let pendingId = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sid = randomUUID();
    sessions.add(sid);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: [] } });
    return;
  }

  if (msg.method === "session/load") {
    const sid = msg.params?.sessionId;
    sessions.add(sid);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: [] } });
    return;
  }

  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    return;
  }

  if (msg.method === "session/cancel") {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
      const id = pendingId;
      pendingId = null;
      if (id !== null) {
        send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      }
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const text = msg.params?.prompt?.[0]?.text ?? "";
    const delayMatch = /DELAY_(\\d+)MS/.exec(text);
    const delayMs = delayMatch ? Number(delayMatch[1]) : 30;

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "tool_call", title: "running_work", status: "running" },
      },
    });

    pendingId = msg.id;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      pendingId = null;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "SURVIVED pid=" + process.pid + " sid=" + sid },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, delayMs);
    return;
  }
});
`;
  writeFileSync(jsPath, script, "utf8");
  return jsPath;
}

function createFakeDiscordClient() {
  let seq = 1;
  const sent: Array<{
    id: string;
    channelId: string;
    content: string;
    replyToMessageId?: string;
    silent?: boolean;
  }> = [];
  const edited: Array<{ channelId: string; messageId: string; content: string }> = [];
  const deleted: Array<{ channelId: string; messageId: string }> = [];

  const client: CopilotBridgeDiscordClient = {
    sendMessage: async (channelId, content, options) => {
      const id = `990000000000000${String(seq++).padStart(3, "0")}`;
      sent.push({
        id,
        channelId,
        content,
        replyToMessageId: options?.replyToMessageId,
        silent: options?.silent,
      });
      return {
        id,
        channel_id: channelId,
        author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
        content,
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        reply_to_message_id: options?.replyToMessageId ?? null,
        attachments: [],
        embed_count: 0,
        reactions: [],
      };
    },
    editMessage: async (channelId, messageId, content) => {
      const safeContent = content ?? "";
      edited.push({ channelId, messageId, content: safeContent });
      return {
        id: messageId,
        channel_id: channelId,
        author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
        content: safeContent,
        timestamp: new Date().toISOString(),
        edited_timestamp: new Date().toISOString(),
        reply_to_message_id: null,
        attachments: [],
        embed_count: 0,
        reactions: [],
      };
    },
    deleteMessage: async (channelId, messageId) => {
      deleted.push({ channelId, messageId });
      return { deleted: true as const, channel_id: channelId, message_id: messageId };
    },
    addReaction: async (channelId, messageId, emoji) => ({
      added: true as const,
      channel_id: channelId,
      message_id: messageId,
      emoji,
    }),
    triggerTyping: async () => {},
  };

  return { client, sent, edited, deleted };
}

function makeEvent(id: string, content: string, channelId = CHANNEL_ID): DiscordEventRecord {
  return {
    guild_id: GUILD_ID,
    channel_id: channelId,
    id,
    author: { id: ALLOWED_USER, username: "owner_user", global_name: "Owner", bot: false },
    content,
    timestamp: new Date().toISOString(),
    reply_to_message_id: null,
    mentions_bot: true,
    attachments: [],
    embed_count: 0,
  };
}

describe("Detached ACP Daemon (zero-disruption http.js restarts)", () => {
  it("carries queued and just-starting messages across a restart, each answered once and in order", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magic-maid-queue-restart-"));
    const daemon = await startAcpDaemonServer({ token: "test-manager-token", host: "127.0.0.1", port: 0, onLog: () => {} });
    const { client, sent } = createFakeDiscordClient();
    const makeBridge = () =>
      new CopilotBridge({
        client,
        config: {
          enabled: true, mode: "acp", acpDaemonUrl: daemon.url, acpDaemonToken: "test-manager-token",
          allowedUserIds: [ALLOWED_USER], channelIds: [CHANNEL_ID], mentionsOnly: true,
          sessionIdFilePath: path.join(tmpDir, "sid"), sessionsFilePath: path.join(tmpDir, "sessions.json"),
          settingsFilePath: path.join(tmpDir, "settings.json"), jobsEnabled: true, jobsFilePath: path.join(tmpDir, "jobs.json"),
          cliPath: writeMockAcpScript(tmpDir), cwd: tmpDir, model: "gemini-4-neon", allowAll: true, allowAllTools: true,
          timeoutMs: 0, progressIntervalMs: 0, maxQueueSize: 10,
        },
      });
    const id = (n: number) => `82000000000000000${n}`;
    const answered = () => sent.filter((m) => m.replyToMessageId && !m.silent).map((m) => m.replyToMessageId);
    let bridge = makeBridge();
    try {
      await bridge.warmUp();
      bridge.handleThreadCreate({
        id: THREAD_ID, guildId: GUILD_ID, parentId: CHANNEL_ID, ownerId: ALLOWED_USER, name: "queue-test", type: 11,
        archived: false, locked: false, autoArchiveDuration: 1440,
      });
      const say = (n: number, text: string, channel = CHANNEL_ID) => bridge.handleEvent(makeEvent(id(n), `<@${BOT_ID}> ${text}`, channel), BOT_ID);
      say(1, "DELAY_500MS running");
      say(2, "!queue DELAY_300MS second");
      say(3, "!queue third");
      // Restart before the thread's worker has even started.
      say(4, "DELAY_300MS just starting", THREAD_ID);
      say(5, "!queue after that", THREAD_ID);

      await bridge.pauseQueues();
      assert.equal(daemon.getHealth().running_turns, 2, "the starting message reached the manager first");
      say(6, "!queue sent while restarting");
      await bridge.gracefulStop();
      const held = JSON.parse(JSON.stringify(bridge.takeHeldQueues()));
      assert.deepEqual(held.map((h: { items: unknown[] }) => h.items.length), [3, 1]);

      bridge = makeBridge();
      bridge.holdQueues(held);
      await bridge.warmUp();
      // Discord's READY reattaches once more, by now with a restored message running.
      for (let i = 0; i < 200 && !answered().includes(id(1)); i++) await new Promise((r) => setTimeout(r, 10));
      for (let i = 0; i < 200 && daemon.getHealth().running_turns === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(await bridge.reattachPendingTurns(), 0);
      for (let i = 0; i < 200 && answered().length < 6; i++) await new Promise((r) => setTimeout(r, 50));
      await bridge.waitForIdle();
      const order = answered();
      assert.deepEqual(order.filter((m) => ![id(4), id(5)].includes(m!)), [id(1), id(2), id(3), id(6)]);
      assert.deepEqual(order.filter((m) => [id(4), id(5)].includes(m!)), [id(4), id(5)]);
    } finally {
      bridge.stop();
      await daemon.close();
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("answers every !ask once when Teto restarts, and leaves nothing behind", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magic-maid-ask-restart-"));
    const daemon = await startAcpDaemonServer({ token: "test-manager-token", host: "127.0.0.1", port: 0, onLog: () => {} });
    const { client, sent } = createFakeDiscordClient();
    const makeBridge = () =>
      new CopilotBridge({
        client,
        config: {
          enabled: true, mode: "acp", acpDaemonUrl: daemon.url, acpDaemonToken: "test-manager-token",
          allowedUserIds: [ALLOWED_USER], channelIds: [CHANNEL_ID], mentionsOnly: true,
          sessionIdFilePath: path.join(tmpDir, "sid"), sessionsFilePath: path.join(tmpDir, "sessions.json"),
          settingsFilePath: path.join(tmpDir, "settings.json"), cliPath: writeMockAcpScript(tmpDir), cwd: tmpDir,
          model: "gemini-4-neon", allowAll: true, allowAllTools: true, timeoutMs: 0, progressIntervalMs: 0, maxQueueSize: 10,
        },
      });
    const until = async (what: string, done: () => boolean) => {
      for (let i = 0; !done(); i++) {
        if (i > 600) throw new Error(`Timed out: ${what}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const asks = () => daemon.getHealth().workers.filter((w) => w.workerKey.startsWith("ask:"));
    const [before, during, across] = ["830000000000000001", "830000000000000002", "830000000000000003"];
    let bridge = makeBridge();
    const ask = (id: string, text: string) => bridge.handleEvent(makeEvent(id, `<@${BOT_ID}> !ask ${text}`), BOT_ID);
    const answers = (id: string) => sent.filter((m) => m.replyToMessageId === id && !m.silent && /Side question[\s\S]*SURVIVED/.test(m.content)).length;
    try {
      ask(before, "quick one");
      await until("an answer without a restart", () => answers(before) === 1 && asks().length === 0);

      ask(during, "DELAY_100MS");
      ask(across, "DELAY_1500MS");
      // Restart before either question has reached the manager.
      await bridge.pauseQueues();
      assert.equal(daemon.getHealth().running_turns, 2);
      assert.equal(bridge.canRestartFully(), false);
      await bridge.gracefulStop();
      await until("one answer while Teto is gone", () => daemon.getHealth().running_turns === 1);
      assert.deepEqual([answers(during), answers(across)], [0, 0]);

      bridge = makeBridge();
      await bridge.warmUp();
      assert.equal(bridge.canRestartFully(), false, "a full restart would still cut one off");
      await bridge.waitForIdle();
      assert.deepEqual([before, during, across].map(answers), [1, 1, 1]);
      await until("the temporary workers to be removed", () => asks().length === 0);
      assert.equal(daemon.getHealth().pending_turns, 0);
      const sessions = sent.map((m) => /SURVIVED.*sid=(\S+)/.exec(m.content)?.[1]).filter(Boolean);
      assert.deepEqual(new Set(bridge.getSessionsByUser()[ALLOWED_USER].filter((s) => sessions.includes(s))).size, 3, "all count for whoever asked");
    } finally {
      bridge.stop();
      await daemon.close();
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("keeps in-flight turns alive across CopilotBridge restart and delivers replies whether finished during restart or still running", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magic-maid-acp-daemon-"));
    const daemon = await startAcpDaemonServer({ token: "test-manager-token", host: "127.0.0.1", port: 0, onLog: () => {} });
    try {
      const cliPath = writeMockAcpScript(tmpDir);
      const { client, sent, deleted } = createFakeDiscordClient();

      const makeConfig = (): CopilotBridgeConfig => ({
        enabled: true,
        mode: "acp",
        acpDaemonUrl: daemon.url, acpDaemonToken: "test-manager-token",
        allowedUserIds: [ALLOWED_USER],
        channelIds: [CHANNEL_ID],
        mentionsOnly: true,
        sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
        sessionsFilePath: path.join(tmpDir, "copilot-sessions.json"),
        settingsFilePath: path.join(tmpDir, "copilot-bridge-settings.json"),
        activeProgressFilePath: path.join(tmpDir, "active-progress.json"),
        cliPath,
        cwd: tmpDir,
        model: "gemini-4-neon",
        allowAll: true,
        allowAllTools: true,
        timeoutMs: 0,
        progressIntervalMs: 50,
        progressIntroDurationMs: 0,
        maxQueueSize: 10,
      });

      // === Scenario A: Turn completes DURING the http.js restart window ===
      const bridge1 = new CopilotBridge({ config: makeConfig(), client });
      await bridge1.warmUp();
      assert.equal(bridge1.getStatus().acp_daemon.enabled, true);
      const originalMainPid = bridge1.getStatus().acp_pid!;
      const originalMainSid = bridge1.getStatus().session_id!;
      assert.ok(originalMainPid);

      bridge1.handleThreadCreate({
        id: THREAD_ID,
        guildId: GUILD_ID,
        parentId: CHANNEL_ID,
        ownerId: ALLOWED_USER,
        name: "daemon-test",
        type: 11,
        archived: false,
        locked: false,
        autoArchiveDuration: 1440,
      });

      // Kick off a 300ms turn in the thread
      bridge1.handleEvent(
        makeEvent("810000000000000001", `<@${BOT_ID}> DELAY_300MS survive restart`, THREAD_ID),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 120));

      // Progress message should have been posted in the thread
      const progressA = sent.find((m) => m.channelId === THREAD_ID && m.silent);
      assert.ok(progressA, "Expected initial silent progress message in thread");

      // Simulate http.js restarting mid-turn!
      await bridge1.pauseQueues();
      await bridge1.gracefulStop({ drainTimeoutMs: 0 });

      // Progress message MUST NOT be deleted on daemon-backed graceful detach, and worker stays alive!
      assert.equal(
        deleted.some((d) => d.messageId === progressA.id),
        false,
        "Detached shutdown must not delete active turn progress message",
      );
      const healthDuringRestart = daemon.getHealth();
      assert.ok(healthDuringRestart.worker_count >= 2);
      const threadWorkerDuring = healthDuringRestart.workers.find(
        (w) => w.workerKey === `thread:${THREAD_ID}`,
      );
      assert.ok(threadWorkerDuring?.pid);

      // Wait for the turn to finish inside acp-daemon while no http.js is running!
      for (let i = 0; i < 30; i++) {
        if (daemon.getHealth().running_turns === 0) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(daemon.getHealth().running_turns, 0);
      assert.equal(daemon.getHealth().pending_turns, 1);

      // Start fresh bridge2 (restarted http.js) and reattach!
      const bridge2 = new CopilotBridge({ config: makeConfig(), client });
      const reattachedA = await bridge2.reattachPendingTurns();
      assert.equal(reattachedA, 1);
      await bridge2.cleanupStrandedProgressMessages();
      await new Promise((r) => setTimeout(r, 80));

      // Verify bridge2 delivered the completed reply, cleaned up progressA, and kept the exact same PIDs!
      const replyA = sent.find(
        (m) => m.replyToMessageId === "810000000000000001" && !m.silent,
      );
      assert.ok(replyA, "Restarted bridge must deliver reply that finished during restart");
      assert.ok(replyA.content.includes(`pid=${threadWorkerDuring!.pid}`));
      assert.ok(deleted.some((d) => d.messageId === progressA.id));
      assert.equal(bridge2.getStatus().acp_pid, originalMainPid);
      assert.equal(bridge2.getStatus().session_id, originalMainSid);
      assert.equal(daemon.getHealth().pending_turns, 0);

      // === Scenario B: Turn is STILL RUNNING when restarted bridge2 comes back ===
      bridge2.handleEvent(
        makeEvent("810000000000000002", `<@${BOT_ID}> DELAY_500MS still running`, CHANNEL_ID),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 110));
      const progressB = sent.find(
        (m) => m.channelId === CHANNEL_ID && m.replyToMessageId === "810000000000000002" && m.silent,
      );
      assert.ok(progressB);

      // Restart into bridge3 immediately while turn is still running
      await bridge2.pauseQueues();
      await bridge2.gracefulStop({ drainTimeoutMs: 0 });
      assert.equal(daemon.getHealth().running_turns, 1);

      const bridge3 = new CopilotBridge({ config: makeConfig(), client });
      const reattachedB = await bridge3.reattachPendingTurns();
      assert.equal(reattachedB, 1);
      // cleanupStrandedProgressMessages MUST NOT delete progressB because bridge3 reattached it!
      const cleaned = await bridge3.cleanupStrandedProgressMessages();
      assert.equal(cleaned, 0);
      assert.equal(deleted.some((d) => d.messageId === progressB.id), false);

      await bridge3.waitForIdle();
      await new Promise((r) => setTimeout(r, 60));

      const replyB = sent.find(
        (m) => m.replyToMessageId === "810000000000000002" && !m.silent,
      );
      assert.ok(replyB, "Restarted bridge must stream and deliver still-running turn");
      assert.ok(replyB.content.includes(`pid=${originalMainPid}`));
      assert.ok(replyB.content.includes(`sid=${originalMainSid}`));
      assert.ok(deleted.some((d) => d.messageId === progressB.id));
      assert.equal(daemon.getHealth().pending_turns, 0);

      // === Scenario C: Thread deletion explicitly destroys the daemon worker ===
      bridge3.handleThreadDelete({ id: THREAD_ID, guildId: GUILD_ID, parentId: CHANNEL_ID });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        daemon.getHealth().workers.some((w) => w.workerKey === `thread:${THREAD_ID}`),
        false,
        "Deleting a thread must terminate its worker in acp-daemon",
      );

      bridge3.stop();
    } finally {
      await daemon.close();
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("warmUp() reattaches running daemon turns before cleaning stranded progress messages (no 404 race)", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magic-maid-acp-warmup-"));
    const daemon = await startAcpDaemonServer({ token: "test-manager-token", host: "127.0.0.1", port: 0, onLog: () => {} });
    try {
      const cliPath = writeMockAcpScript(tmpDir);
      const { client, sent, edited, deleted } = createFakeDiscordClient();
      const activeProgressFilePath = path.join(tmpDir, "active-progress.json");

      const makeConfig = (): CopilotBridgeConfig => ({
        enabled: true,
        mode: "acp",
        acpDaemonUrl: daemon.url, acpDaemonToken: "test-manager-token",
        allowedUserIds: [ALLOWED_USER],
        channelIds: [CHANNEL_ID],
        mentionsOnly: true,
        sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
        sessionsFilePath: path.join(tmpDir, "copilot-sessions.json"),
        settingsFilePath: path.join(tmpDir, "copilot-bridge-settings.json"),
        activeProgressFilePath,
        cliPath,
        cwd: tmpDir,
        model: "gemini-4-neon",
        allowAll: true,
        allowAllTools: true,
        timeoutMs: 0,
        progressIntervalMs: 50,
        progressIntroDurationMs: 0,
        maxQueueSize: 10,
      });

      const bridge1 = new CopilotBridge({ config: makeConfig(), client });
      await bridge1.warmUp();

      bridge1.handleEvent(
        makeEvent("820000000000000001", `<@${BOT_ID}> DELAY_450MS warmup race check`, CHANNEL_ID),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 120));

      const activeProgress = sent.find(
        (m) => m.channelId === CHANNEL_ID && m.replyToMessageId === "820000000000000001" && m.silent,
      );
      assert.ok(activeProgress, "Expected silent progress message for in-flight turn");

      // Detach mid-turn (simulating restart-http.ps1)
      await bridge1.pauseQueues();
      await bridge1.gracefulStop({ drainTimeoutMs: 0 });
      assert.equal(daemon.getHealth().running_turns, 1);

      // Inject an unrelated truly stranded progress message alongside the active one
      const strandedMsgId = "980000000000000999";
      writeFileSync(
        activeProgressFilePath,
        JSON.stringify({
          entries: [
            {
              channel_id: CHANNEL_ID,
              message_id: activeProgress.id,
              user_id: ALLOWED_USER,
              started_at: new Date().toISOString(),
            },
            {
              channel_id: CHANNEL_ID,
              message_id: strandedMsgId,
              user_id: ALLOWED_USER,
              started_at: new Date().toISOString(),
            },
          ],
        }),
        "utf8",
      );

      // Restarted bridge calls warmUp() BEFORE gateway READY calls reattachPendingTurns()
      const bridge2 = new CopilotBridge({ config: makeConfig(), client });
      await bridge2.warmUp();

      // Active turn's progress message MUST NOT be deleted by warmUp(), while the stranded one IS cleaned up!
      assert.equal(
        deleted.some((d) => d.messageId === activeProgress.id),
        false,
        "warmUp() must not delete progress message of a still-running daemon turn",
      );
      assert.equal(
        deleted.some((d) => d.messageId === strandedMsgId),
        true,
        "warmUp() should still clean up genuinely stranded progress messages",
      );

      // Subsequent idempotent reattach (as gateway.onReady does) should not duplicate delivery
      const dupReattached = await bridge2.reattachPendingTurns();
      assert.equal(dupReattached, 0);

      await bridge2.waitForIdle();
      await new Promise((r) => setTimeout(r, 60));

      const replies = sent.filter(
        (m) => m.replyToMessageId === "820000000000000001" && !m.silent,
      );
      assert.equal(replies.length, 1, "Expected exactly one final reply after warmUp reattach");
      assert.ok(
        deleted.some((d) => d.messageId === activeProgress.id),
        "Active progress message should be cleaned up when final reply is posted",
      );
      assert.equal(
        edited.some((e) => e.messageId === activeProgress.id && e.content.includes("Interrupted")),
        false,
        "Active progress message must never be marked interrupted",
      );

      bridge2.stop();
    } finally {
      await daemon.close();
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("resumes a turn stream from the last event after the connection drops mid-turn", async () => {
    const requested: string[] = [];
    const ndjson = (lines: object[], failAfter = false) => {
      const queue = lines.map((line) => new TextEncoder().encode(`${JSON.stringify(line)}\n`));
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = queue.shift();
          if (next) controller.enqueue(next);
          else if (failAfter) controller.error(new TypeError("terminated"));
          else controller.close();
        },
      });
    };
    const fakeFetch = (async (url: string) => {
      requested.push(new URL(url).search);
      const body = requested.length === 1
        ? ndjson([{ type: "progress", index: 0, update: { kind: "thought", text: "a" } }, { type: "heartbeat" }], true)
        : ndjson([
            { type: "progress", index: 1, update: { kind: "thought", text: "b" } },
            { type: "done", result: { text: "finished", stopReason: "end_turn", timedOut: false }, sessionId: "s1" },
          ]);
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    const progress: string[] = [];
    const reconnects: string[] = [];
    const client = new AcpDaemonClient("http://daemon", fakeFetch);
    const outcome = await client.streamTurn("turn-1", {
      onProgress: (u) => progress.push((u as { text: string }).text),
      onReconnect: (reason) => reconnects.push(reason),
    });

    assert.equal(outcome.result.text, "finished");
    assert.deepEqual(requested, ["?from=0", "?from=1"]);
    assert.deepEqual(progress, ["a", "b"]);
    assert.deepEqual(reconnects, ["terminated"]);
  });

  it("does not retry when the daemon reports the turn itself failed", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls += 1;
      return new Response(`${JSON.stringify({ type: "error", error: "model rejected", sessionId: null })}\n`, { status: 200 });
    }) as unknown as typeof fetch;
    const client = new AcpDaemonClient("http://daemon", fakeFetch);
    await assert.rejects(client.streamTurn("turn-2"), /model rejected/);
    assert.equal(calls, 1);
  });
});
