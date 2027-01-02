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

/** In thousands. Up to .6 is rounded down, and from .7 up. */
function formatCredits(credits: number): string {
  if (credits <= 0) return "–";
  const thousands = Math.floor((credits + 300) / 1_000);
  return thousands < 1_000 ? `${thousands}ℂ` : `${(credits / 1e6).toFixed(1)}M`;
}

/** Like ` 7ℂ` and `33ℂ`: all as wide as the longest one, so they line up. */
export function formatCreditsColumn(credits: readonly number[]): string[] {
  const texts = credits.map(formatCredits);
  const widest = Math.max(0, ...texts.map((text) => text.length));
  return texts.map((text) => text.padStart(widest));
}

/**
 * Always equally wide, so whatever follows lines up: how close it is to being summarized, then the cost factor and, if
 * given, the credits from `formatCreditsColumn`, like `██▋` `3× 33ℂ`. Those share a box, because Discord only draws so many per card.
 */
export function describeContext(context: SessionContext | undefined, credits?: string): string {
  const { tokens, summarizedAt, costFactor = null } = context ?? {};
  const bar = progressBar(tokens && summarizedAt ? tokens / summarizedAt : 0);
  const factor = costFactor === null ? null : Math.round(costFactor);
  const cost = factor === null ? " –" : `${factor > 9 ? "!" : factor}×`;
  // Discord could drop ordinary spaces at the start or end.
  return [bar, credits === undefined ? cost : `${cost} ${credits}`].map((part) => `\`${part.replaceAll(" ", "\u00a0")}\``).join(" ");
}
