// A stand-in for main Teto (http.js) that never talks to Discord. Used by lifecycle.test.ts.
import { appendFileSync, existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { runMain } from "../../dist/service/lifecycle.js";

if (existsSync(path.join(process.env.TETO_LOG_DIR, "BROKEN"))) throw new Error("this build is broken");

let idle = !existsSync(path.join(process.env.TETO_LOG_DIR, "BUSY"));
await runMain(async ({ tokens, manager, lifecycle, holding }) => {
  let paused = false;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/restart") {
      const result = await lifecycle.restart(url.searchParams.get("mode"), { reason: url.searchParams.get("reason") ?? undefined }).catch((err) => ({ error: err.message }));
      res.end(JSON.stringify(result));
      return;
    }
    if (url.pathname === "/idle") idle = true;
    if (url.pathname === "/throw") setImmediate(() => { throw new Error("a bug in main Teto"); });
    const health = await fetch(`${manager.url}/health`, { headers: { authorization: `Bearer ${manager.token}` } }).then((r) => r.json());
    res.end(JSON.stringify({ pid: process.pid, manager: health.pid, managerUrl: manager.url, key: tokens.issueService("lol-tracker"), holding }));
  });
  await new Promise((resolve) => server.listen(Number(process.env.DISCORD_MCP_PORT), "127.0.0.1", resolve));
  return {
    isIdle: () => idle,
    hold: (on) => { holding = on; },
    pause: async () => { paused = true; },
    announce: async ({ until, ...news }) => appendFileSync(path.join(process.env.TETO_LOG_DIR, "news.log"), JSON.stringify(news) + "\n"),
    close: () => new Promise((resolve) => {
      appendFileSync(path.join(process.env.TETO_LOG_DIR, "closed.log"), `${process.pid} paused=${paused}\n`);
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
});
