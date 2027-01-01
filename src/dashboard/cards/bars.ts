import type { SessionContext } from "../session-context.js";

const CONTEXT_WIDTH = 3;
/** A character filled from the left, by eighths. */
const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

export function renderUsageBar(percentUsed: number, width = 10): string {
  const clamped = Math.min(100, Math.max(0, percentUsed));
  const filled = Math.round((clamped / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

/** Discord shows code in a grey box, which is the empty part of the bar. */
function progressBar(share: number): string {
  const filled = Math.min(CONTEXT_WIDTH * 8, Math.ceil(share * CONTEXT_WIDTH * 8));
  return ("█".repeat(Math.floor(filled / 8)) + EIGHTHS[filled % 8]).padEnd(CONTEXT_WIDTH);
}

/** At most 4 characters, like `87`, `1.2k` or `156k`, and padded to that. */
function formatCredits(credits: number): string {
  const text =
    credits < 0.5 ? "–"
    : credits < 999.5 ? credits.toFixed(0)
    : credits < 9_950 ? `${(credits / 1e3).toFixed(1)}k`
    : credits < 999_500 ? `${(credits / 1e3).toFixed(0)}k`
    : `${(credits / 1e6).toFixed(1)}M`;
  return text.padStart(4);
}

/**
 * Always equally wide, so whatever follows lines up: how close it is to being summarized, then the cost factor and, if
 * given, the credits, like `██▋` `3× 1.2k`. Those share a box, because Discord only draws so many per card.
 */
export function describeContext(context: SessionContext | undefined, credits?: number): string {
  const { tokens, summarizedAt, costFactor = null } = context ?? {};
  const bar = progressBar(tokens && summarizedAt ? tokens / summarizedAt : 0);
  const factor = costFactor === null ? null : Math.round(costFactor);
  const cost = factor === null ? " –" : `${factor > 9 ? "!" : factor}×`;
  // Discord could drop ordinary spaces at the start or end.
  return [bar, credits === undefined ? cost : `${cost} ${formatCredits(credits)}`].map((part) => `\`${part.replaceAll(" ", "\u00a0")}\``).join(" ");
}
