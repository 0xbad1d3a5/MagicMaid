import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { sameSecret } from "../access/chat-tokens.js";
import { JsonConnection, proofOf, type DesktopProgram, type HelperAddress, type HelperRequest, type StartProgram } from "./connection.js";

/** How long a program gets to close its windows. */
const CLOSE_WAIT_MS = 5_000;
const MAX_ENDED_PROGRAMS = 20;

interface Started {
  readonly info: DesktopProgram;
  readonly ended: Promise<void>;
}

/** Starts programs on the desktop of whoever is signed in, and remembers them. */
class DesktopPrograms {
  private readonly started = new Map<string, Started>();

  async start({ name, program, args = [], cwd = os.homedir(), hidden = false, input }: StartProgram): Promise<DesktopProgram> {
    const child: ChildProcess = spawn(program, args, {
      cwd,
      // Detached programs survive the helper, but don't get a console. PowerShell quits right away without one.
      detached: !hidden,
      windowsHide: hidden,
      stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore"],
    });
    await once(child, "spawn");
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
    const info: DesktopProgram = {
      id: randomUUID().slice(0, 8),
      name: name ?? path.basename(program),
      program,
      args,
      pid: child.pid!,
      started_at: new Date().toISOString(),
      running: true,
      stop_requested: false,
      exit_code: null,
      ended_at: null,
    };
    const ended = once(child, "exit").then(([code]) => {
      Object.assign(info, { running: false, exit_code: code, ended_at: new Date().toISOString() });
      this.forgetOldest();
    });
    this.started.set(info.id, { info, ended });
    return info;
  }

  list(): DesktopProgram[] {
    return [...this.started.values()].map(({ info }) => info);
  }

  /** Asks the program to close, like its X button. Only `force` ends one that doesn't. */
  async stop(id: string, force = false): Promise<DesktopProgram> {
    const { info, ended } = this.get(id);
    if (!info.running) return info;
    info.stop_requested = true;
    // Fails for programs without a window, which then keep running unless forced.
    execFile("taskkill.exe", ["/PID", String(info.pid), "/T", ...(force ? ["/F"] : [])], { windowsHide: true }, () => {});
    await Promise.race([ended, sleep(CLOSE_WAIT_MS, undefined, { ref: false })]);
    return info;
  }

  async watch(id: string): Promise<DesktopProgram> {
    const { info, ended } = this.get(id);
    await ended;
    return info;
  }

  private get(id: string): Started {
    const found = this.started.get(id);
    if (!found) throw new Error("The desktop helper hasn't started a program with that ID.");
    return found;
  }

  private forgetOldest(): void {
    const ended = this.list().filter((info) => !info.running);
    for (const { id } of ended.slice(0, -MAX_ENDED_PROGRAMS)) this.started.delete(id);
  }
}

/** Listens for Teto on a named pipe, which only this Windows user can write to. */
export async function runHelper(addressFile: string, reload: () => void): Promise<{ close(): void }> {
  const address: HelperAddress = { pipe: `\\\\.\\pipe\\teto-desktop-${randomUUID()}`, key: randomBytes(32).toString("hex") };
  const programs = new DesktopPrograms();
  const sockets = new Set<Socket>();

  const answer = async (request: HelperRequest): Promise<unknown> => {
    switch (request.op) {
      case "start":
        return programs.start(request);
      case "list":
        return programs.list();
      case "stop":
        return programs.stop(request.id, request.force);
      case "watch":
        return programs.watch(request.id);
      case "reload":
        return { reloading: true };
      default:
        throw new Error("The desktop helper doesn't know that request. It may be from an older build.");
    }
  };

  /** Both sides prove that they know the key before Teto says what it wants. */
  const serve = async (connection: JsonConnection): Promise<void> => {
    const hello = await connection.next();
    if (typeof hello?.nonce !== "string") return;
    const nonce = randomUUID();
    connection.send({ nonce, proof: proofOf("helper", address, hello.nonce) });
    const message = await connection.next();
    if (typeof message?.proof !== "string" || !sameSecret(message.proof, proofOf("teto", address, nonce))) return;
    const request = message.request as HelperRequest;
    try {
      connection.send({ result: await answer(request) });
    } catch (err) {
      connection.send({ error: err instanceof Error ? err.message : String(err) });
    }
    if (request.op === "reload") {
      close();
      reload();
    }
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const connection = new JsonConnection(socket);
    void serve(connection)
      .catch(() => {})
      .finally(() => socket.end());
  });
  const close = () => {
    server.close();
    for (const socket of sockets) socket.end();
    rmSync(addressFile, { force: true });
  };

  server.listen(address.pipe);
  await once(server, "listening");
  mkdirSync(path.dirname(addressFile), { recursive: true });
  writeFileSync(addressFile, JSON.stringify(address));
  return { close };
}
