import { randomUUID } from "node:crypto";
import type {
  AcpClientLike,
  AcpDaemonHealth,
  AcpPromptOptions,
  AcpTurnMetadata,
  AcpTurnStreamEvent,
  AcpTurnSummary,
  AcpWorkerSpec,
  AcpWorkerState,
} from "./acp-daemon-protocol.js";
import type {
  AcpConfigOption,
  AcpModelSettings,
  AcpProgressUpdate,
  AcpPromptResult,
} from "./copilot-acp.js";

export class AcpClientDetachedError extends Error {
  constructor(message = "Remote ACP client detached during bridge shutdown.") {
    super(message);
    this.name = "AcpClientDetachedError";
  }
}

/** The daemon reported the turn itself failed (or no longer exists); reconnecting can't help. */
export class AcpTurnStreamFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpTurnStreamFailure";
  }
}

const MAX_STREAM_RECONNECTS = 5;

export class AcpDaemonClient {
  readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(baseUrl: string, fetchFn: typeof fetch = fetch, token = "") {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchFn = (input, init) =>
      fetchFn(input, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${token}` } });
  }

  async requestJson<T>(
    method: string,
    pathname: string,
    body?: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(), options.timeoutMs);
      timer.unref();
    }
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const res = await this.fetchFn(`${this.baseUrl}${pathname}`, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { error: text };
        }
      }
      if (!res.ok) {
        const msg =
          parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
            ? (parsed as { error: string }).error
            : `ACP daemon HTTP ${res.status} on ${method} ${pathname}`;
        throw new Error(msg);
      }
      return parsed as T;
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async getHealth(timeoutMs = 3_000): Promise<AcpDaemonHealth> {
    return this.requestJson<AcpDaemonHealth>("GET", "/health", undefined, { timeoutMs });
  }

  async listWorkers(timeoutMs = 5_000): Promise<AcpWorkerState[]> {
    const res = await this.requestJson<{ workers: AcpWorkerState[] }>("GET", "/workers", undefined, {
      timeoutMs,
    });
    return res.workers ?? [];
  }

  async listPendingTurns(timeoutMs = 5_000): Promise<AcpTurnSummary[]> {
    const res = await this.requestJson<{ turns: AcpTurnSummary[] }>(
      "GET",
      "/turns/pending",
      undefined,
      { timeoutMs },
    );
    return res.turns ?? [];
  }

  async ackTurn(turnId: string): Promise<void> {
    await this.requestJson("POST", `/turns/${encodeURIComponent(turnId)}/ack`, {}, { timeoutMs: 5_000 });
  }

  async cancelTurn(turnId: string): Promise<void> {
    await this.requestJson(
      "POST",
      `/turns/${encodeURIComponent(turnId)}/cancel`,
      {},
      { timeoutMs: 5_000 },
    );
  }

  async updateTurnMetadata(turnId: string, patch: Partial<AcpTurnMetadata>): Promise<void> {
    await this.requestJson(
      "PATCH",
      `/turns/${encodeURIComponent(turnId)}/metadata`,
      patch,
      { timeoutMs: 5_000 },
    );
  }

  async deleteWorker(workerKey: string): Promise<void> {
    await this.requestJson(
      "DELETE",
      `/workers/${encodeURIComponent(workerKey)}`,
      undefined,
      { timeoutMs: 5_000 },
    );
  }

  async streamTurn(
    turnId: string,
    options: {
      fromIndex?: number;
      onProgress?: (update: AcpProgressUpdate) => void;
      streamSignal?: AbortSignal;
      isDetached?: () => boolean;
      onReconnect?: (reason: string) => void;
    } = {},
  ): Promise<{ result: AcpPromptResult; sessionId: string | null }> {
    let nextIndex = Math.max(0, options.fromIndex ?? 0);
    let failures = 0;
    while (true) {
      let receivedData = false;
      try {
        return await this.streamTurnOnce(turnId, nextIndex, options, (index) => {
          nextIndex = index + 1;
        }, () => {
          receivedData = true;
        });
      } catch (err) {
        if (options.isDetached?.()) {
          throw new AcpClientDetachedError();
        }
        if (err instanceof AcpTurnStreamFailure || options.streamSignal?.aborted) {
          throw err;
        }
        // The turn keeps running in the daemon; a dropped stream (e.g. fetch's idle body timeout) is resumable.
        failures = receivedData ? 1 : failures + 1;
        if (failures > MAX_STREAM_RECONNECTS) {
          throw err;
        }
        options.onReconnect?.(err instanceof Error ? err.message : String(err));
        await new Promise((resolve) => setTimeout(resolve, Math.min(5_000, 500 * failures)));
      }
    }
  }

  private async streamTurnOnce(
    turnId: string,
    from: number,
    options: {
      onProgress?: (update: AcpProgressUpdate) => void;
      streamSignal?: AbortSignal;
    },
    onIndex: (index: number) => void,
    onData: () => void,
  ): Promise<{ result: AcpPromptResult; sessionId: string | null }> {
    const res = await this.fetchFn(
      `${this.baseUrl}/turns/${encodeURIComponent(turnId)}/stream?from=${from}`,
      {
        method: "GET",
        signal: options.streamSignal,
      },
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const message = `ACP daemon stream HTTP ${res.status}: ${errText.slice(0, 200)}`;
      throw res.status === 404 ? new AcpTurnStreamFailure(message) : new Error(message);
    }
    if (!res.body) {
      throw new Error("ACP daemon stream returned no response body.");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    const handle = (line: string): { result: AcpPromptResult; sessionId: string | null } | null => {
      let evt: AcpTurnStreamEvent;
      try {
        evt = JSON.parse(line) as AcpTurnStreamEvent;
      } catch {
        return null;
      }
      if (evt.type === "progress") {
        onIndex(evt.index);
        options.onProgress?.(evt.update);
      } else if (evt.type === "done") {
        return { result: evt.result, sessionId: evt.sessionId };
      } else if (evt.type === "error") {
        throw new AcpTurnStreamFailure(evt.error);
      }
      return null;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        onData();
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
          if (!line) continue;
          const outcome = handle(line);
          if (outcome) return outcome;
        }
      }

      const trailing = buffer.trim();
      if (trailing) {
        const outcome = handle(trailing);
        if (outcome) return outcome;
      }
      throw new Error("ACP daemon stream ended before delivering turn result.");
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }
  }
}

export interface RemoteAcpClientOptions {
  daemon: AcpDaemonClient;
  workerKey: string;
  spec: AcpWorkerSpec;
  onSessionIdChanged?: (sessionId: string) => void;
  onLog?: (message: string) => void;
}

export class RemoteAcpClient implements AcpClientLike {
  readonly workerKey: string;
  private readonly daemon: AcpDaemonClient;
  private readonly spec: AcpWorkerSpec;
  private readonly onSessionIdChanged?: (sessionId: string) => void;
  private readonly onLog?: (message: string) => void;

  private _connected = false;
  private _pid: number | null = null;
  private _sessionId: string | null = null;
  private _configOptions: AcpConfigOption[] = [];
  private _availableModels: string[] = [];
  private detached = false;
  private readonly activeStreamControllers = new Set<AbortController>();

  constructor(options: RemoteAcpClientOptions) {
    this.daemon = options.daemon;
    this.workerKey = options.workerKey;
    this.spec = options.spec;
    this.onSessionIdChanged = options.onSessionIdChanged;
    this.onLog = options.onLog;
  }

  get connected(): boolean {
    return this._connected;
  }

  get pid(): number | null {
    return this._pid;
  }

  get currentSessionId(): string | null {
    return this._sessionId;
  }

  get currentConfigOptions(): AcpConfigOption[] {
    return [...this._configOptions];
  }

  getAvailableModels(): string[] {
    return [...this._availableModels];
  }

  syncFromWorkerState(state: AcpWorkerState): void {
    this._connected = state.connected;
    this._pid = state.pid;
    this._configOptions = [...(state.configOptions ?? [])];
    this._availableModels = [...(state.availableModels ?? [])];
    if (state.sessionId && state.sessionId !== this._sessionId) {
      this._sessionId = state.sessionId;
      this.onSessionIdChanged?.(state.sessionId);
    }
  }

  async ensureReady(preferredSessionId?: string | null): Promise<string> {
    const res = await this.daemon.requestJson<{ sessionId: string; worker: AcpWorkerState }>(
      "POST",
      "/workers/ensure",
      {
        workerKey: this.workerKey,
        spec: this.spec,
        preferredSessionId: preferredSessionId ?? null,
      },
      { timeoutMs: 210_000 },
    );
    this.syncFromWorkerState(res.worker);
    if (res.sessionId && res.sessionId !== this._sessionId) {
      this._sessionId = res.sessionId;
      this.onSessionIdChanged?.(res.sessionId);
    }
    return res.sessionId;
  }

  async restart(
    preferredSessionId?: string | null,
  ): Promise<{ sessionId: string; availableModels: string[] }> {
    const res = await this.daemon.requestJson<{
      sessionId: string;
      availableModels: string[];
      worker: AcpWorkerState;
    }>(
      "POST",
      `/workers/${encodeURIComponent(this.workerKey)}/restart`,
      {
        spec: this.spec,
        preferredSessionId: preferredSessionId ?? null,
      },
      { timeoutMs: 210_000 },
    );
    this.syncFromWorkerState(res.worker);
    return {
      sessionId: res.sessionId,
      availableModels: res.availableModels ?? this.getAvailableModels(),
    };
  }

  async applyModelSettings(settings: AcpModelSettings): Promise<void> {
    const res = await this.daemon.requestJson<{ ok: boolean; worker: AcpWorkerState }>(
      "POST",
      `/workers/${encodeURIComponent(this.workerKey)}/apply-settings`,
      {
        spec: this.spec,
        settings,
      },
      { timeoutMs: 60_000 },
    );
    this.syncFromWorkerState(res.worker);
  }

  async resetSession(): Promise<string> {
    const res = await this.daemon.requestJson<{ sessionId: string; worker: AcpWorkerState }>(
      "POST",
      `/workers/${encodeURIComponent(this.workerKey)}/reset-session`,
      { spec: this.spec },
      { timeoutMs: 60_000 },
    );
    this.syncFromWorkerState(res.worker);
    if (res.sessionId && res.sessionId !== this._sessionId) {
      this._sessionId = res.sessionId;
      this.onSessionIdChanged?.(res.sessionId);
    }
    return res.sessionId;
  }

  async switchSession(targetSessionId: string): Promise<string> {
    const res = await this.daemon.requestJson<{ sessionId: string; worker: AcpWorkerState }>(
      "POST",
      `/workers/${encodeURIComponent(this.workerKey)}/switch-session`,
      {
        spec: this.spec,
        targetSessionId,
      },
      { timeoutMs: 210_000 },
    );
    this.syncFromWorkerState(res.worker);
    if (res.sessionId && res.sessionId !== this._sessionId) {
      this._sessionId = res.sessionId;
      this.onSessionIdChanged?.(res.sessionId);
    }
    return res.sessionId;
  }

  async prompt(text: string, options: AcpPromptOptions): Promise<AcpPromptResult> {
    if (this.detached) {
      throw new AcpClientDetachedError();
    }
    if (options.signal?.aborted) {
      return { text: "", stopReason: "cancelled", timedOut: false, cancelled: true };
    }

    const turnId = randomUUID();
    const started = await this.daemon.requestJson<{
      turnId: string;
      turn: AcpTurnSummary;
      worker: AcpWorkerState;
    }>(
      "POST",
      `/workers/${encodeURIComponent(this.workerKey)}/turns`,
      {
        turnId,
        spec: this.spec,
        prompt: text,
        preferredSessionId: options.preferredSessionId ?? null,
        timeoutMs: options.timeoutMs,
        images: options.images,
        metadata: options.turnMetadata ?? null,
      },
      { timeoutMs: 30_000 },
    );
    this.syncFromWorkerState(started.worker);
    options.onTurnStarted?.(started.turnId);

    return this.attachTurn(started.turnId, {
      signal: options.signal,
      onProgress: options.onProgress,
    });
  }

  async attachTurn(
    turnId: string,
    options: {
      fromIndex?: number;
      signal?: AbortSignal;
      onProgress?: (update: AcpProgressUpdate) => void;
    } = {},
  ): Promise<AcpPromptResult> {
    const streamController = new AbortController();
    this.activeStreamControllers.add(streamController);

    const onUserAbort = () => {
      if (this.detached) return;
      void this.daemon.cancelTurn(turnId).catch((err) => {
        this.onLog?.(
          `Failed to cancel daemon turn ${turnId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    };
    options.signal?.addEventListener("abort", onUserAbort, { once: true });
    if (options.signal?.aborted && !this.detached) {
      onUserAbort();
    }

    try {
      const outcome = await this.daemon.streamTurn(turnId, {
        fromIndex: options.fromIndex,
        onProgress: options.onProgress,
        streamSignal: streamController.signal,
        isDetached: () => this.detached,
        onReconnect: (reason) => this.onLog?.(`Reattaching to daemon turn ${turnId} after stream drop: ${reason}`),
      });
      if (outcome.sessionId && outcome.sessionId !== this._sessionId) {
        this._sessionId = outcome.sessionId;
        this.onSessionIdChanged?.(outcome.sessionId);
      }
      // Refresh cached worker state opportunistically (pid/models/connected)
      try {
        const stateRes = await this.daemon.requestJson<{ worker: AcpWorkerState }>(
          "GET",
          `/workers/${encodeURIComponent(this.workerKey)}`,
          undefined,
          { timeoutMs: 3_000 },
        );
        this.syncFromWorkerState(stateRes.worker);
      } catch {
        // Non-fatal
      }
      return outcome.result;
    } finally {
      options.signal?.removeEventListener("abort", onUserAbort);
      this.activeStreamControllers.delete(streamController);
    }
  }

  /**
   * Detaches local streams on `http.js` shutdown WITHOUT stopping the daemon's
   * `copilot --acp` worker or cancelling in-flight turns.
   */
  stop(): void {
    this.detached = true;
    for (const c of this.activeStreamControllers) {
      c.abort();
    }
    this.activeStreamControllers.clear();
  }

  /**
   * Permanently stops and removes the worker in `acp-daemon.js` (e.g. thread deleted/reaped).
   */
  destroy(): void {
    this.stop();
    this._connected = false;
    this._pid = null;
    void this.daemon.deleteWorker(this.workerKey).catch((err) => {
      this.onLog?.(
        `Failed to delete daemon worker ${this.workerKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
}
