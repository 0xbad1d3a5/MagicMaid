import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { sameSecret } from "../access/chat-tokens.js";
import { helperAddressFile, JsonConnection, proofOf, type DesktopProgram, type HelperAddress, type HelperRequest, type StartProgram } from "./connection.js";

const ANSWER_TIMEOUT_MS = 15_000;

export class HelperNotRunningError extends Error {
  constructor() {
    super(
      "The desktop helper isn't running, so I can't reach the Windows desktop. It starts when the owner signs in to Windows. " +
        "If they are signed in, `scripts\\install-desktop-helper.ps1` sets it up.",
    );
  }
}

/** Main Teto runs in the background, where windows are invisible. The desktop helper starts programs where they can be seen. */
export class Desktop {
  constructor(private readonly addressFile: string = helperAddressFile()) {}

  start(program: StartProgram): Promise<DesktopProgram> {
    return this.ask({ op: "start", ...program });
  }

  list(): Promise<DesktopProgram[]> {
    return this.ask({ op: "list" });
  }

  stop(id: string, force = false): Promise<DesktopProgram> {
    return this.ask({ op: "stop", id, force });
  }

  /** Resolves when the program has ended. Fails if the helper goes away first. */
  whenEnded(id: string): Promise<DesktopProgram> {
    return this.ask({ op: "watch", id }, null);
  }

  reload(): Promise<{ reloading: true }> {
    return this.ask({ op: "reload" });
  }

  private address(): HelperAddress {
    try {
      return JSON.parse(readFileSync(this.addressFile, "utf8")) as HelperAddress;
    } catch {
      throw new HelperNotRunningError();
    }
  }

  private async ask<T>(request: HelperRequest, timeoutMs: number | null = ANSWER_TIMEOUT_MS): Promise<T> {
    const address = this.address();
    const connection = new JsonConnection(connect(address.pipe));
    const { socket } = connection;
    // Waiting for a program to end must not keep Teto from stopping.
    if (timeoutMs === null) socket.unref();
    else socket.setTimeout(timeoutMs, () => socket.destroy());
    try {
      const nonce = randomUUID();
      connection.send({ nonce });
      const hello = await connection.next();
      // After a sign-out, someone else's program could be using the old name.
      if (typeof hello?.proof !== "string" || !sameSecret(hello.proof, proofOf("helper", address, nonce))) throw new HelperNotRunningError();
      connection.send({ proof: proofOf("teto", address, String(hello.nonce)), request });
      const answer = await connection.next();
      if (!answer) throw new Error("The desktop helper didn't answer.");
      if (answer.error) throw new Error(String(answer.error));
      return answer.result as T;
    } finally {
      socket.destroy();
    }
  }
}
