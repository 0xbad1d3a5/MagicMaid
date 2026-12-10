import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridgeConfig } from "../dist/config.js";
import {
  buildCopilotAcpArgs,
  CopilotAcpClient,
  type AcpProgressUpdate,
} from "../dist/copilot-acp.js";
import {
  buildSanitizedChildEnv,
  CopilotBridge,
  isModelUnavailableError,
  isModelUnavailableReplyText,
  pickBestAvailableModel,
  type CopilotBridgeDiscordClient,
} from "../dist/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/events.js";

const BOT_ID = "999999999999999999";
const ALLOWED_USER = "111111111111111111";
const GUILD_ID = "333333333333333333";
const CHANNEL_ID = "444444444444444444";
const SECRET_TOKEN = "MTIzNDU2Nzg5MDEyMzQ1Njc4.ACP.SECRETTOKEN12345";

function writeFakeAcpServerScript(tmpDir: string): string {
  const scriptPath = path.join(tmpDir, "fake-acp-server.mjs");
  const statePath = path.join(tmpDir, "fake-acp-state.json");

  const code = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const stateFile = ${JSON.stringify(statePath)};
function loadState() {
  if (existsSync(stateFile)) {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  }
  return { sessions: {}, spawns: 0, configCalls: [], permissionOutcomes: [], cancels: 0 };
}
function saveState(st) {
  writeFileSync(stateFile, JSON.stringify(st), "utf8");
}

const bootState = loadState();
bootState.spawns += 1;
bootState.lastHasDiscordToken = Object.keys(process.env).some((k) => k.toUpperCase() === "DISCORD_BOT_TOKEN");
bootState.lastArgv = process.argv.slice(2);
saveState(bootState);

let currentModel = "claude-sonnet-5.5";
let currentEffort = "medium";
let currentContext = "default";
let buf = "";
let pendingPermissionResolve = null;
let pendingPromptTimer = null;
let pendingPromptId = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function getConfigOptions() {
  const st = loadState();
  const modelList = Array.isArray(st.availableModels)
    ? st.availableModels
    : ["claude-sonnet-5.5", "claude-opus-5.5", "gpt-5"];
  return [
    { id: "model", category: "model", name: "Model", currentValue: currentModel, options:
      modelList.map((v) => ({ value: v })),
    },
    { id: "reasoning_effort", category: "thought_level", name: "Reasoning Effort", currentValue: currentEffort, options: [
      { value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" },
    ]},
    { id: "contextTier", name: "Context Size", currentValue: currentContext, options: [
      { value: "default" }, { value: "long_context" },
    ]},
  ];
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    handle(msg);
  }
});

function handle(msg) {
  // Response to server-initiated session/request_permission
  if (msg.id !== undefined && msg.method === undefined && pendingPermissionResolve) {
    const resolve = pendingPermissionResolve;
    pendingPermissionResolve = null;
    resolve(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
        agentInfo: { name: "FakeCopilotAcp", version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sid = randomUUID();
    const st = loadState();
    st.sessions[sid] = { turns: 0 };
    saveState(st);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: sid, configOptions: getConfigOptions() },
    });
    return;
  }

  if (msg.method === "session/load") {
    const sid = msg.params?.sessionId;
    const st = loadState();
    if (!sid || !st.sessions[sid]) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32002, message: "Resource not found: Session " + sid + " not found" },
      });
      return;
    }
    // Replay a historical chunk during session/load (must NOT bleed into next prompt!)
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "hist-1",
          content: { type: "text", text: "HISTORICAL_REPLAY_NOISE" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: sid, configOptions: getConfigOptions() },
    });
    return;
  }

  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const { configId, value } = msg.params || {};
    if (configId === "model") currentModel = value;
    if (configId === "reasoning_effort") currentEffort = value;
    if (configId === "contextTier") currentContext = value;
    const st = loadState();
    st.configCalls.push({ configId, value });
    saveState(st);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: getConfigOptions() },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    const st = loadState();
    st.cancels += 1;
    saveState(st);
    if (pendingPromptTimer) {
      clearTimeout(pendingPromptTimer);
      pendingPromptTimer = null;
    }
    if (pendingPromptId !== null) {
      const id = pendingPromptId;
      pendingPromptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const text = msg.params?.prompt?.[0]?.text ?? "";

    if (text.includes("SLOW_TIMEOUT")) {
      pendingPromptId = msg.id;
      pendingPromptTimer = setTimeout(() => {
        pendingPromptId = null;
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 10_000);
      return;
    }

    if (text.includes("MULTI_STEP_NULL_IDS")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Downloading the attached image to inspect it." },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", title: "download_image", status: "running" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Checking live bridge status in ACP mode." },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", title: "get_health", status: "completed" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Nice upgrade — " },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "everything is healthy!" },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("MULTI_STEP_DISTINCT_IDS")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "msg-pre-1",
            content: { type: "text", text: "Step one narration." },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", title: "inspect_repo", status: "running" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "msg-final-2",
            content: { type: "text", text: "Final answer part 1. " },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "msg-final-2",
            content: { type: "text", text: "Final answer part 2." },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("SIMULATE_MODEL_400")) {
      const st = loadState();
      st.availableModels = ["auto", "gpt-5.3-codex"];
      saveState(st);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "err-400",
            content: {
              type: "text",
              text: "Error: Execution failed: 400 The requested model is not supported. (Request ID: TEST-400)",
            },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("ENDS_ON_TOOL_CALL")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Completed update before final tool call." },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", title: "cleanup_tool", status: "completed" },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    const finishPrompt = (permOutcome) => {
      const st = loadState();
      if (st.sessions[sid]) st.sessions[sid].turns += 1;
      if (permOutcome) st.permissionOutcomes.push(permOutcome);
      saveState(st);

      // Emit thought chunk + tool call (must be IGNORED)
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "INTERNAL_THOUGHT_DO_NOT_POST" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", title: "running_tool" },
        },
      });

      // Emit real streamed agent_message_chunk pieces
      const imageBlocks = (msg.params?.prompt || []).filter((p) => p && p.type === "image");
      const imageInfo = imageBlocks.length > 0
        ? " IMAGES=" + imageBlocks.map((b) => b.mimeType + ":" + b.data.length).join(",")
        : "";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: {
              type: "text",
              text: "PID=" + process.pid + " SID=" + sid + " MODEL=" + currentModel + "/" + currentEffort + "/" + currentContext + imageInfo,
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: permOutcome ? " PERM=" + permOutcome.outcome : "" },
          },
        },
      });

      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    };

    if (text.includes("NEED_PERMISSION")) {
      pendingPermissionResolve = (res) => finishPrompt(res?.outcome);
      send({
        jsonrpc: "2.0",
        id: 9001,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      return;
    }

    finishPrompt(null);
  }
}
`;
  writeFileSync(scriptPath, code, "utf8");
  return scriptPath;
}

function createFakeDiscordClient(): {
  client: CopilotBridgeDiscordClient;
  sent: Array<{ channelId: string; content: string; replyToMessageId?: string }>;
  reactions: Array<{ emoji: string }>;
} {
  const sent: Array<{ channelId: string; content: string; replyToMessageId?: string }> = [];
  const reactions: Array<{ emoji: string }> = [];
  let seq = 1;
  return {
    sent,
    reactions,
    client: {
      async sendMessage(channelId, content, options) {
        sent.push({ channelId, content, replyToMessageId: options?.replyToMessageId });
        return {
          id: `70000000000000000${seq++}`,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true },
          content,
          timestamp: "2026-01-01T00:00:00.000Z",
          edited_timestamp: null,
          reply_to_message_id: options?.replyToMessageId ?? null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async editMessage(channelId, messageId, content) {
        sent.push({ channelId, content });
        return {
          id: messageId,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true },
          content,
          timestamp: "2026-01-01T00:00:00.000Z",
          edited_timestamp: "2026-01-01T00:00:01.000Z",
          reply_to_message_id: null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      async addReaction(_channelId, _messageId, emoji) {
        reactions.push({ emoji });
        return { added: true, channel_id: CHANNEL_ID, message_id: "1", emoji };
      },
      async triggerTyping() {},
    },
  };
}

function makeEvent(id: string, content: string): DiscordEventRecord {
  return {
    id,
    guild_id: GUILD_ID,
    channel_id: CHANNEL_ID,
    author: { id: ALLOWED_USER, username: "owner", global_name: "Owner", bot: false },
    content,
    timestamp: "2026-01-01T00:00:00.000Z",
    reply_to_message_id: null,
    mentions_bot: true,
    attachments: [],
    embed_count: 0,
  };
}

describe("CopilotAcpClient & warm ACP CopilotBridge", () => {
  it("builds expected ACP CLI args", () => {
    const args = buildCopilotAcpArgs({
      allowAll: true,
      allowAllTools: true,
      model: "claude-opus-5.5",
      reasoningEffort: "xhigh",
      contextTier: "long_context",
    });
    assert.ok(args.includes("--acp"));
    assert.ok(args.includes("--no-auto-update"));
    assert.ok(args.includes("--autopilot"));
    assert.ok(args.includes("--secret-env-vars=DISCORD_BOT_TOKEN,COPILOT_GITHUB_TOKEN"));
    assert.ok(args.includes("--allow-all"));
    assert.equal(args.includes("--allow-all-tools"), false);
    assert.equal(args[args.indexOf("--model") + 1], "claude-opus-5.5");
    assert.equal(args[args.indexOf("--reasoning-effort") + 1], "xhigh");
    assert.equal(args[args.indexOf("--context") + 1], "long_context");
  });

  it("reuses one warm ACP process across turns, !model, !reset, auto-approves permissions, and recovers from crashes", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-acp-e2e-"));
    try {
      const fakeAcpScript = writeFakeAcpServerScript(tmpDir);
      const statePath = path.join(tmpDir, "fake-acp-state.json");
      const sessionFile = path.join(tmpDir, "copilot-session-id");
      const settingsFile = path.join(tmpDir, "copilot-bridge-settings.json");

      // Pre-populate a missing session ID to test session/load (-32002) -> session/new fallback
      writeFileSync(sessionFile, "00000000-0000-0000-0000-000000000000\n", "utf8");

      const { client, sent } = createFakeDiscordClient();
      const config: CopilotBridgeConfig = {
        enabled: true,
        mode: "acp",
        allowedUserIds: [ALLOWED_USER],
        channelIds: [],
        mentionsOnly: true,
        sessionIdFilePath: sessionFile,
        settingsFilePath: settingsFile,
        cliPath: fakeAcpScript,
        cwd: tmpDir,
        allowAll: true,
        allowAllTools: true,
        timeoutMs: 10_000,
        progressIntervalMs: 0,
        maxQueueSize: 20,
        interruptOnNewMessage: false,
      };

      const bridge = new CopilotBridge({
        config,
        client,
        baseEnv: { ...process.env, DISCORD_BOT_TOKEN: SECRET_TOKEN },
        typingIntervalMs: 2_000,
      });

      try {
        // 1. Pre-warm: spawns ACP, tries session/load (not found), falls back to session/new & persists UUID
        await bridge.warmUp();
        const warmStatus = bridge.getStatus();
        assert.equal(warmStatus.mode, "acp");
        assert.equal(warmStatus.acp_connected, true);
        assert.ok(warmStatus.acp_pid && warmStatus.acp_pid > 0);
        assert.ok(warmStatus.session_id);
        assert.notEqual(warmStatus.session_id, "00000000-0000-0000-0000-000000000000");
        assert.equal(readFileSync(sessionFile, "utf8").trim(), warmStatus.session_id);

        const firstPid = warmStatus.acp_pid!;
        const firstSessionId = warmStatus.session_id!;

        // Verify DISCORD_BOT_TOKEN was stripped from child env
        const bootState = JSON.parse(readFileSync(statePath, "utf8"));
        assert.equal(bootState.lastHasDiscordToken, false);
        assert.equal(bootState.spawns, 1);

        // 2. Two sequential prompts reuse the EXACT same warm PID & session_id, ignoring thought chunks
        bridge.handleEvent(makeEvent("710000000000000001", `<@${BOT_ID}> first prompt`), BOT_ID);
        bridge.handleEvent(
          makeEvent("710000000000000002", `<@${BOT_ID}> NEED_PERMISSION second prompt`),
          BOT_ID,
        );
        await bridge.waitForIdle();

        assert.equal(sent.length, 2);
        assert.ok(sent[0].content.includes(`PID=${firstPid}`));
        assert.ok(sent[0].content.includes(`SID=${firstSessionId}`));
        assert.equal(sent[0].content.includes("INTERNAL_THOUGHT_DO_NOT_POST"), false);
        assert.equal(sent[0].content.includes("HISTORICAL_REPLAY_NOISE"), false);
        assert.ok(sent[1].content.includes(`PID=${firstPid}`));
        assert.ok(sent[1].content.includes("PERM=selected"));

        // 3. Live !model updates config options on the SAME warm ACP process
        bridge.handleEvent(
          makeEvent("710000000000000003", `<@${BOT_ID}> !model claude-opus-5.5 xhigh long_context`),
          BOT_ID,
        );
        await bridge.waitForIdle();

        bridge.handleEvent(makeEvent("710000000000000004", `<@${BOT_ID}> verify model`), BOT_ID);
        await bridge.waitForIdle();

        const afterModelReply = sent[sent.length - 1].content;
        assert.ok(afterModelReply.includes(`PID=${firstPid}`));
        assert.ok(afterModelReply.includes("MODEL=claude-opus-5.5/xhigh/long_context"));

        // 4. Live !reset opens a brand-new session on the SAME warm PID & re-applies active model/effort/context
        bridge.handleEvent(makeEvent("710000000000000005", `<@${BOT_ID}> !reset`), BOT_ID);
        await bridge.waitForIdle();

        const rotatedSessionId = bridge.getStatus().session_id!;
        assert.notEqual(rotatedSessionId, firstSessionId);
        assert.equal(bridge.getStatus().acp_pid, firstPid);
        assert.equal(readFileSync(sessionFile, "utf8").trim(), rotatedSessionId);

        // 5. Crash recovery: kill the warm ACP process -> next prompt respawns and calls session/load
        process.kill(firstPid);
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(bridge.getStatus().acp_connected, false);

        bridge.handleEvent(makeEvent("710000000000000006", `<@${BOT_ID}> after crash`), BOT_ID);
        await bridge.waitForIdle();

        const recoveredStatus = bridge.getStatus();
        assert.equal(recoveredStatus.acp_connected, true);
        assert.ok(recoveredStatus.acp_pid && recoveredStatus.acp_pid !== firstPid);
        assert.equal(recoveredStatus.session_id, rotatedSessionId);

        const afterCrashReply = sent[sent.length - 1].content;
        assert.ok(afterCrashReply.includes(`PID=${recoveredStatus.acp_pid}`));
        assert.ok(afterCrashReply.includes(`SID=${rotatedSessionId}`));
        // Historical replay during session/load must NOT appear in the prompt reply
        assert.equal(afterCrashReply.includes("HISTORICAL_REPLAY_NOISE"), false);

        const finalState = JSON.parse(readFileSync(statePath, "utf8"));
        assert.equal(finalState.spawns, 2);
      } finally {
        const pidBeforeStop = bridge.getStatus().acp_pid;
        bridge.stop();
        assert.equal(bridge.getStatus().acp_connected, false);
        assert.equal(bridge.getStatus().acp_pid, null);
        if (pidBeforeStop) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("sends session/cancel on prompt timeout and cancels permissions when allowAll/allowAllTools are false", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-acp-timeout-"));
    try {
      const fakeAcpScript = writeFakeAcpServerScript(tmpDir);
      const statePath = path.join(tmpDir, "fake-acp-state.json");

      const acp = new CopilotAcpClient({
        command: process.execPath,
        prefixArgs: [fakeAcpScript],
        cwd: tmpDir,
        env: buildSanitizedChildEnv(process.env),
        allowAll: false,
        allowAllTools: false,
        cancelGraceMs: 500,
      });

      try {
        await acp.ensureReady(null);

        // Permission request is cancelled when allowAll and allowAllTools are false
        const permRes = await acp.prompt("NEED_PERMISSION check", { timeoutMs: 5_000 });
        assert.equal(permRes.timedOut, false);
        assert.ok(permRes.text.includes("PERM=cancelled"));

        // Timeout triggers session/cancel and settles cleanly
        const timeoutRes = await acp.prompt("SLOW_TIMEOUT check", { timeoutMs: 120 });
        assert.equal(timeoutRes.timedOut, true);

        const st = JSON.parse(readFileSync(statePath, "utf8"));
        assert.equal(st.cancels, 1);
      } finally {
        acp.stop();
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("segments pre-tool narration from final answer (with null or distinct messageIds) and falls back if turn ends on tool_call", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-acp-segments-"));
    try {
      const fakeAcpScript = writeFakeAcpServerScript(tmpDir);
      const acp = new CopilotAcpClient({
        command: process.execPath,
        prefixArgs: [fakeAcpScript],
        cwd: tmpDir,
        env: buildSanitizedChildEnv(process.env),
        allowAll: true,
        allowAllTools: true,
      });

      try {
        await acp.ensureReady(null);

        // 1. Multi-step turn with messageId: null -> progress sees intermediate narration, final text has ONLY post-tool answer
        const nullIdProgress: AcpProgressUpdate[] = [];
        const nullIdRes = await acp.prompt("MULTI_STEP_NULL_IDS", {
          timeoutMs: 5_000,
          onProgress: (u) => nullIdProgress.push(u),
        });
        assert.equal(nullIdRes.timedOut, false);
        assert.equal(nullIdRes.text, "Nice upgrade — everything is healthy!");
        assert.equal(nullIdRes.text.includes("Downloading the attached image"), false);
        assert.equal(nullIdRes.text.includes("Checking live bridge status"), false);
        const progressMessages = nullIdProgress
          .filter((u) => u.kind === "message")
          .map((u) => u.text);
        assert.deepEqual(progressMessages, [
          "Downloading the attached image to inspect it.",
          "Checking live bridge status in ACP mode.",
          "Nice upgrade — ",
          "Nice upgrade — everything is healthy!",
        ]);

        // 2. Multi-step turn with distinct messageIds -> returns only final concatenated deltas
        const distinctRes = await acp.prompt("MULTI_STEP_DISTINCT_IDS", { timeoutMs: 5_000 });
        assert.equal(distinctRes.text, "Final answer part 1. Final answer part 2.");
        assert.equal(distinctRes.text.includes("Step one narration"), false);

        // 3. Turn ending right on a tool_call with no trailing text -> falls back to last non-empty segment
        const endsOnToolRes = await acp.prompt("ENDS_ON_TOOL_CALL", { timeoutMs: 5_000 });
        assert.equal(endsOnToolRes.text, "Completed update before final tool call.");
      } finally {
        acp.stop();
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("isolates admin and restricted user into separate ACP processes, sessions, and permission policies", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-acp-multirole-"));
    try {
      const fakeAcpScript = writeFakeAcpServerScript(tmpDir);
      const OTHER_USER = "222222222222222222";
      const sent: Array<{ content: string; replyTo?: string }> = [];
      const fakeDiscord: CopilotBridgeDiscordClient = {
        async sendMessage(channelId, content, opts) {
          sent.push({ content, replyTo: opts?.replyToMessageId });
          return {
            id: `5000000000000000${sent.length}`,
            channel_id: channelId,
            author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true },
            content,
            timestamp: "2026-01-01T00:00:00.000Z",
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
            author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true },
            content,
            timestamp: "2026-01-01T00:00:00.000Z",
            edited_timestamp: "2026-01-01T00:00:01.000Z",
            reply_to_message_id: null,
            attachments: [],
            embed_count: 0,
            reactions: [],
          };
        },
        async addReaction(channelId, messageId, emoji) {
          return { added: true, channel_id: channelId, message_id: messageId, emoji };
        },
        async triggerTyping() {},
      };

      const config: CopilotBridgeConfig = {
        enabled: true,
        mode: "acp",
        allowedUserIds: [ALLOWED_USER, OTHER_USER],
        userRoles: { [ALLOWED_USER]: "admin", [OTHER_USER]: "user" },
        channelIds: [],
        mentionsOnly: true,
        sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
        sessionsFilePath: path.join(tmpDir, "copilot-sessions.json"),
        sandboxRootDir: path.join(tmpDir, "sandboxes"),
        settingsFilePath: path.join(tmpDir, "copilot-bridge-settings.json"),
        cliPath: fakeAcpScript,
        cwd: tmpDir,
        allowAll: true,
        allowAllTools: true,
        timeoutMs: 0,
        progressIntervalMs: 0,
        maxQueueSize: 10,
      };

      const bridge = new CopilotBridge({ config, client: fakeDiscord });
      try {
        await bridge.warmUp();
        const afterWarm = bridge.getStatus();
        // Admin pre-warms; restricted user remains lazy until first message
        assert.equal(afterWarm.users.find((u) => u.user_id === ALLOWED_USER)?.acp_connected, true);
        assert.equal(afterWarm.users.find((u) => u.user_id === OTHER_USER)?.acp_connected, false);

        bridge.handleEvent(
          {
            guild_id: GUILD_ID,
            channel_id: CHANNEL_ID,
            id: "600000000000000090",
            author: { id: ALLOWED_USER, username: "admin", global_name: "Admin", bot: false },
            content: `<@${BOT_ID}> NEED_PERMISSION admin`,
            timestamp: "2026-01-01T00:00:00.000Z",
            reply_to_message_id: null,
            mentions_bot: true,
            attachments: [],
            embed_count: 0,
          },
          BOT_ID,
        );
        bridge.handleEvent(
          {
            guild_id: GUILD_ID,
            channel_id: CHANNEL_ID,
            id: "600000000000000091",
            author: { id: OTHER_USER, username: "user", global_name: "User", bot: false },
            content: `<@${BOT_ID}> NEED_PERMISSION user`,
            timestamp: "2026-01-01T00:00:00.000Z",
            reply_to_message_id: null,
            mentions_bot: true,
            attachments: [],
            embed_count: 0,
          },
          BOT_ID,
        );
        await bridge.waitForIdle();

        const adminReply = sent.find((m) => m.replyTo === "600000000000000090")!.content;
        const userReply = sent.find((m) => m.replyTo === "600000000000000091")!.content;

        // Admin auto-approved; restricted user cancelled
        assert.ok(adminReply.includes("PERM=selected"));
        assert.ok(userReply.includes("PERM=cancelled"));

        // Separate ACP PIDs and separate session IDs
        const finalStatus = bridge.getStatus();
        const adminSt = finalStatus.users.find((u) => u.user_id === ALLOWED_USER)!;
        const userSt = finalStatus.users.find((u) => u.user_id === OTHER_USER)!;
        assert.ok(adminSt.acp_pid && userSt.acp_pid && adminSt.acp_pid !== userSt.acp_pid);
        assert.ok(adminSt.session_id && userSt.session_id && adminSt.session_id !== userSt.session_id);

        // Verify restricted ACP args never include --allow-all and include lockdown flags
        const restrictedArgs = buildCopilotAcpArgs({
          allowAll: false,
          allowAllTools: false,
          restricted: true,
          disallowTempDir: true,
          noCustomInstructions: true,
          disableBuiltinMcps: true,
          disableMcpServers: ["computer-use", "browser-use", "discord"],
          availableTools: ["sql"],
          denyTools: ["shell", "write", "read"],
        });
        assert.equal(restrictedArgs.includes("--allow-all"), false);
        assert.equal(restrictedArgs.includes("--allow-all-tools"), false);
        assert.equal(restrictedArgs.includes("--allow-tool"), false);
        assert.ok(restrictedArgs.includes("--disallow-temp-dir"));
        assert.ok(restrictedArgs.includes("--disable-builtin-mcps"));
        assert.ok(restrictedArgs.includes("--available-tools"));
        assert.ok(restrictedArgs.includes("--deny-tool"));
      } finally {
        bridge.stop();
        await new Promise((r) => setTimeout(r, 120));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("interrupts an in-flight ACP turn via session/cancel on a new message, deletes old progress, and keeps warm PID", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-acp-interrupt-"));
    try {
      const fakeAcpScript = writeFakeAcpServerScript(tmpDir);
      const statePath = path.join(tmpDir, "fake-acp-state.json");
      const sent: Array<{ id: string; content: string; replyTo?: string }> = [];
      const edited: Array<{ id: string; content: string }> = [];
      const deleted: string[] = [];

      const fakeDiscord: CopilotBridgeDiscordClient = {
        async sendMessage(channelId, content, opts) {
          const id = `5000000000000000${sent.length + 1}`;
          sent.push({ id, content, replyTo: opts?.replyToMessageId });
          return {
            id,
            channel_id: channelId,
            author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true },
            content,
            timestamp: "2026-01-01T00:00:00.000Z",
            edited_timestamp: null,
            reply_to_message_id: opts?.replyToMessageId ?? null,
            attachments: [],
            embed_count: 0,
            reactions: [],
          };
        },
        async editMessage(channelId, messageId, content) {
          edited.push({ id: messageId, content });
          return {
            id: messageId,
            channel_id: channelId,
            author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true },
            content,
            timestamp: "2026-01-01T00:00:00.000Z",
            edited_timestamp: "2026-01-01T00:00:01.000Z",
            reply_to_message_id: null,
            attachments: [],
            embed_count: 0,
            reactions: [],
          };
        },
        async deleteMessage(channelId, messageId) {
          deleted.push(messageId);
          return { deleted: true, channel_id: channelId, message_id: messageId };
        },
        async addReaction(channelId, messageId, emoji) {
          return { added: true, channel_id: channelId, message_id: messageId, emoji };
        },
        async triggerTyping() {},
      };

      const config: CopilotBridgeConfig = {
        enabled: true,
        mode: "acp",
        allowedUserIds: [ALLOWED_USER],
        channelIds: [],
        mentionsOnly: true,
        sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
        sessionsFilePath: path.join(tmpDir, "copilot-sessions.json"),
        settingsFilePath: path.join(tmpDir, "copilot-bridge-settings.json"),
        cliPath: fakeAcpScript,
        cwd: tmpDir,
        allowAll: true,
        allowAllTools: true,
        timeoutMs: 0,
        progressIntervalMs: 5_000,
        maxQueueSize: 10,
        interruptOnNewMessage: true,
      };

      const bridge = new CopilotBridge({ config, client: fakeDiscord });
      try {
        await bridge.warmUp();
        const pidBefore = bridge.getStatus().acp_pid!;
        const sidBefore = bridge.getStatus().session_id!;

        // 1. Start a slow turn (SLOW_TIMEOUT takes 10s unless cancelled)
        bridge.handleEvent(
          {
            guild_id: GUILD_ID,
            channel_id: CHANNEL_ID,
            id: "600000000000000101",
            author: { id: ALLOWED_USER, username: "admin", global_name: "Admin", bot: false },
            content: `<@${BOT_ID}> SLOW_TIMEOUT original task`,
            timestamp: "2026-01-01T00:00:00.000Z",
            reply_to_message_id: null,
            mentions_bot: true,
            attachments: [],
            embed_count: 0,
          },
          BOT_ID,
        );
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(sent.length, 1);
        const firstProgressId = sent[0].id;
        assert.equal(sent[0].content, "⏳ Working…");

        // 2. Interrupt with a new prompt -> cancels SLOW_TIMEOUT via session/cancel, deletes firstProgressId, replies on new message
        bridge.handleEvent(
          {
            guild_id: GUILD_ID,
            channel_id: CHANNEL_ID,
            id: "600000000000000102",
            author: { id: ALLOWED_USER, username: "admin", global_name: "Admin", bot: false },
            content: `<@${BOT_ID}> quick steering follow-up`,
            timestamp: "2026-01-01T00:00:01.000Z",
            reply_to_message_id: null,
            mentions_bot: true,
            attachments: [],
            embed_count: 0,
          },
          BOT_ID,
        );
        await bridge.waitForIdle();

        assert.equal(deleted.includes(firstProgressId), true);
        const finalReply = sent.find(
          (m) => m.replyTo === undefined && !m.content.startsWith("⏳") && m.content.includes(`PID=${pidBefore}`),
        );
        assert.ok(finalReply?.content.includes(`PID=${pidBefore}`));
        assert.ok(finalReply?.content.includes(`SID=${sidBefore}`));
        assert.equal(bridge.getStatus().acp_pid, pidBefore);

        const st = JSON.parse(readFileSync(statePath, "utf8"));
        assert.equal(st.cancels, 1);
      } finally {
        bridge.stop();
        await new Promise((r) => setTimeout(r, 120));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("downloads Discord CDN image attachments and sends them as native ACP image blocks while ignoring non-CDN/non-image URLs", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-acp-images-"));
    try {
      const fakeAcpScript = writeFakeAcpServerScript(tmpDir);
      const { client, sent } = createFakeDiscordClient();
      const fetchedUrls: string[] = [];
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      const fakeFetch: typeof fetch = async (input) => {
        fetchedUrls.push(String(input));
        return new Response(fakePng, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      };

      const config: CopilotBridgeConfig = {
        enabled: true,
        mode: "acp",
        allowedUserIds: [ALLOWED_USER],
        channelIds: [],
        mentionsOnly: true,
        sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
        sessionsFilePath: path.join(tmpDir, "copilot-sessions.json"),
        settingsFilePath: path.join(tmpDir, "copilot-bridge-settings.json"),
        cliPath: fakeAcpScript,
        cwd: tmpDir,
        allowAll: true,
        allowAllTools: true,
        timeoutMs: 0,
        progressIntervalMs: 0,
        maxQueueSize: 10,
      };

      const bridge = new CopilotBridge({ config, client, fetchFn: fakeFetch });
      try {
        bridge.handleEvent(
          {
            guild_id: GUILD_ID,
            channel_id: CHANNEL_ID,
            id: "600000000000000150",
            author: { id: ALLOWED_USER, username: "admin", global_name: "Admin", bot: false },
            content: `<@${BOT_ID}> inspect this image`,
            timestamp: "2026-01-01T00:00:00.000Z",
            reply_to_message_id: null,
            mentions_bot: true,
            attachments: [
              {
                id: "1",
                filename: "teto.png",
                url: "https://cdn.discordapp.com/attachments/1/2/teto.png",
                content_type: "image/png",
                size: fakePng.byteLength,
              },
              {
                id: "2",
                filename: "notes.txt",
                url: "https://cdn.discordapp.com/attachments/1/2/notes.txt",
                content_type: "text/plain",
                size: 12,
              },
              {
                id: "3",
                filename: "evil.png",
                url: "http://127.0.0.1:3847/health",
                content_type: "image/png",
                size: 12,
              },
            ],
            embed_count: 0,
          },
          BOT_ID,
        );
        await bridge.waitForIdle();

        assert.deepEqual(fetchedUrls, ["https://cdn.discordapp.com/attachments/1/2/teto.png"]);
        const expectedB64Len = fakePng.toString("base64").length;
        const reply = sent.find((m) => m.content.includes(`IMAGES=image/png:${expectedB64Len}`));
        assert.ok(reply);
        assert.equal(reply.replyToMessageId, undefined);
      } finally {
        bridge.stop();
        await new Promise((r) => setTimeout(r, 120));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("pauses chats and !nuke on favored model outage, restarts ACP to refresh policy list, runs diagnostic-only on best available model, and auto-recovers", async () => {
    // Helper unit assertions
    assert.equal(
      isModelUnavailableError("400 The requested model is not supported."),
      true,
    );
    assert.equal(
      isModelUnavailableReplyText(
        "Error: Execution failed: 400 The requested model is not supported. (Request ID: ABC)",
      ),
      true,
    );
    // Normal chat text mentioning the phrase must NOT trigger outage mode
    assert.equal(
      isModelUnavailableReplyText(
        "Earlier today GitHub returned 400 The requested model is not supported during the outage.",
      ),
      false,
    );
    assert.equal(
      pickBestAvailableModel(["auto", "gpt-5.3-codex", "gemini-4-neon"], ["gemini-4-neon"]),
      "gpt-5.3-codex",
    );
    assert.equal(pickBestAvailableModel(["auto"], ["gemini-4-neon"]), "auto");

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-acp-outage-"));
    try {
      const fakeAcpScript = writeFakeAcpServerScript(tmpDir);
      const statePath = path.join(tmpDir, "fake-acp-state.json");
      const fakeLogsDir = path.join(tmpDir, "copilot-logs");
      mkdirSync(fakeLogsDir, { recursive: true });
      writeFileSync(
        path.join(fakeLogsDir, "process-test.log"),
        "2026-12-10T17:03:31Z [WARNING] server policy fetch failed (Server returned 503)\n" +
          "2026-12-10T17:26:35Z [WARNING] picker_models: 2\n",
        "utf8",
      );

      // Start with favored model gemini-4-neon present in catalog
      writeFileSync(
        statePath,
        JSON.stringify({
          sessions: {},
          configCalls: [],
          cancels: 0,
          permissionOutcomes: [],
          availableModels: ["gemini-4-neon", "claude-haiku-4.5", "gpt-5.3-codex", "auto"],
        }),
        "utf8",
      );

      const { client, sent } = createFakeDiscordClient();
      let nukeCalls = 0;
      client.nukeChannel = async (channelId) => {
        nukeCalls += 1;
        return {
          old_channel_id: channelId,
          new_channel_id: "444444444444444999",
          name: "magic-maid",
          guild_id: GUILD_ID,
          overwrites_copied: 1,
        };
      };

      const diagnosticCalls: Array<{ model: string; prompt: string; args: string[] }> = [];
      const config: CopilotBridgeConfig = {
        enabled: true,
        mode: "acp",
        allowedUserIds: [ALLOWED_USER],
        channelIds: [],
        mentionsOnly: true,
        sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
        sessionsFilePath: path.join(tmpDir, "copilot-sessions.json"),
        settingsFilePath: path.join(tmpDir, "copilot-bridge-settings.json"),
        cliPath: fakeAcpScript,
        cwd: tmpDir,
        model: "gemini-4-neon",
        allowAll: true,
        allowAllTools: true,
        timeoutMs: 0,
        progressIntervalMs: 0,
        maxQueueSize: 10,
      };

      const logs: string[] = [];
      const bridge = new CopilotBridge({
        config,
        client,
        copilotLogsDir: fakeLogsDir,
        modelRestartAttempts: 2,
        modelRestartDelayMs: 10,
        modelRefreshCooldownMs: 0,
        onLog: (m) => logs.push(m),
        cliRunner: async (req) => {
          const model = req.args[req.args.indexOf("--model") + 1] ?? "";
          const prompt = req.args[req.args.indexOf("-p") + 1] ?? "";
          diagnosticCalls.push({ model, prompt, args: req.args });
          return {
            stdout: "- GitHub returned 503 during policy refresh, shrinking picker_models to 2.\n- gemini-4-neon is temporarily missing; wait for recovery.",
            stderr: "",
            exitCode: 0,
            timedOut: false,
          };
        },
      });

      try {
        await bridge.warmUp();
        const pidBeforeOutage = bridge.getStatus().acp_pid!;

        // 1. Trigger a 400 model-not-supported error on favored model (also shrinks fake catalog to ["auto", "gpt-5.3-codex"])
        bridge.handleEvent(
          {
            guild_id: GUILD_ID,
            channel_id: CHANNEL_ID,
            id: "600000000000000601",
            author: { id: ALLOWED_USER, username: "admin", global_name: "Admin", bot: false },
            content: `<@${BOT_ID}> SIMULATE_MODEL_400`,
            timestamp: "2026-12-10T17:27:40.000Z",
            reply_to_message_id: null,
            mentions_bot: true,
            attachments: [],
            embed_count: 0,
          },
          BOT_ID,
        );
        await bridge.waitForIdle();

        // ACP restarted (new PID!) to refresh policy list
        const statusDuringOutage = bridge.getStatus();
        assert.ok(
          statusDuringOutage.acp_pid && statusDuringOutage.acp_pid !== pidBeforeOutage,
          `pidBefore=${pidBeforeOutage}, status=${JSON.stringify(statusDuringOutage)}, logs=${logs.join(" | ")}`,
        );
        assert.ok(statusDuringOutage.users[0].model_outage);
        assert.equal(statusDuringOutage.users[0].model_outage?.favored_model, "gemini-4-neon");
        assert.equal(statusDuringOutage.users[0].model_outage?.diagnostic_model, "gpt-5.3-codex");

        // Understandable initial error message posted BEFORE diagnostic
        const initialOutageMsg = sent.find((m) => /Favored model `gemini-4-neon` stopped responding/i.test(m.content));
        const diagOutageMsg = sent.find((m) => /Diagnostic \(via `gpt-5\.3-codex`, read-only\)/i.test(m.content));
        assert.ok(initialOutageMsg);
        assert.equal(initialOutageMsg.replyToMessageId, undefined);
        assert.ok(diagOutageMsg);
        assert.equal(diagOutageMsg.replyToMessageId, "600000000000000601");

        // Diagnostic CLI ran ONLY on best available model (gpt-5.3-codex) with zero tools and recent log excerpt
        assert.equal(diagnosticCalls.length, 1);
        assert.equal(diagnosticCalls[0].model, "gpt-5.3-codex");
        assert.equal(diagnosticCalls[0].args.includes("--disable-builtin-mcps"), true);
        assert.equal(diagnosticCalls[0].args.includes("--deny-tool"), true);
        assert.match(diagnosticCalls[0].prompt, /Server returned 503/);
        assert.doesNotMatch(diagnosticCalls[0].prompt, /SIMULATE_MODEL_400/);

        // 2. While in outage, !nuke MUST NOT run (channel untouched!)
        bridge.handleEvent(
          {
            guild_id: GUILD_ID,
            channel_id: CHANNEL_ID,
            id: "600000000000000602",
            author: { id: ALLOWED_USER, username: "admin", global_name: "Admin", bot: false },
            content: `<@${BOT_ID}> !nuke`,
            timestamp: "2026-12-10T17:28:00.000Z",
            reply_to_message_id: null,
            mentions_bot: true,
            attachments: [],
            embed_count: 0,
          },
          BOT_ID,
        );
        await new Promise((r) => setTimeout(r, 180));
        assert.equal(nukeCalls, 0);
        const nukeReply = sent.find((m) => /`!nuke` was \*\*not\*\* run/i.test(m.content));
        assert.ok(nukeReply);
        assert.equal(nukeReply.replyToMessageId, undefined);

        // 3. While still in outage, normal chat MUST NOT execute on ACP or fallback model
        const turnsBefore = JSON.parse(readFileSync(statePath, "utf8")).sessions[
          statusDuringOutage.session_id!
        ].turns;
        bridge.handleEvent(
          {
            guild_id: GUILD_ID,
            channel_id: CHANNEL_ID,
            id: "600000000000000603",
            author: { id: ALLOWED_USER, username: "admin", global_name: "Admin", bot: false },
            content: `<@${BOT_ID}> do something risky`,
            timestamp: "2026-12-10T17:28:10.000Z",
            reply_to_message_id: null,
            mentions_bot: true,
            attachments: [],
            embed_count: 0,
          },
          BOT_ID,
        );
        await bridge.waitForIdle();
        const turnsAfterBlocked = JSON.parse(readFileSync(statePath, "utf8")).sessions[
          bridge.getStatus().session_id!
        ].turns;
        assert.equal(turnsAfterBlocked, turnsBefore);
        assert.equal(diagnosticCalls.length, 1);

        // 4. Simulate GitHub recovering (gemini-4-neon returns to catalog): next message refreshes ACP, clears outage, and runs!
        const recoveredState = JSON.parse(readFileSync(statePath, "utf8"));
        recoveredState.availableModels = ["gemini-4-neon", "claude-haiku-4.5", "gpt-5.3-codex", "auto"];
        writeFileSync(statePath, JSON.stringify(recoveredState), "utf8");

        bridge.handleEvent(
          {
            guild_id: GUILD_ID,
            channel_id: CHANNEL_ID,
            id: "600000000000000604",
            author: { id: ALLOWED_USER, username: "admin", global_name: "Admin", bot: false },
            content: `<@${BOT_ID}> back online?`,
            timestamp: "2026-12-10T17:38:00.000Z",
            reply_to_message_id: null,
            mentions_bot: true,
            attachments: [],
            embed_count: 0,
          },
          BOT_ID,
        );
        await bridge.waitForIdle();

        assert.equal(bridge.getStatus().users[0].model_outage, null);
        const recoveredReply = sent.find((m) => m.content.includes("PID="));
        assert.ok(recoveredReply?.content.includes("PID="));
        assert.equal(recoveredReply?.replyToMessageId, undefined);
      } finally {
        bridge.stop();
        await new Promise((r) => setTimeout(r, 120));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
