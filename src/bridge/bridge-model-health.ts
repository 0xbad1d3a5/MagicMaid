export interface ModelOutageState {
  favoredModel: string;
  reason: string;
  detectedAt: string;
  lastRefreshAttemptAt: number;
  restartAttempts: number;
  availableModels: string[];
}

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
