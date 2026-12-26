import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { after } from "node:test";
import { startAcpDaemonServer, type RunningAcpDaemonServer } from "../../dist/acp-daemon.js";
import type { AcpClientLike, AcpPromptOptions, AcpWorkerSpec } from "../../dist/acp/acp-daemon-protocol.js";
import type { AcpModelSettings, AcpPromptResult } from "../../dist/acp/copilot-acp.js";
import { CopilotBridge } from "../../dist/bridge/copilot-bridge.js";

type BridgeOptions = ConstructorParameters<typeof CopilotBridge>[0];

/** What a fake Copilot was asked. */
export interface FakePrompt {
  prompt: string;
  sessionId: string;
  model: string | null;
  reasoningEffort: string | null;
  contextTier: string | null;
  /** `main:<user>`, `thread:<id>`, `ask:<message>` or `one-off:...` */
  workerKey: string;
  spec: AcpWorkerSpec;
  signal?: AbortSignal;
  images: number;
}

/** The answer, or null when Copilot takes too long. Throw to make Copilot fail. */
export type FakeAnswer = string | null;
export type FakeCopilot = (request: FakePrompt) => Promise<FakeAnswer> | FakeAnswer;
export type FakeWorkerFactory = (workerKey: string, spec: AcpWorkerSpec) => AcpClientLike | undefined;

export class FakeWorker implements AcpClientLike {
  connected = false;
  readonly pid = 4242;
  currentSessionId: string | null = null;
  private readonly workerKey: string;
  private readonly spec: AcpWorkerSpec;
  private readonly answer: () => FakeCopilot;
  private settings: AcpModelSettings;

  constructor(workerKey: string, spec: AcpWorkerSpec, answer: () => FakeCopilot) {
    this.workerKey = workerKey;
    this.spec = spec;
    this.answer = answer;
    this.settings = {
      model: spec.initialModel ?? null,
      reasoningEffort: spec.initialReasoningEffort ?? null,
      contextTier: spec.initialContextTier ?? null,
    };
  }

  get currentConfigOptions() {
    return this.settings.model ? [{ id: "model", currentValue: this.settings.model }] : [];
  }

  getAvailableModels(): string[] {
    return [];
  }

  async ensureReady(preferredSessionId?: string | null): Promise<string> {
    this.connected = true;
    return (this.currentSessionId ??= preferredSessionId ?? randomUUID());
  }

  async restart(preferredSessionId?: string | null) {
    return { sessionId: await this.ensureReady(preferredSessionId), availableModels: this.getAvailableModels() };
  }

  async applyModelSettings(settings: AcpModelSettings): Promise<void> {
    this.settings = settings;
  }

  async resetSession(): Promise<string> {
    return this.switchSession(randomUUID());
  }

  async switchSession(sessionId: string): Promise<string> {
    this.connected = true;
    return (this.currentSessionId = sessionId);
  }

  async prompt(prompt: string, options: AcpPromptOptions): Promise<AcpPromptResult> {
    const sessionId = await this.ensureReady(options.preferredSessionId);
    const cancelled = new Promise<AcpPromptResult>((resolve) => {
      options.signal?.addEventListener("abort", () => resolve({ text: "", timedOut: false, cancelled: true }), { once: true });
    });
    const answered = (async (): Promise<AcpPromptResult> => {
      const text = await this.answer()({
        prompt,
        sessionId,
        ...this.settings,
        workerKey: this.workerKey,
        spec: this.spec,
        signal: options.signal,
        images: options.images?.length ?? 0,
      });
      return { text: text ?? "", timedOut: text === null };
    })();
    return Promise.race([cancelled, answered]);
  }

  stop(): void {
    this.connected = false;
  }
}

interface TestDaemon {
  server: RunningAcpDaemonServer;
  copilot: FakeCopilot;
  worker?: FakeWorkerFactory;
}

const daemons = new Map<string, TestDaemon>();

/** Waits for something that happens after a round trip to the daemon. */
export async function until(done: () => boolean, what = "the expected state"): Promise<void> {
  for (let i = 0; !done(); i++) {
    if (i > 500) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

after(async () => {
  for (const { server } of daemons.values()) await server.close();
});

/** Stops the daemon that uses a folder, then deletes the folder. */
export async function removeTestDir(dir: string): Promise<void> {
  await daemons.get(dir)?.server.close();
  daemons.delete(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}

/**
 * A bridge connected to a real ACP daemon with a fake Copilot behind it. Bridges that keep their files in the same
 * folder share a daemon, so a second one behaves like Teto after a restart.
 */
export async function createTestBridge(
  options: BridgeOptions & {
    copilot?: FakeCopilot;
    worker?: FakeWorkerFactory;
    /** Start `config.cliPath` as a real process instead of the fake. */
    realProcess?: boolean;
  },
): Promise<CopilotBridge> {
  const { copilot = () => "ok", worker, realProcess, ...bridgeOptions } = options;
  const key = path.dirname(options.config.sessionIdFilePath);
  let daemon = daemons.get(key);
  if (!daemon) {
    const server = await startAcpDaemonServer({
      token: "test-manager-token",
      host: "127.0.0.1",
      port: 0,
      onLog: () => {},
      workerClientFactory: realProcess
        ? undefined
        : (workerKey, spec) => daemon!.worker?.(workerKey, spec) ?? new FakeWorker(workerKey, spec, () => daemon!.copilot),
    });
    daemon = { server, copilot, worker };
    daemons.set(key, daemon);
  }
  daemon.copilot = copilot;
  daemon.worker = worker;
  const bridge = new CopilotBridge({
    ...bridgeOptions,
    config: { ...options.config, acpDaemonUrl: daemon.server.url, acpDaemonToken: "test-manager-token" },
  });
  await bridge.listModels();
  return bridge;
}

/** For `fetchModels`: what Copilot's API lists. */
export const offering = (...ids: string[]) => async () => ids.map((id) => ({ id, type: "chat", picker: true }));
