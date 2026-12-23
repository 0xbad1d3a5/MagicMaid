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
} from "./bridge-model-health.js";
import type { PersistedThreadSession } from "./bridge-store.js";
import { closestOption, type ModelOptions, type ModelOptionsStore } from "./model-options.js";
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
  /** Deletes Copilot CLI's disposable on-disk caches before a model-list refresh. */
  clearCopilotCaches?(): void;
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
  modelDisplay?(): ModelDisplay | undefined;
  modelOptions?(): Pick<ModelOptionsStore, "get" | "refreshIfNeeded"> | undefined;
  log(message: string): void;
}

export interface ModelDisplay {
  /** Discord emoji by name, once Discord has them. */
  icons?: ReadonlyMap<string, string>;
  /** Copilot's rating of each model, by lowercase ID. */
  categories?: ReadonlyMap<string, string>;
}

const CATEGORY_ORDER = ["powerful", "versatile", "lightweight"];

/** Most capable first by Copilot's own rating, then newest. Without ratings the order stays as it is. */
function sortByCapability(models: readonly string[], categories: ReadonlyMap<string, string> | undefined): string[] {
  if (!categories?.size) return [...models];
  const rank = (model: string) => {
    const index = CATEGORY_ORDER.indexOf(categories.get(model.toLowerCase()) ?? "");
    return index === -1 ? CATEGORY_ORDER.length : index;
  };
  const version = (model: string) => /\d+(?:\.\d+)*/.exec(model)?.[0] ?? "0";
  return [...models].sort(
    (a, b) => rank(a) - rank(b) || version(b).localeCompare(version(a), "en", { numeric: true }) || a.localeCompare(b, "en"),
  );
}

const PROVIDER_ICONS: Record<string, string> = {
  Gemini: "co_gemini",
  Claude: "co_claude",
  OpenAI: "co_openai",
  Microsoft: "co_mai",
  xAI: "co_grok",
  Other: "co_unknown",
};

/** What can follow the model name in `!model`. */
export function formatModelOptions(
  efforts: readonly string[],
  contextTiers: readonly string[],
  icons?: ReadonlyMap<string, string>,
): string[] {
  const list = (values: readonly string[], iconName: (value: string) => string) =>
    values.map((v) => `${icons?.get(iconName(v)) ?? ""}\`${v}\``).join(" · ");
  return [
    "**Options:** `!model <name> [reasoning] [context]`",
    ...(efforts.length > 0 ? [`- **Reasoning:** ${list(efforts, (v) => `eff_${v}`)}`] : []),
    ...(contextTiers.length > 0 ? [`- **Context:** ${list(contextTiers, (v) => `ctx_${v.replace("_context", "")}`)}`] : []),
  ];
}

/**
 * Groups an ACP available-models list cleanly by provider for Discord `!model` output.
 */
export function formatAvailableModelsList(
  catalog: readonly string[],
  activeModel?: string | null,
  display: ModelDisplay = {},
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

  for (const m of sortByCapability(unique, display.categories)) {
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
    const icon = display.icons?.get(PROVIDER_ICONS[group]);
    lines.push(`- ${icon ? `${icon} ` : ""}**${group}:** ${items.join(" · ")}`);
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
      return this.fitSettings({
        model: threadEntry.model,
        reasoningEffort:
          threadEntry.reasoning_effort !== undefined
            ? threadEntry.reasoning_effort
            : runtime.activeReasoningEffort,
        contextTier:
          threadEntry.context_tier !== undefined
            ? threadEntry.context_tier
            : runtime.activeContextTier,
      });
    }
    return this.fitSettings({
      model: runtime.activeModel,
      reasoningEffort: runtime.activeReasoningEffort,
      contextTier: runtime.activeContextTier,
    });
  }

  /** Copilot won't start a session with an option its model doesn't have, so use the closest one it does have. */
  private fitSettings(settings: AcpModelSettings): AcpModelSettings {
    const options = this.deps.modelOptions?.()?.get(settings.model);
    if (!options) return settings;
    return {
      model: settings.model,
      reasoningEffort: closestOption(settings.reasoningEffort, options.efforts, VALID_REASONING_EFFORTS),
      contextTier: closestOption(settings.contextTier, options.contextTiers, VALID_CONTEXT_TIERS),
    };
  }

  /** The settings that apply, noting where they differ from what was wanted. */
  private describeSettings(wanted: AcpModelSettings, modelNote = ""): string[] {
    const used = this.fitSettings(wanted);
    const options = this.deps.modelOptions?.()?.get(used.model);
    const line = (label: string, want: string | null, use: string | null, supported: readonly string[] | undefined) => {
      if (supported?.length === 0) return `- ${label}: not available for this model`;
      const note = want !== use ? ` (\`${want}\` isn't available for this model)` : "";
      return `- ${label}: \`${use ?? "CLI default"}\`${note}`;
    };
    return [
      `- Model: \`${used.model ?? "CLI default"}\`${modelNote}`,
      line("Reasoning effort", wanted.reasoningEffort, used.reasoningEffort, options?.efforts),
      line("Context tier", wanted.contextTier, used.contextTier, options?.contextTiers),
    ];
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

  /** The options Copilot offers for this chat's model, or all of them when its process hasn't said. */
  private getModelOptions(
    runtime: UserRuntime,
    threadEntry: PersistedThreadSession | null,
    model: string | null,
  ): { [K in keyof ModelOptions]: readonly string[] } {
    const remembered = this.deps.modelOptions?.()?.get(model);
    if (remembered) return remembered;
    const acp = threadEntry ? this.deps.threadRuntimes.get(threadEntry.thread_id)?.acpClient : runtime.acpClient;
    const reported = acp?.currentConfigOptions ?? [];
    const values = (id: string) =>
      (reported.find((o) => o.id === id)?.options ?? []).map((o) => (typeof o === "string" ? o : o.value));
    const known = model !== null && reported.some((o) => o.id === "model" && o.currentValue === model);
    return known
      ? { efforts: values("reasoning_effort"), contextTiers: values("contextTier") }
      : { efforts: VALID_REASONING_EFFORTS, contextTiers: VALID_CONTEXT_TIERS };
  }

  handleModelCommand(
    event: DiscordEventRecord,
    runtime: UserRuntime,
    cleanedText: string,
    threadEntry: PersistedThreadSession | null,
    reply: (text: string) => void,
  ): void {
    const tokens = cleanedText.trim().split(/\s+/);
    const args = tokens.slice(1);
    const scopeLabel = threadEntry ? "this thread" : "main chat";
    const current = this.getEffectiveModelSettings(runtime, threadEntry);
    const catalog = this.getAvailableModelCatalog(runtime, threadEntry);
    void this.deps.modelOptions?.()?.refreshIfNeeded(catalog);

    if (args.length === 0) {
      const lines = [`**Copilot Model Settings (${scopeLabel})**`, ...this.describeSettings(current)];
      const modelLines = formatAvailableModelsList(catalog, current.model, this.deps.modelDisplay?.());
      if (modelLines.length > 0) {
        lines.push("", ...modelLines);
      }
      const options = this.getModelOptions(runtime, threadEntry, current.model);
      lines.push(
        "",
        ...formatModelOptions(options.efforts, options.contextTiers, this.deps.modelDisplay?.()?.icons),
        "- `!model reset` · `!model refresh`",
      );
      reply(lines.join("\n").slice(0, 2000));
      return;
    }

    if (args.length === 1 && args[0].toLowerCase() === "refresh") {
      const tr = threadEntry
        ? this.deps.getOrCreateThreadRuntime(runtime, threadEntry.thread_id)
        : null;
      const lane = tr ?? runtime;
      if (lane.busy || lane.queue.length > 0) {
        reply(
          `⏳ Model refresh queued — it will run after the current turn in ${scopeLabel} finishes.`,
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
        this.applyToThread(runtime, threadEntry);
        this.deps.log(
          `[user:${runtime.userId}/thread:${threadEntry.thread_id}] Reset thread model settings to user default`,
        );
        const lines = [
          "Reset **this thread's** Copilot model settings to your user default (main chat):",
          ...this.describeSettings(this.getEffectiveModelSettings(runtime, threadEntry)),
        ];
        reply(lines.join("\n"));
        return;
      }

      this.freezeLegacyThreadModels(runtime);
      const wanted = {
        model: this.deps.config.model ?? null,
        reasoningEffort: this.deps.config.reasoningEffort ?? null,
        contextTier: this.deps.config.contextTier ?? null,
      };
      this.setMainSettings(runtime, this.fitSettings(wanted));
      runtime.hasCustomSettings = false;
      this.deps.persistAllSettings();
      if (runtime.acpClient) {
        this.deps.enqueueUser(runtime, { kind: "apply_settings" });
      }
      this.deps.log(
        `[user:${runtime.userId}] Reset main chat (user default) model settings to environment defaults`,
      );
      const lines = [
        "Reset **main chat** (and default for new threads) to environment defaults:",
        ...this.describeSettings(wanted),
      ];
      reply(lines.join("\n"));
      return;
    }

    if (args.length > 3) {
      reply(
        `Invalid \`!model\` usage. Expected: \`!model <model> [reasoning_effort] [context_tier]\`, \`!model reset\`, or \`!model refresh\`.`,
      );
      return;
    }

    const rawModelInput = args[0].trim();
    const resolved = resolveModelFromCatalog(rawModelInput, catalog);
    if (resolved.status === "ambiguous") {
      reply(
        `❌ Model \`${rawModelInput}\` is ambiguous. Did you mean one of: ${resolved.candidates
          .map((m) => `\`${m}\``)
          .join(", ")}?`,
      );
      return;
    }
    if (resolved.status === "not_found") {
      const list = resolved.available.map((m) => `\`${m}\``).join(", ");
      reply(
        `❌ Unknown model \`${rawModelInput}\` (not in Copilot's available model catalog).\nAvailable models: ${list}`,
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
        reply(
          `Invalid option \`${args[1]}\`. Valid \`reasoning_effort\`: ${VALID_REASONING_EFFORTS.join(", ")}. Valid \`context_tier\`: ${VALID_CONTEXT_TIERS.join(", ")}.`,
        );
        return;
      }
    } else if (args.length === 3) {
      const parsedEffort = parseReasoningEffort(args[1]);
      if (!parsedEffort) {
        reply(
          `Invalid \`reasoning_effort\` \`${args[1]}\`. Valid values: ${VALID_REASONING_EFFORTS.join(", ")}.`,
        );
        return;
      }
      const parsedContext = parseContextTier(args[2]);
      if (!parsedContext) {
        reply(
          `Invalid \`context_tier\` \`${args[2]}\`. Valid values: ${VALID_CONTEXT_TIERS.join(", ")}.`,
        );
        return;
      }
      nextEffort = parsedEffort;
      nextContext = parsedContext;
    }

    const wanted = { model: nextModel, reasoningEffort: nextEffort, contextTier: nextContext };
    const next = this.fitSettings(wanted);
    if (threadEntry) {
      threadEntry.model = next.model;
      threadEntry.reasoning_effort = next.reasoningEffort;
      threadEntry.context_tier = next.contextTier;
      this.deps.persistThreadSessions();
      this.applyToThread(runtime, threadEntry);
      this.deps.log(
        `[user:${runtime.userId}/thread:${threadEntry.thread_id}] Updated thread model settings: model=${next.model}, reasoning_effort=${next.reasoningEffort ?? "default"}, context_tier=${next.contextTier ?? "default"}`,
      );
      const lines = [
        "Updated **this thread's** Copilot model settings (persisted):",
        ...this.describeSettings(wanted, resolvedNote),
      ];
      reply(lines.join("\n"));
      return;
    }

    this.freezeLegacyThreadModels(runtime);
    this.setMainSettings(runtime, next);
    runtime.hasCustomSettings = true;
    this.deps.persistAllSettings();
    if (runtime.acpClient) {
      this.deps.enqueueUser(runtime, { kind: "apply_settings" });
    }
    this.deps.log(
      `[user:${runtime.userId}] Updated main chat (user default) model settings: model=${runtime.activeModel}, reasoning_effort=${runtime.activeReasoningEffort ?? "default"}, context_tier=${runtime.activeContextTier ?? "default"}`,
    );

    const lines = [
      "Updated **main chat** (and default for new threads; existing threads unchanged):",
      ...this.describeSettings(wanted, resolvedNote),
    ];
    reply(lines.join("\n"));
  }

  private setMainSettings(runtime: UserRuntime, settings: AcpModelSettings): void {
    runtime.activeModel = settings.model;
    runtime.activeReasoningEffort = settings.reasoningEffort;
    runtime.activeContextTier = settings.contextTier;
  }

  private hasNoEfforts(model: string | null): boolean {
    return this.deps.modelOptions?.()?.get(model)?.efforts.length === 0;
  }

  private applyToThread(runtime: UserRuntime, threadEntry: PersistedThreadSession): void {
    const running = this.deps.threadRuntimes.get(threadEntry.thread_id);
    if (running?.acpClient) {
      this.deps.enqueueThread(runtime, running, { kind: "apply_settings" });
    } else if (this.hasNoEfforts(this.getEffectiveModelSettings(runtime, threadEntry).model)) {
      this.deps.enqueueThread(runtime, this.deps.getOrCreateThreadRuntime(runtime, threadEntry.thread_id), { kind: "apply_settings" });
    }
  }

  async executeApplySettings(
    runtime: UserRuntime,
    acpClient: AcpClientLike | null,
    threadEntry?: PersistedThreadSession,
  ): Promise<void> {
    if (!acpClient) {
      return;
    }
    const settings = this.getEffectiveModelSettings(runtime, threadEntry);
    await acpClient.applyModelSettings(settings);
    if (!this.hasNoEfforts(settings.model)) return;
    // A saved session keeps its old effort when it resumes with a model that has none, and Copilot then
    // rejects every message. Selecting another model in between clears it for good.
    await acpClient.ensureReady(threadEntry ? threadEntry.session_id : runtime.sessionId);
    const other = acpClient.getAvailableModels().find((m) => m !== settings.model);
    if (!other) return;
    await acpClient.applyModelSettings({ model: other, reasoningEffort: null, contextTier: null });
    await acpClient.applyModelSettings(settings);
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

  /** Restarts the chat's worker once so it fetches Copilot's model list live. */
  private async refreshModelList(
    runtime: UserRuntime,
    target?: {
      acp: AcpClientLike | null;
      sessionId: string | null;
      onSessionId: (sessionId: string) => void;
    },
  ): Promise<{ availableModels: string[]; lastError: string | null }> {
    const acp = target ? target.acp : runtime.acpClient;
    if (!acp || this.deps.config.mode !== "acp" || typeof acp.restart !== "function") {
      return { availableModels: [], lastError: "ACP mode is not active; cannot restart ACP process." };
    }
    // Copilot CLI caches account info and enterprise settings on disk; drop them so nothing is stale.
    this.deps.clearCopilotCaches?.();
    try {
      const currentSessionId = target ? target.sessionId : runtime.sessionId;
      const res = await acp.restart(currentSessionId);
      if (res.sessionId && res.sessionId !== currentSessionId) {
        if (target) {
          target.onSessionId(res.sessionId);
        } else {
          runtime.sessionId = res.sessionId;
          this.deps.persistAllSessions();
        }
      }
      this.deps.log(`[user:${runtime.userId}] Model list refreshed: ${res.availableModels.length} model(s) visible`);
      return { availableModels: res.availableModels, lastError: null };
    } catch (err) {
      const lastError = redactToken(
        err instanceof Error ? err.message : String(err),
        this.deps.tokenProvider?.(),
      ).slice(0, 260);
      this.deps.log(`[user:${runtime.userId}] Model list refresh failed: ${lastError}`);
      return { availableModels: [], lastError };
    }
  }

  /** The chat's model when Copilot's current list for that chat doesn't include it. */
  getUnavailableModel(runtime: UserRuntime, threadEntry?: PersistedThreadSession | null): string | null {
    const model = this.getEffectiveModelSettings(runtime, threadEntry).model;
    if (!model) return null;
    const catalog = this.getAvailableModelCatalog(runtime, threadEntry);
    const listed = catalog.some((m) => m.trim().toLowerCase() === model.toLowerCase());
    return catalog.length > 0 && !listed ? model : null;
  }

  /** Explains why the chat's model can't run and what's available. Nothing is retried or remembered. */
  async reportModelUnavailable(
    scope: OutageScope,
    channelId: string,
    triggerMessageId: string,
    favoredModel: string,
    reason: string,
    progressMessageId: string | null,
    actionKind: "chat" | "nuke",
  ): Promise<void> {
    const holder = scope.threadRuntime ?? scope.runtime;
    const threadEntry = scope.threadRuntime
      ? this.deps.threadSessions.get(scope.threadRuntime.threadId) ?? null
      : null;
    const scopeLabel = scope.threadRuntime ? "this thread" : "main chat";
    const logLabel = scope.threadRuntime
      ? `[user:${scope.runtime.userId}/thread:${scope.threadRuntime.threadId}]`
      : `[user:${scope.runtime.userId}]`;
    const cleanReason = redactToken(reason, this.deps.tokenProvider?.()).slice(0, 220);
    holder.lastError = `Model unavailable (${favoredModel}): ${cleanReason}`;
    this.deps.log(`${logLabel} Model ${favoredModel} unavailable: ${cleanReason}`);

    const notRun =
      actionKind === "nuke" ? "`!nuke` was **not** run (channel untouched)" : "nothing was run";
    const modelLines = formatAvailableModelsList(this.getAvailableModelCatalog(scope.runtime, threadEntry), null, this.deps.modelDisplay?.());
    const text = [
      `⚠️ **\`${favoredModel}\` isn't available in ${scopeLabel}**, so ${notRun}.`,
      "- Copilot isn't offering this model to this account right now (policy change or retirement).",
      `- Error: \`${cleanReason.replace(/`/g, "").slice(0, 180)}\``,
      "",
      ...(modelLines.length > 0 ? modelLines : ["**Available Models:** _none reported_"]),
      "",
      "Switch with `!model <name>` and resend, or run `!model refresh` to re-check the list.",
    ].join("\n");
    await this.deps.postFinalChunks(
      channelId,
      triggerMessageId,
      progressMessageId,
      splitDiscordMessage(text, MAX_MESSAGE_LENGTH),
    );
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

  async refreshLaneCatalog(runtime: UserRuntime, threadRuntime?: ThreadRuntime) {
    const threadEntry = threadRuntime
      ? this.deps.threadSessions.get(threadRuntime.threadId) ?? null
      : null;
    return this.refreshModelList(
      runtime,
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
  }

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
    const refresh = await this.refreshLaneCatalog(runtime, threadRuntime);
    if (refresh.availableModels.length === 0) {
      await this.replaceStatusMessage(
        event.channel_id,
        event.id,
        statusMessageId,
        `⚠️ **Model refresh failed** for ${scopeLabel}: \`${(refresh.lastError ?? "no models reported").replace(/`/g, "").slice(0, 220)}\``,
      );
      return;
    }

    const available = new Set(refresh.availableModels.map((m) => m.trim().toLowerCase()));
    const isMissing = (model: string | null | undefined): model is string =>
      Boolean(model && model.trim() && !available.has(model.trim().toLowerCase()));

    (threadRuntime ?? runtime).lastError = null;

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

    lines.push("", ...formatAvailableModelsList(refresh.availableModels, current.model, this.deps.modelDisplay?.()));
    await this.replaceStatusMessage(event.channel_id, event.id, statusMessageId, lines.join("\n"));
  }

  /** Runs before every non-scheduled prompt (main chat or thread) and `!nuke`. */
  async guardModelHealthBeforeAction(
    runtime: UserRuntime,
    channelId: string,
    triggerMessageId: string,
    actionKind: "chat" | "nuke",
    progressMessageId: string | null,
    threadRuntime?: ThreadRuntime | null,
  ): Promise<{ ok: boolean }> {
    const scope: OutageScope = { runtime, threadRuntime };
    const threadEntry = threadRuntime ? this.deps.threadSessions.get(threadRuntime.threadId) ?? null : null;
    const missing = this.getUnavailableModel(runtime, threadEntry);
    if (missing) {
      await this.reportModelUnavailable(
        scope,
        channelId,
        triggerMessageId,
        missing,
        `Model \`${missing}\` is missing from the Copilot model list.`,
        progressMessageId,
        actionKind,
      );
      return { ok: false };
    }
    if (actionKind === "nuke" && this.deps.config.nukeSummaryEnabled) {
      const summaryModel = this.deps.config.nukeSummaryModel || "claude-haiku-4.5";
      const catalog = this.getAvailableModelCatalog(runtime);
      if (catalog.length > 0 && !catalog.some((m) => m.toLowerCase() === summaryModel.toLowerCase())) {
        await this.reportModelUnavailable(
          scope,
          channelId,
          triggerMessageId,
          summaryModel,
          `Summary model \`${summaryModel}\` is missing from the Copilot model list.`,
          progressMessageId,
          "nuke",
        );
        return { ok: false };
      }
    }
    return { ok: true };
  }
}
