import {
  DEFAULT_DISCORD_API_BASE_URL,
  DEFAULT_REQUEST_TIMEOUT_MS,
  redactToken,
} from "./config.js";

export const MAX_MESSAGE_LENGTH = 2000;
export const DEFAULT_USER_AGENT = "DiscordBot (https://github.com/local/discord-mcp, 1.0.0)";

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
  bot?: boolean;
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

export interface DiscordChannel {
  id: string;
  type: number;
  guild_id?: string;
  position?: number;
  name?: string | null;
  topic?: string | null;
  nsfw?: boolean;
  parent_id?: string | null;
  rate_limit_per_user?: number;
  default_auto_archive_duration?: number;
  permission_overwrites?: DiscordPermissionOverwrite[];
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
  message_reference?: {
    message_id?: string;
    channel_id?: string;
    guild_id?: string;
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
  attachments: Array<{
    id: string;
    filename: string;
    url: string;
    content_type: string | null;
    size: number;
  }>;
  embed_count: number;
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
    reply_to_message_id: msg.message_reference?.message_id ?? null,
    attachments: (msg.attachments ?? []).map((att) => ({
      id: att.id,
      filename: att.filename,
      url: att.url,
      content_type: att.content_type ?? null,
      size: att.size,
    })),
    embed_count: msg.embeds?.length ?? 0,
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
    } = {},
  ): Promise<T> {
    const token = this.resolveToken();
    const url = new URL(`${this.apiBaseUrl}${endpoint}`);

    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bot ${token}`,
      "User-Agent": this.userAgent,
      Accept: "application/json",
    };

    let requestBody: string | FormData | undefined;
    if (options.formData !== undefined) {
      requestBody = options.formData;
    } else if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      requestBody = JSON.stringify(options.body);
    }

    const effectiveTimeoutMs = options.timeoutMs ?? this.requestTimeoutMs;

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
            `Discord API request timed out after ${effectiveTimeoutMs}ms (${method} ${endpoint}).`,
            { status: 0 },
          );
        }
        const safeMessage = redactToken(
          err instanceof Error ? err.message : String(err),
          token,
        );
        throw new DiscordApiError(
          `Network error calling Discord API (${method} ${endpoint}): ${safeMessage}`,
          { status: 0 },
        );
      } finally {
        clearTimeout(timeout);
      }

      if (response.status === 204) {
        return undefined as T;
      }

      const rawText = await response.text();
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
          `Discord API ${scopeLabel}rate limit exceeded (HTTP 429) on ${method} ${endpoint}.${retryHint}`,
          {
            status: 429,
            code: errInfo.code,
            retryAfterSeconds,
            isGlobalRateLimit: errInfo.global,
          },
        );
      }

      throw this.buildHttpError(response.status, method, endpoint, errInfo, token, options.context);
    }

    throw new DiscordApiError(
      `Discord API request failed after retries (${method} ${endpoint}).`,
      { status: 429 },
    );
  }

  private buildHttpError(
    status: number,
    method: string,
    endpoint: string,
    errInfo: { message?: string; code?: number; details?: string },
    token: string,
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

  private static readonly SUPPRESS_NOTIFICATIONS_FLAG = 1 << 12; // Discord @silent flag (4096)

  async sendMessage(
    channelId: string,
    content: string,
    options: {
      replyToMessageId?: string;
      repliedUser?: boolean;
      silent?: boolean;
      files?: Array<{ filename: string; data: Uint8Array; contentType?: string }>;
    } = {},
  ): Promise<MessageSummary> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const hasFiles = Array.isArray(options.files) && options.files.length > 0;
    if (!hasFiles && (!content || content.trim().length === 0)) {
      throw new Error("Message content must not be empty.");
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      throw new Error(
        `Message content exceeds Discord's ${MAX_MESSAGE_LENGTH}-character limit (received ${content.length} characters).`,
      );
    }

    const payload: Record<string, unknown> = {};
    if (content && content.length > 0) {
      payload.content = content;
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
    if (options.silent) {
      payload.flags = DiscordClient.SUPPRESS_NOTIFICATIONS_FLAG;
    }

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
      created = await this.request<DiscordMessage>(
        "POST",
        `/channels/${safeChannelId}/messages`,
        {
          formData,
          timeoutMs: Math.max(this.requestTimeoutMs, 60_000),
        },
      );
    } else {
      created = await this.request<DiscordMessage>(
        "POST",
        `/channels/${safeChannelId}/messages`,
        { body: payload },
      );
    }

    return summarizeMessage(created);
  }

  async editMessage(
    channelId: string,
    messageId: string,
    content: string,
    options: { repliedUser?: boolean } = {},
  ): Promise<MessageSummary> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const safeMessageId = assertSnowflake(messageId, "message_id");
    if (!content || content.trim().length === 0) {
      throw new Error("Edited message content must not be empty.");
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      throw new Error(
        `Edited message content exceeds Discord's ${MAX_MESSAGE_LENGTH}-character limit (received ${content.length} characters).`,
      );
    }

    const body: Record<string, unknown> = { content };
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

    const updated = await this.request<DiscordMessage>(
      "PATCH",
      `/channels/${safeChannelId}/messages/${safeMessageId}`,
      {
        body,
        context: "edit_message",
      },
    );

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

  async bulkDeleteMessages(
    channelId: string,
    messageIds: readonly string[],
  ): Promise<{ deleted_count: number; channel_id: string }> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    if (messageIds.length < 2 || messageIds.length > 100) {
      throw new Error("bulkDeleteMessages requires between 2 and 100 message IDs.");
    }
    const safeIds = messageIds.map((id) => assertSnowflake(id, "message_id"));

    await this.request<void>(
      "POST",
      `/channels/${safeChannelId}/messages/bulk-delete`,
      {
        body: { messages: safeIds },
      },
    );

    return {
      deleted_count: safeIds.length,
      channel_id: safeChannelId,
    };
  }

  async clearChannelMessages(
    channelId: string,
    options: {
      limit?: number;
      excludeMessageIds?: readonly string[];
      nowMs?: number;
    } = {},
  ): Promise<{
    channel_id: string;
    deleted_count: number;
    missing_manage_messages: boolean;
  }> {
    const safeChannelId = assertSnowflake(channelId, "channel_id");
    const excluded = new Set(options.excludeMessageIds ?? []);
    const nowMs = options.nowMs ?? Date.now();
    // Discord bulk-delete rejects messages >= 14 days old; use 13d 23h as a clock-skew safety margin.
    const bulkCutoffMs = nowMs - (14 * 24 - 1) * 60 * 60 * 1000;
    const maxToDelete =
      options.limit !== undefined && options.limit > 0 ? options.limit : Number.POSITIVE_INFINITY;

    let deletedCount = 0;
    let before: string | undefined;
    let missingManageMessages = false;

    const deleteSingleWithRetry = async (messageId: string): Promise<"deleted" | "forbidden"> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.deleteMessage(safeChannelId, messageId);
          return "deleted";
        } catch (err) {
          if (err instanceof DiscordApiError) {
            if (err.status === 404) {
              return "deleted";
            }
            if (err.status === 403) {
              return "forbidden";
            }
            if (
              err.status === 429 &&
              attempt < 2 &&
              err.retryAfterSeconds !== undefined &&
              err.retryAfterSeconds >= 0 &&
              err.retryAfterSeconds <= 10
            ) {
              await this.sleepFn(Math.ceil(err.retryAfterSeconds * 1000) + 50);
              continue;
            }
          }
          throw err;
        }
      }
      return "deleted";
    };

    while (deletedCount < maxToDelete) {
      const remaining = Number.isFinite(maxToDelete)
        ? Math.min(100, maxToDelete - deletedCount + excluded.size)
        : 100;
      const page = await this.getMessages(safeChannelId, {
        limit: Math.max(1, Math.min(100, remaining)),
        before,
      });

      if (page.messages.length === 0) {
        break;
      }

      const oldestInPage = page.messages[page.messages.length - 1].id;
      const candidates = page.messages.filter((m) => !excluded.has(m.id));
      const toProcess = Number.isFinite(maxToDelete)
        ? candidates.slice(0, Math.max(0, maxToDelete - deletedCount))
        : candidates;

      const bulkEligible: string[] = [];
      const singleTargets: string[] = [];
      for (const msg of toProcess) {
        const ts = Date.parse(msg.timestamp);
        if (Number.isFinite(ts) && ts > bulkCutoffMs) {
          bulkEligible.push(msg.id);
        } else {
          singleTargets.push(msg.id);
        }
      }

      if (bulkEligible.length === 1) {
        singleTargets.unshift(bulkEligible[0]);
        bulkEligible.length = 0;
      }

      if (bulkEligible.length >= 2) {
        try {
          const res = await this.bulkDeleteMessages(safeChannelId, bulkEligible);
          deletedCount += res.deleted_count;
        } catch (err) {
          if (err instanceof DiscordApiError && err.status === 403) {
            missingManageMessages = true;
            break;
          }
          if (err instanceof DiscordApiError && err.status === 400) {
            // Boundary race where a message just crossed 14 days: fall back to single deletes
            singleTargets.unshift(...bulkEligible);
          } else {
            throw err;
          }
        }
      }

      for (const mid of singleTargets) {
        if (deletedCount >= maxToDelete) {
          break;
        }
        const outcome = await deleteSingleWithRetry(mid);
        if (outcome === "forbidden") {
          missingManageMessages = true;
          break;
        }
        deletedCount += 1;
      }

      if (missingManageMessages) {
        break;
      }

      // Advance cursor to older messages so we never loop forever if excluded messages stay behind
      if (oldestInPage === before) {
        break;
      }
      before = oldestInPage;
      if (page.messages.length < 100 && !Number.isFinite(maxToDelete)) {
        break;
      }
    }

    return {
      channel_id: safeChannelId,
      deleted_count: deletedCount,
      missing_manage_messages: missingManageMessages,
    };
  }

  async nukeChannel(
    channelId: string,
    options: {
      stageHiddenForBotId?: string;
      beforeDelete?: (created: {
        old_channel_id: string;
        new_channel_id: string;
        name: string;
        guild_id: string;
        overwrites_copied: number;
      }) => Promise<void>;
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

    const createBody: Record<string, unknown> = {
      name: existing.name || "channel",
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

    // Create the cloned channel FIRST so the original channel is never lost if permissions are missing.
    const created = await this.request<DiscordChannel>(
      "POST",
      `/guilds/${existing.guild_id}/channels`,
      { body: createBody },
    );

    const summary = {
      old_channel_id: safeChannelId,
      new_channel_id: created.id,
      name: created.name ?? existing.name ?? "channel",
      guild_id: existing.guild_id,
      overwrites_copied: overwrites.length,
    };

    try {
      if (options.beforeDelete) {
        await options.beforeDelete(summary);
      }
      if (stageHidden) {
        await this.request<DiscordChannel>("PATCH", `/channels/${created.id}`, {
          body: { permission_overwrites: overwrites },
        });
      }
      await this.request<void>("DELETE", `/channels/${safeChannelId}`);
    } catch (err) {
      // Best-effort rollback of the duplicate clone if staging, reveal, or deleting the original failed
      await this.request<void>("DELETE", `/channels/${created.id}`).catch(() => {});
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
