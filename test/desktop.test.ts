import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ChatTokens } from "../dist/access/chat-tokens.js";
import { Desktop } from "../dist/desktop/desktop.js";
import { runHelper } from "../dist/desktop/helper.js";
import { LolTracker } from "../dist/service/lol-tracker.js";
import { until } from "./support/fake-copilot.ts";

const CHANNEL_ID = "444444444444444444";
const node = (code: string) => ({ program: process.execPath, args: ["-e", code] });

describe("Desktop helper", { skip: process.platform !== "win32" }, () => {
  async function setup() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-desktop-"));
    const file = path.join(dir, "helper.json");
    let reloads = 0;
    const helper = await runHelper(file, () => void (reloads += 1));
    const cleanup = () => {
      helper.close();
      rmSync(dir, { recursive: true, force: true });
    };
    return { dir, file, helper, desktop: new Desktop(file), reloads: () => reloads, cleanup };
  }

  it("starts programs, passes them input, and knows when and how they ended", async () => {
    const t = await setup();
    try {
      const out = path.join(t.dir, "out.txt");
      const code = `require("fs").writeFileSync(${JSON.stringify(out)}, require("fs").readFileSync(0) + process.cwd()); process.exitCode = 3`;
      const started = await t.desktop.start({ ...node(code), cwd: t.dir, input: "secret " });
      assert.equal(started.running, true);
      const ended = await t.desktop.whenEnded(started.id);
      assert.deepEqual([ended.running, ended.exit_code], [false, 3]);
      assert.equal(readFileSync(out, "utf8"), `secret ${t.dir}`);
      assert.deepEqual(await t.desktop.list(), [ended]);

      const hidden = await t.desktop.start({ program: "powershell.exe", args: ["-NoProfile", "-Command", "exit 5"], hidden: true });
      assert.equal((await t.desktop.whenEnded(hidden.id)).exit_code, 5, "a console program gets a console");

      const waiting = await t.desktop.start(node("setInterval(() => {}, 1000)"));
      const { running, stop_requested } = await t.desktop.stop(waiting.id, true);
      assert.deepEqual([running, stop_requested], [false, true]);
      await assert.rejects(t.desktop.start({ program: "no-such-program.exe" }), /ENOENT/);
      await assert.rejects(t.desktop.stop("nope"), /hasn't started/);
    } finally {
      t.cleanup();
    }
  });

  it("only listens to whoever knows its key, and Teto only talks to the real helper", async () => {
    const t = await setup();
    const received: string[] = [];
    const impostor = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (data) => {
        received.push(String(data));
        socket.write(`${JSON.stringify({ nonce: "n", proof: "guessed" })}\n`);
      });
    });
    try {
      const address = JSON.parse(readFileSync(t.file, "utf8"));
      const other = path.join(t.dir, "other.json");
      writeFileSync(other, JSON.stringify({ ...address, key: "wrong" }));
      await assert.rejects(new Desktop(other).start(node("")), /isn't running/);
      const answers = await new Promise<string>((resolve) => {
        let text = "";
        const socket = connect(address.pipe, () => socket.write(`${JSON.stringify({ nonce: "n" })}\n`));
        socket.on("data", (data) => {
          text += data;
          socket.write(`${JSON.stringify({ proof: "guessed", request: { op: "start", ...node("") } })}\n`);
        });
        socket.on("close", () => resolve(text));
      });
      assert.deepEqual(Object.keys(JSON.parse(answers)), ["nonce", "proof"], "no answer to the request");
      assert.deepEqual(await t.desktop.list(), []);

      const pipe = `${address.pipe}-impostor`;
      await new Promise<void>((resolve) => impostor.listen(pipe, resolve));
      writeFileSync(other, JSON.stringify({ ...address, pipe }));
      await assert.rejects(new Desktop(other).start({ ...node(""), input: "secret" }), /isn't running/);
      assert.equal(received.length, 1);
      assert.deepEqual(Object.keys(JSON.parse(received[0])), ["nonce"], "nothing but a random number was sent");
    } finally {
      impostor.close();
      t.cleanup();
    }
  });

  it("says when it isn't running, and hands over when it reloads", async () => {
    const t = await setup();
    try {
      assert.deepEqual(await t.desktop.reload(), { reloading: true });
      await until(() => t.reloads() === 1, "the reload");
      await assert.rejects(t.desktop.list(), /isn't running/);
      writeFileSync(t.file, JSON.stringify({ pipe: "\\\\.\\pipe\\teto-desktop-gone", key: "old" }));
      await assert.rejects(t.desktop.list(), /isn't running/);
    } finally {
      t.cleanup();
    }
  });
});

describe("LoL tracker", () => {
  it("gets its token privately, runs once, and is reported when it dies, also after Teto restarts", async () => {
    const programs: Array<Record<string, unknown> & { id: string; name: string; args: string[]; running: boolean; end(code: number | null): void }> = [];
    let input: string | undefined;
    const desktop = {
      list: async () => programs,
      start: async (request: { name: string; args: string[]; input?: string }) => {
        input = request.input;
        let end = (_code: number | null) => {};
        const ended = new Promise((resolve, reject) => (end = (code) => (code === null ? reject(new Error("gone")) : resolve({ exit_code: code }))));
        ended.catch(() => {});
        programs.push({ id: String(programs.length), name: request.name, args: request.args, running: true, ended, end: (code) => ((programs.at(-1)!.running = false), end(code)) });
        return programs.at(-1);
      },
      whenEnded: (id: string) => programs[Number(id)].ended,
    } as unknown as Desktop;
    const reports: string[] = [];
    const tokens = new ChatTokens();
    const create = () => new LolTracker(tokens, desktop, (channel, text) => void reports.push(`${channel} ${text}`));

    const tracker = create();
    await tracker.start(CHANNEL_ID);
    assert.equal(input?.trim(), tokens.issueService("lol-tracker"));
    assert.ok(!programs[0].args.join(" ").includes(input!.trim()));
    await assert.rejects(tracker.start(CHANNEL_ID), /already running/);
    programs[0].end(0);
    await tracker.start(CHANNEL_ID);
    assert.deepEqual(reports, [], "stopping it isn't reported");
    programs[1].end(1);
    await until(() => reports.length === 1, "the report");
    assert.match(reports[0], new RegExp(`^${CHANNEL_ID} .*stopped unexpectedly \\(exit code 1\\)`));

    await tracker.start(CHANNEL_ID);
    programs[2].end(17);
    await until(() => reports.length === 2, "the second report");
    assert.match(reports[1], /already running/);

    await tracker.start(CHANNEL_ID);
    void create().resume();
    await new Promise((resolve) => setImmediate(resolve));
    programs[3].end(null);
    await until(() => reports.length === 4, "both reports");
    assert.match(reports[3], /can't tell/);
  });
});
