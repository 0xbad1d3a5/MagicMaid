import { parentPort } from "node:worker_threads";
import { readLocalCopilotUsage } from "./copilot-usage.js";

const port = parentPort;
if (!port) throw new Error("Copilot usage reader requires a worker thread");

port.on("message", async (options: Parameters<typeof readLocalCopilotUsage>[0]) => {
  try {
    port.postMessage(await readLocalCopilotUsage(options));
  } catch (err) {
    port.postMessage(err instanceof Error ? err : new Error(String(err)));
  }
});
