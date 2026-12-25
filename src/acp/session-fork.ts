import { spawn } from "node:child_process";

export interface CopilotCli {
  command: string;
  prefixArgs: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

function frame(message: object): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

/**
 * Copies a saved Copilot session up to an event, without that event and anything after it. Returns the copy's ID.
 * ACP can't do this, so it uses a short-lived process of the server that Copilot's SDK talks to. No model runs.
 */
export async function forkSession(cli: CopilotCli, sessionId: string, toEventId: string, timeoutMs = 60_000): Promise<string> {
  const child = spawn(cli.command, [...cli.prefixArgs, "--headless", "--no-auto-update", "--stdio"], {
    cwd: cli.cwd,
    env: cli.env,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await new Promise<{ sessionId?: unknown } | undefined>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Copilot took too long to copy the conversation.")), timeoutMs);
      child.on("error", reject);
      child.stdin.on("error", reject);
      child.on("exit", (code) => reject(new Error(`Copilot ended before copying the conversation (exit code ${code}).`)));

      let received = Buffer.alloc(0);
      child.stdout.on("data", (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        for (let end = received.indexOf("\r\n\r\n"); end >= 0; end = received.indexOf("\r\n\r\n")) {
          const length = Number(/content-length: *(\d+)/i.exec(received.toString("latin1", 0, end))?.[1]);
          const next = end + 4 + length;
          if (!Number.isFinite(next)) return reject(new Error("Copilot sent an unexpected reply."));
          if (received.length < next) return;
          const message = JSON.parse(received.toString("utf8", end + 4, next));
          received = received.subarray(next);
          if (message.method || (message.id !== 1 && message.id !== 2)) continue;
          if (message.error) return reject(new Error(message.error.message));
          if (message.id === 2) return resolve(message.result);
          child.stdin.write(frame({ jsonrpc: "2.0", id: 2, method: "sessions.fork", params: { sessionId, toEventId } }));
        }
      });
      child.stdin.write(frame({ jsonrpc: "2.0", id: 1, method: "connect", params: {} }));
    });
    if (typeof result?.sessionId !== "string") throw new Error("Copilot didn't say where it copied the conversation to.");
    return result.sessionId;
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}
