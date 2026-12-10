import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const DIST_ENTRYPOINT = path.join(PROJECT_ROOT, "dist", "index.js");

const MOCK_TOKEN = "MTIzNDU2Nzg5MDEyMzQ1Njc4.E2E.MOCKBOTTOKENVALUE98765";
const GUILD_ID = "111111111111111111";
const CHANNEL_ID = "222222222222222222";
const DM_CHANNEL_ID = "666666666666666666";
const USER_ID = "888888888888888888";
const MESSAGE_ID = "333333333333333333";

function extractText(result: { content?: Array<{ type: string; text?: string }> }): string {
  const first = result.content?.[0];
  assert.ok(first && first.type === "text" && typeof first.text === "string");
  return first.text;
}

describe("Discord MCP server end-to-end (stdio)", () => {
  let mockServer: http.Server;
  let baseUrl = "";
  const recordedRequests: Array<{ method: string; url: string; auth?: string }> = [];

  before(async () => {
    mockServer = http.createServer((req, res) => {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      recordedRequests.push({
        method,
        url,
        auth: req.headers.authorization,
      });

      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        const parsedBody = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : undefined;

        const sendJson = (status: number, payload: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };

        if (req.headers.authorization !== `Bot ${MOCK_TOKEN}`) {
          return sendJson(401, { message: "401: Unauthorized", code: 0 });
        }

        if (method === "GET" && url === "/api/v10/users/@me") {
          return sendJson(200, {
            id: "999999999999999999",
            username: "TestDiscordBot",
            discriminator: "0",
            global_name: "Test Discord Bot",
            bot: true,
          });
        }

        if (method === "GET" && url === "/api/v10/users/@me/guilds") {
          return sendJson(200, [{ id: GUILD_ID, name: "Dev Guild", owner: false }]);
        }

        if (method === "POST" && url === "/api/v10/users/@me/channels") {
          const recipientId = String(parsedBody?.recipient_id ?? "");
          return sendJson(200, {
            id: DM_CHANNEL_ID,
            type: 1,
            recipients: [
              {
                id: recipientId,
                username: "devuser",
                discriminator: "0",
                global_name: "Dev User",
              },
            ],
          });
        }

        if (method === "GET" && url.startsWith(`/api/v10/channels/${DM_CHANNEL_ID}/messages`)) {
          return sendJson(200, [
            {
              id: "333333333333333399",
              channel_id: DM_CHANNEL_ID,
              author: { id: USER_ID, username: "devuser", discriminator: "0" },
              content: "Hey bot via DM!",
              timestamp: "2026-01-01T12:05:00.000Z",
              type: 0,
            },
          ]);
        }

        if (method === "GET" && url === `/api/v10/guilds/${GUILD_ID}/channels`) {
          return sendJson(200, [
            { id: "200000000000000000", type: 4, name: "Main", position: 0 },
            {
              id: CHANNEL_ID,
              type: 0,
              name: "bot-lab",
              parent_id: "200000000000000000",
              position: 1,
              topic: "Testing MCP",
            },
            {
              id: "222222222222222223",
              type: 2,
              name: "Voice",
              parent_id: "200000000000000000",
              position: 2,
            },
          ]);
        }

        if (method === "GET" && url.startsWith(`/api/v10/channels/${CHANNEL_ID}/messages`)) {
          return sendJson(200, [
            {
              id: MESSAGE_ID,
              channel_id: CHANNEL_ID,
              author: { id: "888888888888888888", username: "devuser", discriminator: "0" },
              content: "Hello from Discord!",
              timestamp: "2026-01-01T12:00:00.000Z",
              type: 0,
            },
          ]);
        }

        if (method === "POST" && url === `/api/v10/channels/${CHANNEL_ID}/messages`) {
          return sendJson(200, {
            id: "333333333333333334",
            channel_id: CHANNEL_ID,
            author: { id: "999999999999999999", username: "TestDiscordBot", discriminator: "0", bot: true },
            content: String(parsedBody?.content ?? ""),
            timestamp: "2026-01-01T12:01:00.000Z",
            message_reference: parsedBody?.message_reference,
          });
        }

        if (method === "PATCH" && url === `/api/v10/channels/${CHANNEL_ID}/messages/333333333333333334`) {
          return sendJson(200, {
            id: "333333333333333334",
            channel_id: CHANNEL_ID,
            author: { id: "999999999999999999", username: "TestDiscordBot", discriminator: "0", bot: true },
            content: String(parsedBody?.content ?? ""),
            timestamp: "2026-01-01T12:01:00.000Z",
            edited_timestamp: "2026-01-01T12:02:00.000Z",
          });
        }

        if (
          method === "PUT" &&
          url ===
            `/api/v10/channels/${CHANNEL_ID}/messages/${MESSAGE_ID}/reactions/%F0%9F%91%8D/@me`
        ) {
          res.writeHead(204);
          res.end();
          return;
        }

        if (
          method === "DELETE" &&
          url === `/api/v10/channels/${CHANNEL_ID}/messages/333333333333333334`
        ) {
          res.writeHead(204);
          res.end();
          return;
        }

        return sendJson(404, { message: `Unhandled mock route: ${method} ${url}` });
      });
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = mockServer.address();
    assert.ok(addr && typeof addr !== "string");
    baseUrl = `http://127.0.0.1:${addr.port}/api/v10`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      mockServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("performs MCP handshake, lists all tools, and executes Discord tools over stdio", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRYPOINT],
      cwd: os.tmpdir(),
      env: {
        ...process.env,
        DISCORD_BOT_TOKEN: MOCK_TOKEN,
        DISCORD_API_BASE_URL: baseUrl,
        DISCORD_DEFAULT_DM_USER_ID: USER_ID,
        DISCORD_ENV_FILE: "",
      },
      stderr: "pipe",
    });

    const client = new Client({ name: "discord-mcp-e2e-test", version: "1.0.0" });
    await client.connect(transport);

    try {
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "add_reaction",
        "delete_message",
        "edit_message",
        "get_bot_info",
        "get_messages",
        "list_channels",
        "list_guilds",
        "open_dm",
        "send_message",
      ]);

      const botRes = await client.callTool({ name: "get_bot_info", arguments: {} });
      assert.notEqual(botRes.isError, true);
      const botJson = JSON.parse(extractText(botRes as never));
      assert.equal(botJson.username, "TestDiscordBot");

      const guildsRes = await client.callTool({ name: "list_guilds", arguments: {} });
      const guildsJson = JSON.parse(extractText(guildsRes as never));
      assert.equal(guildsJson.count, 1);
      assert.equal(guildsJson.guilds[0].name, "Dev Guild");

      const channelsRes = await client.callTool({
        name: "list_channels",
        arguments: { guild_id: GUILD_ID, type: "text" },
      });
      const channelsJson = JSON.parse(extractText(channelsRes as never));
      assert.equal(channelsJson.count, 1);
      assert.equal(channelsJson.channels[0].name, "bot-lab");
      assert.equal(channelsJson.channels[0].category_name, "Main");

      const messagesRes = await client.callTool({
        name: "get_messages",
        arguments: { channel_id: CHANNEL_ID, limit: 5 },
      });
      const messagesJson = JSON.parse(extractText(messagesRes as never));
      assert.equal(messagesJson.count, 1);
      assert.equal(messagesJson.messages[0].content, "Hello from Discord!");
      assert.equal(messagesJson.warning, undefined);

      const sendRes = await client.callTool({
        name: "send_message",
        arguments: {
          channel_id: CHANNEL_ID,
          content: "Replying via MCP",
          reply_to_message_id: MESSAGE_ID,
        },
      });
      const sendJson = JSON.parse(extractText(sendRes as never));
      assert.equal(sendJson.id, "333333333333333334");
      assert.equal(sendJson.reply_to_message_id, MESSAGE_ID);

      const editRes = await client.callTool({
        name: "edit_message",
        arguments: {
          channel_id: CHANNEL_ID,
          message_id: "333333333333333334",
          content: "Edited via MCP",
        },
      });
      const editJson = JSON.parse(extractText(editRes as never));
      assert.equal(editJson.content, "Edited via MCP");
      assert.ok(editJson.edited_timestamp);

      const reactRes = await client.callTool({
        name: "add_reaction",
        arguments: {
          channel_id: CHANNEL_ID,
          message_id: MESSAGE_ID,
          emoji: "👍",
        },
      });
      const reactJson = JSON.parse(extractText(reactRes as never));
      assert.equal(reactJson.added, true);

      const delRes = await client.callTool({
        name: "delete_message",
        arguments: {
          channel_id: CHANNEL_ID,
          message_id: "333333333333333334",
        },
      });
      const delJson = JSON.parse(extractText(delRes as never));
      assert.equal(delJson.deleted, true);

      const dmExplicitRes = await client.callTool({
        name: "open_dm",
        arguments: { user_id: USER_ID },
      });
      const dmExplicitJson = JSON.parse(extractText(dmExplicitRes as never));
      assert.equal(dmExplicitJson.channel_id, DM_CHANNEL_ID);
      assert.equal(dmExplicitJson.type_name, "dm");
      assert.equal(dmExplicitJson.recipient.username, "devuser");

      const dmDefaultRes = await client.callTool({
        name: "open_dm",
        arguments: {},
      });
      const dmDefaultJson = JSON.parse(extractText(dmDefaultRes as never));
      assert.equal(dmDefaultJson.channel_id, DM_CHANNEL_ID);

      const dmMsgsRes = await client.callTool({
        name: "get_messages",
        arguments: { channel_id: dmDefaultJson.channel_id, limit: 5 },
      });
      const dmMsgsJson = JSON.parse(extractText(dmMsgsRes as never));
      assert.equal(dmMsgsJson.messages[0].content, "Hey bot via DM!");

      assert.ok(recordedRequests.length >= 11);
      assert.ok(recordedRequests.every((r) => r.auth === `Bot ${MOCK_TOKEN}`));
    } finally {
      await client.close();
    }
  });

  it("returns an actionable tool error instead of crashing when token is missing", async () => {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "DISCORD_BOT_TOKEN" && k !== "DISCORD_DEFAULT_DM_USER_ID") {
        cleanEnv[k] = v;
      }
    }
    cleanEnv.DISCORD_API_BASE_URL = baseUrl;
    cleanEnv.DISCORD_ENV_FILE = "";

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRYPOINT],
      cwd: os.tmpdir(),
      env: cleanEnv,
      stderr: "pipe",
    });

    const client = new Client({ name: "discord-mcp-missing-token-test", version: "1.0.0" });
    await client.connect(transport);

    try {
      const res = await client.callTool({ name: "get_bot_info", arguments: {} });
      assert.equal(res.isError, true);
      assert.match(extractText(res as never), /DISCORD_BOT_TOKEN is not configured/i);

      const dmErrRes = await client.callTool({ name: "open_dm", arguments: {} });
      assert.equal(dmErrRes.isError, true);
      assert.match(
        extractText(dmErrRes as never),
        /No user_id provided and DISCORD_DEFAULT_DM_USER_ID is not configured/i,
      );
    } finally {
      await client.close();
    }
  });
});
