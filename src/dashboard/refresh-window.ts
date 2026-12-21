import type { ZodType } from "zod";

const REFRESH_BUDGET_MS = 2_500;

export type Reading<T> =
  | { state: "ok"; data: T }
  | { state: "offline" | "unknown" | "disabled"; data: null };

class Unavailable extends Error {}

/** All sources, including follow-up work like chart rendering, share one cutoff. */
export class RefreshWindow {
  private readonly controller = new AbortController();
  private readonly deadline = performance.now() + REFRESH_BUDGET_MS;
  private readonly timer = setTimeout(() => this.controller.abort(), REFRESH_BUDGET_MS);
  private readonly expired = new Promise<null>((resolve) => {
    this.controller.signal.addEventListener("abort", () => resolve(null), { once: true });
  });

  constructor(private readonly log: (message: string) => void) {}

  close(): void {
    clearTimeout(this.timer);
    this.controller.abort();
  }

  async read<T>(
    name: string,
    run: (signal: AbortSignal, remainingMs: number) => Promise<T | null>,
  ): Promise<Reading<T>> {
    const start = performance.now();
    const { signal } = this.controller;
    const remaining = Math.ceil(this.deadline - start);
    try {
      const data = remaining <= 0 || signal.aborted
        ? null
        : await Promise.race([run(signal, remaining), this.expired]);
      if (data === null || signal.aborted || performance.now() >= this.deadline) {
        throw new Error("no result");
      }
      const elapsed = Math.round(performance.now() - start);
      if (name === "SQLite" && elapsed >= 250) this.log(`Slow SQLite usage read: ${elapsed}ms`);
      return { state: "ok", data };
    } catch (err) {
      const elapsed = Math.round(performance.now() - start);
      const timeout = signal.aborted || performance.now() >= this.deadline;
      const reason = timeout ? "refresh deadline exceeded" : err instanceof Error ? err.message : String(err);
      this.log(`${name} failed after ${elapsed}ms: ${reason}`);
      return { state: !timeout && err instanceof Unavailable ? "offline" : "unknown", data: null };
    }
  }

  async probe<T>(name: string, url: string | null, schema: ZodType<T>, fetchFn: typeof fetch): Promise<Reading<T>> {
    if (!url) return { state: "disabled", data: null };
    return this.read(name, async (signal) => {
      const res = await fetchFn(url, { method: "GET", signal }).catch((err: unknown) => {
        const cause = err instanceof Error ? err.cause : undefined;
        const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
        if (code === "ECONNREFUSED") throw new Unavailable("connection refused");
        if (typeof code === "string") throw new Error(code);
        throw err;
      });
      if (!res.ok) {
        if (res.status >= 500 && res.status !== 504) throw new Unavailable(`HTTP ${res.status}`);
        throw new Error(`HTTP ${res.status}`);
      }
      const body: unknown = await res.json();
      if (
        body && typeof body === "object" && "status" in body &&
        ["offline", "unavailable", "error", "failed"].includes(String(body.status))
      ) {
        throw new Unavailable(`status ${body.status}`);
      }
      const parsed = schema.safeParse(body);
      if (!parsed.success) throw new Error("invalid health response");
      return parsed.data;
    });
  }
}
