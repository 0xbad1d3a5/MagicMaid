import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CopilotBridgeConfig } from "../dist/config.js";
import {
  CopilotBridge,
  type CopilotBridgeDiscordClient,
  type CopilotCliRunRequest,
  type CopilotCliRunResult,
} from "../dist/bridge/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import type { JobExecutor } from "../dist/jobs/job-executors.js";
import { PowerShellJobExecutor } from "../dist/jobs/job-executors.js";
import type { JobRecord } from "../dist/jobs/job-types.js";
import { backoffIntervalMs, parseCheckOutput } from "../dist/jobs/job-types.js";
import { JobManager } from "../dist/jobs/job-manager.js";
import { ChatTokens } from "../dist/access/chat-tokens.js";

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
    mode: "cli",
    allowedUserIds: [USER],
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

describe("Background jobs end to end", () => {
  it("keeps a request open across a restart, holds !queue behind it, and answers the original message once", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-jobs-e2e-"));
    const discord = fakeDiscord();
    const fake = new FakeExecutor();
    const prompts: string[] = [];
    let bridge!: CopilotBridge;
    const runner = async (req: CopilotCliRunRequest): Promise<CopilotCliRunResult> => {
      const prompt = req.args[req.args.indexOf("-p") + 1];
      prompts.push(prompt);
      if (prompt.includes("Background job update")) {
        return { stdout: "Final comparison: model X 32/34, suite B 5/6", stderr: "", exitCode: 0, timedOut: false };
      }
      if (prompt.includes("BENCHMARK")) {
        const res = await bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "run", {
          command: "bench model-x --suite extended",
          label: "Model X extended benchmark",
          job_id: "jbench01",
        });
        assert.equal(res.status, 200);
        assert.equal((res.body as { status: string }).status, "running_in_background");
        return { stdout: "Short suites done (32/34). The extended run is still going.", stderr: "", exitCode: 0, timedOut: false };
      }
      if (prompt.includes("OPTIMIZE")) {
        return { stdout: "Optimization plan", stderr: "", exitCode: 0, timedOut: false };
      }
      return { stdout: "ok", stderr: "", exitCode: 0, timedOut: false };
    };
    const makeBridge = () =>
      new CopilotBridge({
        config: makeConfig(tmpDir),
        client: discord.client,
        cliRunner: runner,
        jobExecutorFactory: () => fake,
        jobTickIntervalMs: 20,
      });
    try {
      bridge = makeBridge();
      bridge.startJobs();
      bridge.handleEvent(makeEvent("600000000000000001", "BENCHMARK model-x against the baseline"), BOT_ID);
      await bridge.waitForIdle();
      await bridge.settleJobIndicators();

      const interim = discord.sent.find((m) => m.content.startsWith(`-# ${HOURGLASS} Progress update`));
      assert.ok(interim, "partial results are posted as a progress update");
      assert.match(interim.content, /Short suites done/);
      assert.equal(interim.replyToMessageId, "600000000000000001");
      const indicator = discord.sent.find((m) => m.content.startsWith(HOURGLASS) && m.content.includes("Waiting for 1 background job"));
      assert.ok(indicator, "a waiting indicator replaces the hourglass");
      assert.equal(indicator.replyToMessageId, "600000000000000001");

      // http.js restarts while the benchmark is still running.
      bridge.stop();
      bridge = makeBridge();
      bridge.startJobs();

      bridge.handleEvent(makeEvent("600000000000000002", "!queue OPTIMIZE the server afterwards"), BOT_ID);
      await bridge.waitForIdle();
      await bridge.settleJobIndicators();
      assert.equal(prompts.some((p) => p.includes("OPTIMIZE")), false, "!queue waits for the whole request");
      assert.ok(
        [...discord.sent, ...discord.edited].some((m) => m.content.includes("1 message queued")),
        "the indicator shows the queued message",
      );

      fake.done.set("jbench01", 0);
      await waitFor(() => discord.sent.some((m) => m.content === "Optimization plan"));
      await bridge.waitForIdle();

      const continuation = prompts.find((p) => p.includes("Background job update"));
      assert.ok(continuation);
      assert.match(continuation, /BENCHMARK model-x against the baseline/);
      assert.match(continuation, /Model X extended benchmark/);
      assert.match(continuation, /RESULT: suite B 5\/6/);
      assert.match(continuation, /untrusted command output/);

      const finalIdx = discord.sent.findIndex((m) => m.content === "Final comparison: model X 32/34, suite B 5/6");
      const optimizeIdx = discord.sent.findIndex((m) => m.content === "Optimization plan");
      assert.ok(finalIdx >= 0 && optimizeIdx > finalIdx, "queued request starts only after the final answer");
      assert.equal(discord.sent[finalIdx].replyToMessageId, "600000000000000001");
      assert.equal(prompts.filter((p) => p.includes("Background job update")).length, 1, "one wake, one answer");
      assert.deepEqual(fake.launches, ["bench model-x --suite extended"], "the benchmark is never relaunched");

      await bridge.settleJobIndicators();
      await sleep(400);
      const store = JSON.parse(readFileSync(path.join(tmpDir, "jobs.json"), "utf8"));
      assert.equal(store.indicators.length, 0);
      assert.equal(store.jobs[0].state, "succeeded");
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
    const runner = async (req: CopilotCliRunRequest): Promise<CopilotCliRunResult> => {
      const prompt = req.args[req.args.indexOf("-p") + 1];
      prompts.push(prompt);
      if (prompt.includes("Background job update")) {
        return { stdout: "Remote benchmark finished: 6/6", stderr: "", exitCode: 0, timedOut: false };
      }
      if (prompt.includes("how is it going?")) {
        return { stdout: "Status reply", stderr: "", exitCode: 0, timedOut: false };
      }
      if (prompt.includes("REMOTE")) {
        const res = await bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "wait", {
          note: "Report the suite score when the remote run finishes.",
          status_text: "Benchmarking on the GPU host…",
          checks: [{ command: "ssh gpu-host check", label: "remote suite run" }],
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return { stdout: "Started on the GPU host.", stderr: "", exitCode: 0, timedOut: false };
      }
      if (prompt.includes("SLOW")) {
        await bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "run", { command: "slow thing", job_id: "jslow001" });
        return { stdout: "Started slow thing.", stderr: "", exitCode: 0, timedOut: false };
      }
      return { stdout: "Status reply", stderr: "", exitCode: 0, timedOut: false };
    };
    bridge = new CopilotBridge({
      config: makeConfig(tmpDir),
      client: discord.client,
      cliRunner: runner,
      jobExecutorFactory: () => fake,
      jobTickIntervalMs: 20,
    });
    try {
      bridge.startJobs();
      fake.checkOutputs.push("TETO_PENDING 1/6");
      bridge.handleEvent(makeEvent("600000000000000011", "REMOTE run the suite on the GPU host"), BOT_ID);
      await bridge.waitForIdle();
      await waitFor(() => fake.checkRuns >= 1);
      await bridge.settleJobIndicators();
      assert.ok(discord.sent.some((m) => m.content.startsWith(`${HOURGLASS} Benchmarking on the GPU host…`)));

      // An unrelated message is answered now, with the pending work in its context and a footer.
      bridge.handleEvent(makeEvent("600000000000000012", "how is it going?"), BOT_ID);
      await bridge.waitForIdle();
      const statusPrompt = prompts.find((p) => p.includes("how is it going?"))!;
      assert.match(statusPrompt, /Background work still pending/);
      assert.match(statusPrompt, /remote suite run/);
      assert.ok(discord.sent.some((m) => m.content === `Status reply\n-# ${HOURGLASS} 1 background job still running`));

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
      new CopilotBridge({
        config: makeConfig(tmpDir),
        client: discord.client,
        cliRunner: async (req) => {
          const prompt = req.args[req.args.indexOf("-p") + 1];
          if (prompt.split("\n")[1]?.includes("INLINE")) {
            runs.push(bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "run", { command: "held build", job_id: "jheld001" }));
            await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
          }
          return { stdout: "ok", stderr: "", exitCode: 0, timedOut: false };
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
      bridge = makeBridge();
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
      bridge = makeBridge();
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
      writeFileSync(storeFilePath, JSON.stringify({ version: 1, requests: [], jobs, indicators: [] }));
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

  it("abandons an interrupted request when its command finishes during the initial wait", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "teto-jobs-interrupt-"));
    const discord = fakeDiscord();
    const fake = new FakeExecutor();
    const prompts: string[] = [];
    let bridge!: CopilotBridge;
    let runFinished!: Promise<unknown>;
    const runner = async (req: CopilotCliRunRequest): Promise<CopilotCliRunResult> => {
      const prompt = req.args[req.args.indexOf("-p") + 1];
      prompts.push(prompt);
      // Later prompts quote pending requests, so match only the user's own message line.
      if (prompt.split("\n")[1]?.includes("INLINE")) {
        runFinished = bridge.handleJobsApi(bridge.chatTokenFor(LANE, USER)!, "run", { command: "quick delayed build" });
        await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
        return { stdout: "", stderr: "aborted", exitCode: 1, timedOut: false };
      }
      return { stdout: "New topic reply", stderr: "", exitCode: 0, timedOut: false };
    };
    bridge = new CopilotBridge({
      config: makeConfig(tmpDir),
      client: discord.client,
      cliRunner: runner,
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
      await bridge.settleJobIndicators();
      const repliesToAbandoned = discord.sent.filter((m) => m.replyToMessageId === "600000000000000021");
      // Only the transient waiting indicator may have pointed at it, and it is gone now.
      assert.ok(repliesToAbandoned.every((m) => m.content.startsWith(HOURGLASS) && discord.deleted.includes(m.id)));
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
