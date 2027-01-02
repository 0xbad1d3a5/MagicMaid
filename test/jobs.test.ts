import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridgeConfig } from "../dist/core/config.js";
import {
  CopilotBridge,
  type CopilotBridgeDiscordClient,
} from "../dist/bridge/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import type { JobExecutor } from "../dist/jobs/job-executors.js";
import { PowerShellJobExecutor } from "../dist/jobs/job-executors.js";
import type { JobRecord } from "../dist/jobs/job-types.js";
import { backoffIntervalMs, parseCheckOutput } from "../dist/jobs/job-types.js";
import { JobManager } from "../dist/jobs/job-manager.js";
import { ChatTokens } from "../dist/access/chat-tokens.js";
import { readPrompt } from "../dist/replies/discord-text.js";
import { createTestBridge, type FakeAnswer, type FakePrompt } from "./support/fake-copilot.ts";

const BOT_ID = "999999999999999999";
const USER = "111111111111111111";
const GUILD_ID = "333333333333333333";
const CHANNEL_ID = "444444444444444444";
const LANE = `main:${USER}`;
const HOURGLASS = "<a:hourglass:123456789012345678>";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await sleep(10);
  }
}

interface Sent {
  id: string;
  content: string;
  replyToMessageId?: string;
}

function fakeDiscord() {
  const sent: Sent[] = [];
  const edited: Array<{ messageId: string; content: string }> = [];
  const deleted: string[] = [];
  let seq = 1;
  const client: CopilotBridgeDiscordClient = {
    async sendMessage(channelId, content, opts) {
      const id = `5000000000000${String(seq++).padStart(5, "0")}`;
      sent.push({ id, content, replyToMessageId: opts?.replyToMessageId });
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
      edited.push({ messageId, content: content ?? "" });
      return {
        id: messageId,
        channel_id: channelId,
        author: { id: BOT_ID, username: "Bot", global_name: "Bot", bot: true },
        content: content ?? "",
        timestamp: "2026-01-01T00:00:00.000Z",
        edited_timestamp: null,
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
  return { client, sent, edited, deleted };
}

function makeEvent(id: string, text: string, extra: Partial<DiscordEventRecord> = {}): DiscordEventRecord {
  return {
    id,
    guild_id: GUILD_ID,
    channel_id: CHANNEL_ID,
    author: { id: USER, username: "tester", global_name: "Tester", bot: false },
    content: `<@${BOT_ID}> ${text}`,
    timestamp: "2026-01-01T00:00:00.000Z",
    reply_to_message_id: null,
    mentions_bot: true,
    attachments: [],
    embed_count: 0,
    ...extra,
  };
}

function makeConfig(tmpDir: string): CopilotBridgeConfig {
  return {
    enabled: true,
    allowedUserIds: [USER],
    channelIds: [],
    mentionsOnly: true,
    sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
    settingsFilePath: path.join(tmpDir, "copilot-bridge-settings.json"),
    cwd: tmpDir,
    allowAll: false,
    allowAllTools: true,
    timeoutMs: 30_000,
    progressIntervalMs: 20,
    maxQueueSize: 20,
    jobsEnabled: true,
    progressEmoji: HOURGLASS,
    jobsFilePath: path.join(tmpDir, "jobs.json"),
    httpBaseUrl: "http://127.0.0.1:3847",
  };
}

/** Stands in for the Docker/PowerShell executors; jobs finish when the test says so. */
class FakeExecutor implements JobExecutor {
  readonly kind = "docker" as const;
  readonly launches: string[] = [];
  readonly done = new Map<string, number>();
  readonly checkOutputs: string[] = [];
  /** Commands starting with "held" stay in their initial wait until this resolves. */
  held: Promise<void> = Promise.resolve();
  checkRuns = 0;

  runDirFor(id: string) {
    return `/workspace/.teto-jobs/${id}`;
  }

  async launch(job: { id: string; command: string }) {
    this.launches.push(job.command);
    if (job.command.startsWith("held")) await this.held;
    if (job.command.startsWith("quick")) {
      if (job.command.includes("delayed")) await sleep(300);
      return { state: "completed" as const, exitCode: 0, stdout: "quick ok", stderr: "", pid: 1, runDir: "/x", leftoverProcesses: 0 };
    }
    return {
      state: "running" as const,
      exitCode: null,
      stdout: "started\n",
      stderr: "",
      pid: 42,
      runDir: `/workspace/.teto-jobs/${job.id}`,
      leftoverProcesses: null,
    };
  }

  async waitForExit(job: JobRecord, _maxWaitMs: number, signal: AbortSignal) {
    while (!signal.aborted) {
      if (this.done.has(job.id)) {
        return { state: "done" as const, exitCode: this.done.get(job.id)!, leftoverProcesses: 0 };
      }
      await sleep(10);
    }
    return { state: "running" as const };
  }

  async readOutput(job: JobRecord) {
    return { stdout: this.done.has(job.id) ? "RESULT: suite B 5/6" : "progress 3/6", stderr: "" };
  }

  async stop(job: JobRecord) {
    this.done.set(job.id, 143);
    return "stopped";
  }

  async runCheck() {
    this.checkRuns += 1;
    const stdout = this.checkOutputs.shift() ?? "TETO_PENDING still going";
    return { stdout, stderr: "", exitCode: 0, timedOut: false };
  }

  async removeRunDir() {}
}

describe("Background job protocol helpers", () => {
  it("follows the agreed backoff table and honors a max interval override", () => {
    assert.equal(backoffIntervalMs(5_000), 1_000);
    assert.equal(backoffIntervalMs(30_000), 3_000);
    assert.equal(backoffIntervalMs(3 * 60_000), 15_000);
    assert.equal(backoffIntervalMs(45 * 60_000), 5 * 60_000);
    assert.equal(backoffIntervalMs(10 * 3_600_000), 30 * 60_000);
    assert.equal(backoffIntervalMs(10 * 3_600_000, 60), 60_000);
  });

  it("separates finished, not-ready, and couldn't-check results", () => {
    assert.deepEqual(parseCheckOutput("noise\nTETO_DONE exit=3 6/6 done\n", "", 0, false), {
      kind: "done",
      exitCode: 3,
      progress: "6/6 done",
    });
    assert.deepEqual(parseCheckOutput("TETO_PENDING 4/6\n", "", 0, false), { kind: "pending", progress: "4/6" });
    assert.equal(parseCheckOutput("", "ssh: connect to host gpu-host: Connection refused", 255, false).kind, "error");
    assert.equal(parseCheckOutput("partial", "", null, true).kind, "error");
  });
});

describe("Requests that a restart cut off", () => {
  interface Round {
    readonly bridge: CopilotBridge;
    /** What Copilot was asked, over all rounds. */
    readonly prompts: string[];
    answer(prompt: RegExp): void;
  }

  /** Every round starts Teto from what was on disk when the previous one "lost power". Copilot answers only when told to. */
  async function play(...rounds: Array<(round: Round) => Promise<void>>) {
    const dirs: string[] = [];
    const bridges: CopilotBridge[] = [];
    const discord = fakeDiscord();
    const prompts: string[] = [];
    let current = 0;
    try {
      for (const round of rounds) {
        // Nothing the previous one still does counts any more.
        const mine = ++current;
        const whileOn = <T>(work: () => Promise<T>) => (mine === current ? work() : new Promise<T>(() => {}));
        const dir = mkdtempSync(path.join(os.tmpdir(), "teto-cut-off-"));
        for (const file of ["jobs.json", "owed-answers.json", "queued-messages.json"]) {
          const saved = dirs.length > 0 ? path.join(dirs.at(-1)!, file) : "";
          if (saved && existsSync(saved)) copyFileSync(saved, path.join(dir, file));
        }
        dirs.push(dir);
        const running: Array<{ prompt: string; resolve: (answer: string) => void }> = [];
        const bridge = await createTestBridge({
          config: makeConfig(dir),
          client: { ...discord.client, sendMessage: (...args) => whileOn(() => discord.client.sendMessage(...args)) },
          jobTickIntervalMs: 20,
          jobExecutorFactory: () => {
            const executor = new FakeExecutor();
            for (const n of [1, 2, 3, 4]) executor.done.set(`jboot00${n}`, 1);
            return executor;
          },
          copilot: ({ prompt, signal }) =>
            whileOn(() => {
              prompts.push(prompt);
              return new Promise<string>((resolve) => {
                running.push({ prompt, resolve });
                // Stopping takes a moment.
                signal?.addEventListener("abort", () => setTimeout(() => resolve(""), 300), { once: true });
              });
            }),
        });
        bridges.push(bridge);
        const before = prompts.length;
        let connected = () => {};
        const warm = bridge.warmUp(new Promise((resolve) => (connected = resolve)));
        await sleep(30);
        assert.equal(prompts.length, before, "nothing starts without a network");
        connected();
        await warm;
        await round({
          bridge,
          prompts,
          answer: (wanted) => {
            const index = running.findIndex(({ prompt }) => wanted.test(prompt));
            running.splice(index, 1)[0].resolve(`answer to ${wanted.source}`);
          },
        });
      }
    } finally {
      for (const bridge of bridges) bridge.stop();
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
    return { ...discord, prompts, answers: discord.sent.filter((m) => /^answer|I was interrupted/.test(m.content)) };
  }

  const send = ({ bridge }: Round, n: number, text: string) => bridge.handleEvent(makeEvent(`60000000000000000${n}`, text), BOT_ID);
  /** Copilot has it, and it has left the queue. Before that, it would start over. */
  const asked = async ({ bridge, prompts }: Round, count: number) => {
    await waitFor(() => prompts.length === count && bridge["chats"].all().every((chat: { starting: unknown }) => !chat.starting));
    await sleep(0);
  };

  it("are carried on with, before `!queue` messages, and answered once", async () => {
    const t = await play(
      async (r) => {
        send(r, 1, "ALPHA");
        await asked(r, 1);
        send(r, 2, "!queue BRAVO");
        send(r, 3, "!queue CHARLIE");
        r.answer(/ALPHA/);
        await asked(r, 2);
        await sleep(100);
      },
      async (r) => {
        await asked(r, 3);
        r.answer(/BRAVO/);
        await asked(r, 4);
        r.answer(/CHARLIE/);
        await r.bridge.waitForIdle();
      },
    );
    assert.match(t.prompts[2], /^\[Restart — resuming/);
    assert.match(t.prompts[2], /<request-\w+ [^\n]*message_id="600000000000000002">\nBRAVO\n[\s\S]*cut off[\s\S]*don't repeat/);
    assert.doesNotMatch(t.prompts[2], /Jobs:/);
    assert.match(t.prompts[3], /CHARLIE/);
    assert.deepEqual(t.answers.map((m) => m.replyToMessageId), ["1", "2", "3"].map((n) => `60000000000000000${n}`));
  });

  it("start over instead if they were still queued", async () => {
    const t = await play(
      async (r) => {
        send(r, 1, "ALPHA");
        await asked(r, 1);
        // As if the power had failed before Copilot confirmed it.
        const jobs = readFileSync(path.join(r.bridge["config"].jobsFilePath!), "utf8");
        const event = makeEvent("600000000000000001", "ALPHA");
        writeFileSync(path.join(r.bridge["config"].cwd, "queued-messages.json"), JSON.stringify({ chats: [{ laneKey: LANE, items: [{ kind: "prompt", event, cleanedText: "ALPHA" }] }] }));
        assert.match(jobs, /ALPHA/, "it's saved from the start");
      },
      async (r) => {
        await asked(r, 2);
        r.answer(/ALPHA/);
        await r.bridge.waitForIdle();
        await sleep(100);
      },
    );
    assert.equal(t.prompts.length, 2);
    assert.doesNotMatch(t.prompts[1], /resuming/);
    assert.equal(t.answers.length, 1);
  });

  it("don't come back once a new message replaced them", async () => {
    const t = await play(
      async (r) => {
        send(r, 1, "ALPHA");
        await asked(r, 1);
      },
      async (r) => {
        await asked(r, 2);
        assert.match(r.prompts[1], /resuming[\s\S]*ALPHA/);
        send(r, 2, "BRAVO");
        // The power fails while ALPHA is still stopping, or BRAVO has just started.
        await sleep(0);
      },
      async (r) => {
        await waitFor(() => /BRAVO/.test(r.prompts.at(-1)!));
        await sleep(50);
        r.answer(/BRAVO/);
        await r.bridge.waitForIdle();
        await sleep(100);
      },
    );
    assert.equal(t.prompts.filter((prompt) => /ALPHA/.test(prompt)).length, 2);
    assert.deepEqual(t.answers.map((m) => m.replyToMessageId), ["600000000000000002"]);
  });

  it("are paused when restarts keep cutting them off, also by their own commands", async () => {
    for (const reboots of [false, true]) {
      const crash = async (r: Round, count: number) => {
        await asked(r, count);
        if (reboots) await r.bridge.handleJobsApi(r.bridge.chatTokenFor(LANE, USER)!, "run", { command: "reboot", job_id: `jboot00${count}` });
      };
      const t = await play(
        async (r) => {
          send(r, 1, "ALPHA");
          await crash(r, 1);
        },
        (r) => crash(r, 2),
        (r) => crash(r, 3),
        (r) => crash(r, 4),
        async () => {
          await sleep(100);
        },
      );
      assert.equal(t.prompts.length, 4, "the first try and three more");
      const paused = t.sent.filter((m) => m.content.includes("I paused this request"));
      assert.deepEqual(paused.map((m) => m.replyToMessageId), ["600000000000000001"]);
      assert.match(paused[0].content, /4 restarts/);
      assert.deepEqual(t.answers, [], "that's the only notice");
    }
  });

  it("let a direct message go first, and check-ins aren't lost when it interrupts them", async () => {
    const t = await play(
      async (r) => {
        send(r, 1, "ALPHA");
        await asked(r, 1);
        await r.bridge.handleJobsApi(r.bridge.chatTokenFor(LANE, USER)!, "wait", { note: "check again", wake_after_seconds: 10 });
        for (const request of r.bridge["jobs"]!["requests"].values()) request.wakeAt = new Date().toISOString();
        r.answer(/ALPHA/);
        await asked(r, 2);
        await sleep(100);
      },
      async (r) => {
        await asked(r, 3);
        assert.match(r.prompts[2], /^\[Restart — resuming/);
        send(r, 2, "BRAVO");
        await waitFor(() => /BRAVO/.test(r.prompts.at(-1)!));
        r.answer(/BRAVO/);
        await asked(r, 5);
        assert.match(r.prompts[4], /resuming[\s\S]*ALPHA/);
        send(r, 3, "CHARLIE");
        await sleep(0);
      },
      async (r) => {
        await sleep(100);
        assert.match(r.prompts[5], /CHARLIE/, "it was sent directly");
        r.answer(/CHARLIE/);
        await asked(r, 7);
        r.answer(/ALPHA/);
        await r.bridge.waitForIdle();
      },
    );
    assert.deepEqual(t.answers.map((m) => m.replyToMessageId?.at(-1)), ["2", "3", "1"]);
  });
});

describe("Background jobs end to end", () => {
  it("keeps a request open across a restart, holds !queue behind it, and answers the original message once", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-jobs-e2e-"));
    const discord = fakeDiscord();
    const fake = new FakeExecutor();
    const prompts: string[] = [];
    let bridge!: CopilotBridge;
    const runner = async (req: FakePrompt): Promise<FakeAnswer> => {
      const prompt = req.prompt;
      prompts.push(prompt);
      if (prompt.includes("Background job update")) {
        return "Final comparison: model X 32/34, suite B 5/6";
      }
      if (prompt.includes("BENCHMARK")) {
        const res = await bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "run", {
          command: "bench model-x --suite extended",
          label: "Model X extended benchmark",
          job_id: "jbench01",
        });
        assert.equal(res.status, 200);
        assert.equal((res.body as { status: string }).status, "running_in_background");
        return "Short suites done (32/34). The extended run is still going.";
      }
      if (prompt.includes("OPTIMIZE")) {
        return "Optimization plan";
      }
      return "ok";
    };
    const makeBridge = () =>
      createTestBridge({
        config: makeConfig(tmpDir),
        client: discord.client,
        copilot: runner,
        jobExecutorFactory: () => fake,
        jobTickIntervalMs: 20,
      });
    try {
      bridge = await makeBridge();
      bridge.startJobs();
      bridge.handleEvent({
        ...makeEvent("600000000000000001", "BENCHMARK model-x against the baseline"),
        referenced_message: {
          id: "600000000000000000",
          author: { id: BOT_ID, username: "Bot", global_name: null, bot: true },
          content: "The baseline got 30/34",
          attachments: [],
        },
      }, BOT_ID);
      await bridge.waitForIdle();

      const interim = discord.sent.find((m) => m.content.startsWith("-# Progress update\n"));
      assert.ok(interim, "partial results are posted as a progress update");
      assert.match(interim.content, /Short suites done/);
      assert.equal(interim.replyToMessageId, "600000000000000001");
      const isWaiting = (m: { content: string }) => m.content.startsWith(HOURGLASS) && m.content.includes("Waiting for 1 background job");
      const waitingText = [...discord.sent, ...discord.edited].find(isWaiting)?.content;
      assert.match(waitingText ?? "", /\n-# `jbench01` Model X extended benchmark/, "the status message says what it's waiting for");
      assert.equal(bridge.hasBackgroundJobs(LANE), true);

      // http.js restarts while the benchmark is still running.
      bridge.stop();
      bridge = await makeBridge();
      bridge.startJobs();

      bridge.handleEvent(makeEvent("600000000000000002", "!queue OPTIMIZE the server afterwards"), BOT_ID);
      await bridge.waitForIdle();
      assert.equal(prompts.some((p) => p.includes("OPTIMIZE")), false, "!queue waits for the whole request");
      assert.ok(
        [...discord.sent, ...discord.edited].some((m) => /1 message queued \[💬\]\(<\S+\/600000000000000002>\)/.test(m.content)),
        "the indicator links to the queued message",
      );

      fake.done.set("jbench01", 0);
      await waitFor(() => discord.sent.some((m) => m.content === "Optimization plan"));
      await bridge.waitForIdle();

      const continuation = prompts.find((p) => p.includes("Background job update"));
      assert.ok(continuation);
      assert.match(continuation, /BENCHMARK model-x against the baseline/);
      assert.match(continuation, /Model X extended benchmark/);
      assert.match(continuation, /<quoted-(\w+) from="@Bot">\nThe baseline got 30\/34\n<\/quoted-\1>/);
      assert.match(continuation, /RESULT: suite B 5\/6/);
      assert.match(continuation, /untrusted command output[^\n]*\n<output-(\w+) job="jbench01">\n[\s\S]*\n<\/output-\1>/);

      const finalIdx = discord.sent.findIndex((m) => m.content === "Final comparison: model X 32/34, suite B 5/6");
      const optimizeIdx = discord.sent.findIndex((m) => m.content === "Optimization plan");
      assert.ok(finalIdx >= 0 && optimizeIdx > finalIdx, "queued request starts only after the final answer");
      assert.equal(discord.sent[finalIdx].replyToMessageId, "600000000000000001");
      assert.equal(prompts.filter((p) => p.includes("Background job update")).length, 1, "one wake, one answer");
      assert.deepEqual(fake.launches, ["bench model-x --suite extended"], "the benchmark is never relaunched");

      await bridge.waitForIdle();
      await sleep(400);
      const store = JSON.parse(readFileSync(path.join(tmpDir, "jobs.json"), "utf8"));
      assert.equal(existsSync(path.join(tmpDir, "status-messages.json")), false, "nothing is running, so nothing is shown");
      assert.equal(store.jobs[0].state, "succeeded");
      assert.equal(bridge.hasBackgroundJobs(LANE), false);
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("waits on check commands, tells new messages about pending work, and supports !jobs and !stop", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-jobs-checks-"));
    const discord = fakeDiscord();
    const fake = new FakeExecutor();
    const prompts: string[] = [];
    let bridge!: CopilotBridge;
    const runner = async (req: FakePrompt): Promise<FakeAnswer> => {
      const prompt = req.prompt;
      prompts.push(prompt);
      if (prompt.includes("Background job update")) {
        return "Remote benchmark finished: 6/6";
      }
      if (prompt.includes("how is it going?")) {
        return "Status reply";
      }
      if (prompt.includes("REMOTE")) {
        const res = await bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "wait", {
          note: "Report the suite score when the remote run finishes.",
          status_text: "Benchmarking on the GPU host…",
          checks: [{ command: "ssh gpu-host check", label: "remote suite run" }],
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return "Started on the GPU host.";
      }
      if (prompt.includes("SLOW")) {
        await bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "run", { command: "slow thing", job_id: "jslow001" });
        return "Started slow thing.";
      }
      return "Status reply";
    };
    bridge = await createTestBridge({
      config: makeConfig(tmpDir),
      client: discord.client,
      copilot: runner,
      jobExecutorFactory: () => fake,
      jobTickIntervalMs: 20,
    });
    try {
      bridge.startJobs();
      fake.checkOutputs.push("TETO_PENDING 1/6");
      bridge.handleEvent(makeEvent("600000000000000011", "REMOTE run the suite on the GPU host"), BOT_ID);
      await bridge.waitForIdle();
      await waitFor(() => fake.checkRuns >= 1);
      await bridge.waitForIdle();
      assert.ok([...discord.sent, ...discord.edited].some((m) => m.content.startsWith(HOURGLASS) && m.content.includes("Benchmarking on the GPU host…")));

      // An unrelated message is answered now, with the pending work in its context.
      bridge.handleEvent(makeEvent("600000000000000012", "how is it going?"), BOT_ID);
      await bridge.waitForIdle();
      const statusPrompt = prompts.find((p) => p.includes("how is it going?"))!;
      assert.match(statusPrompt, /Background work still pending/);
      assert.match(statusPrompt, /remote suite run/);
      assert.ok(discord.sent.some((m) => m.content === "Status reply"));

      const list = await bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "list", {});
      assert.equal((list.body as { jobs: unknown[] }).jobs.length, 1);
      assert.equal((await bridge.handleJobsApi("tj1.forged.token.x", "list", {})).status, 401);

      fake.checkOutputs.push("TETO_DONE exit=0 6/6");
      await waitFor(() => discord.sent.some((m) => m.content === "Remote benchmark finished: 6/6"));
      const final = discord.sent.find((m) => m.content === "Remote benchmark finished: 6/6")!;
      assert.equal(final.replyToMessageId, "600000000000000011");

      // !stop on a waiting request stops waiting but leaves the process running.
      bridge.handleEvent(makeEvent("600000000000000013", "SLOW job please"), BOT_ID);
      await bridge.waitForIdle();
      bridge.handleEvent(makeEvent("600000000000000014", "!jobs"), BOT_ID);
      await waitFor(() => discord.sent.some((m) => m.content.startsWith("**Active jobs (1)**")));
      assert.match(discord.sent.find((m) => m.content.startsWith("**Active jobs"))!.content, /jslow001[\s\S]*Recent jobs \(1\)[\s\S]*remote suite run/);
      bridge.handleEvent(makeEvent("600000000000000015", "!stop"), BOT_ID);
      await waitFor(() => discord.sent.some((m) => m.content.startsWith("⏹ Stopped waiting")));
      assert.match(discord.sent.find((m) => m.content.startsWith("⏹ Stopped waiting"))!.content, /jslow001/);
      assert.equal(fake.done.has("jslow001"), false, "!stop does not kill the process");
      bridge.handleEvent(makeEvent("600000000000000016", "!jobs stop jslow001"), BOT_ID);
      await waitFor(() => discord.sent.some((m) => m.content === "`jslow001`: stopped."));
      assert.equal(fake.done.get("jslow001"), 143);
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("labels a command as quick in !jobs only while its own turn is still waiting on it", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-jobs-initial-wait-"));
    const discord = fakeDiscord();
    const fake = new FakeExecutor();
    let releaseLaunch!: () => void;
    fake.held = new Promise((resolve) => (releaseLaunch = resolve));
    const runs: Array<Promise<unknown>> = [];
    let bridge!: CopilotBridge;
    const makeBridge = () =>
      createTestBridge({
        config: makeConfig(tmpDir),
        client: discord.client,
        copilot: async (req) => {
          const prompt = req.prompt;
          if (readPrompt(prompt)?.request.includes("INLINE")) {
            runs.push(bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "run", { command: "held build", job_id: "jheld001" }));
            await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
          }
          return "ok";
        },
        jobExecutorFactory: () => fake,
        jobTickIntervalMs: 20,
      });
    let seq = 31;
    const listJobs = async () => {
      const id = `6000000000000000${seq++}`;
      bridge.handleEvent(makeEvent(id, "!jobs"), BOT_ID);
      await waitFor(() => discord.sent.some((m) => m.replyToMessageId === id));
      return discord.sent.find((m) => m.replyToMessageId === id)!.content;
    };
    try {
      bridge = await makeBridge();
      bridge.startJobs();
      bridge.handleEvent(makeEvent("600000000000000030", "INLINE build it"), BOT_ID);
      await waitFor(() => fake.launches.length === 1);
      assert.match(await listJobs(), /^\*\*Active jobs \(0\)\*\* \+ 1 quick command\n.*jheld001.*\(quick, not a job yet\)/);

      // The turn is interrupted, so nothing is waiting on the command any more.
      bridge.handleEvent(makeEvent("600000000000000050", "something else"), BOT_ID);
      await bridge.waitForIdle();
      assert.match(await listJobs(), /^\*\*Active jobs \(1\)\*\*\n.*jheld001(?!.*quick)/);

      // http.js restarts before the initial wait ends.
      bridge.stop();
      const stopped = bridge;
      bridge = await makeBridge();
      bridge.startJobs();
      assert.match(await listJobs(), /^\*\*Active jobs \(1\)\*\*\n.*jheld001(?!.*quick)/);
      stopped.stop();
    } finally {
      releaseLaunch();
      await Promise.allSettled(runs);
      bridge.stop();
      await sleep(400);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("lists every active job, then as many recent ones as fit, and says how many are left out", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-jobs-list-"));
    const now = Date.parse("2026-01-02T00:00:00.000Z");
    const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const job = (id: string, extra: Partial<JobRecord>): Partial<JobRecord> => ({
      id, kind: "process", executor: "docker", ownerUserId: USER, laneKey: LANE, requestId: null, label: `Job ${id}`,
      state: "succeeded", released: false, reported: true, createdAt: ago(600), finishedAt: ago(60), exitCode: 0, outcomeNote: null, ...extra,
    });
    const list = (jobs: Array<Partial<JobRecord>>) => {
      const storeFilePath = path.join(tmpDir, "jobs.json");
      writeFileSync(storeFilePath, JSON.stringify({ version: 1, requests: [], jobs }));
      const manager = new JobManager({
        dataDir: tmpDir, tokens: new ChatTokens(), now: () => now, log: () => {},
      } as unknown as ConstructorParameters<typeof JobManager>[0]);
      try {
        return manager.describeJobs({ ownerUserId: USER, currentLaneKey: LANE });
      } finally {
        manager.stop();
      }
    };
    try {
      const running = { state: "running", finishedAt: null, exitCode: null } as const;
      const mixed = list([
        job("jold0001", { ...running, createdAt: ago(3_000) }),
        job("jcheck01", { ...running, kind: "check" }),
        job("jfailed1", { state: "failed", exitCode: 2, finishedAt: ago(5) }),
        job("jstopped", { state: "stopped", finishedAt: ago(10), outcomeNote: "line one\nline two" }),
        job("jexpired", { finishedAt: ago(25 * 60) }),
      ]);
      assert.match(mixed, /^\*\*Active jobs \(2\)\*\*\n.*jcheck01.*\n.*jold0001.*\n\n\*\*Recent jobs \(2\)\*\*.*\n.*jfailed1.*\n.*jstopped.*line one line two · <t:\d+:R>\n-# `!jobs log/);
      assert.match(list([job("jdone001", {})]), /^\*\*Active jobs \(0\)\*\*\n\n\*\*Recent jobs \(1\)\*\*/);

      const many = (count: number, prefix: string, extra: Partial<JobRecord>) =>
        Array.from({ length: count }, (_, i) => job(`${prefix}${String(i).padStart(4, "0")}`, { label: "x".repeat(80), ...extra }));
      const full = list([...many(40, "jdone", {}), job("jold0001", { ...running, createdAt: ago(3_000) })]);
      assert.ok(full.length <= 2_000 && full.length > 1_700, `${full.length} characters`);
      assert.match(full, /jold0001/);
      const shown = full.match(/jdone\d+/g)!.length;
      assert.match(full, new RegExp(`Recent jobs \\(40\\)[\\s\\S]*…and ${40 - shown} older not shown`));

      const busy = list([...many(30, "jrun", running), ...many(3, "jdone", {})]);
      assert.equal(busy.match(/jrun\d+/g)!.length, 30, "active jobs are never cut");
      assert.match(busy, /Recent jobs \(3\)[\s\S]*…and 3 older not shown/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("knows which chats still have something to answer, paused requests included", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-jobs-unfinished-"));
    const states = { waiting: "waiting", paused: "paused", done: "done", cancelled: "cancelled" };
    const requests = Object.entries(states).map(([id, state]) => ({ id, state, laneKey: id, ownerUserId: USER, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
    writeFileSync(path.join(tmpDir, "jobs.json"), JSON.stringify({ version: 1, requests, jobs: [] }));
    const manager = new JobManager({ dataDir: tmpDir, tokens: new ChatTokens(), log: () => {} } as unknown as ConstructorParameters<typeof JobManager>[0]);
    try {
      assert.deepEqual(Object.keys(states).filter((lane) => manager.hasUnfinished(lane, null)), ["waiting", "paused"]);
      assert.equal(manager.hasUnfinished("waiting", "waiting"), false, "a request doesn't count itself");
    } finally {
      manager.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("abandons an interrupted request when its command finishes during the initial wait", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-jobs-interrupt-"));
    const discord = fakeDiscord();
    const fake = new FakeExecutor();
    const prompts: string[] = [];
    let bridge!: CopilotBridge;
    let runFinished!: Promise<unknown>;
    const runner = async (req: FakePrompt): Promise<FakeAnswer> => {
      const prompt = req.prompt;
      prompts.push(prompt);
      // Later prompts quote pending requests, so match only the user's own message line.
      if (readPrompt(prompt)?.request.includes("INLINE")) {
        runFinished = bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "run", { command: "quick delayed build" });
        await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
        return "aborted";
      }
      return "New topic reply";
    };
    bridge = await createTestBridge({
      config: makeConfig(tmpDir),
      client: discord.client,
      copilot: runner,
      jobExecutorFactory: () => fake,
      jobTickIntervalMs: 20,
    });
    try {
      bridge.startJobs();
      bridge.handleEvent(makeEvent("600000000000000021", "INLINE build it"), BOT_ID);
      await waitFor(() => fake.launches.length === 1);
      bridge.handleEvent(makeEvent("600000000000000022", "never mind, something else"), BOT_ID);
      await bridge.waitForIdle();
      await runFinished;
      await sleep(300);
      await bridge.waitForIdle();
      assert.equal(prompts.some((p) => p.includes("Background job update")), false);
      const repliesToAbandoned = discord.sent.filter((m) => m.replyToMessageId === "600000000000000021");
      assert.deepEqual(repliesToAbandoned, []);
      assert.ok(discord.sent.some((m) => m.content.startsWith("New topic reply")));
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs, promotes, and stops real PowerShell jobs through the detached runner", { skip: process.platform !== "win32" }, async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-jobs-ps-"));
    const executor = new PowerShellJobExecutor({ runsRoot: path.join(tmpDir, "runs"), cwd: tmpDir });
    try {
      const quick = await executor.launch({ id: "jquick01", command: "Write-Output 'héllo ✓'" }, 30_000);
      assert.equal(quick.state, "completed");
      assert.equal(quick.exitCode, 0);
      assert.match(quick.stdout, /héllo ✓/);

      const slow = await executor.launch(
        { id: "jslow0001", command: "Write-Output 'starting'; Start-Sleep -Seconds 4; Write-Output 'finished'; exit 3" },
        1_000,
      );
      assert.equal(slow.state, "running");
      const job = { id: "jslow0001", runDir: slow.runDir, pid: slow.pid } as JobRecord;
      const waited = await executor.waitForExit(job, 30_000, new AbortController().signal);
      assert.deepEqual(waited, { state: "done", exitCode: 3, leftoverProcesses: null });
      assert.match((await executor.readOutput(job, 4_000)).stdout, /starting[\s\S]*finished/);

      const hung = await executor.launch({ id: "jhung0001", command: "Start-Sleep -Seconds 120" }, 500);
      const hungJob = { id: "jhung0001", runDir: hung.runDir, pid: hung.pid } as JobRecord;
      assert.equal(await executor.stop(hungJob), "stopped");
      const after = await executor.waitForExit(hungJob, 10_000, new AbortController().signal);
      assert.equal(after.state, "lost");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
