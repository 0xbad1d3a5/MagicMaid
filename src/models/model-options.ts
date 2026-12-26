import { readFileSync } from "node:fs";
import type { AcpClientLike } from "../acp/acp-daemon-protocol.js";
import { VALID_CONTEXT_TIERS, VALID_REASONING_EFFORTS, type ContextTier, type ReasoningEffort } from "../core/config.js";
import { atomicWriteFileSync } from "../core/fs-utils.js";

export interface ModelOptions {
  efforts: ReasoningEffort[];
  contextTiers: ContextTier[];
}

const MAX_AGE_MS = 24 * 60 * 60_000;

/** The wanted option if supported, otherwise the next lower one, or the lowest if there is none below. */
export function closestOption<T extends string>(wanted: T | null, supported: readonly T[], order: readonly T[]): T | null {
  if (wanted === null || supported.includes(wanted)) return wanted;
  const ranked = order.filter((o) => supported.includes(o));
  return ranked.filter((o) => order.indexOf(o) < order.indexOf(wanted)).at(-1) ?? ranked[0] ?? null;
}

/** Copilot only reports the options of the selected model, so this selects each one in turn. Runs no prompt. */
export async function readModelOptions(client: AcpClientLike): Promise<Record<string, ModelOptions>> {
  await client.ensureReady(null);
  const result: Record<string, ModelOptions> = {};
  for (const model of client.getAvailableModels()) {
    await client.applyModelSettings({ model, reasoningEffort: null, contextTier: null });
    const reported = client.currentConfigOptions;
    if (reported.find((o) => o.id === "model")?.currentValue !== model) continue;
    const values = (id: string) =>
      (reported.find((o) => o.id === id)?.options ?? []).map((o) => (typeof o === "string" ? o : o.value));
    result[model] = {
      efforts: VALID_REASONING_EFFORTS.filter((e) => values("reasoning_effort").includes(e)),
      contextTiers: VALID_CONTEXT_TIERS.filter((t) => values("contextTier").includes(t)),
    };
  }
  return result;
}

/** Remembers which options each model has. */
export class ModelOptionsStore {
  private models: Record<string, ModelOptions> = {};
  private checkedAt = 0;
  private reading = false;
  /** Models without options at the last read, so they aren't looked for every time. */
  private notFound: readonly string[] = [];

  constructor(
    private readonly file: string,
    private readonly read: () => Promise<Record<string, ModelOptions>>,
    private readonly log: (message: string) => void,
  ) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { checkedAt: number; models: Record<string, ModelOptions> };
      this.models = saved.models;
      this.checkedAt = saved.checkedAt;
    } catch {
      // Not read yet.
    }
  }

  get(model: string | null): ModelOptions | undefined {
    return model !== null && Object.hasOwn(this.models, model) ? this.models[model] : undefined;
  }

  /** Reads the options again in the background if a model is missing or a day has passed. */
  async refreshIfNeeded(catalog: readonly string[]): Promise<void> {
    if (this.reading || catalog.length === 0) return;
    if (Date.now() - this.checkedAt < MAX_AGE_MS && catalog.every((m) => this.get(m) || this.notFound.includes(m))) return;
    this.reading = true;
    try {
      const models = await this.read();
      if (Object.keys(models).length === 0) return;
      this.models = models;
      this.notFound = catalog.filter((m) => !this.get(m));
      this.checkedAt = Date.now();
      atomicWriteFileSync(this.file, `${JSON.stringify({ checkedAt: this.checkedAt, models }, null, 2)}\n`);
      this.log(`Read the options of ${Object.keys(models).length} models`);
    } catch (err) {
      this.log(`Couldn't read the model options: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.reading = false;
    }
  }
}
