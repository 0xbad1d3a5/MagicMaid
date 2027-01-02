import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { companyOf, modelTitle } from "./model-names.js";
import type { DiscordApplicationEmoji } from "../discord/rest-client.js";
import { atomicWriteFileSync } from "../core/fs-utils.js";
import { resolveAssetsPath } from "../core/paths.js";

export interface AppEmojiClient {
  listApplicationEmojis?: (applicationId: string) => Promise<DiscordApplicationEmoji[]>;
  createApplicationEmoji?: (
    applicationId: string,
    name: string,
    pngBytes: Uint8Array,
  ) => Promise<DiscordApplicationEmoji>;
  deleteApplicationEmoji?: (applicationId: string, emojiId: string) => Promise<void>;
}

export function resolveEmojiDir(): string {
  return resolveAssetsPath("emojis");
}

function effortIcon(effort: string | null | undefined): string {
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

function contextIcon(contextTier: string | null | undefined): string {
  const c = (contextTier ?? "").trim().toLowerCase();
  if (!c || c === "default") return "ctx_default";
  if (c === "long_context" || c === "long") return "ctx_long";
  if (c === "ultra" || c === "ultra_context") return "ctx_ultra";
  return "ctx_unknown";
}

/** Small capitals and raised digits, in the order of `NORMAL`. There are none for q and x. */
const NORMAL = "abcdefghijklmnoprstuvwyz0123456789.";
const SMALL = "ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢ⁰¹²³⁴⁵⁶⁷⁸⁹·";

/** "Opus 5.6" -> "ᴏᴘᴜꜱ⁵·⁶", which is narrow enough for phones and never breaks before the version. */
function smallTitle(title: string): string {
  return [...title.toLowerCase().replace(/ (?=\d)/g, "")].map((char) => SMALL[NORMAL.indexOf(char)] ?? char).join("");
}

export function formatModelBadge(options: {
  model: string | null | undefined;
  reasoningEffort?: string | null;
  contextTier?: string | null;
  emojiMap: ReadonlyMap<string, string>;
}): string {
  const coKey = companyOf(options.model).icon;
  const effKey = effortIcon(options.reasoningEffort);
  const ctxKey = contextIcon(options.contextTier);

  const co = options.emojiMap.get(coKey) ?? options.emojiMap.get("co_unknown");
  const eff = options.emojiMap.get(effKey) ?? options.emojiMap.get("eff_unknown");
  const ctx = options.emojiMap.get(ctxKey) ?? options.emojiMap.get("ctx_unknown");

  if (co && eff && ctx) {
    return `${co}${eff}${ctx} ${smallTitle(modelTitle(options.model))}`;
  }

  // Fallback when custom emojis haven't been synced (e.g. offline/tests)
  const parts = [options.model ?? "default", options.reasoningEffort, options.contextTier].filter(
    Boolean,
  );
  return `\`${parts.join(" · ")}\``;
}

/** Uploads the pictures in assets/emojis as Teto's own emojis, if they're new or changed. Returns all by name. */
export async function syncAppEmojis(options: {
  client: AppEmojiClient;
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

  const emojiDir = options.emojiDir ?? resolveEmojiDir();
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
