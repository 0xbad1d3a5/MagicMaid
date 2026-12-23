import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "../core/fs-utils.js";
import type { JobRecord, JobRequestRecord, JobStoreData, WaitIndicatorRecord } from "./job-types.js";

/** Durable request/job ledger kept separate from schedules (`.data\jobs.json`). */
export class JobStore {
  private readonly filePath: string;
  private readonly onLog: (message: string) => void;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private getSnapshot: (() => JobStoreData) | null = null;

  constructor(filePath: string, onLog: (message: string) => void) {
    this.filePath = filePath;
    this.onLog = onLog;
  }

  load(): JobStoreData {
    const empty: JobStoreData = { version: 1, requests: [], jobs: [], indicators: [] };
    if (!existsSync(this.filePath)) {
      return empty;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<JobStoreData>;
      return {
        version: 1,
        requests: Array.isArray(parsed.requests) ? (parsed.requests as JobRequestRecord[]) : [],
        jobs: Array.isArray(parsed.jobs) ? (parsed.jobs as JobRecord[]) : [],
        indicators: Array.isArray(parsed.indicators) ? (parsed.indicators as WaitIndicatorRecord[]) : [],
      };
    } catch (err) {
      this.onLog(`Failed to load background jobs from ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return empty;
    }
  }

  bind(getSnapshot: () => JobStoreData): void {
    this.getSnapshot = getSnapshot;
  }

  scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 250);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.getSnapshot) return;
    try {
      atomicWriteFileSync(this.filePath, `${JSON.stringify(this.getSnapshot(), null, 2)}\n`);
    } catch (err) {
      this.onLog(`Failed to persist background jobs to ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
