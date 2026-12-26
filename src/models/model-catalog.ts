import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { resolvePythonExecutable, resolvePythonHelperPath } from "../core/paths.js";

const execFileAsync = promisify(execFile);
const REFRESH_MS = 5 * 60_000;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;
/** Without a new one for this long, the list may be wrong. */
const RECENT_MS = 15 * 60_000;

export interface CopilotModel {
  id: string;
  /** Copilot capability type: chat, image, embeddings, completion, decisions, ... */
  type: string;
  /** Listed in Copilot's model picker (what `!model` can switch to). */
  picker: boolean;
  /** Copilot's own rating: powerful, versatile or lightweight. */
  category?: string;
  /** Reasoning efforts the model supports. */
  efforts?: string[];
}

/** Every model Copilot's API offers this account; null when they couldn't be listed. */
export async function fetchCopilotModels(options: { timeoutMs?: number; githubToken?: string } = {}): Promise<CopilotModel[] | null> {
  const scriptPath = resolvePythonHelperPath("fetch-copilot-models.py");
  if (!existsSync(scriptPath)) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(resolvePythonExecutable(), [scriptPath], {
      timeout: options.timeoutMs ?? 8_000,
      // The account that chats use.
      env: { ...process.env, ...(options.githubToken ? { COPILOT_GITHUB_TOKEN: options.githubToken } : {}) },
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    const parsed = JSON.parse(stdout.trim()) as { ok?: unknown; models?: unknown };
    if (parsed?.ok !== true || !Array.isArray(parsed.models)) {
      return null;
    }
    const models = parsed.models.filter((m: unknown): m is CopilotModel => {
      const r = m as Partial<CopilotModel> | null;
      return (
        typeof r?.id === "string" &&
        r.id.trim() !== "" &&
        typeof r.type === "string" &&
        typeof r.picker === "boolean"
      );
    });
    return models.length > 0 ? models : null;
  } catch {
    return null;
  }
}

/**
 * The models Copilot offers this account, for `!model` in every chat and for #status. It comes straight from Copilot's
 * API, so it doesn't need a Copilot process. Until it's loaded, for example without network, it keeps trying.
 */
export class ModelCatalog {
  private models: CopilotModel[] | null = null;
  private loadedAt = 0;
  private failures = 0;
  private loading: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    /** Null in tests that don't need it. */
    private readonly fetchModels: (() => Promise<CopilotModel[] | null>) | null,
    private readonly log: (message: string) => void,
  ) {}

  /** What can be selected, or nothing if it was never loaded. */
  get names(): string[] {
    return this.models ? ["auto", ...this.models.filter((m) => m.picker).map((m) => m.id)] : [];
  }

  /** Everything the API lists. Null if that isn't known, or hasn't been for a while. */
  async list(): Promise<CopilotModel[] | null> {
    if (!this.models) await this.load();
    return Date.now() - this.loadedAt < RECENT_MS ? this.models : null;
  }

  /** Loads it now, and keeps it up to date from then on. A list that was loaded before stays if this fails. */
  load(): Promise<void> {
    if (!this.fetchModels || this.stopped) return Promise.resolve();
    return (this.loading ??= this.update(this.fetchModels).finally(() => {
      this.loading = null;
    }));
  }

  private async update(fetchModels: () => Promise<CopilotModel[] | null>): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    const models = await fetchModels().catch(() => null);
    if (models) {
      if (this.failures > 0) this.log("The model list is loaded again.");
      this.failures = 0;
      this.models = models;
      this.loadedAt = Date.now();
    } else {
      if (this.failures === 0) this.log("The model list couldn't be loaded. Trying again until it works.");
      this.failures += 1;
    }
    if (this.stopped) return;
    const delay = models ? REFRESH_MS : Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (this.failures - 1));
    this.timer = setTimeout(() => void this.load(), delay);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
