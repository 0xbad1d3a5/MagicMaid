import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startAcpDaemonServer } from "../dist/acp-daemon.js";
import { watchDowntime } from "../dist/service/downtime.js";
import { codeFingerprint } from "../dist/service/lifecycle.js";
import { within } from "./support/timing.ts";

const FIXTURE = fileURLToPath(new URL("./support/fake-main.mjs", import.meta.url));

interface Info {
  pid: number;
  manager: number;
  managerUrl: string;
  key: string;
  holding: boolean;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until<T>(what: string, fn: () => Promise<T | false | null> | T | false | null, timeoutMs = 40_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await Promise.resolve().then(fn).catch(() => null);
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out: ${what}`);
}

/** Starts a real main process and a real manager, without Discord. */
async function startTeto() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "teto-lifecycle-"));
  const [port, managerPort] = [await freePort(), await freePort()];
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [FIXTURE], {
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      TETO_LOG_DIR: dir,
      DISCORD_BOT_TOKEN: "test-token",
      DISCORD_MCP_PORT: String(port),
      COPILOT_BRIDGE_ENABLED: "true",
      COPILOT_BRIDGE_USER_ROLES: "111111111111111111:admin",
      COPILOT_BRIDGE_ACP_DAEMON_PORT: String(managerPort),
    },
  });
  child.unref();
  const seen = new Set<number>();
  const get = async <T>(route: string) => (await (await fetch(base + route, { signal: AbortSignal.timeout(50_000) })).json()) as T;
  const info = async () => {
    const i = await get<Info>("/info");
    seen.add(i.pid).add(i.manager);
    return i;
  };
  return {
    dir,
    get,
    first: await until("Teto to start", info),
    replaced: (old: Info) => until("the new process", async () => ((i) => i.pid !== old.pid && i)(await info())),
    info,
    gone: (i: Info) => until("both processes to stop", () => !isAlive(i.pid) && !isAlive(i.manager), 20_000),
    crashLog: () => readFileSync(path.join(dir, "crash.log"), "utf8"),
    cleanup: () => {
      for (const pid of seen) if (isAlive(pid)) process.kill(pid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

describe("Teto lifecycle", () => {
  it("keeps the manager and key on a quick restart, survives a broken update, and changes both on a full one", async () => {
    const teto = await startTeto();
    try {
      assert.equal((await fetch(`${teto.first.managerUrl}/health`)).status, 401);

      const upToDate = { message: "Restarting now. Replies in progress continue, and queued messages are kept." };
      assert.deepEqual(await teto.get("/restart?mode=quick"), upToDate);
      const second = await teto.replaced(teto.first);
      assert.deepEqual([second.manager, second.key], [teto.first.manager, teto.first.key]);
      assert.equal(readFileSync(path.join(teto.dir, "closed.log"), "utf8"), `${teto.first.pid} paused=true\n`, "nothing starts any more by then");
      await until("the old process to exit", () => !isAlive(teto.first.pid));

      writeFileSync(path.join(teto.dir, "BROKEN"), "");
      for (const mode of ["quick", "full"]) {
        const refused = await teto.get<{ error: string }>(`/restart?mode=${mode}`);
        assert.match(refused.error, /nothing changed[\s\S]*this build is broken/);
      }
      assert.deepEqual(await teto.info(), second);
      rmSync(path.join(teto.dir, "BROKEN"));

      // A queued full restart waits for busy chats, also across a quick restart.
      writeFileSync(path.join(teto.dir, "BUSY"), "");
      assert.deepEqual(await teto.get("/restart?mode=quick"), upToDate, "the next process still knows the manager's code");
      const toCancel = await teto.replaced(second);
      await teto.get("/restart?mode=full&reason=broken");
      writeFileSync(path.join(teto.dir, "BROKEN"), "");
      await teto.get("/idle");
      const news = () => readFileSync(path.join(teto.dir, "news.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      await until("the full restart to be cancelled", () => news().at(-1).kind === "cancelled");
      assert.equal((await teto.info()).holding, false, "queues run again");
      rmSync(path.join(teto.dir, "BROKEN"));

      await teto.get("/restart?mode=quick");
      const busy = await teto.replaced(toCancel);
      await teto.get("/restart?mode=full&reason=big");
      await teto.get("/restart?mode=quick&reason=small");
      const stillBusy = await teto.replaced(busy);
      assert.equal(stillBusy.holding, true, "a quick restart in between keeps holding new work");
      await new Promise((r) => setTimeout(r, 2_500));
      assert.equal((await teto.info()).pid, stillBusy.pid);

      // A quick restart that fails doesn't cancel the queued full one, even if chats go idle meanwhile.
      writeFileSync(path.join(teto.dir, "BROKEN"), "");
      const failing = teto.get<{ error: string }>("/restart?mode=quick");
      await teto.get("/idle");
      assert.match((await failing).error, /nothing changed/);
      rmSync(path.join(teto.dir, "BROKEN"));
      rmSync(path.join(teto.dir, "BUSY"));
      const fresh = await teto.replaced(stillBusy);
      assert.equal(fresh.holding, false);
      assert.notEqual(fresh.manager, teto.first.manager);
      assert.notEqual(fresh.key, teto.first.key);
      const done = (mode: string, reason?: string) => ({ kind: "done", mode, ...(reason ? { reason } : {}) });
      await until("the last announcement", () => news().at(-1).mode === "full");
      assert.deepEqual(news(), [
        done("quick"),
        done("quick"),
        { kind: "waiting", reason: "broken" },
        { kind: "cancelled", cause: "The new version didn't start", reason: "broken" },
        done("quick"),
        { kind: "waiting", reason: "big" },
        done("quick", "small"),
        done("full", "big"),
      ]);
      await teto.gone(teto.first);
      assert.throws(teto.crashLog, /ENOENT/, "planned restarts aren't crashes");
    } finally {
      teto.cleanup();
    }
  });

  it("fingerprints a script together with everything it loads", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-fingerprint-"));
    try {
      mkdirSync(path.join(dir, "sub"));
      const write = (file: string, code: string) => writeFileSync(path.join(dir, file), code);
      write("main.js", 'import fs from "node:fs";\nimport {\n  a,\n} from "./sub/a.js";\n');
      write("sub/a.js", 'export * from "../b.js";\nexport const a = 1;\n');
      write("b.js", 'import "./main.js";\n');
      write("other.js", "");
      const current = () => codeFingerprint(path.join(dir, "main.js"));
      const before = current();
      write("other.js", "changed");
      assert.equal(current(), before);
      write("b.js", 'import "./main.js";\nexport const b = 2;\n');
      assert.notEqual(current(), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops completely and records why when main Teto or the manager dies", async () => {
    const cases: Array<[how: string, kill: (t: Awaited<ReturnType<typeof startTeto>>) => unknown, reason: RegExp]> = [
      ["main Teto is killed", (t) => process.kill(t.first.pid, "SIGKILL"), /Copilot manager pid=\d+\] Main Teto stopped unexpectedly/],
      ["the manager is killed", (t) => process.kill(t.first.manager, "SIGKILL"), /main Teto pid=\d+\] The Copilot manager stopped unexpectedly/],
      ["main Teto throws", (t) => t.get("/throw").catch(() => {}), /main Teto pid=\d+\] uncaughtException: Error: a bug in main Teto\s+at /],
    ];
    for (const [how, kill, reason] of cases) {
      const teto = await startTeto();
      try {
        await kill(teto);
        await teto.gone(teto.first);
        assert.match(teto.crashLog(), reason, how);
        await assert.rejects(teto.info(), how);
      } finally {
        teto.cleanup();
      }
    }
  });

  it("reports being offline for more than 8 hours once, as soon as it can", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "teto-downtime-"));
    const file = path.join(dir, "last-online");
    const wentOffline = (hoursAgo: number) => utimesSync(file, new Date(), new Date(Date.now() - hoursAgo * 3_600_000));
    const isFresh = () => existsSync(file) && Date.now() - statSync(file).mtimeMs < 60_000;
    const reports: number[] = [];
    let [online, canSend] = [true, false];
    void watchDowntime({
      file,
      isOnline: () => online,
      onReturn: async (since) => (reports.push(Math.round((Date.now() - since) / 3_600_000)), canSend),
      log: () => {},
      checkMs: 5,
    });
    try {
      await until("the first start", isFresh);
      wentOffline(7);
      await until("a short outage to be ignored", isFresh);
      assert.deepEqual(reports, []);

      online = false;
      await new Promise((r) => setTimeout(r, 20));
      wentOffline(9);
      await within(50, () => {
        assert.deepEqual(reports, [], "nothing to say before Discord is reachable");
      });
      online = true;
      await until("a second try", () => reports.length > 1);
      canSend = true;
      await until("the report to be sent", isFresh);
      const sent = reports.length;
      await within(50, () => {
        assert.equal(reports.length, sent);
        assert.ok(reports.every((hours) => hours === 9));
      });
    } finally {
      online = false;
      await new Promise((r) => setTimeout(r, 20));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops the manager when main Teto announces a restart but never returns", async () => {
    let gone: ((reason: string | null) => void) | undefined;
    const reason = new Promise<string | null>((resolve) => (gone = resolve));
    const manager = await startAcpDaemonServer({ token: "t", port: 0, onLog: () => {}, onMainGone: (r) => gone!(r), mainReturnMs: 200 });
    try {
      const headers = { authorization: "Bearer t", "content-type": "application/json" };
      const link = new AbortController();
      await fetch(`${manager.url}/main/attach`, { headers, signal: link.signal });
      await fetch(`${manager.url}/main/leave`, { method: "POST", headers, body: JSON.stringify({ next: "replace" }) });
      link.abort();
      assert.equal(await reason, "Main Teto didn't come back after a restart.");
    } finally {
      await manager.close();
    }
  });
});
