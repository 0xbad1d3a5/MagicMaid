import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { redactToken } from "./config.js";
import type { CopilotBridgeStatus } from "./copilot-bridge.js";
import { DiscordClient, MAX_MESSAGE_LENGTH } from "./discord.js";
import type { EventRingBuffer } from "./events.js";
import type { GatewayStatus } from "./gateway.js";

export const SERVER_NAME = "discord-mcp";
export const SERVER_VERSION = "1.0.0";

export interface DiscordMcpServerOptions {
  eventStore?: EventRingBuffer;
  gateway?: {
    getStatus(): GatewayStatus;
  };
  copilotBridge?: {
    getStatus(): CopilotBridgeStatus;
  };
}

const snowflakeSchema = z
  .string()
  .trim()
  .regex(/^\d{17,22}$/, "Must be a valid Discord snowflake ID (17-22 digits).");

function toSuccessResult(data: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function toErrorResult(err: unknown): CallToolResult {
  const rawMessage = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: redactToken(rawMessage),
      },
    ],
  };
}

async function runTool(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const result = await fn();
    return toSuccessResult(result);
  } catch (err) {
    return toErrorResult(err);
  }
}

export function createDiscordMcpServer(
  client: DiscordClient,
  options: DiscordMcpServerOptions = {},
): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  server.registerTool(
    "get_bot_info",
    {
      title: "Get Bot Info",
      description:
        "Verify Discord Bot authentication and return the authenticated bot user's ID, username, and display name.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => runTool(() => client.getBotInfo()),
  );

  server.registerTool(
    "list_guilds",
    {
      title: "List Discord Servers (Guilds)",
      description:
        "List the Discord servers (guilds) that the bot is a member of. Returns guild IDs and names.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Maximum number of guilds to return (1-200, default 200)."),
        before: snowflakeSchema
          .optional()
          .describe("Return guilds before this guild ID (cannot be combined with 'after')."),
        after: snowflakeSchema
          .optional()
          .describe("Return guilds after this guild ID (cannot be combined with 'before')."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ limit, before, after }) =>
      runTool(async () => {
        const guilds = await client.listGuilds({ limit, before, after });
        return { count: guilds.length, guilds };
      }),
  );

  server.registerTool(
    "list_channels",
    {
      title: "List Server Channels",
      description:
        "List channels in a Discord server (guild) with readable channel types and parent category names.",
      inputSchema: {
        guild_id: snowflakeSchema.describe("Discord server (guild) ID."),
        type: z
          .enum([
            "all",
            "text",
            "announcement",
            "voice",
            "category",
            "forum",
            "stage_voice",
            "media",
          ])
          .optional()
          .describe("Optional channel type filter (defaults to 'all')."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ guild_id, type }) =>
      runTool(async () => {
        const allChannels = await client.listChannels(guild_id);
        const channels =
          type && type !== "all"
            ? allChannels.filter((ch) => ch.type_name === type)
            : allChannels;
        return {
          guild_id,
          count: channels.length,
          channels,
        };
      }),
  );

  server.registerTool(
    "get_messages",
    {
      title: "Get Channel Messages",
      description:
        "Read recent messages from a Discord channel with optional pagination ('before', 'after', or 'around' a message ID).",
      inputSchema: {
        channel_id: snowflakeSchema.describe("Discord channel ID."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Number of messages to fetch (1-100, default 25)."),
        before: snowflakeSchema
          .optional()
          .describe("Fetch messages before this message ID (mutually exclusive with after/around)."),
        after: snowflakeSchema
          .optional()
          .describe("Fetch messages after this message ID (mutually exclusive with before/around)."),
        around: snowflakeSchema
          .optional()
          .describe("Fetch messages around this message ID (mutually exclusive with before/after)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ channel_id, limit, before, after, around }) =>
      runTool(() => client.getMessages(channel_id, { limit, before, after, around })),
  );

  server.registerTool(
    "send_message",
    {
      title: "Send Message",
      description:
        "Send a message (up to 2000 characters) to a Discord channel, optionally replying to an existing message.",
      inputSchema: {
        channel_id: snowflakeSchema.describe("Discord channel ID."),
        content: z
          .string()
          .min(1, "Message content must not be empty.")
          .max(MAX_MESSAGE_LENGTH, `Message content cannot exceed ${MAX_MESSAGE_LENGTH} characters.`)
          .describe("Message text to send (1-2000 characters)."),
        reply_to_message_id: snowflakeSchema
          .optional()
          .describe("Optional message ID in the same channel to reply to."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ channel_id, content, reply_to_message_id }) =>
      runTool(() =>
        client.sendMessage(channel_id, content, {
          replyToMessageId: reply_to_message_id,
        }),
      ),
  );

  server.registerTool(
    "edit_message",
    {
      title: "Edit Bot Message",
      description:
        "Edit the text content of a message previously sent by this bot (up to 2000 characters).",
      inputSchema: {
        channel_id: snowflakeSchema.describe("Discord channel ID."),
        message_id: snowflakeSchema.describe("ID of the bot's message to edit."),
        content: z
          .string()
          .min(1, "Edited message content must not be empty.")
          .max(MAX_MESSAGE_LENGTH, `Message content cannot exceed ${MAX_MESSAGE_LENGTH} characters.`)
          .describe("New message text (1-2000 characters)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ channel_id, message_id, content }) =>
      runTool(() => client.editMessage(channel_id, message_id, content)),
  );

  server.registerTool(
    "delete_message",
    {
      title: "Delete Message",
      description:
        "Delete a message in a Discord channel (works for the bot's own messages, or others if the bot has Manage Messages permission).",
      inputSchema: {
        channel_id: snowflakeSchema.describe("Discord channel ID."),
        message_id: snowflakeSchema.describe("ID of the message to delete."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ channel_id, message_id }) =>
      runTool(() => client.deleteMessage(channel_id, message_id)),
  );

  server.registerTool(
    "add_reaction",
    {
      title: "Add Reaction",
      description:
        "Add an emoji reaction to a Discord message. Accepts standard Unicode emojis (e.g. '👍') or custom emojis ('name:id' or '<:name:id>').",
      inputSchema: {
        channel_id: snowflakeSchema.describe("Discord channel ID."),
        message_id: snowflakeSchema.describe("ID of the message to react to."),
        emoji: z
          .string()
          .trim()
          .min(1, "Emoji must not be empty.")
          .describe("Unicode emoji (e.g. '👍') or custom emoji ('name:id' or '<:name:id>')."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ channel_id, message_id, emoji }) =>
      runTool(() => client.addReaction(channel_id, message_id, emoji)),
  );

  if (options.eventStore) {
    const eventStore = options.eventStore;
    server.registerTool(
      "get_recent_events",
      {
        title: "Get Recent Gateway Events",
        description:
          "Read buffered real-time guild MESSAGE_CREATE events captured by the shared Discord Gateway v10 listener (newest first). Server channels only.",
        inputSchema: {
          mentions_only: z
            .boolean()
            .optional()
            .describe("Only return messages that mention the bot (default false)."),
          channel_id: snowflakeSchema
            .optional()
            .describe("Filter events to a specific Discord channel ID."),
          guild_id: snowflakeSchema
            .optional()
            .describe("Filter events to a specific Discord server (guild) ID."),
          after_message_id: snowflakeSchema
            .optional()
            .describe("Only return events with a message ID newer than this snowflake ID."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe("Maximum number of events to return (1-100, default 25)."),
          include_bot: z
            .boolean()
            .optional()
            .describe("Include messages authored by bots (default false)."),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ mentions_only, channel_id, guild_id, after_message_id, limit, include_bot }) =>
        runTool(async () => {
          const events = eventStore.query({
            mentions_only: mentions_only ?? false,
            channel_id,
            guild_id,
            after_message_id,
            limit: limit ?? 25,
            include_bot: include_bot ?? false,
          });
          return {
            count: events.length,
            buffered_total: eventStore.size,
            events,
          };
        }),
    );
  }

  if (options.gateway) {
    const gateway = options.gateway;
    const copilotBridge = options.copilotBridge;
    server.registerTool(
      "get_gateway_status",
      {
        title: "Get Discord Gateway Status",
        description:
          "Return the live connection state, bot identity, uptime, buffered event counts, reconnect stats, and Copilot CLI bridge status for the shared Discord Gateway v10 listener.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () =>
        runTool(async () => ({
          ...gateway.getStatus(),
          ...(copilotBridge ? { copilot_bridge: copilotBridge.getStatus() } : {}),
        })),
    );
  }

  return server;
}
