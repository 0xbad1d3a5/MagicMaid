import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { describe, it, type TestContext } from "node:test";
import { releaseStaleSubagents, SubagentSlots } from "../dist/subagents/subagent-slots.js";
import type { CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import type { CopilotBridgeConfig } from "../dist/core/config.js";
import { createTestBridge, removeTestDir, until } from "./support/fake-copilot.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const HOOKS = JSON.parse(readFileSync(path.join(ROOT, "assets/copilot-plugin/hooks.json"), "utf8")).hooks;
const START = { toolName: "task", toolArgs: { agent_type: "general-purpose", prompt: "hi", mode: "background" } };

function setup(t: TestContext, limit = 10) {
  const root = mkdtempSync(path.join(os.tmpdir(), "teto-subagents-"));
  t.after(() => removeTestDir(root));
  const folder = path.join(root, "person");
  /** Runs the plugin's hook the way Copilot does. */
  const run = async (event: string, chat: string, input: object, env = {}) => {
    const [{ exec, args }] = HOOKS[event];
    const child = spawn(exec, args, {
      env: {
        ...process.env, TETO_SUBAGENT_HOOK: path.join(ROOT, "dist/subagent-hook.js"), TETO_SUBAGENT_SLOTS: folder,
        TETO_SUBAGENT_CHAT: chat, TETO_SUBAGENT_LIMIT: String(limit), ...env,
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.stdin.end(JSON.stringify(input));
    const [output, code] = await Promise.all([text(child.stdout), new Promise((resolve) => child.on("close", resolve))]);
    return { failed: code !== 0, answer: output ? JSON.parse(output) : {} };
  };
  /** Why it refused, or null. */
  const hook = async (...args: Parameters<typeof run>): Promise<string | null> => {
    const { failed, answer } = await run(...args);
    return failed ? "failed" : (answer.permissionDecisionReason ?? null);
  };
  const start = (chat: string, toolCallId: string, input: object = START) => hook("preToolUse", chat, { ...input, toolCallId });
  return { root, folder, run, hook, start, running: () => readdirSync(folder).length };
}

describe("subagents of sandboxed chats", () => {
  it("lets exactly 10 run, however many start at once in different chats", async (t) => {
    const { start, hook, running } = setup(t);
    const answers = await Promise.all(Array.from({ length: 14 }, (_, i) => start(i % 2 ? "main" : "thread", `call-${i}`)));
    assert.equal(answers.filter((answer) => answer === null).length, 10);
    assert.equal(answers.filter((answer) => /already has 10 subagents running/.test(answer ?? "")).length, 4);

    await hook("subagentStop", "main", { agentId: "a" });
    assert.equal(running(), 9);
    assert.equal(await start("thread", "next"), null, "another chat gets the free place");
    assert.match((await start("thread", "one more")) ?? "", /already has 10/);
  });

  it("allows any type and model, but refuses nested subagents and waking finished ones without using up a place", async (t) => {
    const { start, running } = setup(t);
    assert.equal(await start("main", "1", { ...START, toolArgs: { agent_type: "rubber-duck", model: "gpt-6.3-astra" } }), null);
    assert.match((await start("main", "2", { ...START, agentId: "a" })) ?? "", /can't start/);
    assert.match((await start("main", "3", { toolName: "write_agent", toolArgs: {} })) ?? "", /can't be messaged/);
    assert.equal(running(), 1);
  });

  it("frees the place of one that couldn't start", async (t) => {
    const { start, hook, running } = setup(t, 1);
    assert.equal(await start("main", "1"), null);
    await hook("postToolUseFailure", "main", { toolName: "task", toolCallId: "other" });
    assert.equal(running(), 1);
    await hook("postToolUseFailure", "main", { toolName: "task", toolCallId: "1" });
    assert.equal(running(), 0);
  });

  it("gives each one its owner's instructions and the sandbox note", async (t) => {
    const { root, run } = setup(t);
    const file = path.join(root, "owner.md");
    writeFileSync(file, "Work on the big box. \u5927\n");
    const env = { TETO_USER_INSTRUCTIONS_FILE: file, TETO_SUBAGENT_NOTE: "(1 GB memory)" };
    const { answer } = await run("subagentStart", "main", { agentId: "a" }, env);
    assert.match(answer.additionalContext, /^Standing preferences[^]*Work on the big box\. \u5927\n\n\(1 GB memory\)\n\nYour task:$/);
    const without = await run("subagentStart", "main", { agentId: "a" }, { ...env, TETO_USER_INSTRUCTIONS_FILE: "" });
    assert.equal(without.answer.additionalContext, "(1 GB memory)\n\nYour task:");
  });

  it("starts nothing if the check can't run", async (t) => {
    const { hook } = setup(t);
    assert.equal(await hook("preToolUse", "main", START, { TETO_SUBAGENT_LIMIT: "" }), "failed");
  });

  it("frees a chat's places when its reply ends, and those of chats that no longer run after a crash", (t) => {
    const { root, folder, running } = setup(t);
    const slots = new SubagentSlots(folder);
    for (const [chat, call] of [["main", "1"], ["thread", "2"], ["main", "3"], ["other", "4"]]) slots.take(10, chat, call);
    slots.releaseChat("main");
    assert.equal(running(), 2);
    releaseStaleSubagents(root, new Set(["thread"]));
    assert.deepEqual(readdirSync(folder).map((name) => JSON.parse(readFileSync(path.join(folder, name), "utf8")).chat), ["thread"]);
  });

  it("frees a place whose file a crash left empty, but not one that is just being written", (t) => {
    const { folder } = setup(t);
    const slots = new SubagentSlots(folder);
    slots.take(10, "main", "1");
    for (const name of ["2.json", "3.json"]) writeFileSync(path.join(folder, name), "");
    const old = new Date(Date.now() - 120_000);
    utimesSync(path.join(folder, "2.json"), old, old);
    slots.releaseChat("main");
    assert.deepEqual(readdirSync(folder), ["3.json"]);
  });

  it("frees the places of a thread that is deleted during its reply", async (t) => {
    const { root } = setup(t);
    const [user, guild, channel, threadId, bot] = ["1", "3", "4", "5", "9"].map((digit) => digit.repeat(18));
    const client = {
      sendMessage: async () => ({ id: "700000000000000001" }), editMessage: async (_: string, id: string) => ({ id }),
      deleteMessage: async () => ({ deleted: true }), getMessages: async () => ({ messages: [] }),
      addReaction: async () => {}, triggerTyping: async () => {},
    } as unknown as CopilotBridgeDiscordClient;
    let folder = "";
    const bridge = await createTestBridge({
      client,
      config: {
        enabled: true, allowedUserIds: [user], userRoles: { [user]: "user" }, channelIds: [channel], mentionsOnly: true, cwd: root,
        sessionIdFilePath: path.join(root, "copilot-session-id"), settingsFilePath: path.join(root, "settings.json"),
        allowAll: false, allowAllTools: false, timeoutMs: 0, progressIntervalMs: 0, maxQueueSize: 10,
      } as unknown as CopilotBridgeConfig,
      copilot: ({ spec }) => {
        folder = spec.env.TETO_SUBAGENT_SLOTS;
        new SubagentSlots(folder).take(10, spec.env.TETO_SUBAGENT_CHAT, "1");
        return new Promise(() => {});
      },
    });
    t.after(() => bridge.stop());
    bridge.handleThreadCreate({
      id: threadId, guildId: guild, parentId: channel, ownerId: user, name: "t", type: 11,
      archived: false, locked: false, autoArchiveDuration: 1440,
    });
    bridge.handleEvent({
      id: "600000000000000001", guild_id: guild, channel_id: threadId, author: { id: user, username: "guest", global_name: null, bot: false },
      content: `<@${bot}> hi`, timestamp: new Date().toISOString(), reply_to_message_id: null, mentions_bot: true, attachments: [], embed_count: 0,
    }, bot);
    await until(() => folder !== "" && readdirSync(folder).length === 1, "a running subagent");
    bridge.handleThreadDelete({ id: threadId, guildId: guild, parentId: channel });
    await until(() => readdirSync(folder).length === 0, "its place to be free");
  });
});
