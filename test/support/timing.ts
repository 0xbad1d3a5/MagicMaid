/**
 * Speed is one part of a test. A check passes if it's true after the expected time. If it takes longer, the test still
 * passes with a warning, because the PC may just be busy. After the limit it fails.
 */
const LIMIT_MS = 5_000;
const RETRY_MS = 5;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function warnAboutSpeed(expectedMs: number, began: number): void {
  const caller = new Error().stack?.split("\n").find((line) => /\.test\.ts:\d+/.test(line));
  const place = /[^\\/(]+\.test\.ts:\d+/.exec(caller ?? "")?.[0] ?? "a test";
  console.warn(`⚠ SLOW ${place} took ${Math.round(performance.now() - began)} ms instead of ${expectedMs} ms`);
}

/** Runs the check after `expectedMs`, so it also notices what shouldn't have happened by then. Returns what it returns. */
export async function within<T>(expectedMs: number, check: () => T): Promise<T> {
  const began = performance.now();
  await sleep(expectedMs);
  for (let isLate = false; ; isLate = true) {
    try {
      const result = check();
      if (isLate) warnAboutSpeed(expectedMs, began);
      return result;
    } catch (err) {
      if (performance.now() - began > expectedMs + LIMIT_MS) throw err;
      await sleep(RETRY_MS);
    }
  }
}

/** Continues as soon as something is true, for example before the next step of a test. */
export async function until(isDone: () => boolean, what = "the expected state", expectedMs = 1_000): Promise<void> {
  const began = performance.now();
  while (!isDone()) {
    if (performance.now() - began > expectedMs + LIMIT_MS) throw new Error(`Timed out waiting for ${what}`);
    await sleep(RETRY_MS);
  }
  if (performance.now() - began > expectedMs) warnAboutSpeed(expectedMs, began);
}
