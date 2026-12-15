import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync } from "./bridge-store.js";
import type { DiscordApplicationEmoji } from "./discord.js";

export interface ModelEmojiDiscordClient {
  listApplicationEmojis?: (applicationId: string) => Promise<DiscordApplicationEmoji[]>;
  createApplicationEmoji?: (
    applicationId: string,
    name: string,
    pngBytes: Uint8Array,
  ) => Promise<DiscordApplicationEmoji>;
  deleteApplicationEmoji?: (applicationId: string, emojiId: string) => Promise<void>;
}

export const MODEL_EMOJI_KEYS = [
  "co_gemini",
  "co_claude",
  "co_openai",
  "co_grok",
  "co_mai",
  "co_unknown",
  "eff_none",
  "eff_minimal",
  "eff_low",
  "eff_medium",
  "eff_high",
  "eff_xhigh",
  "eff_max",
  "eff_unknown",
  "ctx_default",
  "ctx_long",
  "ctx_ultra",
  "ctx_unknown",
] as const;

export type ModelEmojiKey = (typeof MODEL_EMOJI_KEYS)[number];

export function resolveModelEmojiDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..", "assets", "emojis");
}

export function detectCompanyEmojiKey(model: string | null | undefined): ModelEmojiKey {
  const m = (model ?? "").trim().toLowerCase();
  if (!m) return "co_unknown";
  if (m.startsWith("gemini") || m.includes("gemini-")) return "co_gemini";
  if (m.startsWith("claude") || m.includes("claude-")) return "co_claude";
  if (
    m.startsWith("gpt") ||
    m.startsWith("o1") ||
    m.startsWith("o3") ||
    m.startsWith("o4") ||
    m.startsWith("codex")
  ) {
    return "co_openai";
  }
  if (m.startsWith("grok")) return "co_grok";
  if (m.startsWith("mai")) return "co_mai";
  return "co_unknown";
}

export function detectEffortEmojiKey(effort: string | null | undefined): ModelEmojiKey {
  const e = (effort ?? "").trim().toLowerCase();
  if (e === "none") return "eff_none";
  if (e === "minimal") return "eff_minimal";
  if (e === "low") return "eff_low";
  if (e === "medium") return "eff_medium";
  if (e === "high") return "eff_high";
  if (e === "xhigh") return "eff_xhigh";
  if (e === "max") return "eff_max";
  return "eff_unknown";
}

export function detectContextEmojiKey(contextTier: string | null | undefined): ModelEmojiKey {
  const c = (contextTier ?? "").trim().toLowerCase();
  if (!c || c === "default") return "ctx_default";
  if (c === "long_context" || c === "long") return "ctx_long";
  if (c === "ultra" || c === "ultra_context") return "ctx_ultra";
  return "ctx_unknown";
}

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

export function formatModelBadge(options: {
  model: string | null | undefined;
  reasoningEffort?: string | null;
  contextTier?: string | null;
  emojiMap: ReadonlyMap<string, string>;
}): string {
  const shortName = shortenModelName(options.model);
  const coKey = detectCompanyEmojiKey(options.model);
  const effKey = detectEffortEmojiKey(options.reasoningEffort);
  const ctxKey = detectContextEmojiKey(options.contextTier);

  const co = options.emojiMap.get(coKey) ?? options.emojiMap.get("co_unknown");
  const eff = options.emojiMap.get(effKey) ?? options.emojiMap.get("eff_unknown");
  const ctx = options.emojiMap.get(ctxKey) ?? options.emojiMap.get("ctx_unknown");

  if (co && eff && ctx) {
    return `${co}${eff}${ctx} **${shortName}**`;
  }

  // Fallback when custom emojis haven't been synced (e.g. offline/tests)
  const parts = [options.model ?? "default", options.reasoningEffort, options.contextTier].filter(
    Boolean,
  );
  return `\`${parts.join(" · ")}\``;
}

export async function syncModelApplicationEmojis(options: {
  client: ModelEmojiDiscordClient;
  applicationId: string;
  emojiDir?: string;
  hashFilePath?: string;
  onLog?: (message: string) => void;
}): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const { client, applicationId, hashFilePath, onLog } = options;
  if (!client.listApplicationEmojis || !client.createApplicationEmoji || !applicationId) {
    return result;
  }

  const emojiDir = options.emojiDir ?? resolveModelEmojiDir();
  if (!existsSync(emojiDir)) {
    return result;
  }

  let savedHashes: Record<string, string> = {};
  if (hashFilePath && existsSync(hashFilePath)) {
    try {
      const parsed = JSON.parse(readFileSync(hashFilePath, "utf8")) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed ?? {})) {
        if (typeof v === "string") savedHashes[k] = v;
      }
    } catch {
      savedHashes = {};
    }
  }

  const existing = await client.listApplicationEmojis(applicationId);
  const existingByName = new Map(existing.map((e) => [e.name, e.id]));
  for (const e of existing) {
    result.set(e.name, `<:${e.name}:${e.id}>`);
  }

  const pngFiles = readdirSync(emojiDir)
    .filter((f) => f.toLowerCase().endsWith(".png"))
    .sort();

  let uploaded = 0;
  let replaced = 0;
  const nextHashes: Record<string, string> = { ...savedHashes };

  for (const file of pngFiles) {
    const name = path.basename(file, path.extname(file));
    const bytes = readFileSync(path.join(emojiDir, file));
    const sha = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const existingId = existingByName.get(name);
    const hashChanged = Boolean(existingId && hashFilePath && savedHashes[name] !== sha);

    if (existingId && !hashChanged) {
      nextHashes[name] = sha;
      continue;
    }

    try {
      if (existingId && hashChanged && client.deleteApplicationEmoji) {
        await client.deleteApplicationEmoji(applicationId, existingId);
        replaced++;
      } else if (existingId && !client.deleteApplicationEmoji) {
        nextHashes[name] = sha;
        continue;
      }
      const created = await client.createApplicationEmoji(applicationId, name, bytes);
      result.set(created.name, `<:${created.name}:${created.id}>`);
      nextHashes[name] = sha;
      uploaded++;
    } catch (err) {
      onLog?.(
        `Failed to upload application emoji ${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (hashFilePath) {
    try {
      atomicWriteFileSync(hashFilePath, `${JSON.stringify(nextHashes, null, 2)}\n`);
    } catch {
      // Ignore hash persistence errors
    }
  }

  if (uploaded > 0) {
    onLog?.(
      `Synced ${uploaded} Discord application emoji(s) (${replaced} replaced, ${result.size} total available)`,
    );
  }
  return result;
}
