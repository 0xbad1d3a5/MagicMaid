import { randomBytes } from "node:crypto";
import {
  DEFAULT_DISCORD_API_BASE_URL,
  DEFAULT_REQUEST_TIMEOUT_MS,
  redactToken,
} from "../core/config.js";

export const MAX_MESSAGE_LENGTH = 2000;
export const DEFAULT_USER_AGENT = "DiscordBot (https://github.com/local/magic-maid, 1.0.0)";

const SNOWFLAKE_RE = /^\d{17,22}$/;

export const CHANNEL_TYPE_NAMES: Record<number, string> = {
  0: "text",
  1: "dm",
  2: "voice",
  3: "group_dm",
  4: "category",
  5: "announcement",
  10: "announcement_thread",
  11: "public_thread",
  12: "private_thread",
  13: "stage_voice",
  14: "directory",
  15: "forum",
  16: "media",
};

export interface DiscordUser {
  id: string;
  username: string;
  discriminator: string;
  global_name?: string | null;
  avatar?: string | null;
  bot?: boolean;
}

export interface DiscordGuildMember {
  nick?: string | null;
  avatar?: string | null;
  user?: DiscordUser;
}

export interface DiscordWebhook {
  id: string;
  type: number;
  guild_id?: string | null;
  channel_id?: string | null;
  name?: string | null;
  token?: string;
}

export interface DiscordGuild {
  id: string;
  name: string;
  icon?: string | null;
  owner?: boolean;
  permissions?: string;
  features?: string[];
}

export interface DiscordPermissionOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

export interface DiscordThreadMetadata {
  archived?: boolean;
  auto_archive_duration?: number;
  archive_timestamp?: string;
  locked?: boolean;
}

export interface DiscordChannel {
  id: string;
  type: number;
  guild_id?: string;
  position?: number;
  name?: string | null;
  topic?: string | null;
  nsfw?: boolean;
  parent_id?: string | null;
  owner_id?: string | null;
  rate_limit_per_user?: number;
  default_auto_archive_duration?: number;
  permission_overwrites?: DiscordPermissionOverwrite[];
  thread_metadata?: DiscordThreadMetadata;
  recipients?: DiscordUser[];
}

export interface DmChannelSummary {
  channel_id: string;
  type: number;
  type_name: string;
  recipient: {
    id: string;
    username: string;
    global_name: string | null;
  } | null;
}

export interface ThreadSummary {
  id: string;
  guild_id: string | null;
  parent_id: string | null;
  owner_id: string | null;
  name: string;
  type: number;
  archived: boolean;
  locked: boolean;
  auto_archive_duration: number | null;
}

export function isThreadChannelType(channelType: number | undefined | null): boolean {
  return channelType === 10 || channelType === 11 || channelType === 12;
}

export function summarizeThread(channel: DiscordChannel): ThreadSummary {
  return {
    id: channel.id,
    guild_id: channel.guild_id ?? null,
    parent_id: channel.parent_id ?? null,
    owner_id: channel.owner_id ?? null,
    name: channel.name ?? "(unnamed thread)",
    type: channel.type,
    archived: Boolean(channel.thread_metadata?.archived),
    locked: Boolean(channel.thread_metadata?.locked),
    auto_archive_duration:
      typeof channel.thread_metadata?.auto_archive_duration === "number"
        ? channel.thread_metadata.auto_archive_duration
        : null,
  };
}

export interface DiscordAttachment {
  id: string;
  filename: string;
  url: string;
  content_type?: string;
  size: number;
}

export interface DiscordReaction {
  count: number;
  me: boolean;
  emoji: {
    id: string | null;
    name: string | null;
    animated?: boolean;
  };
}

export interface DiscordMessage {
  id: string;
  channel_id: string;
  author: DiscordUser;
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  pinned?: boolean;
  type?: number;
  attachments?: DiscordAttachment[];
  embeds?: unknown[];
  stickers?: unknown[];
  sticker_items?: unknown[];
  reactions?: DiscordReaction[];
  message_reference?: MessageReference;
  message_snapshots?: MessageSnapshot[];
}

interface MessageReference {
  /** 1 for a forward, otherwise a reply. */
  type?: number;
  message_id?: string;
  channel_id?: string;
  guild_id?: string;
}

interface MessageSnapshot {
  message?: { content?: string; attachments?: DiscordAttachment[] };
}

const FORWARD_REFERENCE = 1;

/** A forward. Discord doesn't say who wrote the original, and leaves the message that carries it empty. */
export interface ForwardedMessage {
  /** The message that carries it. */
  id: string;
  original_channel_id: string | null;
  original_message_id: string | null;
  content: string;
  attachments: MessageSummary["attachments"];
}

/** What a message points to: the message it replies to, or the ones it forwards. */
export function readReference(msg: { id: string; message_reference?: MessageReference; message_snapshots?: MessageSnapshot[] }): {
  reply_to_message_id: string | null;
  forwarded?: ForwardedMessage[];
} {
  const ref = msg.message_reference;
  if (ref?.type !== FORWARD_REFERENCE) return { reply_to_message_id: ref?.message_id ?? null };
  const snapshots = msg.message_snapshots?.length ? msg.message_snapshots : [{}];
  return {
    reply_to_message_id: null,
    forwarded: snapshots.map(({ message }) => ({
      id: msg.id,
      original_channel_id: ref.channel_id ?? null,
      original_message_id: ref.message_id ?? null,
      content: message?.content ?? "",
      attachments: (message?.attachments ?? []).map((att) => ({
        id: att.id,
        filename: att.filename,
        url: att.url,
        content_type: att.content_type ?? null,
        size: att.size,
      })),
    })),
  };
}

export interface ChannelSummary {
  id: string;
  name: string;
  type: number;
  type_name: string;
  category_id: string | null;
  category_name: string | null;
  position: number;
  topic: string | null;
  nsfw: boolean;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: DiscordEmbedField[];
  image?: { url: string };
  footer?: { text: string };
  timestamp?: string;
}

export interface MessageSummary {
  id: string;
  channel_id: string;
  author: {
    id: string;
    username: string;
    global_name: string | null;
    bot: boolean;
  };
  content: string;
  timestamp: string;
  edited_timestamp: string | null;
  reply_to_message_id: string | null;
  forwarded?: ForwardedMessage[];
  attachments: Array<{
    id: string;
    filename: string;
    url: string;
    content_type: string | null;
    size: number;
  }>;
  embed_count: number;
  embed_image_urls?: string[];
  reactions: Array<{
    emoji: string;
    count: number;
    me: boolean;
  }>;
}

export interface GetMessagesResult {
  channel_id: string;
  count: number;
  messages: MessageSummary[];
  warning?: string;
}

export interface DiscordApplicationEmoji {
  id: string;
  name: string;
}

export interface DiscordClientOptions {
  botToken?: string;
  tokenProvider?: () => string | undefined;
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
  userAgent?: string;
  fetchFn?: typeof fetch;
  maxRateLimitRetries?: number;
  maxAutoRetrySeconds?: number;
  sleepFn?: (ms: number) => Promise<void>;
  envFilePath?: string;
}

export class DiscordApiError extends Error {
  readonly status: number;
  readonly code?: number;
  readonly retryAfterSeconds?: number;
  readonly isGlobalRateLimit?: boolean;

  constructor(
    message: string,
    options: {
      status: number;
      code?: number;
      retryAfterSeconds?: number;
      isGlobalRateLimit?: boolean;
    },
  ) {
    super(message);
    this.name = "DiscordApiError";
    this.status = options.status;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.isGlobalRateLimit = options.isGlobalRateLimit;
  }
}

export function assertSnowflake(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!SNOWFLAKE_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${fieldName} "${trimmed}": expected a Discord snowflake ID (17-22 digits).`,
    );
  }
  return trimmed;
}

export function encodeEmojiForReaction(emoji: string): string {
  const trimmed = emoji.trim();
  if (!trimmed) {
    throw new Error("Emoji must not be empty.");
  }

  // Matches <:name:123456789012345678> or <a:name:123456789012345678>
  const angleMatch = /^<a?:([A-Za-z0-9_~]+):(\d{17,22})>$/.exec(trimmed);
  if (angleMatch) {
    const [, name, id] = angleMatch;
    return `${encodeURIComponent(name)}:${id}`;
  }

  // Matches custom emoji shorthand name:123456789012345678
  const customMatch = /^([A-Za-z0-9_~]+):(\d{17,22})$/.exec(trimmed);
  if (customMatch) {
    const [, name, id] = customMatch;
    return `${encodeURIComponent(name)}:${id}`;
  }

  // Standard Unicode emoji
  return encodeURIComponent(trimmed);
}

export function getChannelTypeName(type: number): string {
  return CHANNEL_TYPE_NAMES[type] ?? `type_${type}`;
}

/** How long to wait before each new try when Discord itself has a problem. About a minute in total. */
const SEND_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDiscordErrorBody(body: unknown): {
  message?: string;
  code?: number;
  retryAfter?: number;
  global?: boolean;
  details?: string;
} {
  if (!body || typeof body !== "object") {
    return {};
  }
  const obj = body as Record<string, unknown>;
  const message = typeof obj.message === "string" ? obj.message : undefined;
  const code = typeof obj.code === "number" ? obj.code : undefined;
  const retryAfter = typeof obj.retry_after === "number" ? obj.retry_after : undefined;
  const global = typeof obj.global === "boolean" ? obj.global : undefined;
  let details: string | undefined;
  if (obj.errors && typeof obj.errors === "object") {
    try {
      details = JSON.stringify(obj.errors);
    } catch {
      details = undefined;
    }
  }
  return { message, code, retryAfter, global, details };
}

function summarizeMessage(msg: DiscordMessage): MessageSummary {
  return {
    id: msg.id,
    channel_id: msg.channel_id,
    author: {
      id: msg.author.id,
      username: msg.author.username,
      global_name: msg.author.global_name ?? null,
      bot: Boolean(msg.author.bot),
    },
    content: msg.content,
    timestamp: msg.timestamp,
    edited_timestamp: msg.edited_timestamp ?? null,
    ...readReference(msg),
    attachments: (msg.attachments ?? []).map((att) => ({
      id: att.id,
      filename: att.filename,
      url: att.url,
      content_type: att.content_type ?? null,
      size: att.size,
    })),
    embed_count: msg.embeds?.length ?? 0,
    embed_image_urls: (msg.embeds ?? [])
      .map((e) => {
        const rec = e as { image?: { url?: unknown } } | null | undefined;
        return typeof rec?.image?.url === "string" ? rec.image.url : null;
      })
      .filter((u): u is string => Boolean(u)),
    reactions: (msg.reactions ?? []).map((reaction) => {
      const emojiLabel = reaction.emoji.id
        ? `${reaction.emoji.name ?? "emoji"}:${reaction.emoji.id}`
        : (reaction.emoji.name ?? "");
      return {
        emoji: emojiLabel,
        count: reaction.count,
        me: reaction.me,
      };
    }),
  };
}

export class DiscordClient {
  private readonly botToken?: string;
  private readonly tokenProvider?: () => string | undefined;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly userAgent: string;
  private readonly fetchFn: typeof fetch;
  private readonly maxRateLimitRetries: number;
  private readonly maxAutoRetrySeconds: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly envFilePath?: string;

  constructor(options: DiscordClientOptions = {}) {
    this.botToken = options.botToken;
    this.tokenProvider = options.tokenProvider;
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_DISCORD_API_BASE_URL).replace(/\/+$/, "");
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.maxRateLimitRetries = options.maxRateLimitRetries ?? 1;
    this.maxAutoRetrySeconds = options.maxAutoRetrySeconds ?? 2;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.envFilePath = options.envFilePath;
  }

  private resolveToken(): string {
    const token = (this.tokenProvider ? this.tokenProvider() : this.botToken)?.trim();
    if (!token) {
      const locationHint = this.envFilePath
        ? ` or save it to "${this.envFilePath}" (for example via scripts\\set-token.ps1)`
        : " or save it in your local gitignored .env file";
      throw new DiscordApiError(
        `DISCORD_BOT_TOKEN is not configured. Set the DISCORD_BOT_TOKEN environment variable${locationHint}. ` +
          "Use an official Discord Bot token from the Discord Developer Portal (never a personal user token).",
        { status: 0 },
      );
    }
    return token;
  }

  private async request<T>(
    method: string,
    endpoint: string,
    options: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      formData?: FormData;
      timeoutMs?: number;
      context?: string;
      noAuth?: boolean;
      redactSecret?: string;
    } = {},
  ): Promise<T> {
    const token = options.noAuth ? undefined : this.resolveToken();
    const secretToRedact = options.redactSecret ?? token;
    const url = new URL(`${this.apiBaseUrl}${endpoint}`);

    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      "User-Agent": this.userAgent,
      Accept: "application/json",
    };
    if (token) {
      headers.Authorization = `Bot ${token}`;
    }

    let requestBody: string | FormData | undefined;
    if (options.formData !== undefined) {
      requestBody = options.formData;
    } else if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      requestBody = JSON.stringify(options.body);
    }

    const effectiveTimeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const safeEndpoint = redactToken(endpoint, secretToRedact);

    for (let attempt = 0; attempt <= this.maxRateLimitRetries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);

      let response: Response;
      try {
        response = await this.fetchFn(url.toString(), {
          method,
          headers,
          body: requestBody,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timeout);
        if (err instanceof Error && err.name === "AbortError") {
          throw new DiscordApiError(
            `Discord API request timed out after ${effectiveTimeoutMs}ms (${method} ${safeEndpoint}).`,
            { status: 0 },
          );
        }
        const safeMessage = redactToken(
          err instanceof Error ? err.message : String(err),
          secretToRedact,
        );
        throw new DiscordApiError(
          `Network error calling Discord API (${method} ${safeEndpoint}): ${safeMessage}`,
          { status: 0 },
        );
      } finally {
        clearTimeout(timeout);
      }

      if (response.status === 204) {
        return undefined as T;
      }

      const rawText = await response.text().catch((err: unknown) => {
        const reason = redactToken(err instanceof Error ? err.message : String(err), secretToRedact);
        throw new DiscordApiError(`Lost the connection to Discord (${method} ${safeEndpoint}): ${reason}`, { status: 0 });
      });
      let parsedBody: unknown;
      if (rawText) {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          parsedBody = rawText;
        }
      }

      if (response.ok) {
        return parsedBody as T;
      }

      const errInfo = formatDiscordErrorBody(parsedBody);

      if (response.status === 429) {
        const headerRetry =
          response.headers.get("retry-after") ??
          response.headers.get("x-ratelimit-reset-after");
        const parsedHeaderRetry = headerRetry ? Number.parseFloat(headerRetry) : undefined;
        const retryAfterSeconds =
          errInfo.retryAfter ??
          (parsedHeaderRetry !== undefined && Number.isFinite(parsedHeaderRetry)
            ? parsedHeaderRetry
            : undefined);

        if (
          attempt < this.maxRateLimitRetries &&
          retryAfterSeconds !== undefined &&
          retryAfterSeconds >= 0 &&
          retryAfterSeconds <= this.maxAutoRetrySeconds
        ) {
          await this.sleepFn(Math.ceil(retryAfterSeconds * 1000));
          continue;
        }

        const scopeLabel = errInfo.global ? "global " : "";
        const retryHint =
          retryAfterSeconds !== undefined
            ? ` Retry after ${retryAfterSeconds}s.`
            : " Please wait briefly before retrying.";
        throw new DiscordApiError(
          `Discord API ${scopeLabel}rate limit exceeded (HTTP 429) on ${method} ${safeEndpoint}.${retryHint}`,
          {
            status: 429,
            code: errInfo.code,
            retryAfterSeconds,
            isGlobalRateLimit: errInfo.global,
          },
        );
      }

      throw this.buildHttpError(
        response.status,
        method,
        safeEndpoint,
        errInfo,
        secretToRedact,
        options.context,
      );
    }

    throw new DiscordApiError(
      `Discord API request failed after retries (${method} ${safeEndpoint}).`,
      { status: 429 },
    );
  }

  private buildHttpError(
    status: number,
    method: string,
    endpoint: string,
    errInfo: { message?: string; code?: number; details?: string },
    token?: string,
    context?: string,
  ): DiscordApiError {
    const discordMsg = errInfo.message
      ? redactToken(errInfo.message, token)
      : `HTTP ${status}`;
    const codeTag = errInfo.code !== undefined ? ` (Discord code ${errInfo.code})` : "";

    if (status === 401) {
      return new DiscordApiError(
        `Discord authentication failed (HTTP 401): ${discordMsg}. Verify DISCORD_BOT_TOKEN is a valid, active Bot token from the Discord Developer Portal (do not use a personal user token).`,
        { status, code: errInfo.code },
      );
    }

    if (status === 403) {
      let hint =
        "Ensure the bot is invited to the server and has the required channel permissions (e.g. View Channel, Read Message History, Send Messages, Add Reactions).";
      if (errInfo.code === 50005 || context === "edit_message") {
        hint =
          "Discord bots can only edit their own messages. Verify the message was authored by this bot and the bot still has access to the channel.";
      } else if (errInfo.code === 50007) {
        hint =
          "Cannot send Direct Messages to this user. Ensure the user shares a mutual server with the bot and allows Direct Messages from server members.";
      } else if (errInfo.code === 50001) {
        hint =
          "Missing Access: ensure the bot is a member of this server and has View Channel permission on the target channel (including private channel overrides).";
      } else if (errInfo.code === 50013) {
        hint =
          "Missing Permissions: grant the bot the required role/channel permission (Read Message History, Send Messages, Manage Messages, or Add Reactions).";
      }
      return new DiscordApiError(
        `Discord permission error (HTTP 403)${codeTag}: ${discordMsg}. ${hint}`,
        { status, code: errInfo.code },
      );
    }

    if (status === 404) {
      return new DiscordApiError(
        `Discord resource not found (HTTP 404)${codeTag}: ${discordMsg}. Verify the guild/channel/message ID is correct and accessible to this bot.`,
        { status, code: errInfo.code },
      );
    }

    const detailSuffix = errInfo.details
      ? ` Details: ${redactToken(errInfo.details, token)}`
      : "";
    return new DiscordApiError(
      `Discord API error (HTTP ${status})${codeTag} on ${method} ${endpoint}: ${discordMsg}.${detailSuffix}`,
      { status, code: errInfo.code },
    );
  }

  async getBotInfo(): Promise<{
    id: string;
    username: string;
    global_name: string | null;
    discriminator: string;
    bot: boolean;
  }> {
    const user = await this.request<DiscordUser>("GET", "/users/@me");
    return {
      id: user.id,
      username: user.username,
      global_name: user.global_name ?? null,
      discriminator: user.discriminator,
      bot: Boolean(user.bot),
    };
  }

  async getGatewayBot(): Promise<{
    url: string;
    shards?: number;
  }> {
    return this.request<{ url: string; shards?: number }>("GET", "/gateway/bot");
  }

  async listApplicationEmojis(applicationId: string): Promise<DiscordApplicationEmoji[]> {
    const safeAppId = assertSnowflake(applicationId, "application_id");
    const data = await this.request<{ items?: Array<{ id?: string; name?: string }> }>(
      "GET",
      `/applications/${safeAppId}/emojis`,
      { context: "list_application_emojis" },
    );
    return (data.items ?? [])
      .filter((e): e is { id: string; name: string } => Boolean(e?.id && e?.name))
      .map((e) => ({ id: e.id, name: e.name }));
  }

  async createApplicationEmoji(
    applicationId: string,
    name: string,
    pngBytes: Uint8Array,
  ): Promise<DiscordApplicationEmoji> {
    const safeAppId = assertSnowflake(applicationId, "application_id");
    const safeName = name.trim().replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 32);
    if (!safeName || safeName.length < 2) {
      throw new Error(`Invalid Discord emoji name: "${name}"`);
    }
    const image = `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`;
    const created = await this.request<{ id: string; name: string }>(
      "POST",
      `/applications/${safeAppId}/emojis`,
      {
        body: { name: safeName, image },
        context: "create_application_emoji",
      },
    );
    return { id: created.id, name: created.name };
  }

  async deleteApplicationEmoji(applicationId: string, emojiId: string): Promise<void> {
    const safeAppId = assertSnowflake(applicationId, "application_id");
    const safeEmojiId = assertSnowflake(emojiId, "emoji_id");
    await this.request<void>("DELETE", `/applications/${safeAppId}/emojis/${safeEmojiId}`, {
      context: "delete_application_emoji",
    });
  }

  async listGuilds(
    options: { limit?: number; before?: string; after?: string } = {},
  ): Promise<
    Array<{
      id: string;
      name: string;
      owner: boolean;
      permissions: string | null;
    }>
  > {
    if (options.limit !== undefined && (options.limit < 1 || options.limit > 200)) {
      throw new Error("limit must be between 1 and 200.");
    }
    const before = options.before ? assertSnowflake(options.before, "before") : undefined;
    const after = options.after ? assertSnowflake(options.after, "after") : undefined;
    if (before && after) {
      throw new Error("Specify at most one of 'before' or 'after'.");
    }

    const guilds = await this.request<DiscordGuild[]>("GET", "/users/@me/guilds", {
      query: {
        limit: options.limit,
        before,
        after,
      },
    });

    return guilds.map((g) => ({
      id: g.id,
      name: g.name,
      owner: Boolean(g.owner),
      permissions: g.permissions ?? null,
    }));
  }

  async listChannels(guildId: string): Promise<ChannelSummary[]> {
    const safeGuildId = assertSnowflake(guildId, "guild_id");
    const channels = await this.request<DiscordChannel[]>(
      "GET",
      `/guilds/${safeGuildId}/channels`,
    );

    const categories = new Map<string, string>();
    for (const ch of channels) {
      if (ch.type === 4 && ch.name) {
        categories.set(ch.id, ch.name);
      }
    }

    const summarized: ChannelSummary[] = channels.map((ch) => ({
      id: ch.id,
      name: ch.name ?? "",
      type: ch.type,
      type_name: getChannelTypeName(ch.type),
      category_id: ch.parent_id ?? null,
      category_name: ch.parent_id ? (categories.get(ch.parent_id) ?? null) : null,
      position: ch.position ?? 0,
      topic: ch.topic ?? null,
      nsfw: Boolean(ch.nsfw),
    }));

    summarized.sort((a, b) => {
      if (a.type === 4 && b.type !== 4) return -1;
      if (a.type !== 4 && b.type === 4) return 1;
      return a.position - b.position || a.name.localeCompare(b.name);
    });

    return summarized;
  }

  async getMessages(
    channelId: string,
    options: { limit?: number; before?: string; after?: string; around?: string } = {},
  ): Promise<GetMessagesResult> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const limit = options.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("limit must be an integer between 1 and 100.");
    }

    const cursors = [
      options.before ? "before" : null,
      options.after ? "after" : null,
      options.around ? "around" : null,
    ].filter(Boolean);
    if (cursors.length > 1) {
      throw new Error(
        "Discord API allows only one pagination cursor at a time ('before', 'after', or 'around').",
      );
    }

    const before = options.before ? assertSnowflake(options.before, "before") : undefined;
    const after = options.after ? assertSnowflake(options.after, "after") : undefined;
    const around = options.around ? assertSnowflake(options.around, "around") : undefined;

    const rawMessages = await this.request<DiscordMessage[]>(
      "GET",
      `/channels/${safeChannelId}/messages`,
      {
        query: { limit, before, after, around },
      },
    );

    const messages = rawMessages.map(summarizeMessage);

    // Detect likely missing Message Content Intent: regular messages (default=0, reply=19)
    // from non-bot users have empty content and no attachments, embeds, or stickers.
    const nonBotMessages = rawMessages.filter(
      (m) => !m.author.bot && (m.type === undefined || m.type === 0 || m.type === 19),
    );
    const hasSuspiciousEmptyContent =
      nonBotMessages.length > 0 &&
      nonBotMessages.every(
        (m) =>
          m.content.trim() === "" &&
          (m.attachments?.length ?? 0) === 0 &&
          (m.embeds?.length ?? 0) === 0 &&
          (m.stickers?.length ?? 0) === 0 &&
          (m.sticker_items?.length ?? 0) === 0,
      );

    const result: GetMessagesResult = {
      channel_id: safeChannelId,
      count: messages.length,
      messages,
    };

    if (hasSuspiciousEmptyContent) {
      result.warning =
        "Returned messages have empty content with no attachments or embeds. " +
        "Enable 'Message Content Intent' in the Discord Developer Portal (Application -> Bot -> Privileged Gateway Intents -> Message Content Intent) if message text is being stripped.";
    }

    return result;
  }

  private static readonly SUPPRESS_EMBEDS_FLAG = 1 << 2;
  private static readonly SUPPRESS_NOTIFICATIONS_FLAG = 1 << 12; // Discord @silent flag (4096)

  async sendMessage(
    channelId: string,
    content: string,
    options: {
      replyToMessageId?: string;
      repliedUser?: boolean;
      silent?: boolean;
      suppressEmbeds?: boolean;
      embeds?: DiscordEmbed[];
      files?: Array<{ filename: string; data: Uint8Array; contentType?: string }>;
      /** Discord doesn't post a message again if it had one with the same nonce in the last few minutes. */
      nonce?: string;
      /** False when the caller tries again itself. */
      retry?: boolean;
    } = {},
  ): Promise<MessageSummary> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const hasFiles = Array.isArray(options.files) && options.files.length > 0;
    const hasEmbeds = Array.isArray(options.embeds) && options.embeds.length > 0;
    if (!hasFiles && !hasEmbeds && (!content || content.trim().length === 0)) {
      throw new Error("Message content must not be empty.");
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      throw new Error(
        `Message content exceeds Discord's ${MAX_MESSAGE_LENGTH}-character limit (received ${content.length} characters).`,
      );
    }

    const payload: Record<string, unknown> = { nonce: options.nonce ?? randomBytes(12).toString("hex"), enforce_nonce: true };
    if (content && content.length > 0) {
      payload.content = content;
    }
    if (hasEmbeds && options.embeds) {
      payload.embeds = options.embeds;
    }
    if (options.replyToMessageId) {
      const safeReplyId = assertSnowflake(options.replyToMessageId, "reply_to_message_id");
      payload.message_reference = {
        message_id: safeReplyId,
        fail_if_not_exists: false,
      };
    }
    if (options.repliedUser === false) {
      payload.allowed_mentions = {
        parse: [],
        replied_user: false,
      };
    } else if (options.repliedUser === true) {
      payload.allowed_mentions = {
        replied_user: true,
      };
    }
    const flags =
      (options.silent ? DiscordClient.SUPPRESS_NOTIFICATIONS_FLAG : 0) |
      (options.suppressEmbeds ? DiscordClient.SUPPRESS_EMBEDS_FLAG : 0);
    if (flags) payload.flags = flags;

    let request: Parameters<DiscordClient["request"]>[2] = { body: payload };
    if (hasFiles && options.files) {
      const formData = new FormData();
      formData.append("payload_json", JSON.stringify(payload));
      options.files.forEach((file, idx) => {
        const bytes = new Uint8Array(file.data.byteLength);
        bytes.set(file.data);
        const blob = new Blob([bytes], {
          type: file.contentType || "application/octet-stream",
        });
        formData.append(`files[${idx}]`, blob, file.filename);
      });
      request = { formData, timeoutMs: Math.max(this.requestTimeoutMs, 60_000) };
    }

    this.resolveToken(); // Without a token, trying again is pointless.
    for (let attempt = 0; ; attempt++) {
      try {
        return summarizeMessage(await this.request<DiscordMessage>("POST", `/channels/${safeChannelId}/messages`, request));
      } catch (err) {
        const discordIsDown = err instanceof DiscordApiError && (err.status === 0 || err.status >= 500);
        if (!discordIsDown || options.retry === false || attempt >= SEND_RETRY_DELAYS_MS.length) throw err;
        await this.sleepFn(SEND_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  async forwardMessage(
    targetChannelId: string,
    sourceChannelId: string,
    sourceMessageId: string,
    options: { silent?: boolean } = {},
  ): Promise<MessageSummary> {
    const safeTargetId = assertSnowflake(targetChannelId, "target_channel_id");
    const safeSourceChannelId = assertSnowflake(sourceChannelId, "source_channel_id");
    const safeSourceMessageId = assertSnowflake(sourceMessageId, "source_message_id");

    const payload: Record<string, unknown> = {
      message_reference: {
        type: FORWARD_REFERENCE,
        channel_id: safeSourceChannelId,
        message_id: safeSourceMessageId,
      },
    };
    if (options.silent) {
      payload.flags = DiscordClient.SUPPRESS_NOTIFICATIONS_FLAG;
    }

    const created = await this.request<DiscordMessage>(
      "POST",
      `/channels/${safeTargetId}/messages`,
      { body: payload },
    );
    return summarizeMessage(created);
  }

  async openDm(userId: string): Promise<DmChannelSummary> {
    const safeUserId = assertSnowflake(userId, "user_id");
    const channel = await this.request<DiscordChannel>("POST", "/users/@me/channels", {
      body: { recipient_id: safeUserId },
    });
    const recipient =
      channel.recipients?.find((u) => u.id === safeUserId) ?? channel.recipients?.[0];
    return {
      channel_id: channel.id,
      type: channel.type,
      type_name: getChannelTypeName(channel.type),
      recipient: recipient
        ? {
            id: recipient.id,
            username: recipient.username,
            global_name: recipient.global_name ?? null,
          }
        : null,
    };
  }

  async getGuildMember(guildId: string, userId: string): Promise<DiscordGuildMember> {
    const safeGuildId = assertSnowflake(guildId, "guild_id");
    const safeUserId = assertSnowflake(userId, "user_id");
    return this.request<DiscordGuildMember>(
      "GET",
      `/guilds/${safeGuildId}/members/${safeUserId}`,
    );
  }

  async listChannelWebhooks(channelId: string): Promise<DiscordWebhook[]> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const list = await this.request<DiscordWebhook[]>(
      "GET",
      `/channels/${safeChannelId}/webhooks`,
    );
    return Array.isArray(list) ? list : [];
  }

  async createWebhook(channelId: string, name: string): Promise<DiscordWebhook> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const cleanName = name.trim().slice(0, 80) || "Teto Webhook";
    return this.request<DiscordWebhook>(
      "POST",
      `/channels/${safeChannelId}/webhooks`,
      { body: { name: cleanName } },
    );
  }

  async executeWebhook(
    webhookId: string,
    webhookToken: string,
    options: {
      content?: string;
      username?: string;
      avatarUrl?: string;
      threadId?: string;
      silent?: boolean;
      allowMentions?: boolean;
      files?: Array<{ filename: string; data: Uint8Array; contentType?: string }>;
    },
  ): Promise<MessageSummary> {
    const safeWebhookId = assertSnowflake(webhookId, "webhook_id");
    const safeToken = webhookToken.trim();
    if (!safeToken) {
      throw new Error("Webhook token must not be empty.");
    }
    const content = options.content ?? "";
    const hasFiles = Array.isArray(options.files) && options.files.length > 0;
    if (!hasFiles && content.trim().length === 0) {
      throw new Error("Webhook message content must not be empty.");
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      throw new Error(
        `Webhook message content exceeds Discord's ${MAX_MESSAGE_LENGTH}-character limit.`,
      );
    }

    const payload: Record<string, unknown> = {};
    if (content.length > 0) {
      payload.content = content;
    }
    if (options.username && options.username.trim()) {
      payload.username = options.username.trim().slice(0, 80);
    }
    if (options.avatarUrl && options.avatarUrl.trim()) {
      payload.avatar_url = options.avatarUrl.trim();
    }
    if (options.allowMentions === false) {
      payload.allowed_mentions = { parse: [] };
    }
    if (options.silent) {
      payload.flags = DiscordClient.SUPPRESS_NOTIFICATIONS_FLAG;
    }

    const query: Record<string, string | number | undefined> = {
      wait: "true",
      ...(options.threadId ? { thread_id: assertSnowflake(options.threadId, "thread_id") } : {}),
    };
    const endpoint = `/webhooks/${safeWebhookId}/${encodeURIComponent(safeToken)}`;

    let created: DiscordMessage;
    if (hasFiles && options.files) {
      const formData = new FormData();
      formData.append("payload_json", JSON.stringify(payload));
      options.files.forEach((file, idx) => {
        const bytes = new Uint8Array(file.data.byteLength);
        bytes.set(file.data);
        const blob = new Blob([bytes], {
          type: file.contentType || "application/octet-stream",
        });
        formData.append(`files[${idx}]`, blob, file.filename);
      });
      created = await this.request<DiscordMessage>("POST", endpoint, {
        query,
        formData,
        timeoutMs: Math.max(this.requestTimeoutMs, 60_000),
        noAuth: true,
        redactSecret: safeToken,
      });
    } else {
      created = await this.request<DiscordMessage>("POST", endpoint, {
        query,
        body: payload,
        noAuth: true,
        redactSecret: safeToken,
      });
    }

    return summarizeMessage(created);
  }

  async editMessage(
    channelId: string,
    messageId: string,
    content?: string,
    options: {
      repliedUser?: boolean;
      suppressEmbeds?: boolean;
      embeds?: DiscordEmbed[];
      files?: Array<{ filename: string; data: Uint8Array; contentType?: string }>;
      replaceAttachments?: boolean;
    } = {},
  ): Promise<MessageSummary> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const safeMessageId = assertSnowflake(messageId, "message_id");
    const hasFiles = Array.isArray(options.files) && options.files.length > 0;
    const hasEmbeds = Array.isArray(options.embeds) && options.embeds.length > 0;
    const text = content ?? "";
    if (!hasFiles && !hasEmbeds && text.trim().length === 0) {
      throw new Error("Edited message content must not be empty.");
    }
    if (text.length > MAX_MESSAGE_LENGTH) {
      throw new Error(
        `Edited message content exceeds Discord's ${MAX_MESSAGE_LENGTH}-character limit (received ${text.length} characters).`,
      );
    }

    const body: Record<string, unknown> = {};
    if (options.suppressEmbeds) {
      body.flags = DiscordClient.SUPPRESS_EMBEDS_FLAG;
    }
    if (content !== undefined) {
      body.content = content;
    }
    if (options.embeds !== undefined) {
      body.embeds = options.embeds;
    }
    if (options.repliedUser === false) {
      body.allowed_mentions = {
        parse: [],
        replied_user: false,
      };
    } else if (options.repliedUser === true) {
      body.allowed_mentions = {
        replied_user: true,
      };
    }

    if (options.replaceAttachments ?? hasFiles) {
      body.attachments = [];
    }
    let updated: DiscordMessage;
    if (hasFiles && options.files) {
      const formData = new FormData();
      formData.append("payload_json", JSON.stringify(body));
      options.files.forEach((file, idx) => {
        const bytes = new Uint8Array(file.data.byteLength);
        bytes.set(file.data);
        const blob = new Blob([bytes], {
          type: file.contentType || "application/octet-stream",
        });
        formData.append(`files[${idx}]`, blob, file.filename);
      });
      updated = await this.request<DiscordMessage>(
        "PATCH",
        `/channels/${safeChannelId}/messages/${safeMessageId}`,
        {
          formData,
          timeoutMs: Math.max(this.requestTimeoutMs, 60_000),
          context: "edit_message",
        },
      );
    } else {
      updated = await this.request<DiscordMessage>(
        "PATCH",
        `/channels/${safeChannelId}/messages/${safeMessageId}`,
        {
          body,
          context: "edit_message",
        },
      );
    }

    return summarizeMessage(updated);
  }

  async deleteMessage(
    channelId: string,
    messageId: string,
  ): Promise<{ deleted: true; channel_id: string; message_id: string }> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const safeMessageId = assertSnowflake(messageId, "message_id");

    await this.request<void>(
      "DELETE",
      `/channels/${safeChannelId}/messages/${safeMessageId}`,
    );

    return {
      deleted: true,
      channel_id: safeChannelId,
      message_id: safeMessageId,
    };
  }

  async updateChannel(
    channelId: string,
    options: {
      topic?: string | null;
      permissionOverwrites?: Array<{
        id: string;
        type: 0 | 1;
        allow: string;
        deny: string;
      }>;
    },
  ): Promise<DiscordChannel> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const body: Record<string, unknown> = {};
    if (options.topic !== undefined) {
      body.topic = options.topic;
    }
    if (options.permissionOverwrites !== undefined) {
      body.permission_overwrites = options.permissionOverwrites;
    }
    return this.request<DiscordChannel>("PATCH", `/channels/${safeChannelId}`, { body });
  }

  async deleteChannel(
    channelId: string,
  ): Promise<{ deleted: true; channel_id: string }> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    await this.request<void>("DELETE", `/channels/${safeChannelId}`);
    return {
      deleted: true,
      channel_id: safeChannelId,
    };
  }

  async getChannel(channelId: string): Promise<DiscordChannel> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    return this.request<DiscordChannel>("GET", `/channels/${safeChannelId}`);
  }

  async listActiveThreads(
    guildId: string,
    parentChannelId?: string,
  ): Promise<ThreadSummary[]> {
    const safeGuildId = assertSnowflake(guildId, "guild_id");
    const safeParentId = parentChannelId
      ? assertSnowflake(parentChannelId, "parent_channel_id")
      : undefined;
    const resp = await this.request<{ threads?: DiscordChannel[] }>(
      "GET",
      `/guilds/${safeGuildId}/threads/active`,
    );
    const threads = Array.isArray(resp?.threads) ? resp.threads : [];
    return threads
      .filter(
        (t) =>
          isThreadChannelType(t.type) &&
          (!safeParentId || t.parent_id === safeParentId) &&
          !t.thread_metadata?.archived,
      )
      .map(summarizeThread);
  }

  async listArchivedThreads(channelId: string): Promise<ThreadSummary[]> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const byId = new Map<string, ThreadSummary>();
    for (const kind of ["public", "private"] as const) {
      try {
        const resp = await this.request<{ threads?: DiscordChannel[] }>(
          "GET",
          `/channels/${safeChannelId}/threads/archived/${kind}`,
          { query: { limit: 50 } },
        );
        const list = Array.isArray(resp?.threads) ? resp.threads : [];
        for (const t of list) {
          if (isThreadChannelType(t.type)) {
            byId.set(t.id, { ...summarizeThread(t), archived: true });
          }
        }
      } catch (err) {
        // Private archived threads may return 403 if not a member or unsupported on channel type
        if (kind === "public") {
          throw err;
        }
      }
    }
    return Array.from(byId.values());
  }

  async createThread(
    channelId: string,
    options: {
      name: string;
      type?: 11 | 12;
      autoArchiveDuration?: number;
      messageId?: string;
    },
  ): Promise<ThreadSummary> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const cleanName = options.name.trim().slice(0, 100);
    if (!cleanName) {
      throw new Error("Thread name must not be empty.");
    }
    const body: Record<string, unknown> = {
      name: cleanName,
    };
    if (
      typeof options.autoArchiveDuration === "number" &&
      [60, 1440, 4320, 10080].includes(options.autoArchiveDuration)
    ) {
      body.auto_archive_duration = options.autoArchiveDuration;
    }

    let endpoint: string;
    if (options.messageId) {
      const safeMsgId = assertSnowflake(options.messageId, "message_id");
      endpoint = `/channels/${safeChannelId}/messages/${safeMsgId}/threads`;
    } else {
      body.type = options.type === 12 ? 12 : 11;
      endpoint = `/channels/${safeChannelId}/threads`;
    }

    const created = await this.request<DiscordChannel>("POST", endpoint, { body });
    return summarizeThread(created);
  }

  async addThreadMember(threadId: string, userId: string): Promise<void> {
    const safeThreadId = assertSnowflake(threadId, "thread_id");
    const safeUserId = assertSnowflake(userId, "user_id");
    await this.request<void>("PUT", `/channels/${safeThreadId}/thread-members/${safeUserId}`);
  }

  async updateThread(
    threadId: string,
    options: {
      archived?: boolean;
      locked?: boolean;
      autoArchiveDuration?: number;
      name?: string;
    },
  ): Promise<ThreadSummary> {
    const safeThreadId = assertSnowflake(threadId, "thread_id");
    const body: Record<string, unknown> = {};
    if (typeof options.archived === "boolean") {
      body.archived = options.archived;
    }
    if (typeof options.locked === "boolean") {
      body.locked = options.locked;
    }
    if (
      typeof options.autoArchiveDuration === "number" &&
      [60, 1440, 4320, 10080].includes(options.autoArchiveDuration)
    ) {
      body.auto_archive_duration = options.autoArchiveDuration;
    }
    if (typeof options.name === "string" && options.name.trim()) {
      body.name = options.name.trim().slice(0, 100);
    }
    const updated = await this.request<DiscordChannel>("PATCH", `/channels/${safeThreadId}`, {
      body,
    });
    return summarizeThread(updated);
  }

  async nukeChannel(
    channelId: string,
    options: {
      stageHiddenForBotId?: string;
      onBeforeCreate?: (source: {
        old_channel_id: string;
        guild_id: string;
        name: string;
        parent_id: string | null;
      }) => void | Promise<void>;
      beforeDelete?: (created: {
        old_channel_id: string;
        new_channel_id: string;
        name: string;
        guild_id: string;
        overwrites_copied: number;
        parent_id?: string | null;
      }) => Promise<void>;
      onAfterReveal?: (created: {
        old_channel_id: string;
        new_channel_id: string;
        name: string;
        guild_id: string;
        overwrites_copied: number;
        parent_id?: string | null;
      }) => void | Promise<void>;
      onRollbackComplete?: () => void;
    } = {},
  ): Promise<{
    old_channel_id: string;
    new_channel_id: string;
    name: string;
    guild_id: string;
    overwrites_copied: number;
  }> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const existing = await this.request<DiscordChannel>("GET", `/channels/${safeChannelId}`);

    if (!existing.guild_id) {
      throw new Error("Cannot nuke a non-guild channel.");
    }
    if (existing.type !== 0 && existing.type !== 5) {
      throw new Error(
        `!nuke only supports text and announcement channels (got channel type ${getChannelTypeName(existing.type)}).`,
      );
    }

    const overwrites = Array.isArray(existing.permission_overwrites)
      ? existing.permission_overwrites.map((ow) => ({
          id: ow.id,
          type: ow.type,
          allow: ow.allow,
          deny: ow.deny,
        }))
      : [];

    const stageHidden = Boolean(options.beforeDelete && options.stageHiddenForBotId);
    const stagedOverwrites = stageHidden
      ? [
          // Hide from @everyone and block typing while staging the header media/lyrics/report
          { id: existing.guild_id, type: 0, allow: "0", deny: "3072" }, // VIEW_CHANNEL (1024) | SEND_MESSAGES (2048)
          {
            id: assertSnowflake(options.stageHiddenForBotId!, "stageHiddenForBotId"),
            type: 1,
            allow: "3072",
            deny: "0",
          },
        ]
      : overwrites;

    const channelName = existing.name || "channel";
    const parentId = existing.parent_id ?? null;

    const createBody: Record<string, unknown> = {
      name: channelName,
      type: existing.type,
      nsfw: Boolean(existing.nsfw),
      rate_limit_per_user: existing.rate_limit_per_user ?? 0,
      permission_overwrites: stagedOverwrites,
    };
    if (existing.topic !== undefined && existing.topic !== null) {
      createBody.topic = existing.topic;
    }
    if (existing.position !== undefined) {
      createBody.position = existing.position;
    }
    if (existing.parent_id !== undefined) {
      createBody.parent_id = existing.parent_id;
    }
    if (existing.default_auto_archive_duration !== undefined) {
      createBody.default_auto_archive_duration = existing.default_auto_archive_duration;
    }

    // Journal intent BEFORE creating the clone so even a power cut mid-POST is recoverable.
    if (options.onBeforeCreate) {
      await options.onBeforeCreate({
        old_channel_id: safeChannelId,
        guild_id: existing.guild_id,
        name: channelName,
        parent_id: parentId,
      });
    }

    // Create the cloned channel FIRST so the original channel is never lost if permissions are missing.
    let created: DiscordChannel;
    try {
      created = await this.request<DiscordChannel>(
        "POST",
        `/guilds/${existing.guild_id}/channels`,
        { body: createBody },
      );
    } catch (postErr) {
      // Definitive 4xx rejection means Discord did not create a clone; network/5xx errors keep WAL for recovery
      if (postErr instanceof DiscordApiError && postErr.status >= 400 && postErr.status < 500) {
        options.onRollbackComplete?.();
      }
      throw postErr;
    }

    const summary = {
      old_channel_id: safeChannelId,
      new_channel_id: created.id,
      name: created.name ?? channelName,
      guild_id: existing.guild_id,
      overwrites_copied: overwrites.length,
    };
    const callbackMeta = { ...summary, parent_id: parentId };

    try {
      if (options.beforeDelete) {
        await options.beforeDelete(callbackMeta);
      }
      if (stageHidden) {
        await this.request<DiscordChannel>("PATCH", `/channels/${created.id}`, {
          body: { permission_overwrites: overwrites },
        });
      }
      if (options.onAfterReveal) {
        await options.onAfterReveal(callbackMeta);
      }
      try {
        await this.request<void>("DELETE", `/channels/${safeChannelId}`);
      } catch (deleteErr) {
        if (!(deleteErr instanceof DiscordApiError && deleteErr.status === 404)) {
          throw deleteErr;
        }
      }
    } catch (err) {
      // Best-effort rollback of the duplicate clone if staging, reveal, or deleting the original failed
      let rollbackOk = false;
      try {
        await this.request<void>("DELETE", `/channels/${created.id}`);
        rollbackOk = true;
      } catch (rbErr) {
        if (rbErr instanceof DiscordApiError && rbErr.status === 404) {
          rollbackOk = true;
        }
      }
      if (rollbackOk) {
        options.onRollbackComplete?.();
      }
      throw err;
    }

    return summary;
  }

  async addReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<{ added: true; channel_id: string; message_id: string; emoji: string }> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const safeMessageId = assertSnowflake(messageId, "message_id");
    const encodedEmoji = encodeEmojiForReaction(emoji);

    await this.request<void>(
      "PUT",
      `/channels/${safeChannelId}/messages/${safeMessageId}/reactions/${encodedEmoji}/@me`,
    );

    return {
      added: true,
      channel_id: safeChannelId,
      message_id: safeMessageId,
      emoji: emoji.trim(),
    };
  }

  async triggerTyping(channelId: string): Promise<void> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    await this.request<void>("POST", `/channels/${safeChannelId}/typing`);
  }
}
