import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "../core/fs-utils.js";
import { assertSnowflake, type ForwardedMessage } from "./rest-client.js";

export interface DiscordEventAttachment {
  id: string;
  filename: string;
  url: string;
  content_type: string | null;
  size: number;
}

export interface DiscordReferencedMessage {
  id: string;
  author: {
    id: string;
    username: string;
    global_name: string | null;
    bot: boolean;
  };
  content: string;
  forwarded?: ForwardedMessage[];
  attachments: DiscordEventAttachment[];
}

export interface DiscordEventRecord {
  id: string;
  guild_id: string;
  channel_id: string;
  author: {
    id: string;
    username: string;
    global_name: string | null;
    bot: boolean;
  };
  content: string;
  timestamp: string;
  reply_to_message_id: string | null;
  referenced_message?: DiscordReferencedMessage | null;
  forwarded?: ForwardedMessage[];
  mentions_bot: boolean;
  attachments: DiscordEventAttachment[];
  embed_count: number;
}

export interface EventQueryOptions {
  mentions_only?: boolean;
  channel_id?: string;
  guild_id?: string;
  after_message_id?: string;
  limit?: number;
  include_bot?: boolean;
}

export interface EventRingBufferOptions {
  capacity?: number;
  storePath?: string | null;
  persistDebounceMs?: number;
  onError?: (err: unknown) => void;
}

function isValidEventRecord(value: unknown): value is DiscordEventRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    typeof obj.guild_id === "string" &&
    typeof obj.channel_id === "string" &&
    typeof obj.content === "string" &&
    typeof obj.timestamp === "string" &&
    typeof obj.mentions_bot === "boolean" &&
    typeof obj.embed_count === "number" &&
    Boolean(obj.author) &&
    typeof obj.author === "object"
  );
}

export class EventRingBuffer {
  private readonly capacity: number;
  private readonly storePath: string | null;
  private readonly persistDebounceMs: number;
  private readonly onError?: (err: unknown) => void;
  private events: DiscordEventRecord[] = [];
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(options: EventRingBufferOptions = {}) {
    this.capacity = Math.max(1, Math.floor(options.capacity ?? 500));
    this.storePath = options.storePath ?? null;
    this.persistDebounceMs = Math.max(0, options.persistDebounceMs ?? 500);
    this.onError = options.onError;

    this.loadFromDisk();
  }

  get size(): number {
    return this.events.length;
  }

  get mentionCount(): number {
    let count = 0;
    for (const ev of this.events) {
      if (ev.mentions_bot) {
        count += 1;
      }
    }
    return count;
  }

  get lastEventAt(): string | null {
    if (this.events.length === 0) {
      return null;
    }
    return this.events[this.events.length - 1].timestamp;
  }

  push(event: DiscordEventRecord): void {
    const existingIndex = this.events.findIndex((e) => e.id === event.id);
    if (existingIndex !== -1) {
      this.events[existingIndex] = event;
    } else {
      this.events.push(event);
      if (this.events.length > this.capacity) {
        this.events.splice(0, this.events.length - this.capacity);
      }
    }

    this.dirty = true;
    this.schedulePersist();
  }

  query(options: EventQueryOptions = {}): DiscordEventRecord[] {
    const limit = options.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("limit must be an integer between 1 and 100.");
    }

    const channelId = options.channel_id
      ? assertSnowflake(options.channel_id, "channel_id")
      : undefined;
    const guildId = options.guild_id ? assertSnowflake(options.guild_id, "guild_id") : undefined;
    const afterId = options.after_message_id
      ? BigInt(assertSnowflake(options.after_message_id, "after_message_id"))
      : undefined;
    const mentionsOnly = Boolean(options.mentions_only);
    const includeBot = Boolean(options.include_bot);

    const matched: DiscordEventRecord[] = [];
    for (let i = this.events.length - 1; i >= 0; i--) {
      const ev = this.events[i];
      if (!includeBot && ev.author.bot) {
        continue;
      }
      if (mentionsOnly && !ev.mentions_bot) {
        continue;
      }
      if (channelId && ev.channel_id !== channelId) {
        continue;
      }
      if (guildId && ev.guild_id !== guildId) {
        continue;
      }
      if (afterId !== undefined) {
        try {
          if (BigInt(ev.id) <= afterId) {
            continue;
          }
        } catch {
          continue;
        }
      }

      matched.push(ev);
      if (matched.length >= limit) {
        break;
      }
    }

    return matched;
  }

  flush(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (!this.dirty || !this.storePath) {
      return;
    }
    this.writeToDisk();
    this.dirty = false;
  }

  dispose(): void {
    this.flush();
  }

  private schedulePersist(): void {
    if (!this.storePath) {
      return;
    }
    if (this.persistTimer !== null) {
      return;
    }
    if (this.persistDebounceMs === 0) {
      this.flush();
      return;
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flush();
    }, this.persistDebounceMs);
  }

  private loadFromDisk(): void {
    if (!this.storePath || !existsSync(this.storePath)) {
      return;
    }
    try {
      const raw = readFileSync(this.storePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return;
      }
      const valid = parsed.filter(isValidEventRecord);
      this.events = valid.slice(-this.capacity);
    } catch (err) {
      this.onError?.(err);
      this.events = [];
    }
  }

  private writeToDisk(): void {
    if (!this.storePath) {
      return;
    }
    try {
      const payload = JSON.stringify(this.events, null, 2);
      atomicWriteFileSync(this.storePath, payload);
    } catch (err) {
      this.onError?.(err);
    }
  }
}
