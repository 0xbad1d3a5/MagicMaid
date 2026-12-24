import type { AcpScheduledContext } from "../acp/acp-daemon-protocol.js";
import type { AcpModelSettings, AcpPromptResult } from "../acp/copilot-acp.js";
import type { Chat, ChatRef, Person } from "../bridge/chat.js";
import type { Chats } from "../bridge/chats.js";
import { splitDiscordMessage } from "../replies/format.js";
import type { Outbox } from "../replies/outbox.js";
import {
  isModelUnavailableError,
  isModelUnavailableReplyText,
} from "./model-health.js";
import type { PersistedThreadSession } from "../bridge/store.js";
import { closestOption, type ModelOptions, type ModelOptionsStore } from "./model-options.js";
import {
  parseContextTier,
  parseReasoningEffort,
  VALID_CONTEXT_TIERS,
  VALID_REASONING_EFFORTS,
  type ContextTier,
  type CopilotBridgeConfig,
  type ReasoningEffort,
} from "../core/config.js";
import { MAX_MESSAGE_LENGTH } from "../discord/rest-client.js";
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

export interface ModelControllerDeps {
  readonly config: CopilotBridgeConfig;
  readonly chats: Chats;
  readonly threadSessions: ReadonlyMap<string, PersistedThreadSession>;
  readonly outbox: Outbox;
  /** Deletes Copilot CLI's disposable on-disk caches before a model-list refresh. */
  clearCopilotCaches(): void;
  saveSettings(): void;
  saveThreads(): void;
  modelDisplay(): ModelDisplay | undefined;
  modelOptions(): Pick<ModelOptionsStore, "get" | "refreshIfNeeded"> | undefined;
  redact(text: string): string;
  isStopped(): boolean;
  log(message: string): void;
}

const scopeOf = (chat: ChatRef) => (chat.thread ? "this thread" : "main chat");
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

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

  /** The settings a chat runs with. */
  settingsFor({ person, thread }: ChatRef): AcpModelSettings {
    if (thread?.model === undefined) return this.fitSettings(person.settings);
    const { reasoning_effort: effort, context_tier: tier } = thread;
    return this.fitSettings({
      model: thread.model,
      reasoningEffort: effort !== undefined ? effort : person.settings.reasoningEffort,
      contextTier: tier !== undefined ? tier : person.settings.contextTier,
    });
  }

  /** Copilot won't start a session with an option its model doesn't have, so use the closest one it does have. */
  private fitSettings(settings: AcpModelSettings): AcpModelSettings {
    const options = this.deps.modelOptions()?.get(settings.model);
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
    const options = this.deps.modelOptions()?.get(used.model);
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
  private freezeLegacyThreadModels(person: Person): void {
    let changed = false;
    for (const entry of this.deps.threadSessions.values()) {
      if (entry.owner_user_id === person.userId && entry.model === undefined) {
        this.setThreadSettings(entry, person.settings);
        changed = true;
      }
    }
    if (changed) this.deps.saveThreads();
  }

  private setThreadSettings(entry: PersistedThreadSession, settings: AcpModelSettings): void {
    entry.model = settings.model;
    entry.reasoning_effort = settings.reasoningEffort;
    entry.context_tier = settings.contextTier;
  }

  /** The models Copilot offers in this chat, or in any other one if its process hasn't said. */
  catalogFor({ person, thread }: ChatRef): string[] {
    const { chats } = this.deps;
    const main = chats.main(person.userId);
    const others = [...chats.people.keys()].map((id) => chats.main(id));
    for (const chat of [chats.ifOpen(person.userId, thread), main, ...others]) {
      const models = chat?.worker.getAvailableModels() ?? [];
      if (models.length > 0) return models;
    }
    return [];
  }

  /** The options Copilot offers for this chat's model, or all of them when its process hasn't said. */
  private getModelOptions(
    { person, thread }: ChatRef,
    model: string | null,
  ): { [K in keyof ModelOptions]: readonly string[] } {
    const remembered = this.deps.modelOptions()?.get(model);
    if (remembered) return remembered;
    const reported = this.deps.chats.ifOpen(person.userId, thread)?.worker.currentConfigOptions ?? [];
    const values = (id: string) =>
      (reported.find((o) => o.id === id)?.options ?? []).map((o) => (typeof o === "string" ? o : o.value));
    const known = model !== null && reported.some((o) => o.id === "model" && o.currentValue === model);
    return known
      ? { efforts: values("reasoning_effort"), contextTiers: values("contextTier") }
      : { efforts: VALID_REASONING_EFFORTS, contextTiers: VALID_CONTEXT_TIERS };
  }

  handleModelCommand(
    event: DiscordEventRecord,
    ref: ChatRef,
    text: string,
    reply: (text: string) => void,
  ): void {
    const { person, thread } = ref;
    const args = text.split(/\s+/).filter(Boolean);
    const scopeLabel = scopeOf(ref);
    const current = this.settingsFor(ref);
    const catalog = this.catalogFor(ref);
    void this.deps.modelOptions()?.refreshIfNeeded(catalog);

    if (args.length === 0) {
      const lines = [`**Copilot Model Settings (${scopeLabel})**`, ...this.describeSettings(current)];
      const modelLines = formatAvailableModelsList(catalog, current.model, this.deps.modelDisplay());
      if (modelLines.length > 0) {
        lines.push("", ...modelLines);
      }
      const options = this.getModelOptions(ref, current.model);
      lines.push(
        "",
        ...formatModelOptions(options.efforts, options.contextTiers, this.deps.modelDisplay()?.icons),
        "- `!model reset` · `!model refresh`",
      );
      reply(lines.join("\n").slice(0, 2000));
      return;
    }

    if (args.length === 1 && args[0].toLowerCase() === "refresh") {
      const chat = this.deps.chats.for(person.userId, thread);
      if (chat.busy || chat.queueLength > 0) {
        reply(`⏳ Model refresh queued — it will run after the current turn in ${scopeLabel} finishes.`);
      }
      chat.send({ kind: "refresh_models", event });
      return;
    }

    if (args.length === 1 && args[0].toLowerCase() === "reset") {
      if (thread) {
        this.setThreadSettings(thread, person.settings);
        this.deps.saveThreads();
        this.applyToThread(thread);
        this.deps.log(`[user:${person.userId}/thread:${thread.thread_id}] Reset thread model settings to user default`);
        const lines = [
          "Reset **this thread's** Copilot model settings to your user default (main chat):",
          ...this.describeSettings(this.settingsFor(ref)),
        ];
        reply(lines.join("\n"));
        return;
      }

      this.freezeLegacyThreadModels(person);
      const wanted = {
        model: this.deps.config.model ?? null,
        reasoningEffort: this.deps.config.reasoningEffort ?? null,
        contextTier: this.deps.config.contextTier ?? null,
      };
      this.changeMainSettings(person, this.fitSettings(wanted), false);
      this.deps.log(`[user:${person.userId}] Reset main chat (user default) model settings to environment defaults`);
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
    if (thread) {
      this.setThreadSettings(thread, next);
      this.deps.saveThreads();
      this.applyToThread(thread);
      this.deps.log(
        `[user:${person.userId}/thread:${thread.thread_id}] Updated thread model settings: model=${next.model}, reasoning_effort=${next.reasoningEffort ?? "default"}, context_tier=${next.contextTier ?? "default"}`,
      );
      const lines = [
        "Updated **this thread's** Copilot model settings (persisted):",
        ...this.describeSettings(wanted, resolvedNote),
      ];
      reply(lines.join("\n"));
      return;
    }

    this.freezeLegacyThreadModels(person);
    this.changeMainSettings(person, next, true);
    this.deps.log(
      `[user:${person.userId}] Updated main chat (user default) model settings: model=${next.model}, reasoning_effort=${next.reasoningEffort ?? "default"}, context_tier=${next.contextTier ?? "default"}`,
    );

    const lines = [
      "Updated **main chat** (and default for new threads; existing threads unchanged):",
      ...this.describeSettings(wanted, resolvedNote),
    ];
    reply(lines.join("\n"));
  }

  private changeMainSettings(person: Person, settings: AcpModelSettings, custom: boolean): void {
    person.settings = settings;
    person.hasCustomSettings = custom;
    this.deps.saveSettings();
    this.deps.chats.main(person.userId).send({ kind: "apply_settings" });
  }

  private hasNoEfforts(model: string | null): boolean {
    return this.deps.modelOptions()?.get(model)?.efforts.length === 0;
  }

  private applyToThread(entry: PersistedThreadSession): void {
    const { chats } = this.deps;
    const person = chats.main(entry.owner_user_id).person;
    // A closed thread starts with its new settings anyway, unless the old effort has to be cleared first.
    const needsClearing = this.hasNoEfforts(this.settingsFor({ person, thread: entry }).model);
    const chat = needsClearing ? chats.thread(entry) : chats.openThread(entry.thread_id);
    chat?.send({ kind: "apply_settings" });
  }

  /** Makes the chat's Copilot process use the chat's settings. */
  async applySettings(chat: Chat): Promise<void> {
    const { worker } = chat;
    const settings = this.settingsFor(chat);
    await worker.applyModelSettings(settings);
    if (!this.hasNoEfforts(settings.model)) return;
    // A saved session keeps its old effort when it resumes with a model that has none, and Copilot then
    // rejects every message. Selecting another model in between clears it for good.
    await worker.ensureReady(chat.sessionId);
    const other = worker.getAvailableModels().find((m) => m !== settings.model);
    if (!other) return;
    await worker.applyModelSettings({ model: other, reasoningEffort: null, contextTier: null });
    await worker.applyModelSettings(settings);
  }

  private selectedModel(chat: Chat): string | undefined {
    return chat.worker.currentConfigOptions.find((o) => o.id === "model" || o.category === "model")?.currentValue;
  }

  /** Confirms the chat's process offers and actually selected its model before a prompt runs. */
  async ensureSelected(chat: Chat, settings: AcpModelSettings): Promise<void> {
    const { worker } = chat;
    const model = settings.model;
    if (!model) return;
    if (!worker.connected) await worker.ensureReady(chat.sessionId);
    const catalog = worker.getAvailableModels();
    if (catalog.length && !catalog.some((m) => m.trim().toLowerCase() === model.toLowerCase())) {
      throw new Error(`Model "${model}" is not available in this chat's Copilot catalog.`);
    }

    // A persisted change can predate the current bridge's attachment to a warm worker.
    const selected = this.selectedModel(chat);
    if (selected && selected !== model) {
      await worker.applyModelSettings(settings);
      if (this.selectedModel(chat) !== model) {
        throw new Error(`Copilot did not switch this chat to "${model}". Try \`!model refresh\`.`);
      }
    }
  }

  /** Runs a scheduled prompt with the chat's model, or with `auto` if that model isn't available. */
  async runScheduledPrompt(options: {
    chat: Chat;
    context: AcpScheduledContext;
    settings: AcpModelSettings;
    attempt: () => Promise<AcpPromptResult>;
    canRetry: () => boolean;
    beforeFallback: () => Promise<void>;
  }): Promise<AcpPromptResult> {
    const { chat, context, settings, attempt, canRetry } = options;
    const { worker } = chat;
    const preferred = settings.model;
    const selected = () => this.selectedModel(chat);
    const missing = () => {
      const catalog = worker.getAvailableModels();
      return preferred && catalog.length > 0 &&
        !catalog.some((m) => m.toLowerCase() === preferred.toLowerCase());
    };

    let restore = false;
    try {
      try {
        if (preferred) {
          // A removed --model can prevent a cold worker from starting at all.
          if ((!worker.connected && preferred !== "auto") || missing()) {
            restore = true;
            await worker.applyModelSettings({ ...settings, model: null });
            if (worker.connected) await worker.restart(chat.sessionId);
            else await worker.ensureReady(chat.sessionId);
          }
          if (missing()) throw new Error(`Model "${preferred}" is not available.`);
          if (restore || selected() !== preferred) {
            await worker.applyModelSettings(settings);
            restore = false;
            if (selected() && selected() !== preferred) {
              throw new Error(`Model "${preferred}" is not available.`);
            }
          }
        }
        const result = await attempt();
        if (preferred === "auto" || result.timedOut || result.cancelled || !canRetry() ||
            !isModelUnavailableReplyText(result.text)) {
          return result;
        }
      } catch (err) {
        if (preferred === "auto" || !canRetry() || !isModelUnavailableError(errorText(err))) throw err;
      }

      await options.beforeFallback();
      context.fallbackFrom = preferred ?? "CLI default";
      context.previousModel = selected();
      restore = true;
      await worker.applyModelSettings({ ...settings, model: "auto" });
      await worker.ensureReady(worker.currentSessionId ?? chat.sessionId);
      // ACP can silently ignore an unsupported config option.
      if (selected() !== "auto") {
        throw new Error("Copilot could not select the `auto` fallback.");
      }
      return await attempt();
    } finally {
      if (restore && !this.deps.isStopped()) await this.restoreScheduledModel(chat, settings, context);
    }
  }

  async restoreScheduledModel(chat: Chat, settings: AcpModelSettings, context: AcpScheduledContext): Promise<void> {
    try {
      const { worker } = chat;
      // Restore the actual selection too if ACP cannot select the saved preference.
      if (context.previousModel && context.previousModel !== settings.model) {
        await worker.applyModelSettings({ ...settings, model: context.previousModel });
      }
      await worker.applyModelSettings(settings);
    } catch (err) {
      this.deps.log(`Could not restore model after schedule ${context.taskId}: ${this.deps.redact(String(err))}`);
    }
  }

  /** Restarts the chat's process once so it fetches Copilot's model list live. */
  async refreshCatalog(chat: Chat): Promise<{ availableModels: string[]; lastError: string | null }> {
    // Copilot CLI caches account info and enterprise settings on disk; drop them so nothing is stale.
    this.deps.clearCopilotCaches();
    try {
      const { sessionId, availableModels } = await chat.worker.restart(chat.sessionId);
      chat.useSession(sessionId);
      this.deps.log(`${chat.label} Model list refreshed: ${availableModels.length} model(s) visible`);
      return { availableModels, lastError: null };
    } catch (err) {
      const lastError = this.deps.redact(errorText(err)).slice(0, 260);
      this.deps.log(`${chat.label} Model list refresh failed: ${lastError}`);
      return { availableModels: [], lastError };
    }
  }

  /** The chat's model when Copilot's current list for that chat doesn't include it. */
  getUnavailableModel(ref: ChatRef): string | null {
    const { model } = this.settingsFor(ref);
    if (!model) return null;
    const catalog = this.catalogFor(ref);
    const listed = catalog.some((m) => m.trim().toLowerCase() === model.toLowerCase());
    return catalog.length > 0 && !listed ? model : null;
  }

  /** Explains why the chat's model can't run and what's available. Nothing is retried or remembered. */
  async reportModelUnavailable(
    chat: Chat,
    channelId: string,
    triggerMessageId: string,
    favoredModel: string,
    reason: string,
    progressMessageId: string | null,
    actionKind: "chat" | "nuke",
  ): Promise<void> {
    const scopeLabel = scopeOf(chat);
    const cleanReason = this.deps.redact(reason).slice(0, 220);
    chat.lastError = `Model unavailable (${favoredModel}): ${cleanReason}`;
    this.deps.log(`${chat.label} Model ${favoredModel} unavailable: ${cleanReason}`);

    const notRun =
      actionKind === "nuke" ? "`!nuke` was **not** run (channel untouched)" : "nothing was run";
    const modelLines = formatAvailableModelsList(this.catalogFor(chat), null, this.deps.modelDisplay());
    const text = [
      `⚠️ **\`${favoredModel}\` isn't available in ${scopeLabel}**, so ${notRun}.`,
      "- Copilot isn't offering this model to this account right now (policy change or retirement).",
      `- Error: \`${cleanReason.replace(/`/g, "").slice(0, 180)}\``,
      "",
      ...(modelLines.length > 0 ? modelLines : ["**Available Models:** _none reported_"]),
      "",
      "Switch with `!model <name>` and resend, or run `!model refresh` to re-check the list.",
    ].join("\n");
    await this.deps.outbox.owed.post({
      id: `unavailable:${triggerMessageId}`, channelId, replyTo: triggerMessageId, temporaryMessageId: progressMessageId, text,
    }).tried;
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
      if (await this.deps.outbox.edit(channelId, statusMessageId, chunks[0])) {
        start = 1;
      }
    }
    for (let i = start; i < chunks.length; i++) {
      await this.deps.outbox.send(channelId, chunks[i], i === 0 ? triggerMessageId : undefined);
    }
  }

  /** `!model refresh` */
  async refreshModels(chat: Chat, event: DiscordEventRecord): Promise<void> {
    const { person, thread } = chat;
    const scopeLabel = scopeOf(chat);
    const current = this.settingsFor(chat);
    const statusMessageId = await this.deps.outbox.send(
      event.channel_id, `🔄 Refreshing the Copilot model list for ${scopeLabel}…`, event.id,
    );
    const refresh = await this.refreshCatalog(chat);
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

    chat.lastError = null;

    const lines = [
      `🔄 **Refreshed the Copilot model list** for ${scopeLabel}.`,
      isMissing(current.model)
        ? `- ⚠️ Current model \`${current.model}\` is **not available** — switch with \`!model <name>\`.`
        : `- Current model: \`${current.model ?? "CLI default"}\` ✅`,
    ];

    const stale: string[] = [];
    if (thread && isMissing(person.settings.model)) {
      stale.push(`main chat → \`${person.settings.model}\``);
    }
    for (const entry of this.deps.threadSessions.values()) {
      if (entry.owner_user_id !== person.userId || entry.archived || entry === thread) continue;
      const { model } = this.settingsFor({ person, thread: entry });
      if (isMissing(model)) stale.push(`<#${entry.thread_id}> → \`${model}\``);
    }
    if (stale.length > 0) {
      lines.push(`- ⚠️ Also set to unavailable models: ${stale.join(" · ")}`);
    }

    lines.push("", ...formatAvailableModelsList(refresh.availableModels, current.model, this.deps.modelDisplay()));
    await this.replaceStatusMessage(event.channel_id, event.id, statusMessageId, lines.join("\n"));
  }

  /** Runs before every non-scheduled prompt and `!nuke`. If the model is gone, says so and returns false. */
  async checkAvailable(chat: Chat, channelId: string, triggerMessageId: string, actionKind: "chat" | "nuke"): Promise<boolean> {
    const report = (model: string, what: string) =>
      this.reportModelUnavailable(
        chat, channelId, triggerMessageId, model, `${what} \`${model}\` is missing from the Copilot model list.`, null, actionKind,
      );
    const missing = this.getUnavailableModel(chat);
    if (missing) {
      await report(missing, "Model");
      return false;
    }
    if (actionKind === "nuke" && this.deps.config.nukeSummaryEnabled) {
      const summaryModel = this.deps.config.nukeSummaryModel || "claude-haiku-4.5";
      const catalog = this.catalogFor(chat);
      if (catalog.length > 0 && !catalog.some((m) => m.toLowerCase() === summaryModel.toLowerCase())) {
        await report(summaryModel, "Summary model");
        return false;
      }
    }
    return true;
  }
}
