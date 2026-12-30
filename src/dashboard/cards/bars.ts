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

/** Always equally wide, so whatever follows lines up: how close it is to being summarized, then the cost factor, like `██▋` `3×`. */
export function describeContext(context: SessionContext | undefined): string {
  const { tokens, summarizedAt, costFactor = null } = context ?? {};
  const bar = progressBar(tokens && summarizedAt ? tokens / summarizedAt : 0);
  const factor = costFactor === null ? null : Math.round(costFactor);
  const cost = factor === null ? " –" : `${factor > 9 ? "!" : factor}×`;
  // Discord could drop ordinary spaces at the start or end.
  return [bar, cost].map((part) => `\`${part.replaceAll(" ", "\u00a0")}\``).join(" ");
}
