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

/** Double bars above and below the character before them. They take up no room of their own. */
const ROUNDED_DOWN = "\u033f";
const ROUNDED_UP = "\u0333";

/** Whole thousands. The last digit has a bar above it if it's really up to 0.5 more, or below it if it's a bit less. */
function formatThousands(credits: number): string {
  const tenths = Math.round(credits / 100);
  const whole = Math.floor(tenths / 10);
  const rest = tenths % 10;
  // Any use at all is more than 0k.
  if (rest === 0 && whole > 0) return `${whole}k`;
  return rest <= 5 ? `${whole}${ROUNDED_DOWN}k` : `${whole + 1}${ROUNDED_UP}k`;
}

/** At most 4 characters, like `7k` or `156k`, and padded to that. */
function formatCredits(credits: number): string {
  const text =
    credits < 0.5 ? "–"
    : credits < 999_500 ? formatThousands(credits)
    : `${(credits / 1e6).toFixed(1)}M`;
  const width = text.replace(/[\u033f\u0333]/, "").length;
  return " ".repeat(Math.max(0, 4 - width)) + text;
}

/**
 * Always equally wide, so whatever follows lines up: how close it is to being summarized, then the cost factor and, if
 * given, the credits, like `██▋` `3×  33k`. Those share a box, because Discord only draws so many per card.
 */
export function describeContext(context: SessionContext | undefined, credits?: number): string {
  const { tokens, summarizedAt, costFactor = null } = context ?? {};
  const bar = progressBar(tokens && summarizedAt ? tokens / summarizedAt : 0);
  const factor = costFactor === null ? null : Math.round(costFactor);
  const cost = factor === null ? " –" : `${factor > 9 ? "!" : factor}×`;
  // Discord could drop ordinary spaces at the start or end.
  return [bar, credits === undefined ? cost : `${cost} ${formatCredits(credits)}`].map((part) => `\`${part.replaceAll(" ", "\u00a0")}\``).join(" ");
}
