import { readSessionStore, resolveSessionStoreDbPath } from "./copilot-usage.js";

/** Copilot usually summarizes chats with 1M context at about this size. */
const FULL_TOKENS = 770_000;
const BAR_WIDTH = 3;
/** A character filled from the left, by eighths. */
const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

/** How big a Copilot conversation is, which is sent again with every step. */
export interface SessionContext {
  /** Null right after Copilot summarized it, until its next step. */
  tokens: number | null;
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

/** From Copilot's own records. Sessions without any are left out. Uses an index, so it's quick. */
export async function readSessionContexts(
  sessionIds: readonly string[],
  dbPath = resolveSessionStoreDbPath(),
): Promise<Map<string, SessionContext>> {
  const contexts = new Map<string, SessionContext>();
  await readSessionStore(dbPath, (db) => {
    // Helpers have conversations of their own.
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
        costFactor: costFactor(lastDay.all(id) as unknown as { prices: string }[]),
      });
    }
  });
  return contexts;
}

/** Discord shows code in a grey box, which is the empty part of the bar. */
function contextBar(tokens: number): string {
  const filled = Math.min(BAR_WIDTH * 8, Math.ceil((tokens / FULL_TOKENS) * BAR_WIDTH * 8));
  return ("█".repeat(Math.floor(filled / 8)) + EIGHTHS[filled % 8]).padEnd(BAR_WIDTH);
}

/** Always equally wide, so whatever follows lines up: a bar for the size, then the cost factor, like `██▋` `3×`. */
export function describeContext(context: SessionContext | undefined): string {
  const { tokens, costFactor = null } = context ?? {};
  const factor = costFactor === null ? null : Math.round(costFactor);
  const cost = factor === null ? " –" : `${factor > 9 ? "!" : factor}×`;
  // Discord could drop ordinary spaces at the start or end.
  return [contextBar(tokens ?? 0), cost].map((part) => `\`${part.replaceAll(" ", "\u00a0")}\``).join(" ");
}

export const CONTEXT_LEGEND = `-# Context size (a full bar is ${FULL_TOKENS / 1_000}k) and how many times more its input cost than if all of it was cached (last 24 hours, ! is over 9)`;
