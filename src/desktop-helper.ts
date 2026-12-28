#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { helperAddressFile, helperFolder } from "./desktop/connection.js";
import { Desktop } from "./desktop/desktop.js";
import { runHelper } from "./desktop/helper.js";

const log = (text: string) => {
  mkdirSync(helperFolder(), { recursive: true });
  appendFileSync(path.join(helperFolder(), "desktop-helper.log"), `${new Date().toISOString()} ${text}\n`);
};

/** Starts the replacement as at sign-in. Started directly from here, conhost would close at once. */
function reload(): void {
  log("Reloading");
  const quoted = [process.execPath, fileURLToPath(import.meta.url)].map((file) => `'"${file.replaceAll("'", "''")}"'`);
  const command = `Start-Process conhost.exe -ArgumentList '--headless',${quoted.join(",")}`;
  spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, stdio: "ignore" }).once("exit", () => process.exit(0));
}

const running = new Desktop();
if (process.argv.includes("--reload")) {
  await running.reload();
} else if (await running.list().then(() => true, () => false)) {
  process.exit(0);
} else {
  process.on("uncaughtException", (err) => {
    log(`Crashed: ${err.stack ?? err.message}`);
    process.exit(1);
  });
  await runHelper(helperAddressFile(), reload);
  log(`Started (pid ${process.pid})`);
}
