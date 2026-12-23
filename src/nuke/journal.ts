import type { CopilotBridgeDiscordClient } from "../bridge/helpers.js";
import { decodeSnowflakeTimestampMs } from "../bridge/helpers.js";
import type { BridgeStore, PersistedPendingNuke } from "../bridge/store.js";
import { DiscordApiError, type DiscordClient } from "../discord/rest-client.js";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface NukeJournalDeps {
  readonly enabled: boolean;
  readonly client: CopilotBridgeDiscordClient;
  readonly store: BridgeStore;
  readonly channelIds: Set<string>;
  isNuking(channelId: string): boolean;
  onChannelNuked(oldChannelId: string, newChannelId: string): void;
  isDisposed(): boolean;
  log(message: string): void;
}

/** Remembers how far each `!nuke` of a channel got, so a crash never leaves two copies of it. */
export class NukeJournal {
  private readonly pending = new Map<string, PersistedPendingNuke>();
  private recovering: Promise<number> | null = null;

  constructor(private readonly deps: NukeJournalDeps) {}

  record(entry: PersistedPendingNuke): void {
    this.pending.set(entry.old_channel_id, entry);
    this.deps.store.persistPendingNukes(Array.from(this.pending.values()));
  }

  clear(oldChannelId: string): void {
    if (this.pending.delete(oldChannelId)) {
      this.deps.store.persistPendingNukes(Array.from(this.pending.values()));
    }
  }

  /**
   * Reconciles any in-flight `!nuke` channel swaps interrupted by a power cut or hard crash
   * so duplicate channels are never left behind:
   * - `creating` / `staging` (clone not revealed yet): deletes the unfinished/hidden clone and keeps the old channel.
   * - `revealed` (new channel already revealed with original permissions): deletes the old channel and updates channel allowlist.
   * Transient network/DNS errors keep the journal entry intact so Gateway READY retries automatically.
   */
  async recover(): Promise<number> {
    if (!this.deps.enabled || this.deps.isDisposed()) {
      return 0;
    }
    if (this.recovering) {
      return this.recovering;
    }
    const run = (async (): Promise<number> => {
      const persisted = this.deps.store.readPendingNukes();
      if (persisted.length === 0) {
        return 0;
      }

      const listChannels = this.deps.client.listChannels;
      const deleteChannel = this.deps.client.deleteChannel;
      if (!listChannels || !deleteChannel) {
        return 0;
      }

      const remaining: PersistedPendingNuke[] = [];
      let reconciled = 0;

      for (const entry of persisted) {
        if (this.deps.isNuking(entry.old_channel_id)) {
          remaining.push(entry);
          continue;
        }

        let channels: Awaited<ReturnType<DiscordClient["listChannels"]>>;
        try {
          channels = await listChannels.call(this.deps.client, entry.guild_id);
        } catch (err) {
          // Transient boot network/DNS error: keep entry on disk to retry when Gateway connects
          this.deps.log(`Deferring pending !nuke recovery for #${entry.name} (${entry.old_channel_id}): ${errorText(err)}`);
          remaining.push(entry);
          continue;
        }

        const oldExists = channels.some((c) => c.id === entry.old_channel_id);
        let newChannelId = entry.new_channel_id;
        let newExists = newChannelId ? channels.some((c) => c.id === newChannelId) : false;

        // Power cut mid-POST (phase="creating", new_channel_id=null): detect any orphaned clone created right around started_at
        if (!newChannelId && entry.phase === "creating") {
          const startedMs = Date.parse(entry.started_at);
          const oldIdBig = /^\d{17,22}$/.test(entry.old_channel_id)
            ? BigInt(entry.old_channel_id)
            : null;
          const orphan = channels.find((c) => {
            if (c.id === entry.old_channel_id) return false;
            if (c.type !== 0 && c.type !== 5) return false;
            if (c.name !== entry.name) return false;
            if ((c.category_id ?? null) !== (entry.parent_id ?? null)) return false;
            if (oldIdBig !== null && /^\d{17,22}$/.test(c.id) && BigInt(c.id) <= oldIdBig) {
              return false;
            }
            if (Number.isFinite(startedMs)) {
              const createdMs = decodeSnowflakeTimestampMs(c.id);
              if (
                createdMs === null ||
                createdMs < startedMs - 60_000 ||
                createdMs > startedMs + 300_000
              ) {
                return false;
              }
            }
            return true;
          });
          if (orphan) {
            newChannelId = orphan.id;
            newExists = true;
          }
        }

        const deleteIgnoring404 = async (targetChannelId: string): Promise<boolean> => {
          try {
            await deleteChannel.call(this.deps.client, targetChannelId);
            return true;
          } catch (err) {
            const status =
              err instanceof DiscordApiError
                ? err.status
                : typeof (err as { status?: unknown })?.status === "number"
                  ? (err as { status: number }).status
                  : 0;
            if (status === 404) {
              return true;
            }
            this.deps.log(`Failed to delete duplicate channel ${targetChannelId} during !nuke recovery: ${errorText(err)}`);
            return false;
          }
        };

        if (oldExists && newExists && newChannelId) {
          if (entry.phase === "revealed") {
            // New channel is already populated and visible: finish cutover by deleting old channel
            const ok = await deleteIgnoring404(entry.old_channel_id);
            if (!ok) {
              remaining.push(entry);
              continue;
            }
            if (this.deps.channelIds.has(entry.old_channel_id)) {
              this.deps.channelIds.delete(entry.old_channel_id);
              this.deps.channelIds.add(newChannelId);
            }
            this.deps.onChannelNuked(entry.old_channel_id, newChannelId);
            this.deps.log(`Recovered interrupted !nuke (phase=revealed) for #${entry.name}: deleted duplicate old channel ${entry.old_channel_id}, kept ${newChannelId}`);
            reconciled += 1;
          } else {
            // Unfinished/hidden clone: roll back by deleting the clone, keeping original channel intact
            const ok = await deleteIgnoring404(newChannelId);
            if (!ok) {
              remaining.push({ ...entry, new_channel_id: newChannelId });
              continue;
            }
            this.deps.log(`Recovered interrupted !nuke (phase=${entry.phase}) for #${entry.name}: deleted duplicate staged clone ${newChannelId}, kept ${entry.old_channel_id}`);
            reconciled += 1;
          }
        } else if (!oldExists && newExists && newChannelId) {
          // Old channel was already deleted before crash: just sync allowlist and clear WAL
          if (this.deps.channelIds.has(entry.old_channel_id)) {
            this.deps.channelIds.delete(entry.old_channel_id);
            this.deps.channelIds.add(newChannelId);
          }
          this.deps.onChannelNuked(entry.old_channel_id, newChannelId);
          this.deps.log(`Finalized completed !nuke journal for #${entry.name} (${entry.old_channel_id} -> ${newChannelId})`);
          reconciled += 1;
        } else {
          // Only old exists (or neither): already clean
          this.deps.log(`Cleared stale !nuke journal entry for #${entry.name} (${entry.old_channel_id})`);
        }
      }

      // Preserve any live in-memory pending nukes alongside any deferred recovery entries
      const merged = new Map<string, PersistedPendingNuke>();
      for (const r of remaining) {
        merged.set(r.old_channel_id, r);
      }
      for (const [k, v] of this.pending.entries()) {
        merged.set(k, v);
      }
      this.deps.store.persistPendingNukes(Array.from(merged.values()));
      return reconciled;
    })().finally(() => {
      this.recovering = null;
    });

    this.recovering = run;
    return run;
  }
}
