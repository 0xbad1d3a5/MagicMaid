import { readSessionStore, resolveSessionStoreDbPath } from "./copilot-usage.js";

const RECENT_STEPS = 50;

/** How big a Copilot conversation is, which is sent again with every step. */
export interface SessionContext {
  /** Null right after Copilot summarized it, until its next step. */
  tokens: number | null;
  /** How much of the last steps' input came from the cache, from 0 to 1. */
  cached: number | null;
}

interface Step {
  initiator: string | null;
  input: number;
  output: number;
  cached: number;
}

/** From Copilot's own records. Sessions without any are left out. Uses an index, so it only takes a few milliseconds. */
export async function readSessionContexts(
  sessionIds: readonly string[],
  dbPath = resolveSessionStoreDbPath(),
): Promise<Map<string, SessionContext>> {
  const contexts = new Map<string, SessionContext>();
  await readSessionStore(dbPath, (db) => {
    // Helpers have conversations of their own.
    const latest = db.prepare(
      `SELECT initiator, input_tokens AS input, COALESCE(output_tokens, 0) AS output, COALESCE(cache_read_tokens, 0) AS cached
       FROM assistant_usage_events
       WHERE session_id = ? AND COALESCE(agent_id, '') = '' AND input_tokens > 0
       ORDER BY id DESC LIMIT ${RECENT_STEPS}`,
    );
    for (const id of new Set(sessionIds)) {
      const rows = latest.all(id) as unknown as Step[];
      if (rows.length === 0) continue;
      const steps = rows.filter((row) => row.initiator !== "compaction");
      const input = steps.reduce((sum, step) => sum + step.input, 0);
      contexts.set(id, {
        tokens: rows[0].initiator === "compaction" ? null : rows[0].input + rows[0].output,
        cached: input > 0 ? steps.reduce((sum, step) => sum + step.cached, 0) / input : null,
      });
    }
  });
  return contexts;
}

/** ` · `720k` · `98%``, or nothing while it isn't known. */
export function describeContext(context: SessionContext | undefined): string {
  if (!context) return "";
  const size = context.tokens === null ? [] : [context.tokens >= 999_500 ? `${(context.tokens / 1e6).toFixed(1)}M` : `${Math.round(context.tokens / 1_000)}k`];
  const cached = context.cached === null ? [] : [`${Math.round(context.cached * 100)}%`];
  return [...size, ...cached].map((text) => ` · \`${text}\``).join("");
}

export const CONTEXT_LEGEND = `-# Context size · share read from cache (last ${RECENT_STEPS} steps) · last used`;
