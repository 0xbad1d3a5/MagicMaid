import type { AcpClientLike, AcpScheduledContext } from "../acp/acp-daemon-protocol.js";
import type { AcpModelSettings } from "../acp/copilot-acp.js";
import { splitDiscordMessage } from "./bridge-format.js";
import {
  type QueueItem,
  type ThreadRuntime,
  type UserRuntime,
} from "./bridge-helpers.js";
import {
  isModelUnavailableError,
  isModelUnavailableReplyText,
  type ModelOutageState,
} from "./bridge-model-health.js";
import type { PersistedThreadSession } from "./bridge-store.js";
import {
  parseContextTier,
  parseReasoningEffort,
  redactToken,
  VALID_CONTEXT_TIERS,
  VALID_REASONING_EFFORTS,
  type ContextTier,
  type CopilotBridgeConfig,
  type ReasoningEffort,
} from "../config.js";
import { MAX_MESSAGE_LENGTH } from "../discord/discord.js";
import type { DiscordEventRecord } from "../discord/events.js";

function titleCaseToken(token: string): string {
  if (!token) return "";
  if (/^\d/.test(token)) return token;
  return token[0].toUpperCase() + token.slice(1);
}

/**
 * Condenses a full Copilot model ID into a short display name suitable next to the company icon.
 * Examples:
 * - "gemini-4-neon" -> "Neon"
 * - "gemini-3.8-flash" -> "3.8 Flash"
 * - "claude-opus-5.5" -> "Opus 5.5"
 * - "gpt-6.3-astra" -> "6.3 Astra"
 * - "grok-4.7" -> "4.7"
 * - "mai-code-2-flash" -> "Code 2 Flash"
 * - "deepseek-r2" -> "Deepseek R2"
 */
export function shortenModelName(model: string | null | undefined): string {
  const raw = (model ?? "").trim();
  if (!raw) return "Default";
  const lower = raw.toLowerCase();

  let stripped = lower;
  if (/^gemini-4-[a-z]/.test(lower)) {
    // gemini-4-neon -> Neon, gemini-4-argon -> Argon
    stripped = lower.slice("gemini-4-".length);
  } else if (lower.startsWith("gemini-")) {
    stripped = lower.slice("gemini-".length);
  } else if (lower.startsWith("claude-")) {
    stripped = lower.slice("claude-".length);
  } else if (lower.startsWith("gpt-")) {
    stripped = lower.slice("gpt-".length);
  } else if (lower.startsWith("grok-")) {
    stripped = lower.slice("grok-".length);
  } else if (lower.startsWith("mai-")) {
    stripped = lower.slice("mai-".length);
  }

  return stripped
    .split(/[-_]+/)
    .filter(Boolean)
    .map(titleCaseToken)
    .join(" ");
}

export type ResolveModelResult =
  | { status: "matched"; model: string }
  | { status: "unvalidated"; model: string }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "not_found"; available: string[] };

function normalizeModelToken(s: string): string {
  return s.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

/**
 * Validates a requested model name against ACP's live available model catalog,
 * supporting exact IDs as well as unambiguous short names (e.g. "neon" -> "gemini-4-neon",
 * "opus" -> "claude-opus-5.5"). Rejects unknown or ambiguous inputs.
 */
export function resolveModelFromCatalog(
  input: string,
  catalog: readonly string[],
): ResolveModelResult {
  const raw = input.trim();
  if (!raw) {
    return catalog.length > 0
      ? { status: "not_found", available: [...catalog] }
      : { status: "unvalidated", model: raw };
  }
  if (catalog.length === 0) {
    return { status: "unvalidated", model: raw };
  }

  const norm = normalizeModelToken(raw);

  // 1. Exact case-insensitive match
  const exact = catalog.find((m) => normalizeModelToken(m) === norm);
  if (exact) {
    return { status: "matched", model: exact };
  }

  // 2. Exact match against shortened display name (e.g. "neon" -> "gemini-4-neon", "opus-5.5" -> "claude-opus-5.5")
  const shortMatches = catalog.filter((m) => normalizeModelToken(shortenModelName(m)) === norm);
  if (shortMatches.length === 1) {
    return { status: "matched", model: shortMatches[0] };
  }
  if (shortMatches.length > 1) {
    return { status: "ambiguous", candidates: shortMatches };
  }

  // 3. Unambiguous suffix or whole-token match (e.g. "opus" -> "claude-opus-5.5", "6.3-astra" -> "gpt-6.3-astra")
  const tokenMatches = catalog.filter((m) => {
    const ml = normalizeModelToken(m);
    if (ml.endsWith(`-${norm}`)) return true;
    const parts = ml.split("-");
    return parts.includes(norm);
  });
  if (tokenMatches.length === 1) {
    return { status: "matched", model: tokenMatches[0] };
  }
  if (tokenMatches.length > 1) {
    return { status: "ambiguous", candidates: tokenMatches };
  }

  return { status: "not_found", available: [...catalog] };
}

/** The chat an outage belongs to: main chat (no thread runtime) or a single thread. */
export interface OutageScope {
  runtime: UserRuntime;
  threadRuntime?: ThreadRuntime | null;
}

export interface ModelControllerDeps {
  readonly config: CopilotBridgeConfig;
  readonly tokenProvider?: () => string | undefined;
  readonly modelRefreshCooldownMs: number;
  readonly modelRestartAttempts: number;
  readonly modelRestartDelayMs: number;
  readonly userRuntimes: ReadonlyMap<string, UserRuntime>;
  readonly threadSessions: ReadonlyMap<string, PersistedThreadSession>;
  readonly threadRuntimes: ReadonlyMap<string, ThreadRuntime>;
  isDisposed(): boolean;
  persistAllSessions(): void;
  persistAllSettings(): void;
  persistThreadSessions(): void;
  enqueueUser(runtime: UserRuntime, item: QueueItem): void;
  enqueueThread(runtime: UserRuntime, tr: ThreadRuntime, item: QueueItem): void;
  getOrCreateThreadRuntime(runtime: UserRuntime, threadId: string): ThreadRuntime;
  postFinalChunks(
    channelId: string,
    triggerMessageId: string | undefined,
    progressMessageId: string | null,
    chunks: string[],
  ): Promise<string | null>;
  editMessage(channelId: string, messageId: string, content: string): Promise<boolean>;
  safeSendReply(channelId: string, content: string, replyToMessageId?: string): Promise<void>;
  log(message: string): void;
}

/**
 * Groups an ACP available-models list cleanly by provider for Discord `!model` output.
 */
export function formatAvailableModelsList(
  catalog: readonly string[],
  activeModel?: string | null,
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of catalog) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }
  if (unique.length === 0) {
    return [];
  }

  const activeLower = (activeModel ?? "").trim().toLowerCase();
  const buckets = new Map<string, string[]>([
    ["Gemini", []],
    ["Claude", []],
    ["OpenAI", []],
    ["Microsoft", []],
    ["xAI", []],
    ["Other", []],
  ]);

  for (const m of unique) {
    const ml = m.toLowerCase();
    let group = "Other";
    if (ml.startsWith("gemini")) group = "Gemini";
    else if (ml.startsWith("claude")) group = "Claude";
    else if (ml.startsWith("gpt") || ml.startsWith("o1") || ml.startsWith("o3") || ml.startsWith("o4") || ml.startsWith("codex")) {
      group = "OpenAI";
    } else if (ml.startsWith("mai")) group = "Microsoft";
    else if (ml.startsWith("grok")) group = "xAI";
    const formatted = ml === activeLower ? `**\`${m}\`**` : `\`${m}\``;
    buckets.get(group)!.push(formatted);
  }

  const lines: string[] = [`**Available Models (${unique.length})**`];
  for (const [group, items] of buckets.entries()) {
    if (items.length === 0) continue;
    lines.push(`- **${group}:** ${items.join(" · ")}`);
  }
  return lines;
}

export class ModelController {
  private readonly deps: ModelControllerDeps;

  constructor(deps: ModelControllerDeps) {
    this.deps = deps;
  }

  getEffectiveModelSettings(
    runtime: UserRuntime,
    threadEntry?: PersistedThreadSession | null,
  ): {
    model: string | null;
    reasoningEffort: ReasoningEffort | null;
    contextTier: ContextTier | null;
  } {
    if (threadEntry && threadEntry.model !== undefined) {
      return {
        model: threadEntry.model,
        reasoningEffort:
          threadEntry.reasoning_effort !== undefined
            ? threadEntry.reasoning_effort
            : runtime.activeReasoningEffort,
        contextTier:
          threadEntry.context_tier !== undefined
            ? threadEntry.context_tier
            : runtime.activeContextTier,
      };
    }
    return {
      model: runtime.activeModel,
      reasoningEffort: runtime.activeReasoningEffort,
      contextTier: runtime.activeContextTier,
    };
  }

  /**
   * Freeze any legacy thread entries that don't yet have an explicit model snapshot
   * to the user's previous main-chat settings before main-chat settings change.
   */
  freezeLegacyThreadModels(runtime: UserRuntime): void {
    let changed = false;
    for (const entry of this.deps.threadSessions.values()) {
      if (entry.owner_user_id === runtime.userId && entry.model === undefined) {
        entry.model = runtime.activeModel;
        entry.reasoning_effort = runtime.activeReasoningEffort;
        entry.context_tier = runtime.activeContextTier;
        changed = true;
      }
    }
    if (changed) {
      this.deps.persistThreadSessions();
    }
  }

  getAvailableModelCatalog(
    runtime: UserRuntime,
    threadEntry?: PersistedThreadSession | null,
  ): string[] {
    const tr = threadEntry ? this.deps.threadRuntimes.get(threadEntry.thread_id) : undefined;
    const fromThread = tr?.acpClient?.getAvailableModels() ?? [];
    if (fromThread.length > 0) return fromThread;
    const fromUser = runtime.acpClient?.getAvailableModels() ?? [];
    if (fromUser.length > 0) return fromUser;
    for (const rt of this.deps.userRuntimes.values()) {
      const models = rt.acpClient?.getAvailableModels() ?? [];
      if (models.length > 0) return models;
    }
    return [];
  }

  handleModelCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    cleanedText: string,
    threadEntry?: PersistedThreadSession | null,
  ): void {
    const tokens = cleanedText.trim().split(/\s+/);
    const args = tokens.slice(1);
    const scopeLabel = threadEntry ? "this thread" : "main chat";
    const current = this.getEffectiveModelSettings(runtime, threadEntry);

    if (args.length === 0) {
      const lines = [
        `**Copilot Model Settings (${scopeLabel})**`,
        `- Model: \`${current.model ?? "CLI default"}\``,
        `- Reasoning effort: \`${current.reasoningEffort ?? "CLI default"}\``,
        `- Context tier: \`${current.contextTier ?? "CLI default"}\``,
      ];
      const catalog = this.getAvailableModelCatalog(runtime, threadEntry);
      const modelLines = formatAvailableModelsList(catalog, current.model);
      if (modelLines.length > 0) {
        lines.push("", ...modelLines);
      }
      if (runtime.permissions.canManageModel) {
        lines.push(
          "",
          `Usage: \`!model <model> [reasoning_effort] [context_tier]\`, \`!model reset\`, or \`!model refresh\``,
        );
      }
      void this.deps.safeSendReply(event.channel_id, lines.join("\n").slice(0, 2000), event.id);
      return;
    }

    if (!runtime.permissions.canManageModel) {
      void this.deps.safeSendReply(
        event.channel_id,
        "⛔ Your role does not have permission to change Copilot model settings.",
        event.id,
      );
      return;
    }

    if (args.length === 1 && args[0].toLowerCase() === "refresh") {
      const tr = threadEntry
        ? this.deps.getOrCreateThreadRuntime(runtime, threadEntry.thread_id)
        : null;
      const lane = tr ?? runtime;
      if (lane.busy || lane.queue.length > 0) {
        void this.deps.safeSendReply(
          event.channel_id,
          `⏳ Model refresh queued — it will run after the current turn in ${scopeLabel} finishes.`,
          event.id,
        );
      }
      if (tr) {
        this.deps.enqueueThread(runtime, tr, { kind: "refresh_models", event });
      } else {
        this.deps.enqueueUser(runtime, { kind: "refresh_models", event });
      }
      return;
    }

    if (args.length === 1 && args[0].toLowerCase() === "reset") {
      if (threadEntry) {
        threadEntry.model = runtime.activeModel;
        threadEntry.reasoning_effort = runtime.activeReasoningEffort;
        threadEntry.context_tier = runtime.activeContextTier;
        this.deps.persistThreadSessions();
        const tr = this.deps.threadRuntimes.get(threadEntry.thread_id);
        if (tr) tr.modelOutage = null;
        if (tr?.acpClient) {
          this.deps.enqueueThread(runtime, tr, { kind: "apply_settings" });
        }
        const resetSettings = this.getEffectiveModelSettings(runtime, threadEntry);
        this.deps.log(
          `[user:${runtime.userId}/thread:${threadEntry.thread_id}] Reset thread model settings to user default`,
        );
        const lines = [
          "Reset **this thread's** Copilot model settings to your user default (main chat):",
          `- Model: \`${resetSettings.model ?? "CLI default"}\``,
          `- Reasoning effort: \`${resetSettings.reasoningEffort ?? "CLI default"}\``,
          `- Context tier: \`${resetSettings.contextTier ?? "CLI default"}\``,
        ];
        void this.deps.safeSendReply(event.channel_id, lines.join("\n"), event.id);
        return;
      }

      this.freezeLegacyThreadModels(runtime);
      runtime.activeModel = this.deps.config.model ?? null;
      runtime.activeReasoningEffort = this.deps.config.reasoningEffort ?? null;
      runtime.activeContextTier = this.deps.config.contextTier ?? null;
      runtime.hasCustomSettings = false;
      runtime.modelOutage = null;
      this.deps.persistAllSettings();
      if (runtime.acpClient) {
        this.deps.enqueueUser(runtime, { kind: "apply_settings" });
      }
      this.deps.log(
        `[user:${runtime.userId}] Reset main chat (user default) model settings to environment defaults`,
      );
      const lines = [
        "Reset **main chat** (and default for new threads) to environment defaults:",
        `- Model: \`${runtime.activeModel ?? "CLI default"}\``,
        `- Reasoning effort: \`${runtime.activeReasoningEffort ?? "CLI default"}\``,
        `- Context tier: \`${runtime.activeContextTier ?? "CLI default"}\``,
      ];
      void this.deps.safeSendReply(event.channel_id, lines.join("\n"), event.id);
      return;
    }

    if (args.length > 3) {
      void this.deps.safeSendReply(
        event.channel_id,
        `Invalid \`!model\` usage. Expected: \`!model <model> [reasoning_effort] [context_tier]\`, \`!model reset\`, or \`!model refresh\`.`,
        event.id,
      );
      return;
    }

    const rawModelInput = args[0].trim();
    const catalog = this.getAvailableModelCatalog(runtime, threadEntry);
    const resolved = resolveModelFromCatalog(rawModelInput, catalog);
    if (resolved.status === "ambiguous") {
      void this.deps.safeSendReply(
        event.channel_id,
        `❌ Model \`${rawModelInput}\` is ambiguous. Did you mean one of: ${resolved.candidates
          .map((m) => `\`${m}\``)
          .join(", ")}?`,
        event.id,
      );
      return;
    }
    if (resolved.status === "not_found") {
      const list = resolved.available.map((m) => `\`${m}\``).join(", ");
      void this.deps.safeSendReply(
        event.channel_id,
        `❌ Unknown model \`${rawModelInput}\` (not in Copilot's available model catalog).\nAvailable models: ${list}`,
        event.id,
      );
      return;
    }
    const nextModel = resolved.model;
    const resolvedNote =
      nextModel.toLowerCase() !== rawModelInput.toLowerCase()
        ? ` (resolved from \`${rawModelInput}\`)`
        : "";
    let nextEffort: ReasoningEffort | null = current.reasoningEffort;
    let nextContext: ContextTier | null = current.contextTier;

    if (args.length === 2) {
      const parsedEffort = parseReasoningEffort(args[1]);
      const parsedContext = parseContextTier(args[1]);
      if (parsedEffort) {
        nextEffort = parsedEffort;
      } else if (parsedContext) {
        nextContext = parsedContext;
      } else {
        void this.deps.safeSendReply(
          event.channel_id,
          `Invalid option \`${args[1]}\`. Valid \`reasoning_effort\`: ${VALID_REASONING_EFFORTS.join(", ")}. Valid \`context_tier\`: ${VALID_CONTEXT_TIERS.join(", ")}.`,
          event.id,
        );
        return;
      }
    } else if (args.length === 3) {
      const parsedEffort = parseReasoningEffort(args[1]);
      if (!parsedEffort) {
        void this.deps.safeSendReply(
          event.channel_id,
          `Invalid \`reasoning_effort\` \`${args[1]}\`. Valid values: ${VALID_REASONING_EFFORTS.join(", ")}.`,
          event.id,
        );
        return;
      }
      const parsedContext = parseContextTier(args[2]);
      if (!parsedContext) {
        void this.deps.safeSendReply(
          event.channel_id,
          `Invalid \`context_tier\` \`${args[2]}\`. Valid values: ${VALID_CONTEXT_TIERS.join(", ")}.`,
          event.id,
        );
        return;
      }
      nextEffort = parsedEffort;
      nextContext = parsedContext;
    }

    if (threadEntry) {
      threadEntry.model = nextModel;
      threadEntry.reasoning_effort = nextEffort;
      threadEntry.context_tier = nextContext;
      this.deps.persistThreadSessions();
      const tr = this.deps.threadRuntimes.get(threadEntry.thread_id);
      if (tr) tr.modelOutage = null;
      if (tr?.acpClient) {
        this.deps.enqueueThread(runtime, tr, { kind: "apply_settings" });
      }
      this.deps.log(
        `[user:${runtime.userId}/thread:${threadEntry.thread_id}] Updated thread model settings: model=${nextModel}, reasoning_effort=${nextEffort ?? "default"}, context_tier=${nextContext ?? "default"}`,
      );
      const lines = [
        "Updated **this thread's** Copilot model settings (persisted):",
        `- Model: \`${nextModel}\`${resolvedNote}`,
        `- Reasoning effort: \`${nextEffort ?? "CLI default"}\``,
        `- Context tier: \`${nextContext ?? "CLI default"}\``,
      ];
      void this.deps.safeSendReply(event.channel_id, lines.join("\n"), event.id);
      return;
    }

    this.freezeLegacyThreadModels(runtime);
    runtime.activeModel = nextModel;
    runtime.activeReasoningEffort = nextEffort;
    runtime.activeContextTier = nextContext;
    runtime.hasCustomSettings = true;
    runtime.modelOutage = null;
    this.deps.persistAllSettings();
    if (runtime.acpClient) {
      this.deps.enqueueUser(runtime, { kind: "apply_settings" });
    }
    this.deps.log(
      `[user:${runtime.userId}] Updated main chat (user default) model settings: model=${runtime.activeModel}, reasoning_effort=${runtime.activeReasoningEffort ?? "default"}, context_tier=${runtime.activeContextTier ?? "default"}`,
    );

    const lines = [
      "Updated **main chat** (and default for new threads; existing threads unchanged):",
      `- Model: \`${runtime.activeModel}\`${resolvedNote}`,
      `- Reasoning effort: \`${runtime.activeReasoningEffort ?? "CLI default"}\``,
      `- Context tier: \`${runtime.activeContextTier ?? "CLI default"}\``,
    ];
    void this.deps.safeSendReply(event.channel_id, lines.join("\n"), event.id);
  }

  async executeApplySettings(
    runtime: UserRuntime,
    acpClient: AcpClientLike | null,
    threadEntry?: PersistedThreadSession,
  ): Promise<void> {
    if (!acpClient) {
      return;
    }
    const effective = this.getEffectiveModelSettings(runtime, threadEntry);
    await acpClient.applyModelSettings({
      model: effective.model,
      reasoningEffort: effective.reasoningEffort,
      contextTier: effective.contextTier,
    });
  }

  /** Confirms the chat's worker offers and actually selected its model before a prompt runs. */
  async ensureLaneModel(
    acp: AcpClientLike,
    sessionId: string | null,
    settings: AcpModelSettings,
  ): Promise<void> {
    const model = settings.model;
    if (!model) return;
    if (!acp.connected) await acp.ensureReady(sessionId);
    const catalog = acp.getAvailableModels();
    if (catalog.length && !catalog.some((m) => m.trim().toLowerCase() === model.toLowerCase())) {
      throw new Error(`Model "${model}" is not available in this chat's Copilot catalog.`);
    }

    // A persisted change can predate the current bridge's attachment to a warm worker.
    const selected = () => acp.currentConfigOptions.find(
      (opt) => opt.id === "model" || opt.category === "model",
    )?.currentValue;
    if (selected() && selected() !== model) {
      await acp.applyModelSettings(settings);
      if (selected() !== model) {
        throw new Error(`Copilot did not switch this chat to "${model}". Try \`!model refresh\`.`);
      }
    }
  }

  async runScheduledPrompt<T extends {
    timedOut: boolean;
    cancelled: boolean;
    errorMessage: string | null;
    rawOutput: string;
  }>(options: {
    context: AcpScheduledContext;
    settings: AcpModelSettings;
    acp: AcpClientLike | null;
    sessionId: string | null;
    runAttempt: (model: string | null) => Promise<T>;
    canRetry: () => boolean;
    beforeFallback: () => Promise<void>;
  }): Promise<T> {
    const { context, settings, acp, sessionId, runAttempt, canRetry } = options;
    const preferred = settings.model;
    const selected = () => acp?.currentConfigOptions.find(
      (opt) => opt.id === "model" || opt.category === "model",
    )?.currentValue;
    const missing = () => {
      const catalog = acp?.getAvailableModels() ?? [];
      return preferred && catalog.length > 0 &&
        !catalog.some((m) => m.toLowerCase() === preferred.toLowerCase());
    };

    let restore = false;
    try {
      try {
        if (acp && preferred) {
          // A removed --model can prevent a cold worker from starting at all.
          if ((!acp.connected && preferred !== "auto") || missing()) {
            restore = true;
            await acp.applyModelSettings({ ...settings, model: null });
            if (acp.connected) await acp.restart(sessionId);
            else await acp.ensureReady(sessionId);
          }
          if (missing()) throw new Error(`Model "${preferred}" is not available.`);
          if (restore || selected() !== preferred) {
            await acp.applyModelSettings(settings);
            restore = false;
            if (selected() && selected() !== preferred) {
              throw new Error(`Model "${preferred}" is not available.`);
            }
          }
        }
        const result = await runAttempt(preferred);
        if (preferred === "auto" || result.timedOut || result.cancelled || !canRetry() ||
            !(isModelUnavailableError(result.errorMessage) || isModelUnavailableReplyText(result.rawOutput))) {
          return result;
        }
      } catch (err) {
        if (preferred === "auto" || !canRetry() || !isModelUnavailableError(err instanceof Error ? err.message : String(err))) {
          throw err;
        }
      }

      await options.beforeFallback();
      context.fallbackFrom = preferred ?? "CLI default";
      if (acp) {
        context.previousModel = selected();
        restore = true;
        await acp.applyModelSettings({ ...settings, model: "auto" });
        await acp.ensureReady(acp.currentSessionId ?? sessionId);
        // ACP can silently ignore an unsupported config option.
        if (selected() !== "auto") {
          throw new Error("Copilot could not select the `auto` fallback.");
        }
      }
      return await runAttempt("auto");
    } finally {
      if (restore && acp && !this.deps.isDisposed()) {
        await this.restoreScheduledModel(acp, settings, context);
      }
    }
  }

  async restoreScheduledModel(
    acp: AcpClientLike,
    settings: AcpModelSettings,
    context: AcpScheduledContext,
  ): Promise<void> {
    try {
      // Restore the actual selection too if ACP cannot select the saved preference.
      if (context.previousModel && context.previousModel !== settings.model) {
        await acp.applyModelSettings({ ...settings, model: context.previousModel });
      }
      await acp.applyModelSettings(settings);
    } catch (err) {
      this.deps.log(`Could not restore model after schedule ${context.taskId}: ${redactToken(String(err), this.deps.tokenProvider?.())}`);
    }
  }

  private async attemptAcpPolicyRefresh(
    runtime: UserRuntime,
    favoredModel: string,
    maxAttempts: number,
    target?: {
      acp: AcpClientLike | null;
      sessionId: string | null;
      onSessionId: (sessionId: string) => void;
    },
  ): Promise<{
    recovered: boolean;
    availableModels: string[];
    attemptsMade: number;
    lastError: string | null;
  }> {
    const acp = target ? target.acp : runtime.acpClient;
    if (!acp || this.deps.config.mode !== "acp" || typeof acp.restart !== "function") {
      return {
        recovered: false,
        availableModels: [],
        attemptsMade: 0,
        lastError: "ACP mode is not active; cannot restart ACP process.",
      };
    }

    let attemptsMade = 0;
    let availableModels: string[] = [];
    let lastError: string | null = null;
    const targetLower = favoredModel.trim().toLowerCase();

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.deps.isDisposed()) {
        break;
      }
      attemptsMade = attempt;
      try {
        const currentSessionId = target ? target.sessionId : runtime.sessionId;
        const res = await acp.restart(currentSessionId);
        if (res.sessionId && res.sessionId !== currentSessionId) {
          if (target) {
            target.sessionId = res.sessionId;
            target.onSessionId(res.sessionId);
          } else {
            runtime.sessionId = res.sessionId;
            this.deps.persistAllSessions();
          }
        }
        availableModels = res.availableModels;
        lastError = null;
        const found = availableModels.some((m) => m.trim().toLowerCase() === targetLower);
        this.deps.log(
          `[user:${runtime.userId}] ACP policy-refresh restart ${attempt}/${maxAttempts}: ${availableModels.length} model(s) visible, favored=${favoredModel} (${found ? "AVAILABLE" : "MISSING"})`,
        );
        if (found) {
          return { recovered: true, availableModels, attemptsMade, lastError: null };
        }
      } catch (err) {
        lastError = redactToken(
          err instanceof Error ? err.message : String(err),
          this.deps.tokenProvider?.(),
        ).slice(0, 260);
        this.deps.log(
          `[user:${runtime.userId}] ACP policy-refresh restart ${attempt}/${maxAttempts} failed: ${lastError}`,
        );
      }

      if (attempt < maxAttempts && this.deps.modelRestartDelayMs > 0 && !this.deps.isDisposed()) {
        await new Promise((r) => setTimeout(r, this.deps.modelRestartDelayMs));
      }
    }

    return { recovered: false, availableModels, attemptsMade, lastError };
  }

  /** Main chat's outage lives on the user runtime; each thread keeps its own. */
  private outageHolder(scope: OutageScope): UserRuntime | ThreadRuntime {
    return scope.threadRuntime ?? scope.runtime;
  }

  private outageRefreshTarget(scope: OutageScope):
    | { acp: AcpClientLike | null; sessionId: string | null; onSessionId: (sessionId: string) => void }
    | undefined {
    const tr = scope.threadRuntime;
    if (!tr) return undefined;
    const entry = this.deps.threadSessions.get(tr.threadId) ?? null;
    return {
      acp: tr.acpClient,
      sessionId: entry?.session_id ?? null,
      onSessionId: (sessionId) => {
        if (entry) {
          entry.session_id = sessionId;
          this.deps.persistThreadSessions();
        }
      },
    };
  }

  private formatOutageReply(
    outage: ModelOutageState,
    actionKind: "chat" | "nuke",
    refreshedNow: boolean,
    isThread: boolean,
  ): string {
    const scopeLabel = isThread ? "this thread" : "main chat";
    const paused =
      actionKind === "nuke"
        ? "`!nuke` was **not** run (channel untouched)"
        : isThread
          ? "this thread is **paused**"
          : "main chat and `!nuke` are **paused**";
    const modelLines = formatAvailableModelsList(outage.availableModels, null);
    return [
      `⚠️ **\`${outage.favoredModel}\` isn't available in ${scopeLabel}**: ${paused}.`,
      "- Copilot isn't offering this model to this account right now (policy change or retirement).",
      `- Error: \`${outage.reason.slice(0, 180)}\``,
      ...(refreshedNow ? ["- Refreshed the Copilot model list and it's still missing."] : []),
      "",
      ...(modelLines.length > 0 ? modelLines : ["**Available Models:** _none reported_"]),
      "",
      "I'll re-check on your next message here. To continue now, switch with `!model <name>` and resend.",
    ].join("\n");
  }

  /** Replaces the "Refreshing…" status message in place with the final result (overflow chunks follow as replies). */
  private async replaceStatusMessage(
    channelId: string,
    triggerMessageId: string,
    statusMessageId: string | null,
    text: string,
  ): Promise<void> {
    const chunks = splitDiscordMessage(text, MAX_MESSAGE_LENGTH);
    let start = 0;
    if (statusMessageId && chunks.length > 0) {
      if (await this.deps.editMessage(channelId, statusMessageId, chunks[0])) {
        start = 1;
      }
    }
    for (let i = start; i < chunks.length; i++) {
      await this.deps.safeSendReply(channelId, chunks[i], i === 0 ? triggerMessageId : undefined);
    }
  }

  /**
   * `!model refresh`: restarts the ACP worker for the current scope (thread or main) to fetch a
   * fresh model list, then edits one status message with the grouped list and flags any of the
   * user's chats still set to a model that's no longer available.
   */
  async executeRefreshModels(
    runtime: UserRuntime,
    event: DiscordEventRecord,
    threadRuntime?: ThreadRuntime,
  ): Promise<void> {
    const threadEntry = threadRuntime
      ? this.deps.threadSessions.get(threadRuntime.threadId) ?? null
      : null;
    const scopeLabel = threadEntry ? "this thread" : "main chat";
    const current = this.getEffectiveModelSettings(runtime, threadEntry);
    const statusMessageId = await this.deps.postFinalChunks(event.channel_id, event.id, null, [
      `🔄 Refreshing the Copilot model list for ${scopeLabel}…`,
    ]);

    const refresh = await this.attemptAcpPolicyRefresh(
      runtime,
      current.model ?? "auto",
      1,
      threadRuntime
        ? {
            acp: threadRuntime.acpClient,
            sessionId: threadEntry?.session_id ?? null,
            onSessionId: (sessionId) => {
              if (threadEntry) {
                threadEntry.session_id = sessionId;
                this.deps.persistThreadSessions();
              }
            },
          }
        : undefined,
    );

    if (refresh.availableModels.length === 0) {
      await this.replaceStatusMessage(
        event.channel_id,
        event.id,
        statusMessageId,
        `⚠️ **Model refresh failed** for ${scopeLabel}: \`${(refresh.lastError ?? "no models reported").slice(0, 220)}\``,
      );
      return;
    }

    const available = new Set(refresh.availableModels.map((m) => m.trim().toLowerCase()));
    const isMissing = (model: string | null | undefined): model is string =>
      Boolean(model && model.trim() && !available.has(model.trim().toLowerCase()));

    const outageHolder = threadRuntime ?? runtime;
    if (outageHolder.modelOutage && !isMissing(outageHolder.modelOutage.favoredModel)) {
      outageHolder.modelOutage = null;
      outageHolder.lastError = null;
    }

    const lines = [
      `🔄 **Refreshed the Copilot model list** for ${scopeLabel}.`,
      isMissing(current.model)
        ? `- ⚠️ Current model \`${current.model}\` is **not available** — switch with \`!model <name>\`.`
        : `- Current model: \`${current.model ?? "CLI default"}\` ✅`,
    ];

    const stale: string[] = [];
    if (threadEntry && isMissing(runtime.activeModel)) {
      stale.push(`main chat → \`${runtime.activeModel}\``);
    }
    for (const entry of this.deps.threadSessions.values()) {
      if (entry.owner_user_id !== runtime.userId || entry.archived) continue;
      if (threadEntry && entry.thread_id === threadEntry.thread_id) continue;
      const model = this.getEffectiveModelSettings(runtime, entry).model;
      if (isMissing(model)) {
        stale.push(`<#${entry.thread_id}> → \`${model}\``);
      }
    }
    if (stale.length > 0) {
      lines.push(`- ⚠️ Also set to unavailable models: ${stale.join(" · ")}`);
    }

    lines.push("", ...formatAvailableModelsList(refresh.availableModels, current.model));
    await this.replaceStatusMessage(event.channel_id, event.id, statusMessageId, lines.join("\n"));
  }

  async handleModelOutage(
    scope: OutageScope,
    channelId: string,
    triggerMessageId: string,
    favoredModel: string,
    reason: string,
    progressMessageId: string | null,
    actionKind: "chat" | "nuke",
  ): Promise<"recovered" | "outage"> {
    const holder = this.outageHolder(scope);
    const isThread = Boolean(scope.threadRuntime);
    const scopeLabel = isThread ? "this thread" : "main chat";
    const logLabel = isThread
      ? `[user:${scope.runtime.userId}/thread:${scope.threadRuntime!.threadId}]`
      : `[user:${scope.runtime.userId}]`;
    const cleanReason = redactToken(reason, this.deps.tokenProvider?.()).slice(0, 220);
    holder.lastError = `Model unavailable (${favoredModel}): ${cleanReason}`;
    this.deps.log(`${logLabel} Model ${favoredModel} unavailable: ${cleanReason}`);

    const statusMessageId = await this.deps.postFinalChunks(
      channelId,
      triggerMessageId,
      progressMessageId,
      [
        `⚠️ **\`${favoredModel}\` isn't available in ${scopeLabel}** (\`${cleanReason}\`).\nNothing was run. Refreshing the Copilot model list…`,
      ],
    );

    const refresh = await this.attemptAcpPolicyRefresh(
      scope.runtime,
      favoredModel,
      this.deps.modelRestartAttempts,
      this.outageRefreshTarget(scope),
    );

    if (refresh.recovered) {
      holder.modelOutage = null;
      holder.lastError = null;
      const retryHint = actionKind === "nuke" ? "re-run `!nuke`" : "resend your message";
      await this.replaceStatusMessage(
        channelId,
        triggerMessageId,
        statusMessageId,
        `✅ Refreshed the Copilot model list (${refresh.availableModels.length} models): **\`${favoredModel}\` is available again.** Please ${retryHint}.`,
      );
      return "recovered";
    }

    const threadEntry = scope.threadRuntime
      ? this.deps.threadSessions.get(scope.threadRuntime.threadId) ?? null
      : null;
    const outage: ModelOutageState = {
      favoredModel,
      reason: cleanReason,
      detectedAt: new Date().toISOString(),
      lastRefreshAttemptAt: Date.now(),
      restartAttempts: refresh.attemptsMade,
      availableModels:
        refresh.availableModels.length > 0
          ? refresh.availableModels
          : this.getAvailableModelCatalog(scope.runtime, threadEntry),
    };
    holder.modelOutage = outage;
    await this.replaceStatusMessage(
      channelId,
      triggerMessageId,
      statusMessageId,
      this.formatOutageReply(outage, actionKind, true, isThread),
    );
    return "outage";
  }

  /**
   * Runs before every non-scheduled prompt (main chat or thread) and `!nuke`: answers from the saved
   * outage while it's fresh, re-checks after the cooldown, and catches a model missing from the catalog.
   */
  async guardModelHealthBeforeAction(
    runtime: UserRuntime,
    channelId: string,
    triggerMessageId: string,
    actionKind: "chat" | "nuke",
    progressMessageId: string | null,
    threadRuntime?: ThreadRuntime | null,
  ): Promise<{ ok: boolean }> {
    const scope: OutageScope = { runtime, threadRuntime };
    const holder = this.outageHolder(scope);
    const isThread = Boolean(threadRuntime);
    const acp = threadRuntime ? threadRuntime.acpClient : runtime.acpClient;

    if (holder.modelOutage) {
      const outage = holder.modelOutage;
      const elapsed = Date.now() - outage.lastRefreshAttemptAt;
      if (elapsed >= this.deps.modelRefreshCooldownMs && acp && this.deps.config.mode === "acp") {
        const refresh = await this.attemptAcpPolicyRefresh(
          runtime,
          outage.favoredModel,
          1,
          this.outageRefreshTarget(scope),
        );
        outage.lastRefreshAttemptAt = Date.now();
        outage.restartAttempts += refresh.attemptsMade;
        if (refresh.availableModels.length > 0 || !refresh.lastError) {
          outage.availableModels = refresh.availableModels;
        }
        if (refresh.recovered) {
          holder.modelOutage = null;
          holder.lastError = null;
          if (actionKind === "nuke") {
            await this.deps.postFinalChunks(channelId, triggerMessageId, progressMessageId, [
              `✅ Refreshed the Copilot model list: **\`${outage.favoredModel}\` is available again.** Re-run \`!nuke\` to proceed.`,
            ]);
            return { ok: false };
          }
          return { ok: true };
        }
        await this.deps.postFinalChunks(
          channelId,
          triggerMessageId,
          progressMessageId,
          splitDiscordMessage(this.formatOutageReply(outage, actionKind, true, isThread), MAX_MESSAGE_LENGTH),
        );
        return { ok: false };
      }

      await this.deps.postFinalChunks(
        channelId,
        triggerMessageId,
        progressMessageId,
        splitDiscordMessage(this.formatOutageReply(outage, actionKind, false, isThread), MAX_MESSAGE_LENGTH),
      );
      return { ok: false };
    }

    if (this.deps.config.mode === "acp" && acp?.connected) {
      const available = acp.getAvailableModels?.() ?? [];
      if (available.length > 0) {
        const availLower = new Set(available.map((m) => m.toLowerCase()));
        const threadEntry = threadRuntime ? this.deps.threadSessions.get(threadRuntime.threadId) : undefined;
        const model = this.getEffectiveModelSettings(runtime, threadEntry).model;
        if (model && !availLower.has(model.toLowerCase())) {
          await this.handleModelOutage(
            scope,
            channelId,
            triggerMessageId,
            model,
            `Model \`${model}\` is missing from the Copilot model catalog (${available.length} visible).`,
            progressMessageId,
            actionKind,
          );
          return { ok: false };
        }
        if (actionKind === "nuke" && this.deps.config.nukeSummaryEnabled) {
          const summaryModel = this.deps.config.nukeSummaryModel || "claude-haiku-4.5";
          if (!availLower.has(summaryModel.toLowerCase())) {
            await this.handleModelOutage(
              scope,
              channelId,
              triggerMessageId,
              summaryModel,
              `Summary model \`${summaryModel}\` is missing from the Copilot model catalog (${available.length} visible).`,
              progressMessageId,
              "nuke",
            );
            return { ok: false };
          }
        }
      }
    }

    return { ok: true };
  }
}
