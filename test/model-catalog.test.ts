import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridgeDiscordClient } from "../dist/bridge/copilot-bridge.js";
import type { CopilotBridgeConfig } from "../dist/core/config.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { ModelCatalog, type CopilotModel } from "../dist/models/model-catalog.js";
import { createTestBridge, FakeWorker, offering, removeTestDir, until } from "./support/fake-copilot.ts";

const model = (id: string, picker = true): CopilotModel => ({ id, type: "chat", picker });

describe("The model list", () => {
  it("is tried again until it loads, stays up to date, and isn't lost when that fails", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    let answer: CopilotModel[] | null = null;
    let calls = 0;
    const logs: string[] = [];
    const catalog = new ModelCatalog(async () => (calls++, answer), (message) => void logs.push(message));
    const pass = async (ms: number) => {
      t.mock.timers.tick(ms);
      await new Promise((resolve) => setImmediate(resolve));
      return calls;
    };
    await catalog.load();
    assert.deepEqual([catalog.names, calls], [[], 1]);
    assert.equal(await pass(5_000), 2);
    assert.equal(await pass(5_000), 2, "it waits longer each time");
    answer = [model("claude-opus-5.6"), model("gpt-4o", false)];
    assert.equal(await pass(5_000), 3);
    assert.deepEqual(catalog.names, ["auto", "claude-opus-5.6"]);
    assert.equal(logs.length, 2, "one line when it fails, and one when it works again");

    answer = [model("claude-opus-5.7")];
    assert.equal(await pass(299_000), 3);
    assert.equal(await pass(1_000), 4);
    assert.deepEqual(catalog.names, ["auto", "claude-opus-5.7"]);

    answer = null;
    await pass(300_000);
    assert.deepEqual(catalog.names, ["auto", "claude-opus-5.7"]);
    assert.equal((await catalog.list())?.length, 1);
    t.mock.timers.tick(20 * 60_000);
    assert.equal(await catalog.list(), null, "#status doesn't show an old list as current");
    catalog.stop();
  });
});

describe("!model without a running Copilot", () => {
  const [USER, BOT, GUILD, CHANNEL] = ["111111111111111111", "999999999999999999", "333333333333333333", "444444444444444444"];

  async function open(options: Pick<Parameters<typeof createTestBridge>[0], "fetchModels" | "worker">) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-models-"));
    const sent: Array<{ content: string; replyTo?: string }> = [];
    let id = 0;
    const client = {
      sendMessage: async (_channel: string, content: string, opts: { replyToMessageId?: string } = {}) => {
        sent.push({ content, replyTo: opts.replyToMessageId });
        return { id: `7000000000000000${++id + 10}` };
      },
      editMessage: async () => ({ id: "1" }),
      deleteMessage: async () => ({ deleted: true }),
      addReaction: async () => {},
      triggerTyping: async () => {},
    } as unknown as CopilotBridgeDiscordClient;
    const models: Array<string | null> = [];
    const bridge = await createTestBridge({
      ...options,
      client,
      config: {
        enabled: true, allowedUserIds: [USER], userRoles: { [USER]: "admin" }, channelIds: [CHANNEL], mentionsOnly: true, model: "claude-opus-5.5",
        sessionIdFilePath: path.join(dir, "copilot-session-id"), settingsFilePath: path.join(dir, "settings.json"), cwd: dir,
        allowAll: true, allowAllTools: true, timeoutMs: 0, progressIntervalMs: 0, maxQueueSize: 10,
      } as unknown as CopilotBridgeConfig,
      copilot: (request) => (models.push(request.model ?? null), "answer"),
    });
    const ask = async (content: string) => {
      const question = `6000000000000000${++id + 10}`;
      bridge.handleEvent(
        {
          id: question, guild_id: GUILD, channel_id: CHANNEL, author: { id: USER, username: "x", global_name: null, bot: false }, content: `<@${BOT}> ${content}`,
          timestamp: new Date().toISOString(), reply_to_message_id: null, mentions_bot: true, attachments: [], embed_count: 0,
        } as DiscordEventRecord,
        BOT,
      );
      await until(() => sent.some((m) => m.replyTo === question), `an answer to ${content}`);
      return sent.find((m) => m.replyTo === question)!.content;
    };
    const close = async () => {
      bridge.stop();
      await removeTestDir(dir);
    };
    return { ask, models, close, bridge };
  }

  it("saves only names from the list", async () => {
    let list: Awaited<ReturnType<ReturnType<typeof offering>>> | null = null;
    const t = await open({ fetchModels: async () => list });
    try {
      for (const name of ["opus-5.6 high", "list"]) assert.match(await t.ask(`!model ${name}`), /can't load the model list right now, so nothing changed/);
      assert.match(await t.ask("!model"), /Model: `claude-opus-5\.5`/);
      list = await offering("claude-opus-5.5", "claude-opus-5.6")();
      assert.match(await t.ask("!model opus-5.6 high"), /Model: `claude-opus-5\.6` \(resolved from `opus-5\.6`\)/);
      assert.match(await t.ask("!model list"), /Unknown model `list`/);
      assert.equal(await t.ask("hi"), "answer");
      assert.deepEqual(t.models, ["claude-opus-5.6"]);
    } finally {
      await t.close();
    }
  });

  it("restarts a process that can't open a session, once", async () => {
    let restarts = 0;
    class Stuck extends FakeWorker {
      override async ensureReady(sessionId?: string | null) {
        if (restarts === 0) throw new Error("Authentication required");
        return super.ensureReady(sessionId);
      }
      override async restart(sessionId?: string | null) {
        restarts += 1;
        return super.restart(sessionId);
      }
    }
    const t = await open({ worker: (key, spec) => new Stuck(key, spec, () => () => "answer") });
    try {
      for (let i = 0; i < 2; i++) assert.equal(await t.ask("hi"), "answer");
      assert.equal(restarts, 1);
    } finally {
      await t.close();
    }
  });

  it("restarts a process that is older than the model, but not for one that Copilot doesn't offer", async () => {
    let restarts = 0;
    class Older extends FakeWorker {
      override getAvailableModels() {
        return ["claude-opus-5.5", ...(restarts > 0 ? ["claude-opus-5.7"] : [])];
      }
      override async restart(sessionId?: string | null) {
        restarts += 1;
        return super.restart(sessionId);
      }
    }
    const worker = (key: string, spec: ConstructorParameters<typeof FakeWorker>[1]) => new Older(key, spec, () => () => "answer");
    const t = await open({ worker, fetchModels: offering("claude-opus-5.5", "claude-opus-5.7") });
    try {
      assert.equal(await t.ask("hi"), "answer");
      assert.equal(restarts, 0);
      await t.ask("!model opus");
      assert.equal(await t.ask("hi"), "answer");
      assert.equal(await t.ask("again"), "answer");
      assert.equal(restarts, 1);
    } finally {
      await t.close();
    }
  });
});
