import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_USER_AGENT,
  DiscordApiError,
  DiscordClient,
  encodeEmojiForReaction,
} from "../dist/discord.js";

const GUILD_ID = "111111111111111111";
const CHANNEL_ID = "222222222222222222";
const MESSAGE_ID = "333333333333333333";
const REPLY_ID = "444444444444444444";
const TEST_TOKEN = "MTIzNDU2Nzg5MDEyMzQ1Njc4.TEST.SECRETTOKENVALUE12345";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("encodeEmojiForReaction", () => {
  it("URL-encodes Unicode emojis and normalizes custom Discord emojis", () => {
    assert.equal(encodeEmojiForReaction("👍"), "%F0%9F%91%8D");
    assert.equal(
      encodeEmojiForReaction("<:party_blob:123456789012345678>"),
      "party_blob:123456789012345678",
    );
    assert.equal(
      encodeEmojiForReaction("<a:spin:123456789012345678>"),
      "spin:123456789012345678",
    );
    assert.equal(
      encodeEmojiForReaction("custom_ok:123456789012345678"),
      "custom_ok:123456789012345678",
    );
  });
});

describe("DiscordClient", () => {
  it("sends Bot Authorization and DiscordBot User-Agent headers", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};

    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return jsonResponse({
          id: "999999999999999999",
          username: "CopilotBot",
          discriminator: "0",
          global_name: "Copilot Bot",
          bot: true,
        });
      },
    });

    const info = await client.getBotInfo();
    assert.equal(capturedUrl, "https://mock.discord.test/api/v10/users/@me");
    assert.equal(capturedHeaders.Authorization, `Bot ${TEST_TOKEN}`);
    assert.equal(capturedHeaders["User-Agent"], DEFAULT_USER_AGENT);
    assert.equal(info.username, "CopilotBot");
    assert.equal(info.bot, true);
  });

  it("lists channels with readable type names and resolved parent categories", async () => {
    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      fetchFn: async () =>
        jsonResponse([
          {
            id: "555555555555555555",
            type: 0,
            name: "general",
            parent_id: "500000000000000000",
            position: 1,
            topic: "General discussion",
          },
          {
            id: "500000000000000000",
            type: 4,
            name: "Text Channels",
            position: 0,
          },
          {
            id: "555555555555555556",
            type: 5,
            name: "updates",
            parent_id: "500000000000000000",
            position: 0,
          },
        ]),
    });

    const channels = await client.listChannels(GUILD_ID);
    assert.equal(channels.length, 3);
    assert.equal(channels[0].type_name, "category");
    assert.equal(channels[1].name, "updates");
    assert.equal(channels[1].type_name, "announcement");
    assert.equal(channels[1].category_name, "Text Channels");
    assert.equal(channels[2].name, "general");
    assert.equal(channels[2].type_name, "text");
    assert.equal(channels[2].category_name, "Text Channels");
  });

  it("passes pagination parameters to getMessages and warns on empty user message content", async () => {
    let capturedUrl = "";
    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (input) => {
        capturedUrl = String(input);
        return jsonResponse([
          {
            id: MESSAGE_ID,
            channel_id: CHANNEL_ID,
            author: { id: "777777777777777777", username: "alice", discriminator: "0", bot: false },
            content: "",
            timestamp: "2026-01-01T00:00:00.000Z",
            attachments: [],
            embeds: [],
            type: 0,
          },
        ]);
      },
    });

    const res = await client.getMessages(CHANNEL_ID, { limit: 10, before: REPLY_ID });
    assert.equal(
      capturedUrl,
      `https://mock.discord.test/api/v10/channels/${CHANNEL_ID}/messages?limit=10&before=${REPLY_ID}`,
    );
    assert.equal(res.count, 1);
    assert.ok(res.warning);
    assert.match(res.warning, /Message Content Intent/i);

    await assert.rejects(
      () => client.getMessages(CHANNEL_ID, { before: MESSAGE_ID, after: REPLY_ID }),
      /only one pagination cursor/i,
    );
  });

  it("sends reply payload and enforces 2000-character validation", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      fetchFn: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          id: MESSAGE_ID,
          channel_id: CHANNEL_ID,
          author: { id: "999999999999999999", username: "CopilotBot", discriminator: "0", bot: true },
          content: "Hello reply",
          timestamp: "2026-01-01T00:00:01.000Z",
          message_reference: { message_id: REPLY_ID },
        });
      },
    });

    const sent = await client.sendMessage(CHANNEL_ID, "Hello reply", {
      replyToMessageId: REPLY_ID,
    });
    assert.equal(sent.id, MESSAGE_ID);
    assert.equal(sent.reply_to_message_id, REPLY_ID);
    assert.deepEqual(capturedBody, {
      content: "Hello reply",
      message_reference: {
        message_id: REPLY_ID,
        fail_if_not_exists: false,
      },
    });

    await assert.rejects(
      () => client.sendMessage(CHANNEL_ID, "a".repeat(2001)),
      /2000-character limit/,
    );
  });

  it("adds reactions and deletes messages handling 204 No Content", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (input, init) => {
        calls.push({ method: init?.method ?? "GET", url: String(input) });
        return new Response(null, { status: 204 });
      },
    });

    const reaction = await client.addReaction(CHANNEL_ID, MESSAGE_ID, "🚀");
    assert.equal(reaction.added, true);
    assert.equal(calls[0].method, "PUT");
    assert.equal(
      calls[0].url,
      `https://mock.discord.test/api/v10/channels/${CHANNEL_ID}/messages/${MESSAGE_ID}/reactions/%F0%9F%9A%80/@me`,
    );

    const del = await client.deleteMessage(CHANNEL_ID, MESSAGE_ID);
    assert.equal(del.deleted, true);
    assert.equal(calls[1].method, "DELETE");
  });

  it("opens a DM channel via POST /users/@me/channels with explicit or default user_id", async () => {
    const USER_ID = "888888888888888888";
    const DM_CHANNEL_ID = "666666666666666666";
    const requests: Array<{ method: string; url: string; body: unknown }> = [];

    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      defaultDmUserId: USER_ID,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (input, init) => {
        requests.push({
          method: init?.method ?? "GET",
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return jsonResponse({
          id: DM_CHANNEL_ID,
          type: 1,
          recipients: [
            {
              id: USER_ID,
              username: "devuser",
              discriminator: "0",
              global_name: "Dev User",
            },
          ],
        });
      },
    });

    const explicitDm = await client.openDm(USER_ID);
    assert.deepEqual(explicitDm, {
      channel_id: DM_CHANNEL_ID,
      type: 1,
      type_name: "dm",
      recipient: {
        id: USER_ID,
        username: "devuser",
        global_name: "Dev User",
      },
    });
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "https://mock.discord.test/api/v10/users/@me/channels");
    assert.deepEqual(requests[0].body, { recipient_id: USER_ID });

    const defaultDm = await client.openDm();
    assert.equal(defaultDm.channel_id, DM_CHANNEL_ID);
    assert.deepEqual(requests[1].body, { recipient_id: USER_ID });

    const noDefaultClient = new DiscordClient({ botToken: TEST_TOKEN });
    await assert.rejects(
      () => noDefaultClient.openDm(),
      /No user_id provided and DISCORD_DEFAULT_DM_USER_ID is not configured/i,
    );
    await assert.rejects(
      () => noDefaultClient.openDm("not-a-snowflake"),
      /Invalid user_id/i,
    );
  });

  it("retries short 429 rate limits and reports long 429 rate limits cleanly", async () => {
    let attempts = 0;
    const sleptMs: number[] = [];

    const retryClient = new DiscordClient({
      botToken: TEST_TOKEN,
      maxRateLimitRetries: 1,
      maxAutoRetrySeconds: 2,
      sleepFn: async (ms) => {
        sleptMs.push(ms);
      },
      fetchFn: async () => {
        attempts += 1;
        if (attempts === 1) {
          return jsonResponse(
            { message: "You are being rate limited.", retry_after: 0.25, global: false },
            429,
          );
        }
        return jsonResponse([]);
      },
    });

    const guilds = await retryClient.listGuilds();
    assert.equal(attempts, 2);
    assert.deepEqual(sleptMs, [250]);
    assert.deepEqual(guilds, []);

    const hardLimitClient = new DiscordClient({
      botToken: TEST_TOKEN,
      maxRateLimitRetries: 1,
      maxAutoRetrySeconds: 2,
      fetchFn: async () =>
        jsonResponse(
          { message: "You are being rate limited.", retry_after: 12.5, global: true },
          429,
        ),
    });

    await assert.rejects(
      () => hardLimitClient.listGuilds(),
      (err: unknown) => {
        assert.ok(err instanceof DiscordApiError);
        assert.equal(err.status, 429);
        assert.equal(err.retryAfterSeconds, 12.5);
        assert.equal(err.isGlobalRateLimit, true);
        assert.match(err.message, /global rate limit exceeded/i);
        return true;
      },
    );
  });

  it("formats actionable errors for missing token, 401, 403, and never leaks the token", async () => {
    const missingClient = new DiscordClient({ envFilePath: "C:\\DiscordMCP\\.env" });
    await assert.rejects(
      () => missingClient.getBotInfo(),
      /DISCORD_BOT_TOKEN is not configured/i,
    );

    const unauthorizedClient = new DiscordClient({
      botToken: TEST_TOKEN,
      fetchFn: async () => jsonResponse({ message: `401: Unauthorized (${TEST_TOKEN})`, code: 0 }, 401),
    });
    await assert.rejects(
      () => unauthorizedClient.getBotInfo(),
      (err: unknown) => {
        assert.ok(err instanceof DiscordApiError);
        assert.equal(err.status, 401);
        assert.equal(err.message.includes(TEST_TOKEN), false);
        assert.match(err.message, /Discord authentication failed/i);
        return true;
      },
    );

    const forbiddenEditClient = new DiscordClient({
      botToken: TEST_TOKEN,
      fetchFn: async () =>
        jsonResponse({ message: "Cannot edit a message authored by another user", code: 50005 }, 403),
    });
    await assert.rejects(
      () => forbiddenEditClient.editMessage(CHANNEL_ID, MESSAGE_ID, "updated"),
      /bots can only edit their own messages/i,
    );
  });
});
