import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { redactToken, type ContextTier, type ReasoningEffort } from "../core/config.js";
import {
  pruneSessionEventsIfNeeded,
  resolveCopilotSessionStateDir,
  type SessionPruneOptions,
} from "./session-prune.js";

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_LOAD_TIMEOUT_MS = 180_000;
const CANCEL_GRACE_MS = 2_000;
const KILL_GRACE_MS = 2_000;
const MAX_LINE_BUFFER_BYTES = 4 * 1024 * 1024;

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
}

export interface AcpConfigOption {
  id: string;
  category?: string;
  name?: string;
  currentValue?: string;
  options?: Array<AcpConfigOptionValue | string>;
}

export interface AcpModelSettings {
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  contextTier: ContextTier | null;
}

export interface AcpPromptResult {
  text: string;
  stopReason?: string;
  timedOut: boolean;
  cancelled?: boolean;
}

export interface AcpImageAttachment {
  data: string;
  mimeType: string;
}

export interface AcpProgressUpdate {
  kind: "message" | "tool" | "thought";
  text?: string;
  toolName?: string;
  toolStatus?: string;
}

export interface AcpMcpServerEnvVar {
  name: string;
  value: string;
}

export interface AcpMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: AcpMcpServerEnvVar[];
}

/** An MCP server reached by URL. Its headers carry a token, so it is only ever passed over ACP. */
export interface AcpHttpMcpServerSpec {
  type: "http";
  name: string;
  url: string;
  headers: AcpMcpServerEnvVar[];
}

export interface CopilotAcpRestrictionOptions {
  restricted?: boolean;
  disallowTempDir?: boolean;
  noCustomInstructions?: boolean;
  disableBuiltinMcps?: boolean;
  /** Lets MCP servers (Teto's own) add their instructions to the system prompt. */
  allowMcpInstructions?: boolean;
  disableMcpServers?: readonly string[];
  /** The only tools it gets. With none listed, restricted workers get no tools and others get all of them. */
  availableTools?: readonly string[];
  allowTools?: readonly string[];
  denyTools?: readonly string[];
}

export interface CopilotAcpClientOptions extends CopilotAcpRestrictionOptions {
  command: string;
  prefixArgs: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  allowAll: boolean;
  allowAllTools: boolean;
  autoApprovePermissions?: boolean;
  mcpServers?: ReadonlyArray<AcpMcpServerSpec | AcpHttpMcpServerSpec>;
  initialModel?: string | null;
  initialReasoningEffort?: ReasoningEffort | null;
  initialContextTier?: ContextTier | null;
  rpcTimeoutMs?: number;
  sessionLoadTimeoutMs?: number;
  sessionPruneOptions?: SessionPruneOptions | false;
  cancelGraceMs?: number;
  tokenProvider?: () => string | undefined;
  onSessionIdChanged?: (sessionId: string) => void;
  onLog?: (message: string) => void;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PromptSegment {
  messageId: string | null;
  text: string;
}

interface PromptAccumulator {
  sessionId: string;
  segments: PromptSegment[];
  pendingSegmentBreak: boolean;
  onProgress?: (update: AcpProgressUpdate) => void;
}

export interface CopilotPolicyAndModelArgsOptions extends CopilotAcpRestrictionOptions {
  allowAll?: boolean;
  allowAllTools: boolean;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  contextTier?: ContextTier | null;
}

/**
 * Shared policy, tool-restriction, and model flag builder used by both ACP and CLI modes
 * so permission lockdown behavior cannot drift between execution backends.
 */
export function appendCopilotPolicyAndModelArgs(
  args: string[],
  options: CopilotPolicyAndModelArgsOptions,
): string[] {
  if (options.restricted) {
    // Restricted roles never receive --allow-all, --allow-all-tools, or --allow-tool discord.
  } else if (options.allowAll) {
    args.push("--allow-all");
  } else if (options.allowAllTools) {
    args.push("--allow-all-tools");
  } else {
    args.push("--allow-tool", "discord");
  }

  if (options.disallowTempDir) {
    args.push("--disallow-temp-dir");
  }
  if (options.noCustomInstructions) {
    args.push("--no-custom-instructions");
  }
  if (options.disableBuiltinMcps) {
    args.push("--disable-builtin-mcps");
  }
  if (options.allowMcpInstructions) {
    args.push("--allow-all-mcp-server-instructions");
  }
  if (options.disableMcpServers && options.disableMcpServers.length > 0) {
    for (const serverName of options.disableMcpServers) {
      if (serverName.trim()) {
        args.push("--disable-mcp-server", serverName.trim());
      }
    }
  }
  const tools = (options.availableTools ?? []).map((t) => t.trim()).filter(Boolean);
  if (tools.length > 0) {
    args.push("--available-tools", ...tools);
  } else if (options.restricted) {
    // Without this flag every tool is available. As a single argument it means none.
    args.push("--available-tools=");
  }
  if (options.allowTools && options.allowTools.length > 0) {
    const allowed = options.allowTools.map((t) => t.trim()).filter(Boolean);
    if (allowed.length > 0) {
      args.push("--allow-tool", ...allowed);
    }
  }
  if (options.denyTools && options.denyTools.length > 0) {
    const denied = options.denyTools.map((t) => t.trim()).filter(Boolean);
    if (denied.length > 0) {
      args.push("--deny-tool", ...denied);
    }
  }

  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.reasoningEffort) {
    args.push("--reasoning-effort", options.reasoningEffort);
  }
  if (options.contextTier) {
    args.push("--context", options.contextTier);
  }

  return args;
}

export function buildCopilotAcpArgs(
  options: {
    allowAll: boolean;
    allowAllTools: boolean;
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    contextTier?: ContextTier | null;
  } & CopilotAcpRestrictionOptions,
): string[] {
  const args = [
    "--acp",
    "--no-auto-update",
    "--autopilot",
    "--secret-env-vars=DISCORD_BOT_TOKEN,COPILOT_GITHUB_TOKEN",
  ];
  return appendCopilotPolicyAndModelArgs(args, options);
}

function isSessionNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const obj = err as { code?: number; message?: string };
  if (obj.code === -32002) {
    return true;
  }
  return typeof obj.message === "string" && /not found/i.test(obj.message);
}

function isSessionAlreadyLoadedError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const obj = err as { message?: string };
  return typeof obj.message === "string" && /already loaded/i.test(obj.message);
}

function getOptionValues(option: AcpConfigOption): string[] {
  if (!Array.isArray(option.options)) {
    return [];
  }
  return option.options
    .map((entry) => (typeof entry === "string" ? entry : entry?.value))
    .filter((v): v is string => typeof v === "string" && v.length > 0);
}

export class CopilotAcpClient {
  private readonly command: string;
  private readonly prefixArgs: string[];
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly allowAll: boolean;
  private readonly allowAllTools: boolean;
  private readonly autoApprovePermissions: boolean;
  private readonly restrictions: CopilotAcpRestrictionOptions;
  private readonly mcpServers: Array<AcpMcpServerSpec | AcpHttpMcpServerSpec>;
  private readonly rpcTimeoutMs: number;
  private readonly sessionLoadTimeoutMs: number;
  private readonly sessionPruneOptions: SessionPruneOptions | false | undefined;
  private readonly cancelGraceMs: number;
  private readonly tokenProvider?: () => string | undefined;
  private readonly onSessionIdChanged?: (sessionId: string) => void;
  private readonly onLog?: (message: string) => void;

  private child: ChildProcess | null = null;
  private stdoutDecoder = new StringDecoder("utf8");
  private stdoutBuffer = "";
  private nextRpcId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly attemptedLoadSessions = new Set<string>();
  private activeAccumulator: PromptAccumulator | null = null;

  private initialized = false;
  private sessionId: string | null = null;
  private configOptions: AcpConfigOption[] = [];
  private desiredSettings: AcpModelSettings;
  private disposed = false;
  private ensurePromise: Promise<string> | null = null;

  constructor(options: CopilotAcpClientOptions) {
    this.command = options.command;
    this.prefixArgs = options.prefixArgs;
    this.cwd = options.cwd;
    this.env = options.env;
    this.allowAll = options.restricted ? false : options.allowAll;
    this.allowAllTools = options.restricted ? false : options.allowAllTools;
    this.autoApprovePermissions =
      options.restricted
        ? false
        : (options.autoApprovePermissions ?? (this.allowAll || this.allowAllTools));
    this.restrictions = {
      restricted: options.restricted,
      disallowTempDir: options.disallowTempDir,
      noCustomInstructions: options.noCustomInstructions,
      disableBuiltinMcps: options.disableBuiltinMcps,
      allowMcpInstructions: options.allowMcpInstructions,
      disableMcpServers: options.disableMcpServers ? [...options.disableMcpServers] : undefined,
      availableTools: options.availableTools ? [...options.availableTools] : undefined,
      allowTools: options.allowTools ? [...options.allowTools] : undefined,
      denyTools: options.denyTools ? [...options.denyTools] : undefined,
    };
    this.mcpServers = structuredClone([...(options.mcpServers ?? [])]);
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.sessionLoadTimeoutMs =
      options.sessionLoadTimeoutMs ?? Math.max(this.rpcTimeoutMs, DEFAULT_SESSION_LOAD_TIMEOUT_MS);
    this.sessionPruneOptions = options.sessionPruneOptions;
    this.cancelGraceMs = options.cancelGraceMs ?? CANCEL_GRACE_MS;
    this.tokenProvider = options.tokenProvider;
    this.onSessionIdChanged = options.onSessionIdChanged;
    this.onLog = options.onLog;

    this.desiredSettings = {
      model: options.initialModel ?? null,
      reasoningEffort: options.initialReasoningEffort ?? null,
      contextTier: options.initialContextTier ?? null,
    };
  }

  get connected(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed && this.initialized && this.sessionId);
  }

  get pid(): number | null {
    if (!this.child || this.child.exitCode !== null || this.child.killed) {
      return null;
    }
    return this.child.pid ?? null;
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  get currentConfigOptions(): AcpConfigOption[] {
    return this.configOptions;
  }

  getAvailableModels(): string[] {
    const modelOpt = this.configOptions.find(
      (opt) => opt.id === "model" || opt.category === "model",
    );
    if (!modelOpt) {
      return [];
    }
    const seen = new Set<string>();
    const models: string[] = [];
    for (const val of getOptionValues(modelOpt)) {
      const trimmed = val.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      models.push(trimmed);
    }
    return models;
  }

  /**
   * Restarts the underlying Copilot ACP process to force a fresh server policy and model
   * catalog fetch from GitHub, keeping the same session ID when possible.
   */
  async restart(
    preferredSessionId?: string | null,
  ): Promise<{ sessionId: string; availableModels: string[] }> {
    if (this.disposed) {
      throw new Error("Copilot ACP client has been stopped.");
    }
    const targetSessionId = preferredSessionId ?? this.sessionId;
    this.log("Restarting Copilot ACP process to refresh model policy list...");
    this.terminateProcess();
    this.initialized = false;
    this.configOptions = [];
    this.ensurePromise = null;
    const sid = await this.ensureReady(targetSessionId);
    return {
      sessionId: sid,
      availableModels: this.getAvailableModels(),
    };
  }

  async ensureReady(preferredSessionId?: string | null): Promise<string> {
    if (this.disposed) {
      throw new Error("Copilot ACP client has been stopped.");
    }
    if (this.connected && this.sessionId) {
      return this.sessionId;
    }
    if (this.ensurePromise) {
      return this.ensurePromise;
    }

    this.ensurePromise = this.startAndOpenSession(preferredSessionId ?? this.sessionId).finally(
      () => {
        this.ensurePromise = null;
      },
    );
    return this.ensurePromise;
  }

  async prompt(
    promptText: string,
    options: {
      preferredSessionId?: string | null;
      timeoutMs: number;
      signal?: AbortSignal;
      images?: AcpImageAttachment[];
      onProgress?: (update: AcpProgressUpdate) => void;
    },
  ): Promise<AcpPromptResult> {
    if (options.signal?.aborted) {
      return { text: "", stopReason: "cancelled", timedOut: false, cancelled: true };
    }

    const sid = await this.ensureReady(options.preferredSessionId);
    if (options.signal?.aborted) {
      return { text: "", stopReason: "cancelled", timedOut: false, cancelled: true };
    }

    const accumulator: PromptAccumulator = {
      sessionId: sid,
      segments: [],
      pendingSegmentBreak: false,
      onProgress: options.onProgress,
    };
    this.activeAccumulator = accumulator;

    let timedOut = false;
    let cancelled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelKillTimer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;

    const promptBlocks: Array<
      { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
    > = [{ type: "text", text: promptText }];
    if (options.images && options.images.length > 0) {
      for (const img of options.images) {
        promptBlocks.push({
          type: "image",
          data: img.data,
          mimeType: img.mimeType,
        });
      }
    }

    const rpcPromise = this.sendRequest<{ stopReason?: string }>(
      "session/prompt",
      {
        sessionId: sid,
        prompt: promptBlocks,
      },
      null, // Timeout and abort handled explicitly below so we can send session/cancel first
    );

    try {
      const result = await new Promise<{ stopReason?: string } | null>((resolve, reject) => {
        const triggerCancel = (reason: "timeout" | "abort") => {
          if (timedOut || cancelled) {
            return;
          }
          if (reason === "timeout") {
            timedOut = true;
            this.log(
              `ACP session/prompt timed out after ${options.timeoutMs}ms; sending session/cancel`,
            );
          } else {
            cancelled = true;
            this.log("ACP session/prompt interrupted; sending session/cancel");
          }
          this.sendNotification("session/cancel", { sessionId: sid });
          cancelKillTimer = setTimeout(() => {
            this.log("ACP did not settle after session/cancel; recycling ACP process");
            this.terminateProcess();
            resolve(null);
          }, this.cancelGraceMs);
        };

        if (options.timeoutMs > 0) {
          timeoutTimer = setTimeout(() => triggerCancel("timeout"), options.timeoutMs);
        }

        if (options.signal) {
          onAbort = () => triggerCancel("abort");
          if (options.signal.aborted) {
            onAbort();
          } else {
            options.signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        rpcPromise.then(
          (res) => resolve(res),
          (err) => {
            if (timedOut || cancelled) {
              resolve(null);
            } else {
              reject(err);
            }
          },
        );
      });

      if (timedOut) {
        return { text: "", timedOut: true, cancelled: false };
      }

      if (cancelled || result?.stopReason === "cancelled") {
        return { text: "", stopReason: "cancelled", timedOut: false, cancelled: true };
      }

      const text = this.assemblePromptText(accumulator);
      return {
        text,
        stopReason: result?.stopReason,
        timedOut: false,
        cancelled: false,
      };
    } finally {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
      }
      if (cancelKillTimer !== null) {
        clearTimeout(cancelKillTimer);
      }
      if (options.signal && onAbort) {
        options.signal.removeEventListener("abort", onAbort);
      }
      if (this.activeAccumulator === accumulator) {
        this.activeAccumulator = null;
      }
    }
  }

  async applyModelSettings(settings: AcpModelSettings): Promise<void> {
    this.desiredSettings = { ...settings };
    if (!this.connected || !this.sessionId) {
      return;
    }
    await this.syncDesiredSettingsToSession(this.sessionId);
  }

  async resetSession(): Promise<string> {
    // Otherwise a session that is still loading would replace the new one.
    await this.ensurePromise?.catch(() => {});
    if (this.disposed) {
      throw new Error("Copilot ACP client has been stopped.");
    }

    if (!this.child || this.child.exitCode !== null || !this.initialized) {
      this.sessionId = null;
      return this.ensureReady(null);
    }

    // Closed last, so the chat can go on with it if opening a new one fails.
    const oldSessionId = this.sessionId;
    const created = await this.openNewSession();
    if (oldSessionId) {
      await this.sendRequest("session/close", { sessionId: oldSessionId }, 5_000).catch(() => {});
    }
    await this.syncDesiredSettingsToSession(created);
    return created;
  }

  async switchSession(targetSessionId: string): Promise<string> {
    if (this.disposed) {
      throw new Error("Copilot ACP client has been stopped.");
    }
    const target = targetSessionId.trim();
    if (!target) {
      throw new Error("Target session ID cannot be empty.");
    }

    // If ACP isn't running/initialized yet, boot process + initialize, then strictly load target
    if (!this.child || this.child.exitCode !== null || this.child.killed || !this.initialized) {
      if (!this.child || this.child.exitCode !== null || this.child.killed) {
        this.spawnProcess();
      }
      if (!this.initialized) {
        await this.sendRequest(
          "initialize",
          {
            protocolVersion: 1,
            clientInfo: { name: "magic-maid", version: "1.0.0" },
            clientCapabilities: {
              _meta: { "github.com/copilot": { interactive: false } },
            },
          },
          this.rpcTimeoutMs,
        );
        this.initialized = true;
        this.log(`ACP initialized (pid=${this.pid})`);
      }
    }

    if (this.sessionId === target && this.connected) {
      await this.syncDesiredSettingsToSession(target);
      return target;
    }

    const oldSessionId = this.sessionId;
    if (oldSessionId && oldSessionId !== target) {
      await this.sendRequest("session/close", { sessionId: oldSessionId }, 5_000).catch(() => {});
    }

    if (
      this.sessionPruneOptions !== false &&
      !this.attemptedLoadSessions.has(target)
    ) {
      try {
        await pruneSessionEventsIfNeeded(target, {
          sessionStateDir: resolveCopilotSessionStateDir(this.env),
          env: this.env,
          ...this.sessionPruneOptions,
          onLog: (msg) => this.log(msg),
        });
      } catch (pruneErr) {
        this.log(
          `Pre-load session prune skipped: ${pruneErr instanceof Error ? pruneErr.message : String(pruneErr)}`,
        );
      }
    }
    this.attemptedLoadSessions.add(target);

    try {
      const loaded = await this.sendRequest<{
        sessionId?: string;
        configOptions?: AcpConfigOption[];
      }>(
        "session/load",
        {
          sessionId: target,
          cwd: this.cwd,
          mcpServers: this.mcpServers,
        },
        this.sessionLoadTimeoutMs,
      );
      const sid = loaded?.sessionId ?? target;
      if (Array.isArray(loaded?.configOptions)) {
        this.configOptions = loaded.configOptions;
      }
      this.sessionId = sid;
      this.onSessionIdChanged?.(sid);
      this.log(`ACP switched to session ${sid}`);
      await this.syncDesiredSettingsToSession(sid);
      return sid;
    } catch (err) {
      if (isSessionAlreadyLoadedError(err)) {
        this.sessionId = target;
        this.onSessionIdChanged?.(target);
        this.log(`ACP session ${target} is already loaded; adopting active session`);
        await this.syncDesiredSettingsToSession(target);
        return target;
      }
      // Roll back to previous session if possible so failed switch never strands the user
      if (oldSessionId && oldSessionId !== target) {
        await this.sendRequest<{ sessionId?: string }>(
          "session/load",
          {
            sessionId: oldSessionId,
            cwd: this.cwd,
            mcpServers: this.mcpServers,
          },
          this.sessionLoadTimeoutMs,
        )
          .then((restored) => {
            this.sessionId = restored?.sessionId ?? oldSessionId;
          })
          .catch(() => {
            this.sessionId = null;
          });
      }
      if (isSessionNotFoundError(err)) {
        throw new Error(`Session \`${target}\` was not found on disk or has expired.`);
      }
      throw err;
    }
  }

  stop(): void {
    this.disposed = true;
    this.terminateProcess();
  }

  private log(message: string): void {
    this.onLog?.(redactToken(message, this.tokenProvider?.()));
  }

  private async startAndOpenSession(preferredSessionId?: string | null): Promise<string> {
    if (!this.child || this.child.exitCode !== null || this.child.killed) {
      // A new process has no session until one loads. If loading fails, the next prompt must retry it.
      this.sessionId = null;
      this.spawnProcess();
    }

    if (!this.initialized) {
      await this.sendRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "magic-maid", version: "1.0.0" },
          clientCapabilities: {
            _meta: { "github.com/copilot": { interactive: false } },
          },
        },
        this.rpcTimeoutMs,
      );
      this.initialized = true;
      this.log(`ACP initialized (pid=${this.pid})`);
    }

    let sid: string;
    if (preferredSessionId) {
      if (
        this.sessionPruneOptions !== false &&
        !this.attemptedLoadSessions.has(preferredSessionId)
      ) {
        try {
          await pruneSessionEventsIfNeeded(preferredSessionId, {
            sessionStateDir: resolveCopilotSessionStateDir(this.env),
            env: this.env,
            ...this.sessionPruneOptions,
            onLog: (msg) => this.log(msg),
          });
        } catch (pruneErr) {
          this.log(
            `Pre-load session prune skipped: ${pruneErr instanceof Error ? pruneErr.message : String(pruneErr)}`,
          );
        }
      }
      this.attemptedLoadSessions.add(preferredSessionId);
      try {
        const loaded = await this.sendRequest<{
          sessionId?: string;
          configOptions?: AcpConfigOption[];
        }>(
          "session/load",
          {
            sessionId: preferredSessionId,
            cwd: this.cwd,
            mcpServers: this.mcpServers,
          },
          this.sessionLoadTimeoutMs,
        );
        sid = loaded?.sessionId ?? preferredSessionId;
        if (Array.isArray(loaded?.configOptions)) {
          this.configOptions = loaded.configOptions;
        }
        this.sessionId = sid;
        this.log(`ACP loaded existing session ${sid}`);
      } catch (err) {
        if (isSessionAlreadyLoadedError(err)) {
          sid = preferredSessionId;
          this.sessionId = sid;
          this.log(`ACP session ${sid} is already loaded; adopting active session`);
        } else if (isSessionNotFoundError(err)) {
          this.log(`ACP session ${preferredSessionId} not found; creating a new session`);
          sid = await this.openNewSession();
        } else {
          throw err;
        }
      }
    } else {
      sid = await this.openNewSession();
    }

    await this.syncDesiredSettingsToSession(sid);
    return sid;
  }

  private async openNewSession(): Promise<string> {
    const created = await this.sendRequest<{
      sessionId: string;
      configOptions?: AcpConfigOption[];
    }>(
      "session/new",
      {
        cwd: this.cwd,
        mcpServers: this.mcpServers,
      },
      this.rpcTimeoutMs,
    );

    if (!created?.sessionId) {
      throw new Error("ACP session/new response did not include a sessionId.");
    }

    this.sessionId = created.sessionId;
    if (Array.isArray(created.configOptions)) {
      this.configOptions = created.configOptions;
    }
    this.onSessionIdChanged?.(created.sessionId);
    this.log(`ACP created new session ${created.sessionId}`);
    return created.sessionId;
  }

  private async syncDesiredSettingsToSession(sessionId: string): Promise<void> {
    if (this.desiredSettings.model) {
      await this.trySetConfigOption(sessionId, "model", this.desiredSettings.model);
    }
    if (this.desiredSettings.reasoningEffort) {
      await this.trySetConfigOption(
        sessionId,
        "reasoning_effort",
        this.desiredSettings.reasoningEffort,
      );
    }
    if (this.desiredSettings.contextTier) {
      await this.trySetConfigOption(sessionId, "contextTier", this.desiredSettings.contextTier);
    }
  }

  private async trySetConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    const currentOpt = this.configOptions.find((opt) => opt.id === configId);
    if (currentOpt?.currentValue === value) {
      return;
    }
    if (currentOpt) {
      const allowed = getOptionValues(currentOpt);
      if (allowed.length > 0 && !allowed.includes(value)) {
        this.log(
          `Skipping ACP config option ${configId}=${value} (not advertised for current model: ${allowed.join(", ")})`,
        );
        return;
      }
    }

    try {
      const res = await this.sendRequest<{ configOptions?: AcpConfigOption[] }>(
        "session/set_config_option",
        {
          sessionId,
          configId,
          value,
        },
        this.rpcTimeoutMs,
      );
      if (Array.isArray(res?.configOptions)) {
        this.configOptions = res.configOptions;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`ACP session/set_config_option(${configId}=${value}) rejected: ${msg}`);
    }
  }

  private spawnProcess(): void {
    const args = [
      ...this.prefixArgs,
      ...buildCopilotAcpArgs({
        allowAll: this.allowAll,
        allowAllTools: this.allowAllTools,
        ...this.restrictions,
        model: this.desiredSettings.model,
        reasoningEffort: this.desiredSettings.reasoningEffort,
        contextTier: this.desiredSettings.contextTier,
      }),
    ];

    const child = spawn(this.command, args, {
      cwd: this.cwd,
      env: this.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child = child;
    this.stdoutDecoder = new StringDecoder("utf8");
    this.stdoutBuffer = "";
    this.initialized = false;
    this.configOptions = [];
    this.attemptedLoadSessions.clear();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.handleStdoutChunk(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      const text = chunk.toString("utf8").trim();
      if (text) {
        this.log(`ACP stderr: ${text.slice(0, 400)}`);
      }
    });

    child.once("error", (err) => {
      if (this.child !== child) return;
      this.log(`ACP process error: ${err.message}`);
      this.handleProcessExit(child, `ACP process error: ${err.message}`);
    });

    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      const reason = `ACP process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      if (!this.disposed) {
        this.log(reason);
      }
      this.handleProcessExit(child, reason);
    });
  }

  private handleProcessExit(child: ChildProcess, reason: string): void {
    if (this.child !== child) {
      return;
    }
    this.child = null;
    this.initialized = false;
    this.stdoutBuffer = "";
    this.configOptions = [];
    this.attemptedLoadSessions.clear();

    const err = new Error(reason);
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      entry.reject(err);
    }
  }

  private terminateProcess(): void {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.stdoutBuffer = "";
    this.configOptions = [];
    this.attemptedLoadSessions.clear();

    const err = new Error("Copilot ACP process terminated.");
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      entry.reject(err);
    }

    if (!child) {
      return;
    }

    try {
      child.stdin?.end();
    } catch {
      // Ignore
    }

    if (child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && !child.killed) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
      }, KILL_GRACE_MS);
      killTimer.unref();
    }
  }

  private handleStdoutChunk(chunk: Buffer): void {
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    if (this.stdoutBuffer.length > MAX_LINE_BUFFER_BYTES) {
      this.stdoutBuffer = this.stdoutBuffer.slice(-MAX_LINE_BUFFER_BYTES);
    }

    let newlineIndex: number;
    while ((newlineIndex = this.stdoutBuffer.indexOf("\n")) !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (!line) {
        continue;
      }
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(line) as JsonRpcMessage;
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    // 1. Response to one of our outgoing JSON-RPC requests
    if (msg.id !== undefined && msg.method === undefined) {
      const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = this.pending.get(numericId);
      if (!pending) {
        return;
      }
      this.pending.delete(numericId);
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
      }
      if (msg.error) {
        const rpcErr = Object.assign(
          new Error(msg.error.message ?? `ACP RPC error in ${pending.method}`),
          { code: msg.error.code, data: msg.error.data },
        );
        pending.reject(rpcErr);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server-to-client JSON-RPC request (requires a response with matching id)
    if (msg.id !== undefined && typeof msg.method === "string") {
      this.handleIncomingRequest(msg.id, msg.method, msg.params ?? {});
      return;
    }

    // 3. Server-to-client notification
    if (msg.method === "session/update" && msg.params) {
      this.handleSessionUpdate(msg.params);
    }
  }

  private handleIncomingRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method === "session/request_permission") {
      const options = Array.isArray(params.options)
        ? (params.options as Array<{ optionId?: string; kind?: string }>)
        : [];

      if (this.autoApprovePermissions) {
        const allowOpt =
          options.find((o) => o.kind === "allow_once") ??
          options.find((o) => o.kind === "allow_always") ??
          options.find((o) => typeof o.optionId === "string" && /allow/i.test(o.optionId));

        if (allowOpt?.optionId) {
          this.writeJson({
            jsonrpc: "2.0",
            id,
            result: { outcome: { outcome: "selected", optionId: allowOpt.optionId } },
          });
          return;
        }
      }

      this.writeJson({
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "cancelled" } },
      });
      return;
    }

    this.writeJson({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not supported by magic-maid ACP client: ${method}`,
      },
    });
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const update = params.update as Record<string, unknown> | undefined;
    if (!update || typeof update !== "object") {
      return;
    }

    const updateKind = update.sessionUpdate;
    if (updateKind === "config_option_update" && Array.isArray(update.configOptions)) {
      this.configOptions = update.configOptions as AcpConfigOption[];
      return;
    }

    if (!this.activeAccumulator || params.sessionId !== this.activeAccumulator.sessionId) {
      return;
    }

    if (updateKind === "agent_message_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined;
      if (content?.type === "text" && typeof content.text === "string" && content.text.length > 0) {
        const messageId = typeof update.messageId === "string" ? update.messageId : null;
        const current = this.activeAccumulator.segments[this.activeAccumulator.segments.length - 1];
        const shouldStartNewSegment =
          !current ||
          this.activeAccumulator.pendingSegmentBreak ||
          (messageId !== null && current.messageId !== null && messageId !== current.messageId);

        if (shouldStartNewSegment) {
          this.activeAccumulator.segments.push({ messageId, text: content.text });
          this.activeAccumulator.pendingSegmentBreak = false;
        } else {
          current.text += content.text;
          if (current.messageId === null && messageId !== null) {
            current.messageId = messageId;
          }
        }

        if (this.activeAccumulator.onProgress) {
          const latest =
            this.activeAccumulator.segments[this.activeAccumulator.segments.length - 1];
          this.activeAccumulator.onProgress({
            kind: "message",
            text: latest.text,
          });
        }
      }
      return;
    }

    if (updateKind === "tool_call" || updateKind === "tool_call_update") {
      const current = this.activeAccumulator.segments[this.activeAccumulator.segments.length - 1];
      if (current && current.text.length > 0) {
        this.activeAccumulator.pendingSegmentBreak = true;
      }

      if (this.activeAccumulator.onProgress) {
        const rawToolName =
          (typeof update.title === "string" && update.title.trim()) ||
          (typeof update.toolName === "string" && update.toolName.trim()) ||
          (typeof update.name === "string" && update.name.trim()) ||
          (typeof update.kind === "string" && update.kind.trim()) ||
          undefined;
        const toolStatus =
          typeof update.status === "string" && update.status.trim()
            ? update.status.trim().toLowerCase()
            : undefined;
        this.activeAccumulator.onProgress({
          kind: "tool",
          toolName: rawToolName,
          toolStatus,
        });
      }
      return;
    }

    if (updateKind === "agent_thought_chunk") {
      // Never forward internal thought text; only signal thinking activity.
      this.activeAccumulator.onProgress?.({ kind: "thought" });
    }
  }

  private assemblePromptText(accumulator: PromptAccumulator): string {
    for (let i = accumulator.segments.length - 1; i >= 0; i--) {
      const trimmed = accumulator.segments[i].text.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
    return "";
  }

  private sendRequest<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null,
  ): Promise<T> {
    if (!this.child?.stdin || this.child.exitCode !== null || this.child.killed) {
      return Promise.reject(new Error(`Cannot send ACP request ${method}: process is not running.`));
    }

    const id = this.nextRpcId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeoutMs !== null && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      this.writeJson({ jsonrpc: "2.0", id, method, params });
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.exitCode !== null || this.child.killed) {
      return;
    }
    this.writeJson({ jsonrpc: "2.0", method, params });
  }

  private writeJson(payload: unknown): void {
    if (!this.child?.stdin || !this.child.stdin.writable) {
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (err) {
      this.log(`Failed to write to ACP stdin: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
