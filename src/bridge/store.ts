import { existsSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { OwedAnswer } from "../replies/owed-answers.js";
import type { QueuedMessages } from "./chats.js";
import type { StartedOver } from "./fresh-sessions.js";
import {
  parseContextTier,
  parseReasoningEffort,
  type ContextTier,
  type ReasoningEffort,
} from "../core/config.js";
import { atomicWriteFileSync } from "../core/fs-utils.js";

export { atomicWriteFileSync };

export interface PersistedUserModelSettings {
  model?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  context_tier?: ContextTier | null;
}

export interface PersistedSessionEntry {
  id: string;
  name?: string;
  is_main?: boolean;
  created_at: string;
  last_used_at: string;
}

export interface PersistedThreadSession {
  thread_id: string;
  guild_id: string;
  parent_channel_id: string;
  owner_user_id: string;
  session_id: string | null;
  name: string;
  type: number;
  auto_archive_duration?: number;
  archived: boolean;
  pinned?: boolean;
  /** Opened with `!sandbox`: its Copilot can only reach the owner's container. Never changes. */
  sandboxed?: boolean;
  model?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  context_tier?: ContextTier | null;
  created_at: string;
  last_used_at: string;
}

export type PendingNukePhase = "creating" | "staging" | "revealed";

export interface PersistedPendingNuke {
  guild_id: string;
  old_channel_id: string;
  new_channel_id: string | null;
  name: string;
  parent_id: string | null;
  phase: PendingNukePhase;
  started_at: string;
}

export interface PersistedBannerVideoRef {
  channel_id: string;
  message_id: string;
  filename: string;
  updated_at: string;
}

interface PersistedBridgeSettings extends PersistedUserModelSettings {
  users?: Record<string, PersistedUserModelSettings>;
}

export class BridgeStore {
  private readonly legacySessionIdFilePath: string;
  private readonly explicitLegacySessionId?: string;
  private readonly sessionsFilePath: string;
  private readonly sessionHistoryFilePath: string;
  private readonly threadSessionsFilePath: string;
  private readonly settingsFilePath: string;
  private readonly owedAnswersFilePath: string;
  private readonly queuedMessagesFilePath: string;
  private readonly statusMessagesFilePath: string;
  private readonly startedOverFilePath: string;
  private readonly pendingNukesFilePath: string;
  private readonly bannerVideoRefsFilePath: string;
  private readonly sessionOwnersFilePath: string;
  /** Session ID to user ID, for every session Teto ever used. */
  private sessionOwners: Map<string, string> | null = null;
  private readonly onLog: (message: string) => void;

  constructor(options: {
    legacySessionIdFilePath: string;
    explicitLegacySessionId?: string;
    sessionsFilePath: string;
    sessionHistoryFilePath?: string;
    threadSessionsFilePath?: string;
    settingsFilePath: string;
    owedAnswersFilePath: string;
    pendingNukesFilePath?: string;
    bannerVideoRefsFilePath?: string;
    onLog: (message: string) => void;
  }) {
    this.legacySessionIdFilePath = options.legacySessionIdFilePath;
    this.explicitLegacySessionId = options.explicitLegacySessionId;
    this.sessionsFilePath = options.sessionsFilePath;
    this.sessionHistoryFilePath =
      options.sessionHistoryFilePath ??
      path.join(path.dirname(options.sessionsFilePath), "copilot-session-history.json");
    this.threadSessionsFilePath =
      options.threadSessionsFilePath ??
      path.join(path.dirname(options.sessionsFilePath), "copilot-thread-sessions.json");
    this.settingsFilePath = options.settingsFilePath;
    this.owedAnswersFilePath = options.owedAnswersFilePath;
    this.queuedMessagesFilePath = path.join(path.dirname(options.owedAnswersFilePath), "queued-messages.json");
    this.statusMessagesFilePath = path.join(path.dirname(options.owedAnswersFilePath), "status-messages.json");
    this.startedOverFilePath = path.join(path.dirname(options.owedAnswersFilePath), "started-over.json");
    this.pendingNukesFilePath =
      options.pendingNukesFilePath ??
      path.join(path.dirname(options.owedAnswersFilePath), "pending-nukes.json");
    this.bannerVideoRefsFilePath =
      options.bannerVideoRefsFilePath ??
      path.join(path.dirname(options.owedAnswersFilePath), "banner-video-refs.json");
    this.sessionOwnersFilePath = path.join(path.dirname(options.sessionsFilePath), "session-owners.json");
    this.onLog = options.onLog;
  }

  private loadSessionOwners(): Map<string, string> {
    if (this.sessionOwners) return this.sessionOwners;
    this.sessionOwners = new Map();
    try {
      if (existsSync(this.sessionOwnersFilePath)) {
        const parsed = JSON.parse(readFileSync(this.sessionOwnersFilePath, "utf8")) as Record<string, unknown>;
        for (const [sessionId, userId] of Object.entries(parsed)) {
          if (typeof userId === "string") this.sessionOwners.set(sessionId, userId);
        }
      }
    } catch (err) {
      this.onLog(`Failed to read session owners: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.sessionOwners;
  }

  /** Keeps a session attributed to its user after a reset, nuke or thread deletion, so usage still counts it. */
  rememberSessions(sessions: Iterable<readonly [userId: string, sessionId: string | null | undefined]>): void {
    const owners = this.loadSessionOwners();
    let changed = false;
    for (const [userId, sessionId] of sessions) {
      if (!sessionId || owners.has(sessionId)) continue;
      owners.set(sessionId, userId);
      changed = true;
    }
    if (!changed) return;
    try {
      atomicWriteFileSync(this.sessionOwnersFilePath, `${JSON.stringify(Object.fromEntries(owners), null, 2)}\n`);
    } catch (err) {
      this.onLog(`Failed to save session owners: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  sessionsByUser(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [sessionId, userId] of this.loadSessionOwners()) (out[userId] ??= []).push(sessionId);
    return out;
  }

  loadLegacySessionId(): string | null {
    if (this.explicitLegacySessionId) {
      return this.explicitLegacySessionId;
    }
    try {
      if (existsSync(this.legacySessionIdFilePath)) {
        const existing = readFileSync(this.legacySessionIdFilePath, "utf8").trim();
        if (existing) {
          return existing;
        }
      }
    } catch (err) {
      this.onLog(
        `Failed to read session ID file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }

  loadSessionsMap(): Record<string, string> {
    const map: Record<string, string> = {};
    try {
      if (!existsSync(this.sessionsFilePath)) {
        return map;
      }
      const raw = readFileSync(this.sessionsFilePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return map;
      }
      for (const [userId, sid] of Object.entries(parsed)) {
        if (typeof sid === "string" && sid.trim()) {
          map[userId] = sid.trim();
        }
      }
    } catch (err) {
      this.onLog(
        `Failed to read sessions map file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.rememberSessions(Object.entries(map));
    return map;
  }

  persistSessions(sessionsByUser: Record<string, string>, primarySessionId: string | null): void {
    this.rememberSessions(Object.entries(sessionsByUser));
    try {
      atomicWriteFileSync(this.sessionsFilePath, `${JSON.stringify(sessionsByUser, null, 2)}\n`);
    } catch (err) {
      this.onLog(
        `Failed to persist sessions map: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (primarySessionId) {
      try {
        atomicWriteFileSync(this.legacySessionIdFilePath, `${primarySessionId}\n`);
      } catch (err) {
        this.onLog(
          `Failed to persist legacy session ID: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  loadSessionHistoryMap(): Record<string, PersistedSessionEntry[]> {
    const out: Record<string, PersistedSessionEntry[]> = {};
    try {
      if (!existsSync(this.sessionHistoryFilePath)) {
        return out;
      }
      const raw = readFileSync(this.sessionHistoryFilePath, "utf8");
      const parsed = JSON.parse(raw) as { users?: unknown } | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return out;
      }
      const usersObj = parsed.users;
      if (!usersObj || typeof usersObj !== "object" || Array.isArray(usersObj)) {
        return out;
      }
      for (const [userId, rawList] of Object.entries(usersObj as Record<string, unknown>)) {
        if (!Array.isArray(rawList)) {
          continue;
        }
        const seen = new Set<string>();
        const cleaned: PersistedSessionEntry[] = [];
        for (const item of rawList) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const id = typeof rec.id === "string" ? rec.id.trim() : "";
          if (!id || seen.has(id)) {
            continue;
          }
          seen.add(id);
          const nowIso = new Date().toISOString();
          const createdAt =
            typeof rec.created_at === "string" && rec.created_at.trim()
              ? rec.created_at.trim()
              : nowIso;
          const lastUsedAt =
            typeof rec.last_used_at === "string" && rec.last_used_at.trim()
              ? rec.last_used_at.trim()
              : createdAt;
          const name =
            typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;
          const isMain = rec.is_main === true && !cleaned.some((c) => c.is_main);
          cleaned.push({
            id,
            ...(name ? { name } : {}),
            ...(isMain ? { is_main: true } : {}),
            created_at: createdAt,
            last_used_at: lastUsedAt,
          });
        }
        if (cleaned.length > 0) {
          out[userId] = cleaned;
        }
      }
    } catch (err) {
      this.onLog(
        `Failed to read session history file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return out;
  }

  persistSessionHistory(historyByUser: Record<string, PersistedSessionEntry[]>): void {
    try {
      atomicWriteFileSync(
        this.sessionHistoryFilePath,
        `${JSON.stringify({ users: historyByUser }, null, 2)}\n`,
      );
    } catch (err) {
      this.onLog(
        `Failed to persist session history: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  loadThreadSessionsMap(): Record<string, PersistedThreadSession> {
    const out: Record<string, PersistedThreadSession> = {};
    try {
      if (!existsSync(this.threadSessionsFilePath)) {
        return out;
      }
      const raw = readFileSync(this.threadSessionsFilePath, "utf8");
      const parsed = JSON.parse(raw) as { threads?: unknown } | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return out;
      }
      const threadsObj = parsed.threads;
      if (!threadsObj || typeof threadsObj !== "object" || Array.isArray(threadsObj)) {
        return out;
      }
      for (const [threadId, val] of Object.entries(threadsObj as Record<string, unknown>)) {
        if (!val || typeof val !== "object" || Array.isArray(val)) continue;
        const rec = val as Record<string, unknown>;
        const tid = typeof rec.thread_id === "string" && rec.thread_id.trim() ? rec.thread_id.trim() : threadId;
        const ownerId = typeof rec.owner_user_id === "string" ? rec.owner_user_id.trim() : "";
        const parentId = typeof rec.parent_channel_id === "string" ? rec.parent_channel_id.trim() : "";
        const guildId = typeof rec.guild_id === "string" ? rec.guild_id.trim() : "";
        if (!tid || !ownerId || !parentId) continue;
        const nowIso = new Date().toISOString();
        const createdAt =
          typeof rec.created_at === "string" && rec.created_at.trim()
            ? rec.created_at.trim()
            : nowIso;
        const lastUsedAt =
          typeof rec.last_used_at === "string" && rec.last_used_at.trim()
            ? rec.last_used_at.trim()
            : createdAt;
        const sessionId =
          typeof rec.session_id === "string" && rec.session_id.trim()
            ? rec.session_id.trim()
            : null;
        const parsedModel =
          typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : undefined;
        const parsedEffort =
          typeof rec.reasoning_effort === "string"
            ? (parseReasoningEffort(rec.reasoning_effort) ?? undefined)
            : undefined;
        const parsedContext =
          typeof rec.context_tier === "string"
            ? (parseContextTier(rec.context_tier) ?? undefined)
            : undefined;
        out[tid] = {
          thread_id: tid,
          guild_id: guildId,
          parent_channel_id: parentId,
          owner_user_id: ownerId,
          session_id: sessionId,
          name:
            typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "(unnamed thread)",
          type: typeof rec.type === "number" ? rec.type : 11,
          ...(typeof rec.auto_archive_duration === "number"
            ? { auto_archive_duration: rec.auto_archive_duration }
            : {}),
          archived: rec.archived === true,
          ...(rec.pinned === true ? { pinned: true } : {}),
          // Anything unexpected means less access, not more.
          ...(rec.sandboxed ? { sandboxed: true } : {}),
          ...(parsedModel !== undefined ? { model: parsedModel } : {}),
          ...(parsedEffort !== undefined ? { reasoning_effort: parsedEffort } : {}),
          ...(parsedContext !== undefined ? { context_tier: parsedContext } : {}),
          created_at: createdAt,
          last_used_at: lastUsedAt,
        };
      }
    } catch (err) {
      this.onLog(
        `Failed to read thread sessions file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.rememberSessions(Object.values(out).map((t) => [t.owner_user_id, t.session_id]));
    return out;
  }

  persistThreadSessions(threadsById: Record<string, PersistedThreadSession>): void {
    this.rememberSessions(Object.values(threadsById).map((t) => [t.owner_user_id, t.session_id]));
    try {
      atomicWriteFileSync(
        this.threadSessionsFilePath,
        `${JSON.stringify({ threads: threadsById }, null, 2)}\n`,
      );
    } catch (err) {
      this.onLog(
        `Failed to persist thread sessions: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  loadSettingsMap(): {
    users: Record<string, PersistedUserModelSettings>;
    legacy?: PersistedUserModelSettings;
  } {
    const result: {
      users: Record<string, PersistedUserModelSettings>;
      legacy?: PersistedUserModelSettings;
    } = { users: {} };

    try {
      if (!existsSync(this.settingsFilePath)) {
        return result;
      }
      const raw = readFileSync(this.settingsFilePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedBridgeSettings | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return result;
      }
      if (parsed.users && typeof parsed.users === "object" && !Array.isArray(parsed.users)) {
        for (const [uid, val] of Object.entries(parsed.users)) {
          const parsedUser = this.parseUserModelSettings(val);
          if (parsedUser) {
            result.users[uid] = parsedUser;
          }
        }
      }
      const legacy = this.parseUserModelSettings(parsed);
      if (legacy) {
        result.legacy = legacy;
      }
    } catch (err) {
      this.onLog(
        `Failed to load persisted bridge settings: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return result;
  }

  persistSettings(usersPayload: Record<string, PersistedUserModelSettings>): void {
    if (Object.keys(usersPayload).length === 0) {
      this.removeFileIfExists(this.settingsFilePath, "persisted bridge settings");
      return;
    }
    try {
      const payload: PersistedBridgeSettings = { users: usersPayload };
      atomicWriteFileSync(this.settingsFilePath, `${JSON.stringify(payload, null, 2)}\n`);
    } catch (err) {
      this.onLog(
        `Failed to persist bridge settings: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  readOwedAnswers(): OwedAnswer[] {
    try {
      if (!existsSync(this.owedAnswersFilePath)) return [];
      const parsed = JSON.parse(readFileSync(this.owedAnswersFilePath, "utf8")) as { entries?: unknown } | null;
      if (!parsed || !Array.isArray(parsed.entries)) return [];
      return (parsed.entries as Array<Partial<OwedAnswer> | null>).filter(
        (e): e is OwedAnswer =>
          typeof e?.channel_id === "string" && [e.reply_to, e.message_id, e.answer?.text].some((value) => typeof value === "string"),
      );
    } catch (err) {
      this.onLog(`Failed to read owed answers: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  saveOwedAnswers(entries: OwedAnswer[]): void {
    if (entries.length === 0) {
      this.removeFileIfExists(this.owedAnswersFilePath, "owed answers file");
      return;
    }
    try {
      atomicWriteFileSync(this.owedAnswersFilePath, `${JSON.stringify({ entries }, null, 2)}\n`);
    } catch (err) {
      this.onLog(`Failed to save owed answers: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Which messages say what Teto is doing, by channel. */
  readStatusMessages(): Record<string, string[]> {
    try {
      if (!existsSync(this.statusMessagesFilePath)) return {};
      const parsed = JSON.parse(readFileSync(this.statusMessagesFilePath, "utf8")) as { channels?: unknown } | null;
      const isIdList = (entry: [string, unknown]): entry is [string, string[]] =>
        Array.isArray(entry[1]) && entry[1].every((id) => typeof id === "string");
      return Object.fromEntries(Object.entries(parsed?.channels ?? {}).filter(isIdList));
    } catch (err) {
      this.onLog(`Failed to read status messages: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  }

  saveStatusMessages(channels: Record<string, string[]>): void {
    if (Object.keys(channels).length === 0) {
      this.removeFileIfExists(this.statusMessagesFilePath, "status messages file");
      return;
    }
    try {
      atomicWriteFileSync(this.statusMessagesFilePath, `${JSON.stringify({ channels }, null, 2)}\n`);
    } catch (err) {
      this.onLog(`Failed to save status messages: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  readQueuedMessages(): QueuedMessages {
    try {
      if (!existsSync(this.queuedMessagesFilePath)) return [];
      const parsed = JSON.parse(readFileSync(this.queuedMessagesFilePath, "utf8")) as { chats?: unknown } | null;
      return Array.isArray(parsed?.chats) ? (parsed.chats as QueuedMessages) : [];
    } catch (err) {
      this.onLog(`Failed to read queued messages: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  saveQueuedMessages(chats: QueuedMessages): void {
    if (chats.length === 0) {
      this.removeFileIfExists(this.queuedMessagesFilePath, "queued messages file");
      return;
    }
    try {
      atomicWriteFileSync(this.queuedMessagesFilePath, `${JSON.stringify({ chats }, null, 2)}\n`);
    } catch (err) {
      this.onLog(`Failed to save queued messages: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** New sessions that no answer has mentioned yet, by chat. */
  readStartedOver(): Record<string, StartedOver> {
    try {
      if (!existsSync(this.startedOverFilePath)) return {};
      const parsed = JSON.parse(readFileSync(this.startedOverFilePath, "utf8")) as { chats?: Record<string, StartedOver> } | null;
      return parsed?.chats ?? {};
    } catch (err) {
      this.onLog(`Failed to read which chats started over: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  }

  saveStartedOver(chats: Record<string, StartedOver>): void {
    if (Object.keys(chats).length === 0) {
      this.removeFileIfExists(this.startedOverFilePath, "file of chats that started over");
      return;
    }
    try {
      atomicWriteFileSync(this.startedOverFilePath, `${JSON.stringify({ chats }, null, 2)}\n`);
    } catch (err) {
      this.onLog(`Failed to save which chats started over: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  readPendingNukes(): PersistedPendingNuke[] {
    try {
      if (!existsSync(this.pendingNukesFilePath)) {
        return [];
      }
      const raw = readFileSync(this.pendingNukesFilePath, "utf8");
      const parsed = JSON.parse(raw) as { entries?: unknown } | null;
      if (!parsed || !Array.isArray(parsed.entries)) {
        return [];
      }
      const out: PersistedPendingNuke[] = [];
      for (const item of parsed.entries) {
        if (!item || typeof item !== "object") {
          continue;
        }
        const entry = item as Partial<PersistedPendingNuke>;
        if (
          typeof entry.guild_id === "string" &&
          typeof entry.old_channel_id === "string" &&
          typeof entry.name === "string" &&
          (entry.phase === "creating" || entry.phase === "staging" || entry.phase === "revealed")
        ) {
          out.push({
            guild_id: entry.guild_id,
            old_channel_id: entry.old_channel_id,
            new_channel_id: typeof entry.new_channel_id === "string" ? entry.new_channel_id : null,
            name: entry.name,
            parent_id: typeof entry.parent_id === "string" ? entry.parent_id : null,
            phase: entry.phase,
            started_at: typeof entry.started_at === "string" ? entry.started_at : "",
          });
        }
      }
      return out;
    } catch (err) {
      this.onLog(
        `Failed to read pending nukes file: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  persistPendingNukes(entries: PersistedPendingNuke[]): void {
    if (entries.length === 0) {
      this.removeFileIfExists(this.pendingNukesFilePath, "pending nukes file");
      return;
    }
    try {
      atomicWriteFileSync(
        this.pendingNukesFilePath,
        `${JSON.stringify({ entries }, null, 2)}\n`,
      );
    } catch (err) {
      this.onLog(
        `Failed to persist pending nukes file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  loadBannerVideoRefs(): Record<string, PersistedBannerVideoRef> {
    const out: Record<string, PersistedBannerVideoRef> = {};
    try {
      if (!existsSync(this.bannerVideoRefsFilePath)) {
        return out;
      }
      const raw = readFileSync(this.bannerVideoRefsFilePath, "utf8");
      const parsed = JSON.parse(raw) as { refs?: unknown } | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return out;
      }
      const refsObj = parsed.refs;
      if (!refsObj || typeof refsObj !== "object" || Array.isArray(refsObj)) {
        return out;
      }
      for (const [key, val] of Object.entries(refsObj as Record<string, unknown>)) {
        if (!val || typeof val !== "object" || Array.isArray(val)) continue;
        const rec = val as Record<string, unknown>;
        const channelId =
          typeof rec.channel_id === "string" && rec.channel_id.trim()
            ? rec.channel_id.trim()
            : key;
        const messageId = typeof rec.message_id === "string" ? rec.message_id.trim() : "";
        const filename = typeof rec.filename === "string" ? rec.filename.trim() : "";
        if (!channelId || !messageId || !filename) continue;
        out[channelId] = {
          channel_id: channelId,
          message_id: messageId,
          filename,
          updated_at:
            typeof rec.updated_at === "string" && rec.updated_at.trim()
              ? rec.updated_at.trim()
              : new Date().toISOString(),
        };
      }
    } catch (err) {
      this.onLog(
        `Failed to read banner video refs file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return out;
  }

  persistBannerVideoRefs(refs: Record<string, PersistedBannerVideoRef>): void {
    if (Object.keys(refs).length === 0) {
      this.removeFileIfExists(this.bannerVideoRefsFilePath, "banner video refs file");
      return;
    }
    try {
      atomicWriteFileSync(
        this.bannerVideoRefsFilePath,
        `${JSON.stringify({ refs }, null, 2)}\n`,
      );
    } catch (err) {
      this.onLog(
        `Failed to persist banner video refs file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private removeFileIfExists(filePath: string, label: string): void {
    try {
      if (existsSync(filePath)) {
        unlinkSync(filePath);
      }
    } catch (err) {
      this.onLog(`Failed to remove ${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private parseUserModelSettings(raw: unknown): PersistedUserModelSettings | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return undefined;
    }
    const obj = raw as Record<string, unknown>;
    const out: PersistedUserModelSettings = {};
    let hasAny = false;
    if (typeof obj.model === "string" && obj.model.trim()) {
      out.model = obj.model.trim();
      hasAny = true;
    } else if (obj.model === null) {
      out.model = null;
      hasAny = true;
    }
    if (typeof obj.reasoning_effort === "string") {
      const valid = parseReasoningEffort(obj.reasoning_effort);
      if (valid) {
        out.reasoning_effort = valid;
        hasAny = true;
      }
    } else if (obj.reasoning_effort === null) {
      out.reasoning_effort = null;
      hasAny = true;
    }
    if (typeof obj.context_tier === "string") {
      const valid = parseContextTier(obj.context_tier);
      if (valid) {
        out.context_tier = valid;
        hasAny = true;
      }
    } else if (obj.context_tier === null) {
      out.context_tier = null;
      hasAny = true;
    }
    return hasAny ? out : undefined;
  }
}
