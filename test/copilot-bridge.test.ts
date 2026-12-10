import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridgeConfig } from "../dist/config.js";
import type { AcpProgressUpdate, CopilotAcpClient } from "../dist/copilot-acp.js";
import {
  buildCopilotCliArgs,
  buildSanitizedChildEnv,
  CopilotBridge,
  formatProgressMessage,
  spawnCopilotCli,
  splitDiscordMessage,
  stripBotMention,
  type CopilotBridgeDiscordClient,
  type CopilotCliRunRequest,
  type CopilotCliRunResult,
} from "../dist/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/events.js";

const BOT_ID = "999999999999999999";
const ALLOWED_USER = "111111111111111111";
const OTHER_USER = "222222222222222222";
const GUILD_ID = "333333333333333333";
const CHANNEL_ID = "444444444444444444";
const OTHER_CHANNEL = "444444444444444445";
const SECRET_TOKEN = "MTIzNDU2Nzg5MDEyMzQ1Njc4.BRIDGE.SECRETTOKEN99999";

interface RecordedDiscordCalls {
  sent: Array<{
    id: string;
    channelId: string;
    content: string;
    replyToMessageId?: string;
    repliedUser?: boolean;
    silent?: boolean;
    files?: Array<{ filename: string; size: number; contentType?: string }>;
  }>;
  edited: Array<{
    channelId: string;
    messageId: string;
    content: string;
    repliedUser?: boolean;
  }>;
  deleted: Array<{ channelId: string; messageId: string }>;
  reactions: Array<{ channelId: string; messageId: string; emoji: string }>;
  typings: string[];
}

function createFakeDiscordClient(options: { editDelayMs?: number } = {}): {
  client: CopilotBridgeDiscordClient;
  calls: RecordedDiscordCalls;
} {
  const calls: RecordedDiscordCalls = {
    sent: [],
    edited: [],
    deleted: [],
    reactions: [],
    typings: [],
  };
  let seq = 1;
  const client: CopilotBridgeDiscordClient = {
    async sendMessage(channelId, content, sendOptions) {
      const id = `50000000000000000${seq++}`;
      calls.sent.push({
        id,
        channelId,
        content,
        replyToMessageId: sendOptions?.replyToMessageId,
        repliedUser: sendOptions?.repliedUser,
        silent: sendOptions?.silent,
        files: sendOptions?.files?.map((f) => ({
          filename: f.filename,
          size: f.data.byteLength,
          contentType: f.contentType,
        })),
      });
      return {
        id,
        channel_id: channelId,
        author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true },
        content,
        timestamp: "2026-01-01T00:00:00.000Z",
        edited_timestamp: null,
        reply_to_message_id: sendOptions?.replyToMessageId ?? null,
        attachments: [],
        embed_count: 0,
        reactions: [],
      };
    },
    async editMessage(channelId, messageId, content, editOptions) {
      if (options.editDelayMs) {
        await new Promise((r) => setTimeout(r, options.editDelayMs));
      }
      calls.edited.push({
        channelId,
        messageId,
        content,
        repliedUser: editOptions?.repliedUser,
      });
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
      calls.deleted.push({ channelId, messageId });
      return { deleted: true, channel_id: channelId, message_id: messageId };
    },
    async addReaction(channelId, messageId, emoji) {
      calls.reactions.push({ channelId, messageId, emoji });
      return { added: true, channel_id: channelId, message_id: messageId, emoji };
    },
    async triggerTyping(channelId) {
      calls.typings.push(channelId);
    },
  };
  return { client, calls };
}

function makeEvent(overrides: Partial<DiscordEventRecord> & { id: string }): DiscordEventRecord {
  return {
    guild_id: GUILD_ID,
    channel_id: CHANNEL_ID,
    author: { id: ALLOWED_USER, username: "owner", global_name: "Owner", bot: false },
    content: `<@${BOT_ID}> hello copilot`,
    timestamp: "2026-01-01T00:00:00.000Z",
    reply_to_message_id: null,
    mentions_bot: true,
    attachments: [],
    embed_count: 0,
    ...overrides,
  };
}

function makeConfig(tmpDir: string, overrides: Partial<CopilotBridgeConfig> = {}): CopilotBridgeConfig {
  return {
    enabled: true,
    mode: "cli",
    allowedUserIds: [ALLOWED_USER],
    channelIds: [],
    mentionsOnly: true,
    sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
    settingsFilePath: path.join(tmpDir, "copilot-bridge-settings.json"),
    cwd: tmpDir,
    allowAll: false,
    allowAllTools: true,
    timeoutMs: 30_000,
    progressIntervalMs: 0,
    maxQueueSize: 20,
    ...overrides,
  };
}

describe("CopilotBridge helpers", () => {
  it("strips bot mentions cleanly and builds safe CLI args", () => {
    const BOT_ROLE_ID = "555555555555555501";
    const OTHER_ROLE_ID = "555555555555555502";
    assert.equal(stripBotMention(`<@${BOT_ID}>   !status`, BOT_ID), "!status");
    assert.equal(stripBotMention(`Hey <@!${BOT_ID}> run tests`, BOT_ID), "Hey run tests");
    assert.equal(
      stripBotMention(`<@&${BOT_ROLE_ID}>   !status`, BOT_ID, [BOT_ROLE_ID]),
      "!status",
    );
    assert.equal(
      stripBotMention(`Hey <@&${BOT_ROLE_ID}> check <@&${OTHER_ROLE_ID}>`, BOT_ID, [BOT_ROLE_ID]),
      `Hey check <@&${OTHER_ROLE_ID}>`,
    );

    const argsAll = buildCopilotCliArgs({
      sessionId: "sess-1",
      prompt: "hello",
      allowAllTools: true,
      model: "gpt-5",
    });
    assert.deepEqual(argsAll, [
      "--session-id",
      "sess-1",
      "-s",
      "--no-color",
      "--no-ask-user",
      "--autopilot",
      "--secret-env-vars=DISCORD_BOT_TOKEN,COPILOT_GITHUB_TOKEN",
      "--allow-all-tools",
      "--model",
      "gpt-5",
      "-p",
      "hello",
    ]);

    const argsDiscordOnly = buildCopilotCliArgs({
      sessionId: "sess-1",
      prompt: "hello",
      allowAll: false,
      allowAllTools: false,
    });
    assert.ok(argsDiscordOnly.includes("--allow-tool"));
    assert.ok(argsDiscordOnly.includes("discord"));
    assert.equal(argsDiscordOnly.includes("--allow-all-tools"), false);
    assert.equal(argsDiscordOnly.includes("--allow-all"), false);

    const argsAllowAll = buildCopilotCliArgs({
      sessionId: "sess-1",
      prompt: "hello",
      model: "claude-sonnet-5",
      reasoningEffort: "xhigh",
      contextTier: "long_context",
      allowAll: true,
      allowAllTools: true,
    });
    assert.ok(argsAllowAll.includes("--allow-all"));
    assert.equal(argsAllowAll.includes("--allow-all-tools"), false);
    assert.equal(argsAllowAll.includes("--allow-tool"), false);
    assert.equal(argsAllowAll[argsAllowAll.indexOf("--reasoning-effort") + 1], "xhigh");
    assert.equal(argsAllowAll[argsAllowAll.indexOf("--context") + 1], "long_context");
  });

  it("strips DISCORD_BOT_TOKEN from child environment case-insensitively", () => {
    const env = buildSanitizedChildEnv({
      PATH: "/usr/bin",
      DISCORD_BOT_TOKEN: SECRET_TOKEN,
      discord_bot_token: SECRET_TOKEN,
      OTHER_VAR: "keep",
    });
    assert.equal(env.DISCORD_BOT_TOKEN, undefined);
    assert.equal(env.discord_bot_token, undefined);
    assert.equal(env.OTHER_VAR, "keep");
  });

  it("splits long replies into <=2000-character chunks while preserving code fences", () => {
    const body = "```ts\n" + Array.from({ length: 120 }, (_, i) => `const line${i} = "value_${i}_abcdef";`).join("\n") + "\n```";
    assert.ok(body.length > 2500);
    const chunks = splitDiscordMessage(body, 2000);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 2000, `Chunk length ${chunk.length} exceeded 2000`);
      const fenceCount = (chunk.match(/```/g) ?? []).length;
      assert.equal(fenceCount % 2, 0, "Each chunk should have balanced code fences");
    }
    assert.ok(chunks[1].startsWith("```ts\n"));
  });
});

describe("CopilotBridge behavior", () => {
  it("fails closed when enabled with an empty allowedUserIds list", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-failclosed-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      let cliCalled = false;
      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, { allowedUserIds: [] }),
        client,
        cliRunner: async () => {
          cliCalled = true;
          return { stdout: "nope", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      const status = bridge.getStatus();
      assert.equal(status.enabled, true);
      assert.equal(status.allowed_user_count, 0);
      assert.match(status.last_error ?? "", /fail closed/i);

      bridge.handleEvent(makeEvent({ id: "600000000000000001" }), BOT_ID);
      await bridge.waitForIdle();

      assert.equal(cliCalled, false);
      assert.equal(calls.sent.length, 0);
      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects non-allowlisted users, bot authors, wrong channels, and non-mentions", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-filter-"));
    try {
      const { client } = createFakeDiscordClient();
      let cliRuns = 0;
      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, { channelIds: [CHANNEL_ID], mentionsOnly: true }),
        client,
        cliRunner: async () => {
          cliRuns += 1;
          return { stdout: "ok", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      // Non-allowlisted user
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000001",
          author: { id: OTHER_USER, username: "stranger", global_name: null, bot: false },
        }),
        BOT_ID,
      );
      // Bot message (even if author ID somehow matched allowlist)
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000002",
          author: { id: ALLOWED_USER, username: "bot", global_name: null, bot: true },
        }),
        BOT_ID,
      );
      // Non-allowlisted channel
      bridge.handleEvent(
        makeEvent({ id: "600000000000000003", channel_id: OTHER_CHANNEL }),
        BOT_ID,
      );
      // Non-mention when mentionsOnly=true
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000004",
          content: "no mention here",
          mentions_bot: false,
        }),
        BOT_ID,
      );

      await bridge.waitForIdle();
      assert.equal(cliRuns, 0);
      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reuses one persisted session_id across turns and restarts, and serializes concurrent turns", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-serial-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const observedSessionIds: string[] = [];
      let activeRuns = 0;
      let maxConcurrentRuns = 0;
      const runOrder: string[] = [];

      const runner = async (req: CopilotCliRunRequest): Promise<CopilotCliRunResult> => {
        activeRuns += 1;
        maxConcurrentRuns = Math.max(maxConcurrentRuns, activeRuns);
        const sessionIdx = req.args.indexOf("--session-id");
        observedSessionIds.push(req.args[sessionIdx + 1]);
        assert.equal(req.env.DISCORD_BOT_TOKEN, undefined);

        const prompt = req.args[req.args.indexOf("-p") + 1];
        const tag = prompt.includes("first") ? "first" : "second";
        runOrder.push(`start:${tag}`);
        await new Promise((r) => setTimeout(r, 35));
        runOrder.push(`end:${tag}`);
        activeRuns -= 1;

        return { stdout: `Reply for ${tag}`, stderr: "", exitCode: 0, timedOut: false };
      };

      const config = makeConfig(tmpDir, { interruptOnNewMessage: false });
      const bridge1 = new CopilotBridge({
        config,
        client,
        cliRunner: runner,
        baseEnv: { ...process.env, DISCORD_BOT_TOKEN: SECRET_TOKEN },
        typingIntervalMs: 1000,
      });

      const initialSessionId = bridge1.getStatus().session_id;
      assert.ok(initialSessionId);
      assert.equal(readFileSync(config.sessionIdFilePath, "utf8").trim(), initialSessionId);

      // Enqueue two concurrent mentions
      bridge1.handleEvent(
        makeEvent({ id: "600000000000000010", content: `<@${BOT_ID}> first task` }),
        BOT_ID,
      );
      bridge1.handleEvent(
        makeEvent({ id: "600000000000000011", content: `<@${BOT_ID}> second task` }),
        BOT_ID,
      );

      await bridge1.waitForIdle();

      assert.equal(maxConcurrentRuns, 1);
      assert.deepEqual(runOrder, ["start:first", "end:first", "start:second", "end:second"]);
      assert.deepEqual(observedSessionIds, [initialSessionId, initialSessionId]);
      assert.equal(calls.reactions.filter((r) => r.emoji === "👀").length, 0);
      assert.ok(calls.typings.length >= 2);
      assert.equal(calls.sent.length, 2);
      assert.equal(calls.sent[0].content, "Reply for first");
      assert.equal(calls.sent[0].replyToMessageId, "600000000000000010");
      assert.equal(calls.sent[1].content, "Reply for second");
      assert.equal(calls.sent[1].replyToMessageId, "600000000000000011");

      bridge1.stop();

      // Re-instantiate bridge -> must reload the exact same persisted session_id
      const bridge2 = new CopilotBridge({
        config,
        client,
        cliRunner: runner,
      });
      assert.equal(bridge2.getStatus().session_id, initialSessionId);
      bridge2.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports !status and !reset control commands and persists rotated session_id", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-cmds-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      let cliRuns = 0;
      const config = makeConfig(tmpDir);
      const bridge = new CopilotBridge({
        config,
        client,
        cliRunner: async () => {
          cliRuns += 1;
          return { stdout: "ok", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      const originalId = bridge.getStatus().session_id!;

      // !status replies immediately without running CLI
      bridge.handleEvent(
        makeEvent({ id: "600000000000000020", content: `<@${BOT_ID}> !status` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(cliRuns, 0);
      assert.equal(calls.sent.length, 1);
      assert.ok(calls.sent[0].content.includes(originalId));

      // !reset rotates and persists a fresh UUID
      bridge.handleEvent(
        makeEvent({ id: "600000000000000021", content: `<@${BOT_ID}> !reset` }),
        BOT_ID,
      );
      await bridge.waitForIdle();

      const rotatedId = bridge.getStatus().session_id!;
      assert.notEqual(rotatedId, originalId);
      assert.equal(readFileSync(config.sessionIdFilePath, "utf8").trim(), rotatedId);
      assert.equal(calls.sent.length, 2);
      assert.ok(calls.sent[1].content.includes(rotatedId));
      assert.equal(cliRuns, 0);

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports !model inspection, persisted overrides, validation, CLI arg propagation, and !model reset", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-model-cmd-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const observedArgs: string[][] = [];
      const config = makeConfig(tmpDir, {
        model: "gpt-5",
        reasoningEffort: "medium",
        contextTier: "default",
        allowAll: true,
      });

      const bridge1 = new CopilotBridge({
        config,
        client,
        cliRunner: async (req) => {
          observedArgs.push(req.args);
          return { stdout: "done", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      // Status exposes model, reasoning_effort, context_tier, allow_all
      assert.equal(bridge1.getStatus().model, "gpt-5");
      assert.equal(bridge1.getStatus().reasoning_effort, "medium");
      assert.equal(bridge1.getStatus().context_tier, "default");
      assert.equal(bridge1.getStatus().allow_all, true);

      // !status reply includes active model/effort/context/allow_all
      bridge1.handleEvent(
        makeEvent({ id: "600000000000000050", content: `<@${BOT_ID}> !status` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(calls.sent[0].content.includes("gpt-5"));
      assert.ok(calls.sent[0].content.includes("medium"));
      assert.ok(calls.sent[0].content.includes("Allow all: `true`"));

      // !model (no args) shows current settings
      bridge1.handleEvent(
        makeEvent({ id: "600000000000000051", content: `<@${BOT_ID}> !model` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(calls.sent[1].content.includes("gpt-5"));

      // Invalid reasoning_effort is rejected without modifying settings
      bridge1.handleEvent(
        makeEvent({
          id: "600000000000000052",
          content: `<@${BOT_ID}> !model claude-opus-5.5 invalid_effort long_context`,
        }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.match(calls.sent[2].content, /Invalid `reasoning_effort`/i);
      assert.equal(bridge1.getStatus().model, "gpt-5");

      // Valid !model <model> <reasoning_effort> <context_tier> updates & persists
      bridge1.handleEvent(
        makeEvent({
          id: "600000000000000053",
          content: `<@${BOT_ID}> !model claude-opus-5.5 xhigh long_context`,
        }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(bridge1.getStatus().model, "claude-opus-5.5");
      assert.equal(bridge1.getStatus().reasoning_effort, "xhigh");
      assert.equal(bridge1.getStatus().context_tier, "long_context");
      assert.equal(existsSync(config.settingsFilePath), true);

      // Subsequent CLI run uses updated flags
      bridge1.handleEvent(
        makeEvent({ id: "600000000000000054", content: `<@${BOT_ID}> check flags` }),
        BOT_ID,
      );
      await bridge1.waitForIdle();
      assert.equal(observedArgs.length, 1);
      assert.equal(observedArgs[0][observedArgs[0].indexOf("--model") + 1], "claude-opus-5.5");
      assert.equal(observedArgs[0][observedArgs[0].indexOf("--reasoning-effort") + 1], "xhigh");
      assert.equal(observedArgs[0][observedArgs[0].indexOf("--context") + 1], "long_context");
      assert.ok(observedArgs[0].includes("--allow-all"));

      bridge1.stop();

      // Re-instantiating loads persisted override over env defaults
      const bridge2 = new CopilotBridge({
        config,
        client,
        cliRunner: async () => ({ stdout: "ok", stderr: "", exitCode: 0, timedOut: false }),
      });
      assert.equal(bridge2.getStatus().model, "claude-opus-5.5");
      assert.equal(bridge2.getStatus().reasoning_effort, "xhigh");
      assert.equal(bridge2.getStatus().context_tier, "long_context");

      // !model reset clears persisted file and restores env defaults
      bridge2.handleEvent(
        makeEvent({ id: "600000000000000055", content: `<@${BOT_ID}> !model reset` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(existsSync(config.settingsFilePath), false);
      assert.equal(bridge2.getStatus().model, "gpt-5");
      assert.equal(bridge2.getStatus().reasoning_effort, "medium");
      assert.equal(bridge2.getStatus().context_tier, "default");

      bridge2.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles bot-managed role mentions (<@&roleId>) for prompts, !status, and !reset", async () => {
    const BOT_ROLE_ID = "555555555555555501";
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-role-mention-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const observedPrompts: string[] = [];
      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir),
        client,
        cliRunner: async (req) => {
          observedPrompts.push(req.args[req.args.indexOf("-p") + 1]);
          return { stdout: "Role mention handled", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      const originalId = bridge.getStatus().session_id!;

      // !status via managed role mention
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000040",
          content: `<@&${BOT_ROLE_ID}> !status`,
          mentions_bot: true,
        }),
        BOT_ID,
        [BOT_ROLE_ID],
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(calls.sent.length, 1);
      assert.ok(calls.sent[0].content.includes(originalId));

      // Normal prompt via managed role mention (stripped cleanly)
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000041",
          content: `<@&${BOT_ROLE_ID}> summarize repo status`,
          mentions_bot: true,
        }),
        BOT_ID,
        [BOT_ROLE_ID],
      );
      await bridge.waitForIdle();
      assert.equal(observedPrompts.length, 1);
      assert.equal(observedPrompts[0].includes(`<@&${BOT_ROLE_ID}>`), false);
      assert.ok(observedPrompts[0].includes("summarize repo status"));

      // !reset via managed role mention
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000042",
          content: `<@&${BOT_ROLE_ID}> !reset`,
          mentions_bot: true,
        }),
        BOT_ID,
        [BOT_ROLE_ID],
      );
      await bridge.waitForIdle();
      assert.notEqual(bridge.getStatus().session_id, originalId);

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("chunks >2000-character responses (replying on first chunk only) and handles errors/timeouts cleanly", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-chunk-err-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const longReply = Array.from({ length: 220 }, (_, i) => `Paragraph ${i}: lorem ipsum dolor sit amet.`).join("\n");
      assert.ok(longReply.length > 2500);

      let mode: "long" | "error" | "timeout" = "long";
      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir),
        client,
        tokenProvider: () => SECRET_TOKEN,
        cliRunner: async () => {
          if (mode === "long") {
            return { stdout: longReply, stderr: "", exitCode: 0, timedOut: false };
          }
          if (mode === "error") {
            return {
              stdout: "",
              stderr: `Boom with secret ${SECRET_TOKEN}\nstack trace line 2`,
              exitCode: 1,
              timedOut: false,
            };
          }
          return { stdout: "", stderr: "", exitCode: null, timedOut: true };
        },
      });

      // 1. Long response -> multiple chunks; omits quote when trigger message is directly above
      bridge.handleEvent(makeEvent({ id: "600000000000000030" }), BOT_ID);
      await bridge.waitForIdle();
      assert.ok(calls.sent.length >= 2);
      assert.equal(calls.sent[0].replyToMessageId, undefined);
      assert.equal(calls.sent[1].replyToMessageId, undefined);
      for (const msg of calls.sent) {
        assert.ok(msg.content.length <= 2000);
      }

      // 2. Non-zero exit -> ❌ reaction + sanitized reply without leaking token
      calls.sent.length = 0;
      calls.reactions.length = 0;
      mode = "error";
      bridge.handleEvent(makeEvent({ id: "600000000000000031" }), BOT_ID);
      await bridge.waitForIdle();
      assert.ok(calls.reactions.some((r) => r.emoji === "❌"));
      assert.equal(calls.sent.length, 1);
      assert.equal(calls.sent[0].content.includes(SECRET_TOKEN), false);
      assert.match(calls.sent[0].content, /Copilot CLI failed/i);

      // 3. Timeout -> ❌ reaction + timeout reply
      calls.sent.length = 0;
      calls.reactions.length = 0;
      mode = "timeout";
      bridge.handleEvent(makeEvent({ id: "600000000000000032" }), BOT_ID);
      await bridge.waitForIdle();
      assert.ok(calls.reactions.some((r) => r.emoji === "❌"));
      assert.equal(calls.sent.length, 1);
      assert.match(calls.sent[0].content, /timed out/i);

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("spawns real Node mock CLI with shell: false preserving metacharacters and stripping DISCORD_BOT_TOKEN", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-spawn-"));
    try {
      const mockCliPath = path.join(tmpDir, "mock-copilot.mjs");
      writeFileSync(
        mockCliPath,
        [
          "const idx = process.argv.indexOf('-p');",
          "const prompt = idx >= 0 ? process.argv[idx + 1] : '';",
          "const hasToken = Object.keys(process.env).some((k) => k.toUpperCase() === 'DISCORD_BOT_TOKEN');",
          "process.stdout.write(JSON.stringify({ prompt, hasToken }));",
        ].join("\n"),
        "utf8",
      );

      const trickyPrompt = `Test & | %TEMP% "quotes" 'single'\nLine 2 $HOME`;
      const result = await spawnCopilotCli({
        command: process.execPath,
        args: [mockCliPath, "-p", trickyPrompt],
        cwd: tmpDir,
        env: buildSanitizedChildEnv({ ...process.env, DISCORD_BOT_TOKEN: SECRET_TOKEN }),
        timeoutMs: 10_000,
      });

      assert.equal(result.exitCode, 0);
      assert.equal(result.timedOut, false);
      const parsed = JSON.parse(result.stdout) as { prompt: string; hasToken: boolean };
      assert.equal(parsed.prompt, trickyPrompt);
      assert.equal(parsed.hasToken, false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sends a silent Working reply, deletes it on completion, and sends a fresh final reply so Discord pings", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-fast-"));
    try {
      // With progressIntervalMs > 0, sends silent "⏳ Working…", deletes it, and sends a fresh final reply
      const { client, calls } = createFakeDiscordClient();
      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, { progressIntervalMs: 10_000 }),
        client,
        cliRunner: async () => ({ stdout: "Instant answer", stderr: "", exitCode: 0, timedOut: false }),
      });

      bridge.handleEvent(makeEvent({ id: "600000000000000060" }), BOT_ID);
      await bridge.waitForIdle();

      assert.equal(calls.sent.length, 2);
      assert.equal(calls.sent[0].content, "⏳ Working…");
      assert.equal(calls.sent[0].replyToMessageId, undefined);
      assert.equal(calls.sent[0].repliedUser, false);
      assert.equal(calls.deleted.length, 1);
      assert.equal(calls.deleted[0].messageId, calls.sent[0].id);
      assert.equal(calls.sent[1].content, "Instant answer");
      assert.equal(calls.sent[1].replyToMessageId, undefined);
      assert.equal(calls.sent[1].repliedUser, undefined);
      assert.equal(calls.edited.length, 0);
      bridge.stop();

      // With progressIntervalMs === 0, sends only the final answer directly
      const { client: client2, calls: calls2 } = createFakeDiscordClient();
      const bridgeDisabled = new CopilotBridge({
        config: makeConfig(tmpDir, { progressIntervalMs: 0 }),
        client: client2,
        cliRunner: async () => ({ stdout: "Direct answer", stderr: "", exitCode: 0, timedOut: false }),
      });

      bridgeDisabled.handleEvent(makeEvent({ id: "600000000000000069" }), BOT_ID);
      await bridgeDisabled.waitForIdle();

      assert.equal(calls2.sent.length, 1);
      assert.equal(calls2.sent[0].content, "Direct answer");
      assert.equal(calls2.edited.length, 0);
      assert.equal(calls2.deleted.length, 0);
      bridgeDisabled.stop();

      // With custom animated progressIntroEmoji -> progressEmoji handoff + custom intro text, starts with intro line then swaps emoji cleanly
      const { client: client3, calls: calls3 } = createFakeDiscordClient();
      const introEmoji = "<a:tea_pour:1580664000000000082>";
      const customEmoji = "<a:hourglass:1580672000000000044>";
      const introLine = "*Right away, Goshujin-sama!* Steeping a fresh cup…";
      const bridgeCustomEmoji = new CopilotBridge({
        config: makeConfig(tmpDir, {
          progressIntervalMs: 10_000,
          progressEmoji: customEmoji,
          progressIntroEmoji: introEmoji,
          progressIntroDurationMs: 40,
          progressIntroTexts: [introLine],
        }),
        client: client3,
        cliRunner: async () => {
          await new Promise((r) => setTimeout(r, 95));
          return { stdout: "Custom emoji answer", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      bridgeCustomEmoji.handleEvent(makeEvent({ id: "600000000000000070" }), BOT_ID);
      await bridgeCustomEmoji.waitForIdle();

      assert.equal(calls3.sent[0].content, `${introEmoji} ${introLine}`);
      assert.equal(calls3.edited.length, 1);
      assert.equal(calls3.edited[0].content, `${customEmoji} ${introLine}`);
      assert.equal(calls3.edited[0].repliedUser, false);
      assert.equal(calls3.sent[1].content, "Custom emoji answer");
      assert.equal(
        formatProgressMessage(
          { latestMessageText: "Checking logs.", activeTool: null, lastCompletedTool: null, sawThought: true },
          5,
          undefined,
          customEmoji,
          introLine,
        ),
        `${customEmoji} Checking logs. (5s)`,
      );
      bridgeCustomEmoji.stop();

      // Shuffle-bag cycles through every intro line before repeating, and never repeats back-to-back
      const { client: client4, calls: calls4 } = createFakeDiscordClient();
      const pool = ["Line A", "Line B", "Line C"];
      const bridgeBag = new CopilotBridge({
        config: makeConfig(tmpDir, {
          progressIntervalMs: 10_000,
          progressEmoji: customEmoji,
          progressIntroTexts: pool,
        }),
        client: client4,
        cliRunner: async () => ({ stdout: "ok", stderr: "", exitCode: 0, timedOut: false }),
      });
      for (let i = 0; i < 4; i++) {
        bridgeBag.handleEvent(makeEvent({ id: `60000000000000008${i}` }), BOT_ID);
        await bridgeBag.waitForIdle();
      }
      const pickedProgressLines = calls4.sent
        .filter((m) => m.content.startsWith(customEmoji))
        .map((m) => m.content);
      assert.equal(pickedProgressLines.length, 4);
      assert.equal(new Set(pickedProgressLines.slice(0, 3)).size, 3);
      assert.notEqual(pickedProgressLines[2], pickedProgressLines[3]);
      bridgeBag.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sends one silent progress reply, edits it with live ACP updates, then deletes it and sends a fresh final reply", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-progress-acp-"));
    try {
      const { client, calls } = createFakeDiscordClient({ editDelayMs: 15 });

      // Fake ACP client emitting thought -> tool -> message updates over a slow turn
      const fakeAcp = {
        connected: true,
        pid: 4242,
        currentSessionId: "sess-progress-1",
        async ensureReady() {
          return "sess-progress-1";
        },
        async prompt(
          _text: string,
          opts: { onProgress?: (u: AcpProgressUpdate) => void },
        ) {
          opts.onProgress?.({ kind: "thought" });
          await new Promise((r) => setTimeout(r, 70));
          opts.onProgress?.({ kind: "tool", toolName: "discord-get_messages", toolStatus: "running" });
          await new Promise((r) => setTimeout(r, 70));
          opts.onProgress?.({
            kind: "message",
            text: "Checking recent channel logs now. Found two relevant entries. Extra third sentence omitted.",
          });
          await new Promise((r) => setTimeout(r, 70));
          return { text: "Final verified answer from ACP.", stopReason: "end_turn", timedOut: false };
        },
        async applyModelSettings() {},
        async resetSession() {
          return "sess-progress-2";
        },
        stop() {},
      } as unknown as CopilotAcpClient;

      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, { mode: "acp", progressIntervalMs: 45 }),
        client,
        acpClient: fakeAcp,
      });

      bridge.handleEvent(makeEvent({ id: "600000000000000061" }), BOT_ID);
      await bridge.waitForIdle();

      // First message was silent progress; second is the fresh final reply (no redundant quote when directly below)
      assert.equal(calls.sent.length, 2);
      assert.equal(calls.sent[0].replyToMessageId, undefined);
      assert.equal(calls.sent[0].repliedUser, false);
      assert.equal(calls.sent[0].silent, true);
      assert.match(calls.sent[0].content, /^⏳ /);
      const progressMsgId = calls.sent[0].id;

      // Intermediate ticks edited that progress message while keeping repliedUser: false (uncolored)
      assert.ok(calls.edited.length >= 1);
      assert.ok(calls.edited.every((e) => e.messageId === progressMsgId && e.repliedUser === false));
      const allProgressTexts = [calls.sent[0].content, ...calls.edited.map((e) => e.content)].join("\n");
      assert.match(allProgressTexts, /Thinking|discord-get_messages|Checking recent channel logs/);

      // Progress message was deleted and final answer was posted cleanly directly below
      assert.equal(calls.deleted.length, 1);
      assert.equal(calls.deleted[0].messageId, progressMsgId);
      assert.equal(calls.sent[1].content, "Final verified answer from ACP.");
      assert.equal(calls.sent[1].replyToMessageId, undefined);
      assert.equal(calls.sent[1].repliedUser, undefined);

      // Verify progress formatter never dumps >2 sentences and redacts tokens
      const formatted = formatProgressMessage(
        {
          latestMessageText: `First sentence with ${SECRET_TOKEN}. Second sentence here. Third sentence excluded.`,
          activeTool: "powershell",
          lastCompletedTool: null,
          sawThought: true,
        },
        10,
        SECRET_TOKEN,
      );
      assert.equal(formatted.includes(SECRET_TOKEN), false);
      assert.equal(formatted.includes("Third sentence"), false);
      assert.match(formatted, /^⏳ First sentence.*Running powershell \(10s\)$/);

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("deletes progress message and sends chunk 1 as a fresh reply plus chunk 2+ follow-ups", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-progress-chunks-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const longReply = Array.from(
        { length: 220 },
        (_, i) => `Section ${i}: detailed status line for discord chunking test.`,
      ).join("\n");

      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, { mode: "cli", progressIntervalMs: 35 }),
        client,
        cliRunner: async () => {
          await new Promise((r) => setTimeout(r, 95));
          return { stdout: longReply, stderr: "", exitCode: 0, timedOut: false };
        },
      });

      bridge.handleEvent(makeEvent({ id: "600000000000000062" }), BOT_ID);
      await bridge.waitForIdle();

      // First send was silent progress; deleted on finish; chunk 1 replies directly below; chunk 2+ follow up
      assert.ok(calls.sent.length >= 3);
      assert.match(calls.sent[0].content, /^⏳ Working…/);
      assert.equal(calls.sent[0].replyToMessageId, undefined);
      assert.equal(calls.sent[0].repliedUser, false);
      const progressMsgId = calls.sent[0].id;

      assert.equal(calls.deleted.length, 1);
      assert.equal(calls.deleted[0].messageId, progressMsgId);

      // Chunk 1 sent directly below trigger message (no redundant quote)
      assert.equal(calls.sent[1].replyToMessageId, undefined);
      assert.equal(calls.sent[1].repliedUser, undefined);
      assert.ok(calls.sent[1].content.startsWith("Section 0:"));
      assert.ok(calls.sent[1].content.length <= 2000);

      // Chunk 2+ sent as follow-up messages (no replyToMessageId)
      assert.equal(calls.sent[2].replyToMessageId, undefined);
      assert.ok(calls.sent[2].content.length <= 2000);

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("maintains separate persistent sessions and role-based permissions per user", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-roles-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const recorded: Array<{ userId: string; cwd: string; args: string[]; sessionId: string }> = [];

      const legacySessionId = "legacy-admin-session-1111";
      writeFileSync(path.join(tmpDir, "copilot-session-id"), `${legacySessionId}\n`, "utf8");

      const config = makeConfig(tmpDir, {
        mode: "cli",
        allowedUserIds: [ALLOWED_USER, OTHER_USER],
        userRoles: {
          [ALLOWED_USER]: "admin",
          [OTHER_USER]: "user",
        },
        allowAll: true,
        allowAllTools: true,
        timeoutMs: 0,
      });

      const runner = async (req: CopilotCliRunRequest): Promise<CopilotCliRunResult> => {
        const sid = req.args[req.args.indexOf("--session-id") + 1];
        const prompt = req.args[req.args.indexOf("-p") + 1];
        const uid = prompt.includes(OTHER_USER) ? OTHER_USER : ALLOWED_USER;
        recorded.push({ userId: uid, cwd: req.cwd, args: req.args, sessionId: sid });
        return { stdout: `ok:${uid}:${sid}`, stderr: "", exitCode: 0, timedOut: false };
      };

      const bridge1 = new CopilotBridge({ config, client, cliRunner: runner });

      // Admin inherits legacy session; non-admin gets its own distinct session ID
      const st1 = bridge1.getStatus();
      assert.equal(st1.allowed_user_count, 2);
      const adminStatus = st1.users.find((u) => u.user_id === ALLOWED_USER)!;
      const userStatus = st1.users.find((u) => u.user_id === OTHER_USER)!;
      assert.equal(adminStatus.role, "admin");
      assert.equal(adminStatus.session_id, legacySessionId);
      assert.equal(userStatus.role, "user");
      assert.ok(userStatus.session_id && userStatus.session_id !== legacySessionId);

      // Both users send prompts
      bridge1.handleEvent(makeEvent({ id: "600000000000000070", content: `<@${BOT_ID}> hi admin` }), BOT_ID);
      bridge1.handleEvent(
        makeEvent({
          id: "600000000000000071",
          author: { id: OTHER_USER, username: "guest", global_name: "Guest", bot: false },
          content: `<@${BOT_ID}> hi user`,
        }),
        BOT_ID,
      );
      await bridge1.waitForIdle();

      const adminRun = recorded.find((r) => r.userId === ALLOWED_USER)!;
      const userRun = recorded.find((r) => r.userId === OTHER_USER)!;

      // Admin gets full permissions and main cwd
      assert.equal(adminRun.cwd, tmpDir);
      assert.ok(adminRun.args.includes("--allow-all"));
      assert.equal(adminRun.args.includes("--deny-tool"), false);

      // Restricted user gets isolated sandbox cwd, Docker sandbox MCP allowlist, lockdown flags, and NO allow-all / allow-all-tools / discord allow
      assert.notEqual(userRun.cwd, tmpDir);
      assert.ok(userRun.cwd.includes(OTHER_USER));
      assert.ok(existsSync(userRun.cwd));
      assert.equal(userRun.args.includes("--allow-all"), false);
      assert.equal(userRun.args.includes("--allow-all-tools"), false);
      assert.equal(userRun.args[userRun.args.indexOf("--allow-tool") + 1], "sandbox");
      assert.ok(userRun.args.includes("--disallow-temp-dir"));
      assert.ok(userRun.args.includes("--no-custom-instructions"));
      assert.ok(userRun.args.includes("--disable-builtin-mcps"));
      assert.ok(userRun.args.includes("--disable-mcp-server"));
      assert.ok(userRun.args.includes("computer-use"));
      assert.ok(userRun.args.includes("browser-use"));
      assert.ok(userRun.args.includes("discord"));
      assert.ok(userRun.args.includes("--available-tools"));
      assert.ok(userRun.args.includes("sql"));
      assert.ok(userRun.args.includes("sandbox-run_command"));
      assert.ok(userRun.args.includes("--deny-tool"));
      assert.ok(userRun.args.includes("shell"));
      assert.ok(userRun.args.includes("write"));
      assert.ok(userRun.args.includes("read"));

      // Non-admin user can change their OWN !model independently without changing admin's model, and !status only shows their own session
      bridge1.handleEvent(
        makeEvent({
          id: "600000000000000072",
          author: { id: OTHER_USER, username: "guest", global_name: "Guest", bot: false },
          content: `<@${BOT_ID}> !model gpt-5 low`,
        }),
        BOT_ID,
      );
      bridge1.handleEvent(
        makeEvent({
          id: "600000000000000073",
          author: { id: OTHER_USER, username: "guest", global_name: "Guest", bot: false },
          content: `<@${BOT_ID}> !status`,
        }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 30));
      const modelUpdatedMsg = calls.sent.find((m) => /Updated your Copilot model settings/i.test(m.content));
      assert.match(modelUpdatedMsg?.content ?? "", /Updated your Copilot model settings/i);
      assert.match(modelUpdatedMsg?.content ?? "", /gpt-5/);
      const userStatusMsg = [...calls.sent]
        .reverse()
        .find((m) => m.content.includes(userStatus.session_id!));
      assert.ok(userStatusMsg?.content.includes(userStatus.session_id!));
      assert.ok(userStatusMsg?.content.includes("gpt-5"));
      assert.equal(userStatusMsg?.content.includes(legacySessionId), false);
      // Admin's model remains unaffected
      const stAfterUserModel = bridge1.getStatus();
      assert.equal(stAfterUserModel.users.find((u) => u.user_id === ALLOWED_USER)?.model, null);
      assert.equal(stAfterUserModel.users.find((u) => u.user_id === OTHER_USER)?.model, "gpt-5");
      assert.equal(stAfterUserModel.users.find((u) => u.user_id === OTHER_USER)?.reasoning_effort, "low");

      // !reset by restricted user rotates ONLY their session, not admin's
      bridge1.handleEvent(
        makeEvent({
          id: "600000000000000074",
          author: { id: OTHER_USER, username: "guest", global_name: "Guest", bot: false },
          content: `<@${BOT_ID}> !reset`,
        }),
        BOT_ID,
      );
      await bridge1.waitForIdle();
      const stAfterReset = bridge1.getStatus();
      assert.equal(stAfterReset.users.find((u) => u.user_id === ALLOWED_USER)?.session_id, legacySessionId);
      const rotatedUserSid = stAfterReset.users.find((u) => u.user_id === OTHER_USER)?.session_id!;
      assert.notEqual(rotatedUserSid, userStatus.session_id);
      bridge1.stop();

      // Restart preserves both per-user sessions AND per-user model overrides
      const bridge2 = new CopilotBridge({ config, client, cliRunner: runner });
      const st2 = bridge2.getStatus();
      assert.equal(st2.users.find((u) => u.user_id === ALLOWED_USER)?.session_id, legacySessionId);
      assert.equal(st2.users.find((u) => u.user_id === ALLOWED_USER)?.model, null);
      assert.equal(st2.users.find((u) => u.user_id === OTHER_USER)?.session_id, rotatedUserSid);
      assert.equal(st2.users.find((u) => u.user_id === OTHER_USER)?.model, "gpt-5");
      assert.equal(st2.users.find((u) => u.user_id === OTHER_USER)?.reasoning_effort, "low");
      bridge2.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("interrupts an in-flight turn by default, deletes its progress message, and supports !stop and !queue", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-interrupt-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const started: string[] = [];

      const runner = async (req: CopilotCliRunRequest): Promise<CopilotCliRunResult> => {
        const prompt = req.args[req.args.indexOf("-p") + 1];
        const tag = prompt.includes("LONG_TASK")
          ? "long"
          : prompt.includes("STEER_TASK")
            ? "steer"
            : prompt.includes("QUEUED_TASK")
              ? "queued"
              : "stop_target";
        started.push(tag);

        if (tag === "long" || tag === "stop_target") {
          return new Promise<CopilotCliRunResult>((resolve) => {
            const finish = () =>
              resolve({ stdout: "", stderr: "aborted", exitCode: 1, timedOut: false });
            if (req.signal?.aborted) {
              finish();
              return;
            }
            const timer = setTimeout(() => {
              resolve({ stdout: `Completed ${tag}`, stderr: "", exitCode: 0, timedOut: false });
            }, 5_000);
            req.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                finish();
              },
              { once: true },
            );
          });
        }

        await new Promise((r) => setTimeout(r, 25));
        return { stdout: `Reply for ${tag}`, stderr: "", exitCode: 0, timedOut: false };
      };

      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, {
          mode: "cli",
          progressIntervalMs: 5_000,
          interruptOnNewMessage: true,
        }),
        client,
        cliRunner: runner,
      });

      // 1. Start LONG_TASK (sends progress P1), then interrupt with STEER_TASK
      bridge.handleEvent(
        makeEvent({ id: "600000000000000080", content: `<@${BOT_ID}> LONG_TASK` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(calls.sent.length, 1);
      const p1Id = calls.sent[0].id;
      assert.equal(calls.sent[0].content, "⏳ Working…");

      bridge.handleEvent(
        makeEvent({ id: "600000000000000081", content: `<@${BOT_ID}> STEER_TASK` }),
        BOT_ID,
      );
      // 2. Also explicitly !queue QUEUED_TASK right behind STEER_TASK (must NOT interrupt STEER_TASK)
      bridge.handleEvent(
        makeEvent({ id: "600000000000000082", content: `<@${BOT_ID}> !queue QUEUED_TASK` }),
        BOT_ID,
      );
      await bridge.waitForIdle();

      assert.deepEqual(started, ["long", "steer", "queued"]);
      // P1 from interrupted LONG_TASK was deleted, and no error/❌ was posted for LONG_TASK
      assert.equal(calls.deleted.some((d) => d.messageId === p1Id), true);
      assert.equal(calls.reactions.some((r) => r.emoji === "❌"), false);
      // Both STEER_TASK and QUEUED_TASK completed cleanly with fresh final replies
      assert.equal(calls.sent.some((m) => m.content === "Reply for steer"), true);
      assert.equal(calls.sent.some((m) => m.content === "Reply for queued"), true);

      // 3. !stop interrupts in-flight turn and deletes its progress message
      calls.sent.length = 0;
      calls.deleted.length = 0;
      bridge.handleEvent(
        makeEvent({ id: "600000000000000083", content: `<@${BOT_ID}> STOP_TARGET` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 25));
      const stopTargetProgressId = calls.sent[0].id;

      bridge.handleEvent(
        makeEvent({ id: "600000000000000084", content: `<@${BOT_ID}> !stop` }),
        BOT_ID,
      );
      await bridge.waitForIdle();

      assert.equal(calls.deleted.some((d) => d.messageId === stopTargetProgressId), true);
      assert.equal(calls.sent.some((m) => m.content === "⏹ Stopped."), true);

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists active progress messages, unregisters on completion, and cleans up stranded progress messages on startup", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-stranded-"));
    try {
      const activeProgressFile = path.join(tmpDir, "active-progress.json");
      const { client, calls } = createFakeDiscordClient();

      // Simulate two stranded progress messages left behind by an abrupt crash/reboot
      writeFileSync(
        activeProgressFile,
        JSON.stringify({
          entries: [
            {
              channel_id: CHANNEL_ID,
              message_id: "599999999999999901",
              user_id: ALLOWED_USER,
              started_at: "2026-01-01T00:00:00.000Z",
            },
            {
              channel_id: CHANNEL_ID,
              message_id: "599999999999999902",
              user_id: ALLOWED_USER,
              started_at: "2026-01-01T00:00:01.000Z",
            },
          ],
        }),
        "utf8",
      );

      // Fail delete on the second message to verify edit fallback
      const origDelete = client.deleteMessage!;
      client.deleteMessage = async (ch, mid) => {
        if (mid === "599999999999999902") {
          throw new Error("Discord 50013 missing delete perm");
        }
        return origDelete(ch, mid);
      };

      let sawProgressOnDiskDuringTurn = false;
      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, {
          mode: "cli",
          progressIntervalMs: 5_000,
          activeProgressFilePath: activeProgressFile,
        }),
        client,
        cliRunner: async () => {
          await new Promise((r) => setTimeout(r, 30));
          sawProgressOnDiskDuringTurn = existsSync(activeProgressFile);
          return { stdout: "Fresh reply", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      // warmUp() cleans stranded progress messages even in CLI mode
      await bridge.warmUp();
      assert.equal(calls.deleted.some((d) => d.messageId === "599999999999999901"), true);
      assert.equal(
        calls.edited.some(
          (e) =>
            e.messageId === "599999999999999902" && /Interrupted by server restart/i.test(e.content),
        ),
        true,
      );
      assert.equal(existsSync(activeProgressFile), false);

      // Normal turn writes active-progress.json while running and removes it once finalized
      bridge.handleEvent(
        makeEvent({ id: "600000000000000090", content: `<@${BOT_ID}> hello` }),
        BOT_ID,
      );
      await bridge.waitForIdle();
      assert.equal(sawProgressOnDiskDuringTurn, true);
      assert.equal(existsSync(activeProgressFile), false);

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("gracefulStop drains finishing turns within budget and cleans up active progress if budget expires", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-graceful-"));
    try {
      // 1. Turn completes within drainTimeoutMs -> final answer delivered cleanly, no deletion
      const { client: client1, calls: calls1 } = createFakeDiscordClient();
      const bridge1 = new CopilotBridge({
        config: makeConfig(tmpDir, { mode: "cli", progressIntervalMs: 5_000 }),
        client: client1,
        cliRunner: async () => {
          await new Promise((r) => setTimeout(r, 50));
          return { stdout: "Finished before shutdown", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      bridge1.handleEvent(
        makeEvent({ id: "600000000000000095", content: `<@${BOT_ID}> quick work` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 15));
      await bridge1.gracefulStop({ drainTimeoutMs: 2_000 });
      assert.equal(calls1.sent.some((m) => m.content === "Finished before shutdown"), true);
      assert.equal(calls1.deleted.length, 1);

      // 2. Turn does NOT finish within drainTimeoutMs -> interrupted and progress message deleted
      const { client: client2, calls: calls2 } = createFakeDiscordClient();
      const bridge2 = new CopilotBridge({
        config: makeConfig(tmpDir, { mode: "cli", progressIntervalMs: 5_000 }),
        client: client2,
        cliRunner: async (req) =>
          new Promise<CopilotCliRunResult>((resolve) => {
            const timer = setTimeout(
              () => resolve({ stdout: "too late", stderr: "", exitCode: 0, timedOut: false }),
              5_000,
            );
            req.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve({ stdout: "", stderr: "aborted", exitCode: 1, timedOut: false });
              },
              { once: true },
            );
          }),
      });

      bridge2.handleEvent(
        makeEvent({ id: "600000000000000096", content: `<@${BOT_ID}> slow work` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 25));
      const inFlightProgressId = calls2.sent[0].id;
      await bridge2.gracefulStop({ drainTimeoutMs: 40 });
      assert.equal(calls2.deleted.some((d) => d.messageId === inFlightProgressId), true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports !nuke for all allowlisted users, preserves channel allowlist mapping, and reports 403 cleanly", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-nuke-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const NEW_CHANNEL = "444444444444444499";
      const NEW_CHANNEL_2 = "444444444444444500";
      let failForbidden = false;
      let nukeCount = 0;
      let cliRuns = 0;

      client.nukeChannel = async (channelId) => {
        if (failForbidden) {
          throw Object.assign(new Error("Missing Permissions"), { status: 403 });
        }
        nukeCount += 1;
        return {
          old_channel_id: channelId,
          new_channel_id: nukeCount === 1 ? NEW_CHANNEL : NEW_CHANNEL_2,
          name: "magic-maid",
          guild_id: GUILD_ID,
          overwrites_copied: 3,
        };
      };

      const bannerImgPath = path.join(tmpDir, "magic-maid-banner.png");
      const bannerVideoPath = path.join(tmpDir, "magic-maid.mp4");
      const bannerTextPath = path.join(tmpDir, "banner-footer.txt");
      writeFileSync(bannerImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFileSync(bannerVideoPath, Buffer.from([0x00, 0x00, 0x00, 0x18]));
      writeFileSync(bannerTextPath, "今日は魔法にかかったメイド\n", "utf8");

      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, {
          allowedUserIds: [ALLOWED_USER, OTHER_USER],
          userRoles: { [ALLOWED_USER]: "admin", [OTHER_USER]: "user" },
          channelIds: [CHANNEL_ID],
          nukeBannerFilePaths: [bannerImgPath, bannerVideoPath],
          nukeBannerTextFilePath: bannerTextPath,
        }),
        client,
        clearNoticeAutoDeleteMs: 30,
        cliRunner: async () => {
          cliRuns += 1;
          return { stdout: "works in new channel", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      // 1. 403 surfaces Manage Channels + Manage Roles instructions without deleting anything (and cleans up the instant ack)
      failForbidden = true;
      bridge.handleEvent(
        makeEvent({ id: "600000000000000302", content: `<@${BOT_ID}> !nuke` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(calls.sent.length, 2);
      assert.match(calls.sent[0].content, /Goshujin-sama/i);
      assert.equal(calls.sent[0].replyToMessageId, undefined);
      assert.equal(calls.deleted.some((d) => d.messageId === calls.sent[0].id), true);
      const errMsg = calls.sent[1];
      assert.equal(errMsg.replyToMessageId, undefined);
      assert.match(errMsg.content, /Manage Channels/i);
      assert.match(errMsg.content, /Manage Roles/i);

      // 2. Non-admin allowlisted user can !nuke, posts silent auto-deleting notice in NEW_CHANNEL, and updates channelIds allowlist
      failForbidden = false;
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000303",
          author: { id: OTHER_USER, username: "guest", global_name: "Guest", bot: false },
          content: `<@${BOT_ID}> !nuke`,
        }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 60));
      const newChanMessages = calls.sent.filter((m) => m.channelId === NEW_CHANNEL);
      assert.equal(newChanMessages.length, 4);
      // First three messages are sequential permanent silent banner PNG + video + caption text
      assert.equal(newChanMessages[0].content, "");
      assert.equal(newChanMessages[0].silent, true);
      assert.deepEqual(newChanMessages[0].files, [
        { filename: "magic-maid-banner.png", size: 4, contentType: "image/png" },
      ]);
      assert.equal(newChanMessages[1].content, "");
      assert.equal(newChanMessages[1].silent, true);
      assert.deepEqual(newChanMessages[1].files, [
        { filename: "magic-maid.mp4", size: 4, contentType: "video/mp4" },
      ]);
      assert.equal(newChanMessages[2].content, "今日は魔法にかかったメイド");
      assert.equal(newChanMessages[2].silent, true);
      assert.equal(newChanMessages[2].files, undefined);
      assert.equal(calls.deleted.some((d) => d.messageId === newChanMessages[0].id), false);
      assert.equal(calls.deleted.some((d) => d.messageId === newChanMessages[1].id), false);
      assert.equal(calls.deleted.some((d) => d.messageId === newChanMessages[2].id), false);
      // Fourth message is the auto-deleting nuke notice
      const nukeNotice = newChanMessages[3];
      assert.match(nukeNotice.content, /Channel nuked/);
      assert.equal(nukeNotice.silent, true);
      assert.equal(calls.deleted.some((d) => d.messageId === nukeNotice.id), true);

      // 3. Subsequent prompt in NEW_CHANNEL is accepted by updated channelIds allowlist
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000304",
          channel_id: NEW_CHANNEL,
          content: `<@${BOT_ID}> hello after nuke`,
        }),
        BOT_ID,
      );
      await bridge.waitForIdle();
      assert.equal(cliRuns, 1);

      // 4. !nuke refuses while another user has an active turn in that same channel
      let releaseAdminTurn!: () => void;
      const blockingBridge = new CopilotBridge({
        config: makeConfig(tmpDir, {
          allowedUserIds: [ALLOWED_USER, OTHER_USER],
          userRoles: { [ALLOWED_USER]: "admin", [OTHER_USER]: "user" },
        }),
        client,
        cliRunner: () =>
          new Promise<CopilotCliRunResult>((resolve) => {
            releaseAdminTurn = () =>
              resolve({ stdout: "admin done", stderr: "", exitCode: 0, timedOut: false });
          }),
      });
      const prevNukeCount = nukeCount;
      blockingBridge.handleEvent(
        makeEvent({ id: "600000000000000305", content: `<@${BOT_ID}> long admin work` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      blockingBridge.handleEvent(
        makeEvent({
          id: "600000000000000306",
          author: { id: OTHER_USER, username: "guest", global_name: "Guest", bot: false },
          content: `<@${BOT_ID}> !nuke`,
        }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(nukeCount, prevNukeCount);
      const blockedNotice = calls.sent.find((m) => /Another user's turn is currently running/i.test(m.content));
      assert.match(blockedNotice?.content ?? "", /Another user's turn is currently running/i);
      assert.equal(blockedNotice?.replyToMessageId, undefined);
      releaseAdminTurn();
      await blockingBridge.waitForIdle();
      blockingBridge.stop();

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("summarizes channel history since the last !nuke as Kasane Teto after the lyrics and filters out prior banners/reports", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-nuke-summary-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const NEW_CHANNEL = "444444444444444511";
      const NEW_CHANNEL_EMPTY = "444444444444444512";
      const bannerVideoPath = path.join(tmpDir, "magic-maid.mp4");
      const bannerTextPath = path.join(tmpDir, "banner-caption.txt");
      const summaryPromptPath = path.join(tmpDir, "teto-prompt.txt");
      writeFileSync(bannerVideoPath, Buffer.from([0x00, 0x00, 0x00, 0x18]));
      writeFileSync(bannerTextPath, "今日は魔法にかかったメイド\n", "utf8");
      writeFileSync(summaryPromptPath, "Roleplay as Kasane Teto maid reporting to Goshujin-sama.", "utf8");

      const capturedCliArgs: string[][] = [];
      let nukeSeq = 0;
      let transcriptMode: "populated" | "empty" = "populated";

      client.getMessages = async (channelId) => ({
        channel_id: channelId,
        count: transcriptMode === "populated" ? 6 : 2,
        messages:
          transcriptMode === "populated"
            ? [
                {
                  id: "600000000000000401",
                  channel_id: channelId,
                  author: { id: ALLOWED_USER, username: "owner_user", global_name: "Owner", bot: false },
                  content: `<@${BOT_ID}> !nuke`,
                  timestamp: "2026-12-10T10:25:00.000Z",
                  edited_timestamp: null,
                  reply_to_message_id: null,
                  attachments: [],
                  embed_count: 0,
                  reactions: [],
                },
                {
                  id: "600000000000000400",
                  channel_id: channelId,
                  author: { id: BOT_ID, username: "Teto", global_name: null, bot: true },
                  content: "Fixed the starfield alignment!",
                  timestamp: "2026-12-10T10:20:00.000Z",
                  edited_timestamp: null,
                  reply_to_message_id: null,
                  attachments: [],
                  embed_count: 0,
                  reactions: [],
                },
                {
                  id: "600000000000000399",
                  channel_id: channelId,
                  author: { id: ALLOWED_USER, username: "owner_user", global_name: "Owner", bot: false },
                  content: "Can you fix the starfield alignment?",
                  timestamp: "2026-12-10T10:19:00.000Z",
                  edited_timestamp: null,
                  reply_to_message_id: null,
                  attachments: [],
                  embed_count: 0,
                  reactions: [],
                },
                {
                  id: "600000000000000398",
                  channel_id: channelId,
                  author: { id: BOT_ID, username: "Teto", global_name: null, bot: true },
                  content: "-# ✦ Maid's Report\nOld summary from last nuke",
                  timestamp: "2026-12-10T10:01:00.000Z",
                  edited_timestamp: null,
                  reply_to_message_id: null,
                  attachments: [],
                  embed_count: 0,
                  reactions: [],
                },
                {
                  id: "600000000000000397",
                  channel_id: channelId,
                  author: { id: BOT_ID, username: "Teto", global_name: null, bot: true },
                  content: "今日は魔法にかかったメイド",
                  timestamp: "2026-12-10T10:00:30.000Z",
                  edited_timestamp: null,
                  reply_to_message_id: null,
                  attachments: [],
                  embed_count: 0,
                  reactions: [],
                },
                {
                  id: "600000000000000396",
                  channel_id: channelId,
                  author: { id: BOT_ID, username: "Teto", global_name: null, bot: true },
                  content: "",
                  timestamp: "2026-12-10T10:00:00.000Z",
                  edited_timestamp: null,
                  reply_to_message_id: null,
                  attachments: [
                    {
                      id: "1",
                      filename: "magic-maid.mp4",
                      url: "https://cdn.discordapp.test/magic-maid.mp4",
                      size: 4,
                      content_type: "video/mp4",
                    },
                  ],
                  embed_count: 0,
                  reactions: [],
                },
              ]
            : [
                {
                  id: "600000000000000402",
                  channel_id: channelId,
                  author: { id: ALLOWED_USER, username: "owner_user", global_name: "Owner", bot: false },
                  content: `<@${BOT_ID}> !nuke`,
                  timestamp: "2026-12-10T10:30:00.000Z",
                  edited_timestamp: null,
                  reply_to_message_id: null,
                  attachments: [],
                  embed_count: 0,
                  reactions: [],
                },
                {
                  id: "600000000000000401",
                  channel_id: channelId,
                  author: { id: BOT_ID, username: "Teto", global_name: null, bot: true },
                  content: "今日は魔法にかかったメイド",
                  timestamp: "2026-12-10T10:26:00.000Z",
                  edited_timestamp: null,
                  reply_to_message_id: null,
                  attachments: [],
                  embed_count: 0,
                  reactions: [],
                },
              ],
      });

      const timeline: string[] = [];
      client.nukeChannel = async (channelId, nukeOptions) => {
        nukeSeq += 1;
        const created = {
          old_channel_id: channelId,
          new_channel_id: nukeSeq === 1 ? NEW_CHANNEL : NEW_CHANNEL_EMPTY,
          name: "magic-maid",
          guild_id: GUILD_ID,
          overwrites_copied: 2,
        };
        timeline.push(`create:${created.new_channel_id}:hidden=${nukeOptions?.stageHiddenForBotId ?? "none"}`);
        if (nukeOptions?.beforeDelete) {
          await nukeOptions.beforeDelete(created);
        }
        timeline.push(`delete:${channelId}`);
        return created;
      };

      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, {
          nukeBannerFilePaths: [bannerVideoPath],
          nukeBannerTextFilePath: bannerTextPath,
          nukeSummaryEnabled: true,
          nukeSummaryModel: "claude-haiku-4.5",
          nukeSummaryPromptFilePath: summaryPromptPath,
        }),
        client,
        clearNoticeAutoDeleteMs: 25,
        cliRunner: async (req) => {
          capturedCliArgs.push(req.args);
          return {
            stdout: "Welcome back, Goshujin-sama! We polished the starfield alignment until it sparkled!",
            stderr: "",
            exitCode: 0,
            timedOut: false,
          };
        },
      });

      // 1. Populated channel: summarizes real conversation, skips old banner/lyrics/report/!nuke
      bridge.handleEvent(
        makeEvent({ id: "600000000000000401", content: `<@${BOT_ID}> !nuke` }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(capturedCliArgs.length, 1);
      const args = capturedCliArgs[0];
      assert.equal(args.includes("--disable-builtin-mcps"), true);
      assert.equal(args.includes("--no-custom-instructions"), true);
      const promptArg = args[args.indexOf("-p") + 1];
      assert.match(promptArg, /Kasane Teto/);
      assert.match(promptArg, /Can you fix the starfield alignment\?/);
      assert.match(promptArg, /Fixed the starfield alignment!/);
      assert.doesNotMatch(promptArg, /Old summary from last nuke/);
      assert.doesNotMatch(promptArg, /今日は魔法にかかったメイド/);
      assert.doesNotMatch(promptArg, /!nuke/);

      const newMsgs = calls.sent.filter((m) => m.channelId === NEW_CHANNEL);
      // Order: [0] video, [1] lyrics, [2] maid report placeholder (staged before cutover, edited live after), [3] auto-deleting notice
      assert.equal(newMsgs.length, 4);
      assert.equal(newMsgs[1].content, "今日は魔法にかかったメイド");
      assert.match(newMsgs[2].content, /Preparing my report/);
      const editedReport = calls.edited.find((e) => e.messageId === newMsgs[2].id);
      assert.ok(editedReport);
      assert.match(editedReport.content, /-# ✦ Maid's Report/);
      assert.match(editedReport.content, /Goshujin-sama/);
      assert.equal(timeline[0], `create:${NEW_CHANNEL}:hidden=${BOT_ID}`);
      assert.equal(timeline[1], `delete:${CHANNEL_ID}`);

      // 2. Empty channel since last nuke: posts quiet in-character report without invoking CLI
      transcriptMode = "empty";
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000402",
          channel_id: NEW_CHANNEL,
          content: `<@${BOT_ID}> !nuke`,
        }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(capturedCliArgs.length, 1);
      const emptyChannelMsgs = calls.sent.filter((m) => m.channelId === NEW_CHANNEL_EMPTY);
      assert.ok(
        emptyChannelMsgs.some(
          (m) => m.content.includes("Maid's Report") && m.content.includes("Goshujin-sama"),
        ),
      );

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports !nuke <instructions> to carry over selected attachments and notes into the new channel before deleting the old channel", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-nuke-keep-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const NEW_CHANNEL = "444444444444444522";
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
      const timeline: string[] = [];

      const fakeFetch: typeof fetch = async (input) => {
        timeline.push(`download:${String(input)}`);
        return new Response(fakePng, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      };

      client.getMessages = async (channelId) => ({
        channel_id: channelId,
        count: 3,
        messages: [
          {
            id: "600000000000000505",
            channel_id: channelId,
            author: { id: ALLOWED_USER, username: "owner_user", global_name: "Owner", bot: false },
            content: `<@${BOT_ID}> !nuke keep the clean Teto PNG and the deploy command`,
            timestamp: "2026-12-10T11:55:00.000Z",
            edited_timestamp: null,
            reply_to_message_id: "600000000000000503",
            attachments: [],
            embed_count: 0,
            reactions: [],
          },
          {
            id: "600000000000000503",
            channel_id: channelId,
            author: { id: BOT_ID, username: "Teto", global_name: null, bot: true },
            content: "",
            timestamp: "2026-12-10T11:51:00.000Z",
            edited_timestamp: null,
            reply_to_message_id: null,
            attachments: [
              {
                id: "99",
                filename: "magic-maid-teto-clean-onepass.png",
                url: "https://cdn.discordapp.com/attachments/1/2/magic-maid-teto-clean-onepass.png",
                content_type: "image/png",
                size: fakePng.byteLength,
              },
            ],
            embed_count: 0,
            reactions: [],
          },
          {
            id: "600000000000000501",
            channel_id: channelId,
            author: { id: ALLOWED_USER, username: "owner_user", global_name: "Owner", bot: false },
            content: "Deploy with ./deployment/deploy.ps1",
            timestamp: "2026-12-10T11:45:00.000Z",
            edited_timestamp: null,
            reply_to_message_id: null,
            attachments: [],
            embed_count: 0,
            reactions: [],
          },
        ],
      });

      client.nukeChannel = async (channelId, opts) => {
        const created = {
          old_channel_id: channelId,
          new_channel_id: NEW_CHANNEL,
          name: "magic-maid",
          guild_id: GUILD_ID,
          overwrites_copied: 2,
        };
        if (opts?.beforeDelete) {
          await opts.beforeDelete(created);
        }
        timeline.push(`delete:${channelId}`);
        return created;
      };

      const seenPrompts: string[] = [];
      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, {
          nukeSummaryEnabled: true,
          nukeSummaryModel: "claude-haiku-4.5",
        }),
        client,
        fetchFn: fakeFetch,
        clearNoticeAutoDeleteMs: 25,
        cliRunner: async (req) => {
          const prompt = req.args[req.args.indexOf("-p") + 1] ?? "";
          seenPrompts.push(prompt);
          if (prompt.includes("<keep_instructions>")) {
            return {
              stdout: JSON.stringify({
                items: [
                  {
                    index: 2,
                    keep_text: false,
                    keep_attachments: true,
                    label: "Clean one-pass Teto PNG",
                  },
                ],
                notes: "Deploy command: `./deployment/deploy.ps1`",
              }),
              stderr: "",
              exitCode: 0,
              timedOut: false,
            };
          }
          return {
            stdout: "Welcome back, Goshujin-sama! All packed and tidy!",
            stderr: "",
            exitCode: 0,
            timedOut: false,
          };
        },
      });

      bridge.handleEvent(
        makeEvent({
          id: "600000000000000505",
          reply_to_message_id: "600000000000000503",
          content: `<@${BOT_ID}> !nuke keep the clean Teto PNG and the deploy command`,
        }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 120));

      // Verify selector prompt tagged the replied-to message and downloaded the attachment BEFORE deleting the old channel
      assert.ok(seenPrompts[0].includes("[REPLIED_TO]"));
      assert.ok(seenPrompts[0].includes("magic-maid-teto-clean-onepass.png"));
      assert.equal(
        timeline[0],
        "download:https://cdn.discordapp.com/attachments/1/2/magic-maid-teto-clean-onepass.png",
      );
      assert.equal(timeline[1], `delete:${CHANNEL_ID}`);

      // Verify carried-over attachment + notes were posted cleanly in the new channel
      const newMsgs = calls.sent.filter((m) => m.channelId === NEW_CHANNEL);
      const carriedFileMsg = newMsgs.find(
        (m) => m.files?.some((f) => f.filename === "magic-maid-teto-clean-onepass.png"),
      );
      assert.ok(carriedFileMsg);
      assert.match(carriedFileMsg.content, /Carried Over/);
      assert.match(carriedFileMsg.content, /Clean one-pass Teto PNG/);
      const notesMsg = newMsgs.find((m) => m.content.includes("./deployment/deploy.ps1"));
      assert.ok(notesMsg);

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("recovers cleanly from power-cut duplicate channels across creating, staging, revealed, and boot-offline phases", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-nuke-recovery-"));
    try {
      const pendingNukesFile = path.join(tmpDir, "pending-nukes.json");
      const DISCORD_EPOCH = 1420070400000n;
      const makeSnowflakeAt = (ms: number, seq = 0n) =>
        String(((BigInt(ms) - DISCORD_EPOCH) << 22n) + seq);

      const t0 = Date.parse("2026-12-10T18:06:00.000Z");
      const OLD_STAGING = makeSnowflakeAt(t0 - 600_000, 1n);
      const NEW_STAGING = makeSnowflakeAt(t0 + 500, 2n);
      const OLD_REVEALED = makeSnowflakeAt(t0 - 600_000, 3n);
      const NEW_REVEALED = makeSnowflakeAt(t0 + 1_000, 4n);
      const OLD_CREATING = makeSnowflakeAt(t0 - 600_000, 5n);
      const ORPHAN_CREATING = makeSnowflakeAt(t0 + 2_000, 6n);
      const UNRELATED_OLD = makeSnowflakeAt(t0 - 86_400_000, 7n);

      // Simulate 3 interrupted !nukes persisted on disk before a sudden power cut
      writeFileSync(
        pendingNukesFile,
        JSON.stringify(
          {
            entries: [
              {
                guild_id: GUILD_ID,
                old_channel_id: OLD_STAGING,
                new_channel_id: NEW_STAGING,
                name: "magic-maid",
                parent_id: "333333333333333300",
                phase: "staging",
                started_at: new Date(t0).toISOString(),
              },
              {
                guild_id: GUILD_ID,
                old_channel_id: OLD_REVEALED,
                new_channel_id: NEW_REVEALED,
                name: "other-room",
                parent_id: "333333333333333300",
                phase: "revealed",
                started_at: new Date(t0).toISOString(),
              },
              {
                guild_id: GUILD_ID,
                old_channel_id: OLD_CREATING,
                new_channel_id: null,
                name: "orphan-room",
                parent_id: "333333333333333300",
                phase: "creating",
                started_at: new Date(t0).toISOString(),
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );

      const { client } = createFakeDiscordClient();
      let networkDown = true;
      const deletedChannels: string[] = [];
      const liveChannels = [
        { id: OLD_STAGING, name: "magic-maid", type: 0, type_name: "text", category_id: "333333333333333300", category_name: "Internal", position: 0, topic: null, nsfw: false },
        { id: NEW_STAGING, name: "magic-maid", type: 0, type_name: "text", category_id: "333333333333333300", category_name: "Internal", position: 0, topic: null, nsfw: false },
        { id: OLD_REVEALED, name: "other-room", type: 0, type_name: "text", category_id: "333333333333333300", category_name: "Internal", position: 1, topic: null, nsfw: false },
        { id: NEW_REVEALED, name: "other-room", type: 0, type_name: "text", category_id: "333333333333333300", category_name: "Internal", position: 1, topic: null, nsfw: false },
        { id: OLD_CREATING, name: "orphan-room", type: 0, type_name: "text", category_id: "333333333333333300", category_name: "Internal", position: 2, topic: null, nsfw: false },
        { id: ORPHAN_CREATING, name: "orphan-room", type: 0, type_name: "text", category_id: "333333333333333300", category_name: "Internal", position: 2, topic: null, nsfw: false },
        { id: UNRELATED_OLD, name: "orphan-room", type: 0, type_name: "text", category_id: "333333333333333300", category_name: "Internal", position: 3, topic: null, nsfw: false },
      ];

      client.listChannels = async () => {
        if (networkDown) {
          throw new Error("Network error: ENOTFOUND discord.com");
        }
        return liveChannels.filter((c) => !deletedChannels.includes(c.id));
      };
      client.deleteChannel = async (channelId) => {
        deletedChannels.push(channelId);
        return { deleted: true, channel_id: channelId };
      };

      let cliRuns = 0;
      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, {
          pendingNukesFilePath: pendingNukesFile,
          channelIds: [OLD_REVEALED],
        }),
        client,
        cliRunner: async () => {
          cliRuns += 1;
          return { stdout: "ok", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      // 1. First warmUp() right after boot while DNS/network is down: journal MUST stay on disk!
      await bridge.warmUp();
      assert.equal(deletedChannels.length, 0);
      assert.equal(existsSync(pendingNukesFile), true);

      // 2. Network comes back (Gateway READY triggers recoverPendingNukes):
      networkDown = false;
      const reconciled = await bridge.recoverPendingNukes();
      assert.equal(reconciled, 3);
      // staging -> deleted hidden clone NEW_STAGING (kept OLD_STAGING)
      // revealed -> deleted OLD_REVEALED (kept NEW_REVEALED & updated allowlist)
      // creating -> discovered & deleted ORPHAN_CREATING (kept OLD_CREATING & UNRELATED_OLD untouched!)
      assert.deepEqual(deletedChannels.sort(), [NEW_STAGING, OLD_REVEALED, ORPHAN_CREATING].sort());
      assert.equal(existsSync(pendingNukesFile), false);

      // Verify channelIds allowlist migrated OLD_REVEALED -> NEW_REVEALED
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000701",
          channel_id: NEW_REVEALED,
          content: `<@${BOT_ID}> hello after recovery`,
        }),
        BOT_ID,
      );
      await bridge.waitForIdle();
      assert.equal(cliRuns, 1);

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("treats bare @bot replies to a quoted message as if the message contained the quoted message, and includes quoted context on replies with extra text", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-quoted-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      const prompts: string[] = [];

      client.getMessages = async (channelId, opts) => ({
        channel_id: channelId,
        count: 1,
        messages:
          opts?.around === "600000000000000802"
            ? [
                {
                  id: "600000000000000802",
                  channel_id: channelId,
                  author: { id: ALLOWED_USER, username: "owner_user", global_name: "Owner", bot: false },
                  content: "Fetched fallback quoted question?",
                  timestamp: "2026-12-10T18:10:00.000Z",
                  edited_timestamp: null,
                  reply_to_message_id: null,
                  attachments: [],
                  embed_count: 0,
                  reactions: [],
                },
              ]
            : [],
      });

      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir),
        client,
        cliRunner: async (req) => {
          prompts.push(req.args[req.args.indexOf("-p") + 1] ?? "");
          return { stdout: "answered quoted", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      // 1. Bare @Bot reply with Gateway-embedded referenced_message (text + attachment)
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000810",
          content: `<@${BOT_ID}>`,
          reply_to_message_id: "600000000000000801",
          referenced_message: {
            id: "600000000000000801",
            author: { id: ALLOWED_USER, username: "owner_user", global_name: "Owner", bot: false },
            content: "Was there a single model we could use?",
            attachments: [
              {
                id: "77",
                filename: "shot.png",
                url: "https://cdn.discordapp.com/attachments/1/2/shot.png",
                content_type: "image/png",
                size: 123,
              },
            ],
          },
        }),
        BOT_ID,
      );
      await bridge.waitForIdle();

      assert.equal(prompts.length, 1);
      assert.match(prompts[0], /Was there a single model we could use\?/);
      assert.match(prompts[0], /shot\.png/);
      assert.doesNotMatch(prompts[0], /\[Replying to message/);
      assert.ok(
        calls.sent.some(
          (m) => m.replyToMessageId === undefined && m.content === "answered quoted",
        ),
      );

      // 2. Bare @Bot reply without referenced_message falls back to getMessages({ around })
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000811",
          content: `<@${BOT_ID}>`,
          reply_to_message_id: "600000000000000802",
        }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 30));
      await bridge.waitForIdle();

      assert.equal(prompts.length, 2);
      assert.match(prompts[1], /Fetched fallback quoted question\?/);

      // 3. Reply WITH additional text includes quoted message context AND user text
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000812",
          content: `<@${BOT_ID}> explain this`,
          reply_to_message_id: "600000000000000803",
          referenced_message: {
            id: "600000000000000803",
            author: { id: OTHER_USER, username: "friend", global_name: "Friend", bot: false },
            content: "Error 503 from upstream",
            attachments: [],
          },
        }),
        BOT_ID,
      );
      await bridge.waitForIdle();

      assert.equal(prompts.length, 3);
      assert.match(prompts[2], /\[Replying to message 600000000000000803 from Friend \(@friend\)\]/);
      assert.match(prompts[2], /Error 503 from upstream/);
      assert.match(prompts[2], /explain this/);

      // 4. Bare @Bot reply quoting a control command (!status) executes it directly
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000813",
          content: `<@${BOT_ID}>`,
          reply_to_message_id: "600000000000000804",
          referenced_message: {
            id: "600000000000000804",
            author: { id: ALLOWED_USER, username: "owner_user", global_name: "Owner", bot: false },
            content: "!status",
            attachments: [],
          },
        }),
        BOT_ID,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(
        calls.sent.some(
          (m) =>
            m.replyToMessageId === undefined &&
            m.content.includes("Copilot Bridge Status"),
        ),
      );

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("skips Discord reply quoting when responding directly below a message, but quotes when another message arrives in between", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-bridge-smart-quote-"));
    try {
      const { client, calls } = createFakeDiscordClient();
      let releaseTurn!: () => void;
      let turnIndex = 0;

      const bridge = new CopilotBridge({
        config: makeConfig(tmpDir, {
          progressIntervalMs: 10_000,
          interruptOnNewMessage: false,
        }),
        client,
        cliRunner: async () => {
          turnIndex += 1;
          if (turnIndex === 1) {
            return { stdout: "Direct reply without quote", stderr: "", exitCode: 0, timedOut: false };
          }
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
          return { stdout: "Quoted reply after chatter", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      // Case 1: Nothing arrives between user message and response (even if Gateway echoes the temporary progress msg)
      bridge.handleEvent(makeEvent({ id: "600000000000000901", content: `<@${BOT_ID}> hi` }), BOT_ID);
      await bridge.waitForIdle();

      assert.equal(calls.sent.length, 2);
      assert.equal(calls.sent[0].replyToMessageId, undefined);
      assert.equal(calls.sent[1].content, "Direct reply without quote");
      assert.equal(calls.sent[1].replyToMessageId, undefined);

      // Case 2: Another non-mention message arrives in the same channel while turn 2 is running -> MUST quote turn 2's trigger!
      calls.sent.length = 0;
      bridge.handleEvent(makeEvent({ id: "600000000000000902", content: `<@${BOT_ID}> slow task` }), BOT_ID);
      await new Promise((r) => setTimeout(r, 25));

      // Progress message was sent directly below 902 (no quote), and Gateway echo of progress doesn't count as intervening
      assert.equal(calls.sent.length, 1);
      assert.equal(calls.sent[0].replyToMessageId, undefined);
      bridge.handleEvent(
        makeEvent({
          id: calls.sent[0].id,
          author: { id: BOT_ID, username: "teto", global_name: "Teto", bot: true },
          content: calls.sent[0].content,
          mentions_bot: false,
        }),
        BOT_ID,
      );

      // Intervening normal chat message from another user (no @bot mention)
      bridge.handleEvent(
        makeEvent({
          id: "600000000000000903",
          author: { id: OTHER_USER, username: "friend", global_name: "Friend", bot: false },
          content: "unrelated side chatter",
          mentions_bot: false,
        }),
        BOT_ID,
      );

      releaseTurn();
      await bridge.waitForIdle();

      assert.equal(calls.sent.length, 2);
      assert.equal(calls.sent[1].content, "Quoted reply after chatter");
      assert.equal(calls.sent[1].replyToMessageId, "600000000000000902");

      bridge.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
