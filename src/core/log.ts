import { redactToken } from "./config.js";

/** Writes a line to the log of this process, which is its error output. Times are in UTC, like in Copilot's own logs. */
export function writeLog(source: string, message: string): void {
  process.stderr.write(`${new Date().toISOString()} [${source}] ${redactToken(message)}\n`);
}
