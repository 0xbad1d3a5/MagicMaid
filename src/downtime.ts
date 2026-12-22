import { statSync, writeFileSync } from "node:fs";

const LONG_DOWNTIME_MS = 8 * 60 * 60_000;

/**
 * Remembers when Teto was last online, so it can tell after a power cut how long it was gone.
 * `onReturn` runs after more than 8 hours offline and is tried again until it returns true.
 */
export async function watchDowntime(options: {
  file: string;
  isOnline: () => boolean;
  onReturn: (since: number) => Promise<boolean>;
  log: (message: string) => void;
  checkMs?: number;
}): Promise<never> {
  for (;;) {
    try {
      if (options.isOnline()) {
        // The file's date is used rather than its content, which a power cut could leave half-written.
        const since = statSync(options.file, { throwIfNoEntry: false })?.mtimeMs;
        const longGone = since !== undefined && Date.now() - since > LONG_DOWNTIME_MS;
        if (!longGone || (await options.onReturn(since))) writeFileSync(options.file, new Date().toISOString());
      }
    } catch (err) {
      options.log(`Couldn't check for downtime: ${err instanceof Error ? err.message : String(err)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, options.checkMs ?? 30_000).unref());
  }
}
