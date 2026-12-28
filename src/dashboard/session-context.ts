import { open } from "node:fs/promises";
import path from "node:path";
import { resolveCopilotSessionStateDir } from "../acp/session-prune.js";
import { readSessionStore, resolveSessionStoreDbPath } from "./copilot-usage.js";

/** Copilot summarizes a chat once it fills this much of its limit. */
const SUMMARY_SHARE = 0.8;
/** Logs can be hundreds of MB, but every step writes the limit. The second size is for big tool results after it. */
const LOG_TAIL_BYTES = [256 * 1024, 4 * 1024 * 1024];
const BAR_WIDTH = 3;
/** A character filled from the left, by eighths. */
const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

/** How big a Copilot conversation is, which is sent again with every step. */
export interface SessionContext {
  /** Null right after Copilot summarized it, until its next step. */
  tokens: number | null;
  /** The size at which Copilot summarizes it, which depends on the model and context option. Null if unknown. */
  summarizedAt: number | null;
  /**
   * How many times more the last day's input cost than if all of it came from the cache. Null without any.
   * New text is never cached, so a chat in use stays a little above 1.
   */
  costFactor: number | null;
}

interface TokenPrice {
  tokenType: string;
  tokenCount: number;
  costPerBatch: number;
  batchSize: number;
}

/** Uses the price of every step, because models charge differently for what isn't cached. */
function costFactor(steps: readonly { prices: string }[]): number | null {
  let paid = 0;
  let cached = 0;
  for (const { prices } of steps) {
    const input = (JSON.parse(prices) as TokenPrice[]).filter(({ tokenType }) => tokenType !== "output");
    const cacheRead = input.find(({ tokenType }) => tokenType === "cache_read");
    if (!cacheRead) continue;
    for (const { tokenCount, costPerBatch, batchSize } of input) {
      paid += (tokenCount * costPerBatch) / batchSize;
      cached += (tokenCount * cacheRead.costPerBatch) / cacheRead.batchSize;
    }
  }
  return cached > 0 ? paid / cached : null;
}

/** The most tokens Copilot allowed in the chat's last step, from the end of its log. */
async function readTokenLimit(logPath: string): Promise<number | null> {
  const log = await open(logPath).catch(() => null);
  if (!log) return null;
  try {
    const { size } = await log.stat();
    for (const length of LOG_TAIL_BYTES) {
      const start = Math.max(0, size - length);
      const { buffer, bytesRead } = await log.read({ buffer: Buffer.alloc(size - start), position: start });
      for (const line of buffer.toString("utf8", 0, bytesRead).split("\n").reverse()) {
        const limit = line.includes('"session.usage_record"') ? tokenLimitOf(line) : null;
        if (limit) return limit;
      }
      if (start === 0) break;
    }
    return null;
  } catch {
    return null;
  } finally {
    await log.close();
  }
}

function tokenLimitOf(line: string): number | null {
  try {
    const { type, data } = JSON.parse(line) as { type?: string; data?: { usage?: { interactionType?: string; maxPromptTokens?: number } } };
    // Helpers have conversations of their own.
    const own = type === "session.usage_record" && data?.usage?.interactionType === "conversation-agent";
    return own ? (data.usage?.maxPromptTokens ?? null) : null;
  } catch {
    return null; // The first line is usually cut off.
  }
}

/** From Copilot's own records. Sessions without any are left out. Uses an index, so it's quick. */
export async function readSessionContexts(
  sessionIds: readonly string[],
  dbPath = resolveSessionStoreDbPath(),
  sessionStateDir = resolveCopilotSessionStateDir(),
): Promise<Map<string, SessionContext>> {
  const contexts = new Map<string, SessionContext>();
  await readSessionStore(dbPath, (db) => {
    const own = "FROM assistant_usage_events WHERE session_id = ? AND COALESCE(agent_id, '') = '' AND input_tokens > 0";
    const latest = db.prepare(
      `SELECT initiator, input_tokens + COALESCE(output_tokens, 0) AS tokens ${own} ORDER BY id DESC LIMIT 1`,
    );
    const lastDay = db.prepare(
      `SELECT token_details_json AS prices ${own} AND COALESCE(initiator, '') <> 'compaction'
         AND token_details_json IS NOT NULL AND julianday(created_at) >= julianday('now', '-1 day')`,
    );
    for (const id of new Set(sessionIds)) {
      const last = latest.get(id) as { initiator: string | null; tokens: number } | undefined;
      if (!last) continue;
      contexts.set(id, {
        tokens: last.initiator === "compaction" ? null : last.tokens,
        summarizedAt: null,
        costFactor: costFactor(lastDay.all(id) as unknown as { prices: string }[]),
      });
    }
  });
  await Promise.all([...contexts].map(async ([id, context]) => {
    const limit = await readTokenLimit(path.join(sessionStateDir, id, "events.jsonl"));
    if (limit) context.summarizedAt = limit * SUMMARY_SHARE;
  }));
  return contexts;
}

/** Discord shows code in a grey box, which is the empty part of the bar. */
function progressBar(share: number): string {
  const filled = Math.min(BAR_WIDTH * 8, Math.ceil(share * BAR_WIDTH * 8));
  return ("█".repeat(Math.floor(filled / 8)) + EIGHTHS[filled % 8]).padEnd(BAR_WIDTH);
}

/** Always equally wide, so whatever follows lines up: how close it is to being summarized, then the cost factor, like `██▋` `3×`. */
export function describeContext(context: SessionContext | undefined): string {
  const { tokens, summarizedAt, costFactor = null } = context ?? {};
  const bar = progressBar(tokens && summarizedAt ? tokens / summarizedAt : 0);
  const factor = costFactor === null ? null : Math.round(costFactor);
  const cost = factor === null ? " –" : `${factor > 9 ? "!" : factor}×`;
  // Discord could drop ordinary spaces at the start or end.
  return [bar, cost].map((part) => `\`${part.replaceAll(" ", "\u00a0")}\``).join(" ");
}

export const CONTEXT_LEGEND = "-# How close a chat is to being summarized, and how many times more its input cost than if all of it was cached (last 24 hours, ! is over 9)";
