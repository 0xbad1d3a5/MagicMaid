import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactToken } from "../config.js";

export interface ModelOutageState {
  favoredModel: string;
  reason: string;
  detectedAt: string;
  lastRefreshAttemptAt: number;
  restartAttempts: number;
  availableModels: string[];
  diagnosticModel: string | null;
  diagnosticSummary: string | null;
}

export const PREFERRED_DIAGNOSTIC_MODELS: readonly string[] = [
  "claude-opus-5.5",
  "claude-sonnet-5.5",
  "claude-sonnet-5",
  "gemini-4-neon",
  "gemini-4-argon",
  "gemini-4-hydrogen",
  "gemini-4-carbon",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-5.6-sol-fast",
  "gpt-5.6-luna",
  "gpt-5.3-codex",
  "claude-haiku-5.5",
  "claude-haiku-4.5",
  "gemini-3.8-flash",
  "mai-code-2",
  "mai-code-2-flash",
  "mai-code-1.1-flash",
  "grok-4.7",
  "grok-4.6",
  "auto",
];

const MODEL_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /requested model is not supported/i,
  /model\s+["'`]?[\w.:/-]*["'`]?\s+is\s+not\s+(?:supported|available|found|enabled)/i,
  /model_not_supported/i,
  /unsupported\s+model/i,
  /model(?:\s+["'`]?[\w.:/-]+["'`]?)?\s+is\s+(?:(?:currently|temporarily)\s+)?unavailable/i,
  /model\s+not\s+(?:found|available)/i,
  /unknown\s+model/i,
  /invalid\s+model/i,
  /no\s+such\s+model/i,
];

const ASSISTANT_ERROR_PREFIX_RE =
  /^(?:⚠️\s*)?(?:error:|execution failed:|copilot (?:cli|acp) failed|failed native model http request)/i;

/**
 * Returns true if an error message (from a thrown error or non-zero CLI exit) indicates
 * that the requested model is unsupported, missing from the catalog, or unavailable.
 */
export function isModelUnavailableError(text: string | null | undefined): boolean {
  if (!text) {
    return false;
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  return MODEL_UNAVAILABLE_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Stricter variant for assistant text output: only matches short error-shaped replies
 * (such as ACP returning `Error: Execution failed: 400 The requested model is not supported.`)
 * so normal conversational replies discussing model errors never falsely trigger outage mode.
 */
export function isModelUnavailableReplyText(text: string | null | undefined): boolean {
  if (!text) {
    return false;
  }
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) {
    return false;
  }
  if (!ASSISTANT_ERROR_PREFIX_RE.test(trimmed)) {
    return false;
  }
  return isModelUnavailableError(trimmed);
}

/**
 * Picks the highest-ranked available model for read-only model-issue diagnostics,
 * excluding the failed favored model(s). Prefers concrete models over `auto`.
 */
export function pickBestAvailableModel(
  availableModels: readonly string[],
  excludeModels: readonly (string | null | undefined)[] = [],
): string | null {
  const excluded = new Set(
    excludeModels
      .filter((m): m is string => Boolean(m && m.trim()))
      .map((m) => m.trim().toLowerCase()),
  );

  const uniqueAvailable: string[] = [];
  const byLower = new Map<string, string>();
  for (const raw of availableModels) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (excluded.has(lower) || byLower.has(lower)) continue;
    byLower.set(lower, trimmed);
    uniqueAvailable.push(trimmed);
  }

  if (uniqueAvailable.length === 0) {
    return null;
  }

  for (const preferred of PREFERRED_DIAGNOSTIC_MODELS) {
    const match = byLower.get(preferred.toLowerCase());
    if (match) {
      return match;
    }
  }

  const nonAuto = uniqueAvailable.find((m) => m.toLowerCase() !== "auto");
  return nonAuto ?? uniqueAvailable[0] ?? null;
}

const LOG_INTEREST_RE =
  /503|400|401|403|not supported|picker_models|unfiltered_models|server policy|managedSettings|model_count|model_http|invalid_request_error|Using default model/i;

/**
 * Reads recent relevant lines from Copilot CLI's `~/.copilot/logs` directory to aid
 * read-only model-outage diagnostics. Never throws.
 */
export function collectRecentCopilotLogDiagnostics(
  logsDir?: string,
  token?: string,
): string {
  const dir = logsDir ?? path.join(os.homedir(), ".copilot", "logs");
  if (!existsSync(dir)) {
    return "(no Copilot logs directory found)";
  }

  try {
    const entries = readdirSync(dir)
      .filter((name) => name.endsWith(".log"))
      .map((name) => {
        const fullPath = path.join(dir, name);
        try {
          const st = statSync(fullPath);
          return { name, fullPath, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((e): e is { name: string; fullPath: string; mtimeMs: number } => e !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 3);

    const snippets: string[] = [];
    let totalChars = 0;
    const MAX_CHARS = 3_200;

    for (const entry of entries) {
      let raw: string;
      try {
        raw = readFileSync(entry.fullPath, "utf8");
      } catch {
        continue;
      }
      const lines = raw.split(/\r?\n/);
      const matched = lines
        .filter((line) => LOG_INTEREST_RE.test(line))
        .slice(-10)
        .map((line) => redactToken(line.trim(), token).slice(0, 260));
      if (matched.length === 0) {
        continue;
      }
      const block = `--- ${entry.name} ---\n${matched.join("\n")}`;
      if (totalChars + block.length > MAX_CHARS && snippets.length > 0) {
        break;
      }
      snippets.push(block);
      totalChars += block.length;
    }

    return snippets.length > 0
      ? snippets.join("\n")
      : "(no model/policy errors found in recent Copilot logs)";
  } catch {
    return "(unable to read Copilot logs)";
  }
}

export function buildModelDiagnosticPrompt(options: {
  favoredModel: string;
  errorReason: string;
  restartAttempts: number;
  availableModels: readonly string[];
  logExcerpt: string;
}): string {
  const availableList =
    options.availableModels.length > 0 ? options.availableModels.join(", ") : "(none reported)";
  return [
    "You are diagnosing a GitHub Copilot model availability / policy issue for a Discord bridge.",
    "STRICT RULES:",
    "- ONLY diagnose why the favored model is unavailable. Do NOT answer any user chat or run any commands/tools.",
    "- Base your explanation strictly on the facts and log lines provided below.",
    "- Reply in 3 to 5 concise bullet points (under 850 characters total):",
    "  1) Most likely cause (e.g., GitHub Copilot backend 503 / shrunk model policy catalog vs invalid model config vs auth issue).",
    "  2) What the refreshed model catalog currently shows.",
    "  3) Recommended next action.",
    "",
    "<model_issue_context>",
    `Favored model: ${options.favoredModel}`,
    `Observed error: ${options.errorReason}`,
    `ACP restart attempts to refresh model policy: ${options.restartAttempts}`,
    `Currently visible models after restart (${options.availableModels.length}): ${availableList}`,
    "</model_issue_context>",
    "",
    "<recent_copilot_logs>",
    options.logExcerpt,
    "</recent_copilot_logs>",
  ].join("\n");
}
