import type {
  DiscordGatewayAdapterCreator,
  DiscordGatewayAdapterLibraryMethods,
} from "@discordjs/voice";
import { redactToken } from "../core/config.js";
import { readReference, type DiscordAttachment, type DiscordClient, type DiscordMessage, type DiscordUser } from "./rest-client.js";
import type { DiscordEventRecord, DiscordReferencedMessage, EventRingBuffer } from "./events.js";

// Server-channel intents only (no DIRECT_MESSAGES intent)
export const GATEWAY_INTENT_GUILDS = 1 << 0; // 1
export const GATEWAY_INTENT_GUILD_VOICE_STATES = 1 << 7; // 128
export const GATEWAY_INTENT_GUILD_MESSAGES = 1 << 9; // 512
export const GATEWAY_INTENT_GUILD_MESSAGE_REACTIONS = 1 << 10; // 1024
export const GATEWAY_INTENT_MESSAGE_CONTENT = 1 << 15; // 32768
export const DEFAULT_GATEWAY_INTENTS =
  GATEWAY_INTENT_GUILDS |
  GATEWAY_INTENT_GUILD_VOICE_STATES |
  GATEWAY_INTENT_GUILD_MESSAGES |
  GATEWAY_INTENT_GUILD_MESSAGE_REACTIONS |
  GATEWAY_INTENT_MESSAGE_CONTENT;

export const GATEWAY_OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  VOICE_STATE_UPDATE: 4,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const NON_RESUMABLE_CLOSE_CODES = new Set([4007, 4009]);

export type GatewayConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "stopped"
  | "disabled"
  | "error";

export interface GatewayBotUser {
  id: string;
  username: string;
  global_name: string | null;
}

export interface GatewayStatus {
  state: GatewayConnectionState;
  connected: boolean;
  bot_user: GatewayBotUser | null;
  uptime_seconds: number;
  buffered_events: number;
  buffered_mentions: number;
  last_event_at: string | null;
  reconnect_count: number;
  last_error: string | null;
}

export interface GatewayWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code: number; reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export type WebSocketFactory = (url: string) => GatewayWebSocketLike;

export interface GatewayVoiceStateChangeEvent {
  guildId: string;
  userId: string;
  isBot: boolean;
  oldChannelId: string | null;
  newChannelId: string | null;
}

export interface GatewayReactionAddEvent {
  guildId: string;
  channelId: string;
  messageId: string;
  userId: string;
  emojiName: string;
  emojiId: string | null;
  isBot: boolean;
}

export interface GatewayThreadInfo {
  id: string;
  guildId: string;
  parentId: string | null;
  ownerId: string | null;
  name: string;
  type: number;
  archived: boolean;
  locked: boolean;
  autoArchiveDuration: number | null;
  newlyCreated?: boolean;
}

export interface DiscordGatewayOptions {
  client: Pick<DiscordClient, "getGatewayBot">;
  eventStore: EventRingBuffer;
  tokenProvider: () => string | undefined;
  enabled?: boolean;
  gatewayUrl?: string;
  intents?: number;
  webSocketFactory?: WebSocketFactory;
  jitterFn?: () => number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  invalidSessionDelayMs?: number;
  onMessageCreate?: (event: DiscordEventRecord) => void;
  onReactionAdd?: (event: GatewayReactionAddEvent) => void;
  onThreadCreate?: (thread: GatewayThreadInfo) => void;
  onThreadUpdate?: (thread: GatewayThreadInfo) => void;
  onThreadDelete?: (thread: { id: string; guildId: string; parentId: string | null }) => void;
  onVoiceStateChange?: (event: GatewayVoiceStateChangeEvent) => void;
  onGuildVoiceStatesLoaded?: (
    guildId: string,
    voiceStates: Array<{ userId: string; channelId: string }>,
  ) => void;
  onReady?: () => void;
  onLog?: (message: string) => void;
}

interface GatewayPayload {
  op: number;
  d: unknown;
  s?: number | null;
  t?: string | null;
}

interface RawGuildRole {
  id: string;
  tags?: {
    bot_id?: string;
  };
}

interface RawVoiceState {
  guild_id?: string;
  channel_id?: string | null;
  user_id?: string;
  session_id?: string;
  member?: {
    nick?: string | null;
    user?: DiscordUser;
  };
}

interface RawVoiceServerUpdate {
  guild_id?: string;
  token?: string;
  endpoint?: string | null;
}

interface RawThreadChannel {
  id?: string;
  guild_id?: string;
  parent_id?: string | null;
  owner_id?: string | null;
  name?: string | null;
  type?: number;
  newly_created?: boolean;
  thread_metadata?: {
    archived?: boolean;
    locked?: boolean;
    auto_archive_duration?: number;
  };
}

interface RawGuildCreate {
  id?: string;
  roles?: RawGuildRole[];
  voice_states?: RawVoiceState[];
  threads?: RawThreadChannel[];
}

interface RawGuildRoleEvent {
  guild_id?: string;
  role?: RawGuildRole;
}

interface RawGuildRoleDelete {
  guild_id?: string;
  role_id?: string;
}

interface RawReactionAdd {
  guild_id?: string;
  channel_id?: string;
  message_id?: string;
  user_id?: string;
  emoji?: {
    id?: string | null;
    name?: string | null;
  };
  member?: {
    user?: {
      id?: string;
      bot?: boolean;
    };
  };
}

interface RawMessageCreate {
  id: string;
  guild_id?: string;
  channel_id: string;
  author: DiscordUser;
  content?: string;
  timestamp: string;
  mentions?: Array<{ id: string }>;
  mention_roles?: string[];
  attachments?: DiscordAttachment[];
  embeds?: unknown[];
  message_reference?: DiscordMessage["message_reference"];
  message_snapshots?: DiscordMessage["message_snapshots"];
  referenced_message?: RawMessageCreate | null;
}

export function normalizeGatewayUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  if (!url.searchParams.has("v")) {
    url.searchParams.set("v", "10");
  }
  if (!url.searchParams.has("encoding")) {
    url.searchParams.set("encoding", "json");
  }
  return url.toString();
}

function defaultWebSocketFactory(url: string): GatewayWebSocketLike {
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("Global WebSocket is unavailable in this Node.js runtime.");
  }
  return new globalThis.WebSocket(url) as unknown as GatewayWebSocketLike;
}

function describeFatalCloseCode(code: number, reason?: string): string {
  const reasonSuffix = reason ? ` (${reason})` : "";
  if (code === 4004) {
    return `Discord Gateway authentication failed (close ${code}${reasonSuffix}). Verify DISCORD_BOT_TOKEN is a valid Bot token.`;
  }
  if (code === 4014) {
    return `Discord Gateway disallowed intents (close ${code}${reasonSuffix}). Enable 'Message Content Intent' in the Discord Developer Portal (Application -> Bot -> Privileged Gateway Intents).`;
  }
  return `Discord Gateway closed with fatal code ${code}${reasonSuffix}.`;
}

export class DiscordGateway {
  private readonly client: Pick<DiscordClient, "getGatewayBot">;
  private readonly eventStore: EventRingBuffer;
  private readonly tokenProvider: () => string | undefined;
  private readonly enabled: boolean;
  private readonly gatewayUrlOverride?: string;
  private readonly intents: number;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly jitterFn: () => number;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly invalidSessionDelayMs: number;
  private readonly onMessageCreate?: (event: DiscordEventRecord) => void;
  private readonly onReactionAdd?: (event: GatewayReactionAddEvent) => void;
  private readonly onThreadCreate?: (thread: GatewayThreadInfo) => void;
  private readonly onThreadUpdate?: (thread: GatewayThreadInfo) => void;
  private readonly onThreadDelete?: (thread: {
    id: string;
    guildId: string;
    parentId: string | null;
  }) => void;
  private readonly onVoiceStateChange?: (event: GatewayVoiceStateChangeEvent) => void;
  private readonly onGuildVoiceStatesLoaded?: (
    guildId: string,
    voiceStates: Array<{ userId: string; channelId: string }>,
  ) => void;
  private readonly onReady?: () => void;
  private readonly onLog?: (message: string) => void;

  private ws: GatewayWebSocketLike | null = null;
  private state: GatewayConnectionState = "idle";
  private botUser: GatewayBotUser | null = null;
  private readonly botRoleIdsByGuild = new Map<string, Set<string>>();
  private readonly threadsById = new Map<string, GatewayThreadInfo>();
  private readonly voiceChannelByGuildUser = new Map<string, Map<string, string>>();
  private readonly knownUsers = new Map<
    string,
    { username: string; global_name: string | null; bot?: boolean }
  >();
  private readonly voiceAdaptersByGuild = new Map<string, DiscordGatewayAdapterLibraryMethods>();
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private lastSequence: number | null = null;
  private lastError: string | null = null;
  private reconnectCount = 0;
  private reconnectAttempt = 0;
  private connectedAtMs: number | null = null;
  private stopped = false;

  private heartbeatInitialTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatIntervalTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingHeartbeatAck = false;

  constructor(options: DiscordGatewayOptions) {
    this.client = options.client;
    this.eventStore = options.eventStore;
    this.tokenProvider = options.tokenProvider;
    this.enabled = options.enabled ?? true;
    this.gatewayUrlOverride = options.gatewayUrl;
    this.intents = options.intents ?? DEFAULT_GATEWAY_INTENTS;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.jitterFn = options.jitterFn ?? Math.random;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 1_000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    this.invalidSessionDelayMs = options.invalidSessionDelayMs ?? 1_500;
    this.onMessageCreate = options.onMessageCreate;
    this.onReactionAdd = options.onReactionAdd;
    this.onThreadCreate = options.onThreadCreate;
    this.onThreadUpdate = options.onThreadUpdate;
    this.onThreadDelete = options.onThreadDelete;
    this.onVoiceStateChange = options.onVoiceStateChange;
    this.onGuildVoiceStatesLoaded = options.onGuildVoiceStatesLoaded;
    this.onReady = options.onReady;
    this.onLog = options.onLog;

    if (!this.enabled) {
      this.state = "disabled";
    }
  }

  getStatus(): GatewayStatus {
    const uptimeSeconds =
      this.state === "connected" && this.connectedAtMs !== null
        ? Math.max(0, Math.floor((Date.now() - this.connectedAtMs) / 1000))
        : 0;

    return {
      state: this.state,
      connected: this.state === "connected",
      bot_user: this.botUser,
      uptime_seconds: uptimeSeconds,
      buffered_events: this.eventStore.size,
      buffered_mentions: this.eventStore.mentionCount,
      last_event_at: this.eventStore.lastEventAt,
      reconnect_count: this.reconnectCount,
      last_error: this.lastError,
    };
  }

  getBotRoleIds(guildId?: string): string[] {
    if (guildId) {
      return Array.from(this.botRoleIdsByGuild.get(guildId) ?? []);
    }
    const all = new Set<string>();
    for (const roleSet of this.botRoleIdsByGuild.values()) {
      for (const roleId of roleSet) {
        all.add(roleId);
      }
    }
    return Array.from(all);
  }

  getUserVoiceChannelId(guildId: string, userId: string): string | null {
    return this.voiceChannelByGuildUser.get(guildId)?.get(userId) ?? null;
  }

  getVoiceChannelMembers(guildId: string, channelId: string): string[] {
    const guildMap = this.voiceChannelByGuildUser.get(guildId);
    if (!guildMap) {
      return [];
    }
    const botId = this.botUser?.id;
    const members: string[] = [];
    for (const [userId, chId] of guildMap.entries()) {
      if (chId !== channelId) continue;
      if (botId && userId === botId) continue;
      if (this.knownUsers.get(userId)?.bot) continue;
      members.push(userId);
    }
    return members;
  }

  getKnownUserLabel(userId: string): { username: string; global_name: string | null } | null {
    const found = this.knownUsers.get(userId);
    if (!found) return null;
    return { username: found.username, global_name: found.global_name };
  }

  getThreadInfo(threadId: string): GatewayThreadInfo | null {
    return this.threadsById.get(threadId) ?? null;
  }

  getVoiceAdapterCreator(guildId: string): DiscordGatewayAdapterCreator {
    return (methods: DiscordGatewayAdapterLibraryMethods) => {
      this.voiceAdaptersByGuild.set(guildId, methods);
      return {
        sendPayload: (payload: unknown): boolean => {
          const socket = this.ws;
          if (!socket || socket.readyState !== 1) {
            return false;
          }
          try {
            socket.send(JSON.stringify(payload));
            return true;
          } catch {
            return false;
          }
        },
        destroy: (): void => {
          if (this.voiceAdaptersByGuild.get(guildId) === methods) {
            this.voiceAdaptersByGuild.delete(guildId);
          }
        },
      };
    };
  }

  async start(): Promise<void> {
    if (!this.enabled) {
      this.state = "disabled";
      return;
    }
    this.stopped = false;
    await this.connect(false);
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    for (const adapter of Array.from(this.voiceAdaptersByGuild.values())) {
      try {
        adapter.destroy();
      } catch {
        // Ignore adapter destroy errors during shutdown
      }
    }
    this.voiceAdaptersByGuild.clear();
    this.voiceChannelByGuildUser.clear();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        socket.close(1000, "Server shutting down");
      } catch {
        // Ignore close errors during shutdown
      }
    }
    if (this.enabled) {
      this.state = "stopped";
    }
    this.connectedAtMs = null;
    this.eventStore.flush();
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatInitialTimer !== null) {
      clearTimeout(this.heartbeatInitialTimer);
      this.heartbeatInitialTimer = null;
    }
    if (this.heartbeatIntervalTimer !== null) {
      clearInterval(this.heartbeatIntervalTimer);
      this.heartbeatIntervalTimer = null;
    }
    this.awaitingHeartbeatAck = false;
  }

  private clearTimers(): void {
    this.clearHeartbeatTimers();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private log(message: string): void {
    this.onLog?.(redactToken(message, this.tokenProvider()));
  }

  private async resolveConnectUrl(shouldResume: boolean): Promise<string> {
    if (shouldResume && this.resumeGatewayUrl) {
      return normalizeGatewayUrl(this.resumeGatewayUrl);
    }
    if (this.gatewayUrlOverride) {
      return normalizeGatewayUrl(this.gatewayUrlOverride);
    }
    const info = await this.client.getGatewayBot();
    if (!info?.url) {
      throw new Error("Discord /gateway/bot response did not include a WebSocket URL.");
    }
    return normalizeGatewayUrl(info.url);
  }

  private async connect(isReconnect: boolean): Promise<void> {
    if (this.stopped || !this.enabled) {
      return;
    }

    const token = this.tokenProvider()?.trim();
    if (!token) {
      this.state = "stopped";
      this.lastError =
        "DISCORD_BOT_TOKEN is not configured; Gateway listener is not connected.";
      this.log(this.lastError);
      return;
    }

    const shouldResume = Boolean(
      isReconnect && this.sessionId && this.resumeGatewayUrl && this.lastSequence !== null,
    );

    this.state = isReconnect ? "reconnecting" : "connecting";

    let wsUrl: string;
    try {
      wsUrl = await this.resolveConnectUrl(shouldResume);
    } catch (err) {
      const safeErr = redactToken(err instanceof Error ? err.message : String(err), token);
      this.lastError = `Failed to resolve Discord Gateway URL: ${safeErr}`;
      this.log(this.lastError);
      this.scheduleReconnect();
      return;
    }

    if (this.stopped) {
      return;
    }

    let socket: GatewayWebSocketLike;
    try {
      socket = this.webSocketFactory(wsUrl);
    } catch (err) {
      const safeErr = redactToken(err instanceof Error ? err.message : String(err), token);
      this.lastError = `Failed to create Gateway WebSocket: ${safeErr}`;
      this.log(this.lastError);
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.ws !== socket) return;
      this.log(`Gateway WebSocket opened (${shouldResume ? "resume" : "identify"})`);
    });

    socket.addEventListener("message", (event) => {
      if (this.ws !== socket) return;
      this.handleRawMessage(socket, event.data);
    });

    socket.addEventListener("error", (event) => {
      if (this.ws !== socket) return;
      const errDetail =
        event instanceof Error
          ? event.message
          : typeof event === "object" && event !== null && "message" in event
            ? String((event as { message: unknown }).message)
            : "WebSocket transport error";
      this.lastError = redactToken(errDetail, token);
      this.log(`Gateway WebSocket error: ${this.lastError}`);
    });

    socket.addEventListener("close", (event) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearHeartbeatTimers();
      this.connectedAtMs = null;

      if (this.stopped) {
        this.state = "stopped";
        return;
      }

      if (FATAL_CLOSE_CODES.has(event.code)) {
        this.state = "error";
        this.lastError = describeFatalCloseCode(event.code, event.reason);
        this.log(this.lastError);
        return;
      }

      if (NON_RESUMABLE_CLOSE_CODES.has(event.code)) {
        this.clearSession();
      }

      this.log(
        `Gateway WebSocket closed (code ${event.code}${event.reason ? `: ${event.reason}` : ""}); scheduling reconnect`,
      );
      this.scheduleReconnect();
    });
  }

  private clearSession(): void {
    this.sessionId = null;
    this.resumeGatewayUrl = null;
    this.lastSequence = null;
  }

  private sendPayload(socket: GatewayWebSocketLike, payload: { op: number; d: unknown }): void {
    if (this.ws !== socket || socket.readyState !== 1) {
      return;
    }
    socket.send(JSON.stringify(payload));
  }

  private handleRawMessage(socket: GatewayWebSocketLike, data: unknown): void {
    let text: string;
    if (typeof data === "string") {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = new TextDecoder().decode(data);
    } else if (Buffer.isBuffer(data)) {
      text = data.toString("utf8");
    } else {
      return;
    }

    let payload: GatewayPayload;
    try {
      payload = JSON.parse(text) as GatewayPayload;
    } catch {
      return;
    }

    if (typeof payload.s === "number") {
      this.lastSequence = payload.s;
    }

    switch (payload.op) {
      case GATEWAY_OP.HELLO: {
        const hello = payload.d as { heartbeat_interval?: number } | null;
        const intervalMs = hello?.heartbeat_interval ?? 41_250;
        this.startHeartbeat(socket, intervalMs);
        this.sendIdentifyOrResume(socket);
        break;
      }

      case GATEWAY_OP.HEARTBEAT: {
        this.sendPayload(socket, { op: GATEWAY_OP.HEARTBEAT, d: this.lastSequence });
        break;
      }

      case GATEWAY_OP.HEARTBEAT_ACK: {
        this.awaitingHeartbeatAck = false;
        break;
      }

      case GATEWAY_OP.RECONNECT: {
        this.log("Gateway requested RECONNECT (op 7); reconnecting to resume session");
        try {
          socket.close(4000, "Reconnect requested");
        } catch {
          // Close handler triggers reconnect
        }
        break;
      }

      case GATEWAY_OP.INVALID_SESSION: {
        const resumable = payload.d === true;
        this.log(`Gateway sent INVALID_SESSION (op 9, resumable=${resumable})`);
        if (!resumable) {
          this.clearSession();
        }
        this.clearHeartbeatTimers();
        if (this.ws === socket) {
          this.ws = null;
        }
        try {
          socket.close(4000, "Invalid session");
        } catch {
          // Ignore close error
        }
        this.scheduleReconnect(this.invalidSessionDelayMs);
        break;
      }

      case GATEWAY_OP.DISPATCH: {
        this.handleDispatch(payload.t ?? "", payload.d);
        break;
      }

      default:
        break;
    }
  }

  private startHeartbeat(socket: GatewayWebSocketLike, intervalMs: number): void {
    this.clearHeartbeatTimers();
    const safeInterval = Math.max(20, intervalMs);
    const jitter = Math.min(1, Math.max(0, this.jitterFn()));
    const firstDelay = Math.max(10, Math.floor(safeInterval * jitter));

    const sendHeartbeat = () => {
      if (this.ws !== socket || this.stopped) {
        this.clearHeartbeatTimers();
        return;
      }
      if (this.awaitingHeartbeatAck) {
        this.lastError = "Discord Gateway heartbeat ACK timeout; reconnecting.";
        this.log(this.lastError);
        this.clearHeartbeatTimers();
        try {
          socket.close(4000, "Heartbeat ACK timeout");
        } catch {
          // Ignore close error
        }
        return;
      }
      this.awaitingHeartbeatAck = true;
      this.sendPayload(socket, { op: GATEWAY_OP.HEARTBEAT, d: this.lastSequence });
    };

    this.heartbeatInitialTimer = setTimeout(() => {
      this.heartbeatInitialTimer = null;
      sendHeartbeat();
      if (this.ws === socket && !this.stopped) {
        this.heartbeatIntervalTimer = setInterval(sendHeartbeat, safeInterval);
      }
    }, firstDelay);
  }

  private sendIdentifyOrResume(socket: GatewayWebSocketLike): void {
    const token = this.tokenProvider()?.trim();
    if (!token) {
      return;
    }

    if (this.sessionId && this.lastSequence !== null) {
      this.sendPayload(socket, {
        op: GATEWAY_OP.RESUME,
        d: {
          token,
          session_id: this.sessionId,
          seq: this.lastSequence,
        },
      });
      return;
    }

    this.sendPayload(socket, {
      op: GATEWAY_OP.IDENTIFY,
      d: {
        token,
        intents: this.intents,
        properties: {
          os: process.platform,
          browser: "magic-maid",
          device: "magic-maid",
        },
      },
    });
  }

  private handleDispatch(eventType: string, data: unknown): void {
    if (eventType === "READY") {
      const ready = data as {
        session_id?: string;
        resume_gateway_url?: string;
        user?: DiscordUser;
      } | null;
      if (ready?.session_id) {
        this.sessionId = ready.session_id;
      }
      if (ready?.resume_gateway_url) {
        this.resumeGatewayUrl = ready.resume_gateway_url;
      }
      if (ready?.user) {
        if (this.botUser && this.botUser.id !== ready.user.id) {
          this.botRoleIdsByGuild.clear();
        }
        this.botUser = {
          id: ready.user.id,
          username: ready.user.username,
          global_name: ready.user.global_name ?? null,
        };
      }
      this.state = "connected";
      this.lastError = null;
      this.reconnectAttempt = 0;
      this.connectedAtMs = Date.now();
      this.log(`Gateway READY as ${this.botUser?.username ?? "bot"}`);
      if (this.onReady) {
        try {
          this.onReady();
        } catch (err) {
          this.log(`onReady callback error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    }

    if (eventType === "RESUMED") {
      this.state = "connected";
      this.lastError = null;
      this.reconnectAttempt = 0;
      this.connectedAtMs = Date.now();
      this.log("Gateway session RESUMED");
      return;
    }

    if (eventType === "GUILD_CREATE") {
      this.handleGuildCreate(data as RawGuildCreate | null);
      return;
    }

    if (eventType === "GUILD_ROLE_CREATE" || eventType === "GUILD_ROLE_UPDATE") {
      this.handleGuildRoleUpsert(data as RawGuildRoleEvent | null);
      return;
    }

    if (eventType === "GUILD_ROLE_DELETE") {
      this.handleGuildRoleDelete(data as RawGuildRoleDelete | null);
      return;
    }

    if (eventType === "VOICE_STATE_UPDATE") {
      this.handleVoiceStateUpdate(data as RawVoiceState | null);
      return;
    }

    if (eventType === "VOICE_SERVER_UPDATE") {
      this.handleVoiceServerUpdate(data as RawVoiceServerUpdate | null);
      return;
    }

    if (eventType === "THREAD_CREATE") {
      this.handleThreadUpsert(data as RawThreadChannel | null, true);
      return;
    }

    if (eventType === "THREAD_UPDATE") {
      this.handleThreadUpsert(data as RawThreadChannel | null, false);
      return;
    }

    if (eventType === "THREAD_DELETE") {
      this.handleThreadDelete(data as RawThreadChannel | null);
      return;
    }

    if (eventType === "MESSAGE_CREATE") {
      this.handleMessageCreate(data as RawMessageCreate | null);
      return;
    }

    if (eventType === "MESSAGE_REACTION_ADD") {
      this.handleReactionAdd(data as RawReactionAdd | null);
    }
  }

  private handleReactionAdd(raw: RawReactionAdd | null): void {
    if (!raw?.guild_id || !raw.channel_id || !raw.message_id || !raw.user_id || !raw.emoji) {
      return;
    }
    const emojiName = (raw.emoji.name ?? "").trim();
    if (!emojiName && !raw.emoji.id) {
      return;
    }
    const isBot =
      Boolean(raw.member?.user?.bot) ||
      Boolean(this.botUser?.id && raw.user_id === this.botUser.id);
    if (this.onReactionAdd) {
      try {
        this.onReactionAdd({
          guildId: raw.guild_id,
          channelId: raw.channel_id,
          messageId: raw.message_id,
          userId: raw.user_id,
          emojiName,
          emojiId: raw.emoji.id ?? null,
          isBot,
        });
      } catch (err) {
        this.log(
          `onReactionAdd callback error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private toThreadInfo(raw: RawThreadChannel, fallbackGuildId?: string): GatewayThreadInfo | null {
    const id = raw.id;
    const guildId = raw.guild_id ?? fallbackGuildId;
    if (!id || !guildId) {
      return null;
    }
    const existing = this.threadsById.get(id);
    return {
      id,
      guildId,
      parentId: raw.parent_id !== undefined ? raw.parent_id : (existing?.parentId ?? null),
      ownerId: raw.owner_id !== undefined ? raw.owner_id : (existing?.ownerId ?? null),
      name:
        typeof raw.name === "string" && raw.name.trim()
          ? raw.name.trim()
          : (existing?.name ?? "(unnamed thread)"),
      type: typeof raw.type === "number" ? raw.type : (existing?.type ?? 11),
      archived:
        raw.thread_metadata?.archived !== undefined
          ? Boolean(raw.thread_metadata.archived)
          : (existing?.archived ?? false),
      locked:
        raw.thread_metadata?.locked !== undefined
          ? Boolean(raw.thread_metadata.locked)
          : (existing?.locked ?? false),
      autoArchiveDuration:
        typeof raw.thread_metadata?.auto_archive_duration === "number"
          ? raw.thread_metadata.auto_archive_duration
          : (existing?.autoArchiveDuration ?? null),
      ...(raw.newly_created !== undefined ? { newlyCreated: Boolean(raw.newly_created) } : {}),
    };
  }

  private handleThreadUpsert(raw: RawThreadChannel | null, isCreate: boolean): void {
    if (!raw) return;
    const info = this.toThreadInfo(raw);
    if (!info) return;
    this.threadsById.set(info.id, info);
    const cb = isCreate ? this.onThreadCreate : this.onThreadUpdate;
    if (cb) {
      try {
        cb(info);
      } catch (err) {
        this.log(
          `${isCreate ? "onThreadCreate" : "onThreadUpdate"} callback error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  private handleThreadDelete(raw: RawThreadChannel | null): void {
    if (!raw?.id || !raw.guild_id) return;
    const existing = this.threadsById.get(raw.id);
    this.threadsById.delete(raw.id);
    if (this.onThreadDelete) {
      try {
        this.onThreadDelete({
          id: raw.id,
          guildId: raw.guild_id,
          parentId: raw.parent_id ?? existing?.parentId ?? null,
        });
      } catch (err) {
        this.log(
          `onThreadDelete callback error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private handleVoiceStateUpdate(raw: RawVoiceState | null): void {
    if (!raw?.guild_id || !raw.user_id) {
      return;
    }
    const botId = this.botUser?.id;
    let isBot = Boolean(botId && raw.user_id === botId);
    if (raw.member?.user) {
      isBot = isBot || Boolean(raw.member.user.bot);
      this.knownUsers.set(raw.user_id, {
        username: raw.member.user.username,
        global_name: raw.member.nick ?? raw.member.user.global_name ?? null,
        bot: Boolean(raw.member.user.bot),
      });
    } else if (this.knownUsers.get(raw.user_id)?.bot) {
      isBot = true;
    }

    let guildVoiceMap = this.voiceChannelByGuildUser.get(raw.guild_id);
    const oldChannelId = guildVoiceMap?.get(raw.user_id) ?? null;
    const newChannelId = raw.channel_id ?? null;

    if (newChannelId) {
      if (!guildVoiceMap) {
        guildVoiceMap = new Map<string, string>();
        this.voiceChannelByGuildUser.set(raw.guild_id, guildVoiceMap);
      }
      guildVoiceMap.set(raw.user_id, newChannelId);
    } else if (guildVoiceMap) {
      guildVoiceMap.delete(raw.user_id);
    }

    if (botId && raw.user_id === botId) {
      const adapter = this.voiceAdaptersByGuild.get(raw.guild_id);
      if (adapter) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        adapter.onVoiceStateUpdate(raw as any);
      }
      return;
    }

    if (oldChannelId !== newChannelId && this.onVoiceStateChange) {
      try {
        this.onVoiceStateChange({
          guildId: raw.guild_id,
          userId: raw.user_id,
          isBot,
          oldChannelId,
          newChannelId,
        });
      } catch (err) {
        this.log(
          `onVoiceStateChange callback error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private handleVoiceServerUpdate(raw: RawVoiceServerUpdate | null): void {
    if (!raw?.guild_id) {
      return;
    }
    const adapter = this.voiceAdaptersByGuild.get(raw.guild_id);
    if (adapter) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      adapter.onVoiceServerUpdate(raw as any);
    }
  }

  private handleGuildCreate(raw: RawGuildCreate | null): void {
    if (!raw?.id) {
      return;
    }

    const botId = this.botUser?.id;
    if (Array.isArray(raw.voice_states)) {
      const guildVoiceMap = new Map<string, string>();
      const initialStates: Array<{ userId: string; channelId: string }> = [];
      for (const vs of raw.voice_states) {
        if (vs?.user_id && vs.channel_id) {
          guildVoiceMap.set(vs.user_id, vs.channel_id);
          if (!botId || vs.user_id !== botId) {
            initialStates.push({ userId: vs.user_id, channelId: vs.channel_id });
          }
        }
      }
      this.voiceChannelByGuildUser.set(raw.id, guildVoiceMap);
      if (initialStates.length > 0 && this.onGuildVoiceStatesLoaded) {
        try {
          this.onGuildVoiceStatesLoaded(raw.id, initialStates);
        } catch (err) {
          this.log(
            `onGuildVoiceStatesLoaded callback error: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    if (Array.isArray(raw.threads)) {
      for (const rawThread of raw.threads) {
        const info = this.toThreadInfo(rawThread, raw.id);
        if (info) {
          this.threadsById.set(info.id, info);
        }
      }
    }

    if (!botId || !Array.isArray(raw.roles)) {
      return;
    }

    const matched = new Set<string>();
    for (const role of raw.roles) {
      if (role?.id && role.tags?.bot_id === botId) {
        matched.add(role.id);
      }
    }

    if (matched.size > 0) {
      this.botRoleIdsByGuild.set(raw.id, matched);
    } else {
      this.botRoleIdsByGuild.delete(raw.id);
    }
  }

  private handleGuildRoleUpsert(raw: RawGuildRoleEvent | null): void {
    const botId = this.botUser?.id;
    if (!raw?.guild_id || !raw.role?.id || !botId) {
      return;
    }

    let roleSet = this.botRoleIdsByGuild.get(raw.guild_id);
    if (raw.role.tags?.bot_id === botId) {
      if (!roleSet) {
        roleSet = new Set<string>();
        this.botRoleIdsByGuild.set(raw.guild_id, roleSet);
      }
      roleSet.add(raw.role.id);
    } else if (roleSet) {
      roleSet.delete(raw.role.id);
      if (roleSet.size === 0) {
        this.botRoleIdsByGuild.delete(raw.guild_id);
      }
    }
  }

  private handleGuildRoleDelete(raw: RawGuildRoleDelete | null): void {
    if (!raw?.guild_id || !raw.role_id) {
      return;
    }

    const roleSet = this.botRoleIdsByGuild.get(raw.guild_id);
    if (!roleSet) {
      return;
    }
    roleSet.delete(raw.role_id);
    if (roleSet.size === 0) {
      this.botRoleIdsByGuild.delete(raw.guild_id);
    }
  }

  private handleMessageCreate(raw: RawMessageCreate | null): void {
    // Strictly ignore non-guild / DM messages (server channels only)
    if (!raw || !raw.guild_id || !raw.id || !raw.channel_id || !raw.author) {
      return;
    }
    this.knownUsers.set(raw.author.id, {
      username: raw.author.username,
      global_name: raw.author.global_name ?? null,
      bot: Boolean(raw.author.bot),
    });

    const content = typeof raw.content === "string" ? raw.content : "";
    const botId = this.botUser?.id;
    const mentionsBotUser = Boolean(
      botId &&
        ((Array.isArray(raw.mentions) && raw.mentions.some((m) => m.id === botId)) ||
          content.includes(`<@${botId}>`) ||
          content.includes(`<@!${botId}>`)),
    );
    const botRoleIds = this.botRoleIdsByGuild.get(raw.guild_id);
    const mentionsBotRole = Boolean(
      botRoleIds &&
        botRoleIds.size > 0 &&
        ((Array.isArray(raw.mention_roles) &&
          raw.mention_roles.some((roleId) => botRoleIds.has(roleId))) ||
          Array.from(botRoleIds).some((roleId) => content.includes(`<@&${roleId}>`))),
    );
    const mentionsBot = mentionsBotUser || mentionsBotRole;

    const rawRef = raw.referenced_message;
    const referencedMessage: DiscordReferencedMessage | null =
      rawRef && rawRef.id && rawRef.author
        ? {
            id: rawRef.id,
            author: {
              id: rawRef.author.id,
              username: rawRef.author.username,
              global_name: rawRef.author.global_name ?? null,
              bot: Boolean(rawRef.author.bot),
            },
            content: typeof rawRef.content === "string" ? rawRef.content : "",
            attachments: (rawRef.attachments ?? []).map((att) => ({
              id: att.id,
              filename: att.filename,
              url: att.url,
              content_type: att.content_type ?? null,
              size: att.size,
            })),
          }
        : null;

    const reference = readReference(raw);
    const quotedForwards = rawRef ? readReference(rawRef).forwarded : undefined;
    if (referencedMessage && quotedForwards) referencedMessage.forwarded = quotedForwards;

    const record: DiscordEventRecord = {
      id: raw.id,
      guild_id: raw.guild_id,
      channel_id: raw.channel_id,
      author: {
        id: raw.author.id,
        username: raw.author.username,
        global_name: raw.author.global_name ?? null,
        bot: Boolean(raw.author.bot),
      },
      content,
      timestamp: raw.timestamp,
      ...reference,
      reply_to_message_id: reference.reply_to_message_id ?? referencedMessage?.id ?? null,
      ...(referencedMessage ? { referenced_message: referencedMessage } : {}),
      mentions_bot: mentionsBot,
      attachments: (raw.attachments ?? []).map((att) => ({
        id: att.id,
        filename: att.filename,
        url: att.url,
        content_type: att.content_type ?? null,
        size: att.size,
      })),
      embed_count: raw.embeds?.length ?? 0,
    };

    this.eventStore.push(record);

    if (this.onMessageCreate) {
      try {
        this.onMessageCreate(record);
      } catch (err) {
        this.log(
          `onMessageCreate listener error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private scheduleReconnect(explicitDelayMs?: number): void {
    if (this.stopped || !this.enabled || this.reconnectTimer !== null) {
      return;
    }

    const delayMs =
      explicitDelayMs ??
      Math.min(
        this.maxReconnectDelayMs,
        this.initialReconnectDelayMs * Math.pow(2, this.reconnectAttempt),
      );
    this.reconnectAttempt += 1;
    this.reconnectCount += 1;
    this.state = "reconnecting";

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect(true);
    }, delayMs);
  }
}
