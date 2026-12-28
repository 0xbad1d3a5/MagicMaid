import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DISCORD_DATA_NOTICE } from "../replies/discord-text.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { DiscordVoiceManager } from "../voice/voice-manager.js";
import { redactToken } from "../core/config.js";
import type { BridgeVoiceGateway, CopilotBridgeStatus } from "../bridge/copilot-bridge.js";
import { DiscordClient, MAX_MESSAGE_LENGTH } from "../discord/rest-client.js";
import type { EventRingBuffer } from "../discord/events.js";
import type { GatewayStatus } from "../discord/gateway.js";
import type { Actor } from "../access/policy.js";
import type { TetoLifecycle } from "../service/lifecycle.js";
import type { LolTracker } from "../service/lol-tracker.js";
import type { Desktop } from "../desktop/desktop.js";
import type { Scheduler } from "../scheduler/scheduler.js";

const MAX_MCP_UPLOAD_FILES = 10;
const MAX_MCP_UPLOAD_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB

function guessUploadContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".ogg" || ext === ".opus") return "audio/ogg";
  if (ext === ".wav") return "audio/wav";
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".txt" || ext === ".md" || ext === ".log") return "text/plain; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  return "application/octet-stream";
}

export const SERVER_NAME = "magic-maid";
export const SERVER_VERSION = "1.0.0";
/** The name Copilot sees, which prefixes the tool names (`discord-send_message`). */
export const DISCORD_MCP_SERVER_NAME = "discord";

export interface DiscordMcpServerOptions {
  eventStore?: EventRingBuffer;
  gateway?: {
    getStatus(): GatewayStatus;
  };
  copilotBridge?: {
    getStatus(): CopilotBridgeStatus;
    handoffToThread(params: {
      ownerUserId: string;
      threadId: string;
      prompt: string;
      sourceLabel?: string;
      summary?: string;
    }): Promise<{ thread_id: string; anchor_message_id: string; queued: true }>;
  };
  /** The admin whose chat is connected. Schedules, handoffs and restarts need one. */
  actor?: Actor;
  lifecycle?: TetoLifecycle | null;
  desktop?: Desktop;
  lolTracker?: LolTracker;
  /** The channel or thread the connected chat is being answered in. */
  currentChannelId?: () => string | null;
  voiceManager?: DiscordVoiceManager;
  voiceGateway?: BridgeVoiceGateway;
  scheduler?: Scheduler;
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

async function runTool<T>(fn: () => Promise<T>): Promise<CallToolResult> {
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
      runTool(async () => ({
        notice: DISCORD_DATA_NOTICE,
        ...(await client.getMessages(channel_id, { limit, before, after, around })),
      })),
  );

  const loadUploadFiles = (filePaths?: string[]) =>
    (filePaths ?? []).map((filePath) => {
      if (!existsSync(filePath)) {
        throw new Error(`Attachment file not found: ${filePath}`);
      }
      const st = statSync(filePath);
      if (!st.isFile()) {
        throw new Error(`Attachment path is not a regular file: ${filePath}`);
      }
      if (st.size > MAX_MCP_UPLOAD_FILE_BYTES) {
        throw new Error(
          `Attachment file exceeds ${Math.round(MAX_MCP_UPLOAD_FILE_BYTES / (1024 * 1024))} MiB limit: ${filePath}`,
        );
      }
      const filename = path.basename(filePath);
      const data = new Uint8Array(readFileSync(filePath));
      return {
        filename,
        data,
        contentType: guessUploadContentType(filename),
      };
    });

  server.registerTool(
    "send_message",
    {
      title: "Send Message",
      description:
        "Send a message (up to 2000 characters) and/or local file attachments to a Discord channel over UTF-8 JSON-RPC, optionally replying to an existing message or sending silently.",
      inputSchema: {
        channel_id: snowflakeSchema.describe("Discord channel ID."),
        content: z
          .string()
          .max(MAX_MESSAGE_LENGTH, `Message content cannot exceed ${MAX_MESSAGE_LENGTH} characters.`)
          .optional()
          .describe("Message text to send (up to 2000 characters; optional if file_paths is provided)."),
        reply_to_message_id: snowflakeSchema
          .optional()
          .describe("Optional message ID in the same channel to reply to."),
        silent: z
          .boolean()
          .optional()
          .describe("Optional: suppress Discord push notifications (@silent flag)."),
        file_paths: z
          .array(z.string().min(1))
          .max(MAX_MCP_UPLOAD_FILES)
          .optional()
          .describe("Optional list of local absolute file paths to attach (images, videos, documents)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ channel_id, content, reply_to_message_id, silent, file_paths }) =>
      runTool(() => {
        const files = loadUploadFiles(file_paths);
        return client.sendMessage(channel_id, content ?? "", {
          replyToMessageId: reply_to_message_id,
          silent,
          files: files.length > 0 ? files : undefined,
        });
      }),
  );

  server.registerTool(
    "edit_message",
    {
      title: "Edit Bot Message",
      description:
        "Edit the text content and/or replace file attachments of a message previously sent by this bot.",
      inputSchema: {
        channel_id: snowflakeSchema.describe("Discord channel ID."),
        message_id: snowflakeSchema.describe("ID of the bot's message to edit."),
        content: z
          .string()
          .max(MAX_MESSAGE_LENGTH, `Message content cannot exceed ${MAX_MESSAGE_LENGTH} characters.`)
          .optional()
          .describe("New message text (0-2000 characters; optional if file_paths is provided)."),
        file_paths: z
          .array(z.string().min(1))
          .max(MAX_MCP_UPLOAD_FILES)
          .optional()
          .describe("Optional list of local absolute file paths to replace existing attachments."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ channel_id, message_id, content, file_paths }) =>
      runTool(() => {
        const files = loadUploadFiles(file_paths);
        return client.editMessage(channel_id, message_id, content, {
          files: files.length > 0 ? files : undefined,
          replaceAttachments: files.length > 0,
        });
      }),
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
            notice: DISCORD_DATA_NOTICE,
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
          ...(options.voiceManager ? { voice: options.voiceManager.getStatus() } : {}),
          ...(options.scheduler ? { scheduler: options.scheduler.getStatus() } : {}),
        })),
    );
  }

  if (options.voiceManager && options.voiceGateway) {
    const voiceManager = options.voiceManager;
    const voiceGateway = options.voiceGateway;

    server.registerTool(
      "join_voice_channel",
      {
        title: "Join Discord Voice Channel",
        description:
          "Join a Discord voice channel, listen to allowlisted speakers via local ASR, and speak replies via local TTS.",
        inputSchema: {
          guild_id: snowflakeSchema.describe("Discord server (guild) ID."),
          channel_id: snowflakeSchema.describe("Discord voice channel ID to join."),
          text_channel_id: snowflakeSchema.describe(
            "Discord text channel ID where live transcripts and full replies are posted.",
          ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ guild_id, channel_id, text_channel_id }) =>
        runTool(() =>
          voiceManager.join({
            guildId: guild_id,
            channelId: channel_id,
            textChannelId: text_channel_id,
            adapterCreator: voiceGateway.getVoiceAdapterCreator(guild_id),
          }),
        ),
    );

    server.registerTool(
      "leave_voice_channel",
      {
        title: "Leave Discord Voice Channel",
        description: "Disconnect the bot from the active voice channel in a Discord server.",
        inputSchema: {
          guild_id: snowflakeSchema.describe("Discord server (guild) ID."),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ guild_id }) =>
        runTool(async () => ({
          guild_id,
          disconnected: voiceManager.leave(guild_id),
        })),
    );

    server.registerTool(
      "speak_in_voice",
      {
        title: "Speak In Discord Voice Channel",
        description: "Synthesize text with local TTS and speak it aloud in the currently connected voice channel.",
        inputSchema: {
          guild_id: snowflakeSchema.describe("Discord server (guild) ID."),
          text: z.string().trim().min(1).max(2000).describe("Text to speak aloud in the voice channel."),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ guild_id, text }) =>
        runTool(async () => ({
          guild_id,
          spoke: await voiceManager.speak(guild_id, text, { force: true }),
        })),
    );

    server.registerTool(
      "get_voice_status",
      {
        title: "Get Voice Channel Status",
        description: "Return active Discord voice channel sessions, ASR/TTS models, and listener counts.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => runTool(async () => voiceManager.getStatus()),
    );
  }

  if (options.actor && options.copilotBridge) {
    const { actor, copilotBridge } = options;
    server.registerTool(
      "handoff_to_thread",
      {
        title: "Hand Off to Thread",
        description:
          "Queue a prompt in another Teto thread, which has its own Copilot session. Include everything that session needs, since it can't see this chat. Only use this when the user asks for work to be handed off or queued in a thread.",
        inputSchema: {
          thread_id: snowflakeSchema.describe("Thread to hand the work to."),
          prompt: z.string().trim().min(1).max(16_000).describe("Self-contained prompt for the thread's session."),
          summary: z.string().trim().max(400).optional().describe("Short preview shown in the thread."),
          source_label: z.string().trim().max(80).optional().describe("Where this comes from, e.g. 'main chat'."),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async ({ thread_id, prompt, summary, source_label }) =>
        runTool(() =>
          copilotBridge.handoffToThread({
            ownerUserId: actor.userId,
            threadId: thread_id,
            prompt,
            summary,
            sourceLabel: source_label,
          }),
        ),
    );
  }

  if (options.actor && options.lifecycle) {
    const lifecycle = options.lifecycle;
    server.registerTool(
      "restart_teto",
      {
        title: "Restart Teto",
        description:
          "Restart Teto to load a new build. 'quick' replaces the main process within seconds and keeps queued messages and every reply in progress, including this one. 'full' also restarts all Copilot processes and changes the key; it waits for every reply in progress (including this one), so end your turn afterwards. `!queue` messages and background follow-ups are held until it is done; direct messages are still answered. Use 'full' only when worker flags, worker environment, or acp-daemon code changed. If the new build can't load, nothing is restarted and the error is returned. This is the only way to restart Teto from a chat; never stop its processes yourself.",
        inputSchema: {
          mode: z.enum(["quick", "full"]),
          reason: z.string().trim().min(1).max(300).describe("Shown to everyone in the main channel. A few plain words on what's new or why, e.g. \"`!ask` now survives restarts\"."),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      async ({ mode, reason }) => runTool(() => lifecycle.restart(mode, { reason })),
    );
  }

  if (options.actor && options.desktop) {
    const desktop = options.desktop;
    server.registerTool(
      "desktop_programs",
      {
        title: "Desktop Programs",
        description:
          "Start, list or stop programs on the owner's signed-in Windows desktop. Windows opened from your own shell are invisible, so use this for anything they should see or that needs the desktop. " +
          "It only knows programs it started. Runs without admin rights. To open a web page or file in its usual app, start 'rundll32.exe' with ['url.dll,FileProtocolHandler', '<url or path>']; for a console window, 'cmd.exe' with ['/d', '/c', 'start', '', '/wait', '<program>', ...]. " +
          "A program that ends right away with exit code 0 usually handed over to one that was already open.",
        inputSchema: {
          action: z.enum(["start", "list", "stop"]),
          program: z.string().trim().min(1).optional().describe("For 'start': the .exe, as a full path or a name Windows finds in PATH."),
          args: z.array(z.string()).optional().describe("For 'start': its arguments, one per item, without extra quotes."),
          cwd: z.string().optional().describe("For 'start': the folder to start in. Defaults to the owner's home folder."),
          hidden: z.boolean().optional().describe("For 'start': run a console program such as a PowerShell script on the desktop without a window."),
          id: z.string().optional().describe("For 'stop': the program's ID from 'start' or 'list'."),
          force: z.boolean().optional().describe("For 'stop': end it even if it doesn't close by itself. Unsaved work is lost."),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      async ({ action, program, args, cwd, hidden, id, force }) =>
        runTool<unknown>(async () => {
          if (action === "list") return desktop.list();
          if (action === "stop") {
            if (!id) throw new Error("id is required.");
            return desktop.stop(id, force);
          }
          if (!program) throw new Error("program is required.");
          return desktop.start({ program, args, cwd, hidden });
        }),
    );
  }

  if (options.actor && options.lolTracker) {
    const tracker = options.lolTracker;
    server.registerTool(
      "lol_tracker",
      {
        title: "LoL Tracker",
        description:
          "Start or stop the League of Legends minimap tracker on the signed-in Windows desktop. It posts its callouts in the chat it was started from.",
        inputSchema: { action: z.enum(["start", "stop"]) },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      async ({ action }) => runTool<unknown>(async () => (action === "start" ? tracker.start(options.currentChannelId?.() ?? null) : tracker.stop())),
    );
  }

  if (options.scheduler && options.actor) {
    const { scheduler, actor } = options;

    server.registerTool(
      "schedule_create",
      {
        title: "Create Scheduled Task",
        description:
          "Create a one-shot, interval, or cron scheduled task (either a static Discord message or a Copilot prompt turn). Only call this tool when the user explicitly uses `!schedule create <request>` (do not create schedules from normal chat without `!schedule create`). Enabled immediately upon creation; threads with active schedules are auto-pinned until all their schedules complete or are deleted.",
        inputSchema: {
          name: z.string().trim().min(1).max(100).describe("Short human-readable name for the task."),
          channel_id: snowflakeSchema.describe(
            "Target Discord channel or thread ID where the task will run and post.",
          ),
          action_kind: z
            .enum(["message", "prompt"])
            .describe(
              "'message' sends payload text directly to Discord (zero LLM cost); 'prompt' triggers a non-interrupting Copilot turn under the owner's session/permissions.",
            ),
          payload: z
            .string()
            .trim()
            .min(1)
            .max(4000)
            .describe("Message text (up to 2000 chars) or Copilot prompt (up to 4000 chars)."),
          schedule_kind: z
            .enum(["once", "interval", "cron"])
            .describe("Schedule recurrence type: 'once', 'interval', or 'cron'."),
          run_at: z
            .string()
            .optional()
            .describe("ISO 8601 UTC timestamp for 'once' schedules (e.g. '2026-12-16T17:00:00Z')."),
          every_minutes: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("Interval in whole minutes (>= 1) for 'interval' schedules."),
          every_ms: z
            .number()
            .int()
            .min(1000)
            .optional()
            .describe("Optional interval in milliseconds for 'interval' schedules (takes precedence if provided)."),
          cron: z
            .string()
            .optional()
            .describe("Standard 5-field cron expression (minute hour dom month dow) for 'cron' schedules."),
          timezone: z
            .string()
            .optional()
            .describe("IANA timezone for 'cron' schedules (e.g. 'America/Los_Angeles')."),
          misfire_policy: z
            .enum(["skip", "run_once"])
            .optional()
            .describe(
              "How missed runs after downtime/sleep are handled (default: 'run_once' for once, 'skip' for recurring).",
            ),
          dm_owner: z
            .boolean()
            .optional()
            .describe(
              "Also DM the owner when a message, result or failure is posted (default: true).",
            ),
          owner_user_id: snowflakeSchema
            .optional()
            .describe("Optional Discord user ID who owns the schedule (defaults to the primary admin)."),
          guild_id: snowflakeSchema.optional().describe("Optional Discord guild ID."),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({
        name,
        channel_id,
        action_kind,
        payload,
        schedule_kind,
        run_at,
        every_minutes,
        every_ms,
        cron,
        timezone,
        misfire_policy,
        dm_owner,
        owner_user_id,
        guild_id,
      }) =>
        runTool(() =>
          scheduler.createTask(
            {
              name,
              channel_id,
              action_kind,
              payload,
              schedule_kind,
              run_at,
              every_ms:
                every_ms !== undefined
                  ? every_ms
                  : every_minutes !== undefined
                    ? every_minutes * 60_000
                    : undefined,
              cron,
              timezone,
              misfire_policy,
              dm_owner,
              owner_user_id,
              guild_id,
            },
            actor,
          ),
        ),
    );

    server.registerTool(
      "schedule_list",
      {
        title: "List Scheduled Tasks",
        description:
          "List active scheduled tasks (optionally filtered by owner_user_id or channel_id).",
        inputSchema: {
          owner_user_id: snowflakeSchema.optional().describe("Optional owner Discord user ID filter."),
          channel_id: snowflakeSchema.optional().describe("Optional target channel or thread ID filter."),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ owner_user_id, channel_id }) =>
        runTool(async () => {
          const tasks = scheduler.listTasks(actor, {
            owner_user_id,
            channel_id,
          });
          return { count: tasks.length, tasks };
        }),
    );

    server.registerTool(
      "schedule_delete",
      {
        title: "Delete Scheduled Task",
        description:
          "Delete an active scheduled task by ID. Auto-unpins its thread if no other schedules remain and the thread is not manually pinned.",
        inputSchema: {
          id: z.string().trim().min(1).describe("Schedule ID (e.g. 'sch_a1b2c3d4')."),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ id }) => runTool(async () => scheduler.deleteTask(id, actor)),
    );

    server.registerTool(
      "schedule_run_now",
      {
        title: "Run Scheduled Task Immediately",
        description: "Trigger an existing active scheduled task immediately.",
        inputSchema: {
          id: z.string().trim().min(1).describe("Schedule ID (e.g. 'sch_a1b2c3d4')."),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ id }) => runTool(() => scheduler.runTaskNow(id, actor)),
    );
  }

  return server;
}
