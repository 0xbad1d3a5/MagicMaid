import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_USER_AGENT,
  DiscordApiError,
  DiscordClient,
  encodeEmojiForReaction,
} from "../dist/discord/rest-client.js";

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
        const { nonce: _nonce, enforce_nonce: _enforce, ...body } = JSON.parse(String(init?.body)) as Record<string, unknown>;
        capturedBody = body;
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

    await client.sendMessage(CHANNEL_ID, "Silent working", {
      replyToMessageId: REPLY_ID,
      repliedUser: false,
      silent: true,
    });
    assert.deepEqual(capturedBody, {
      content: "Silent working",
      message_reference: {
        message_id: REPLY_ID,
        fail_if_not_exists: false,
      },
      allowed_mentions: {
        parse: [],
        replied_user: false,
      },
      flags: 4096,
    });

    await client.editMessage(CHANNEL_ID, MESSAGE_ID, "Silent working (10s)", {
      repliedUser: false,
    });
    assert.deepEqual(capturedBody, {
      content: "Silent working (10s)",
      allowed_mentions: {
        parse: [],
        replied_user: false,
      },
    });

    const link = "[Source](https://example.org/article)";
    await client.sendMessage(CHANNEL_ID, link, { silent: true, suppressEmbeds: true });
    assert.deepEqual(capturedBody, { content: link, flags: 4096 | 4 });
    await client.editMessage(CHANNEL_ID, MESSAGE_ID, link, { suppressEmbeds: true });
    assert.deepEqual(capturedBody, { content: link, flags: 4 });

    await client.editMessage(CHANNEL_ID, MESSAGE_ID, "", {
      embeds: [{ title: "Usage & Quota" }],
      replaceAttachments: true,
    });
    assert.deepEqual(capturedBody, { content: "", embeds: [{ title: "Usage & Quota" }], attachments: [] });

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

  it("nukes a text channel by cloning with all permission overwrites first, then deleting the old channel", async () => {
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const overwrites = [
      { id: GUILD_ID, type: 0, allow: "0", deny: "1024" },
      { id: "200000000000000002", type: 1, allow: "1049600", deny: "0" },
    ];
    const NEW_CHANNEL_ID = "222222222222222299";

    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (input, init) => {
        const method = init?.method ?? "GET";
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ method, url, body });

        if (method === "GET" && url.endsWith(`/channels/${CHANNEL_ID}`)) {
          return jsonResponse({
            id: CHANNEL_ID,
            guild_id: GUILD_ID,
            type: 0,
            name: "magic-maid",
            topic: "Copilot workspace",
            nsfw: false,
            position: 2,
            parent_id: "333333333333333300",
            rate_limit_per_user: 0,
            permission_overwrites: overwrites,
          });
        }
        if (method === "POST" && url.endsWith(`/guilds/${GUILD_ID}/channels`)) {
          return jsonResponse({
            id: NEW_CHANNEL_ID,
            guild_id: GUILD_ID,
            type: 0,
            name: "magic-maid",
          });
        }
        if (method === "DELETE" && url.endsWith(`/channels/${CHANNEL_ID}`)) {
          return new Response(null, { status: 204 });
        }
        return jsonResponse({ message: "unexpected" }, 500);
      },
    });

    const res = await client.nukeChannel(CHANNEL_ID);
    assert.equal(res.old_channel_id, CHANNEL_ID);
    assert.equal(res.new_channel_id, NEW_CHANNEL_ID);
    assert.equal(res.name, "magic-maid");
    assert.equal(res.overwrites_copied, 2);

    // Order guarantee: GET -> POST clone -> DELETE old
    assert.deepEqual(
      calls.map((c) => c.method),
      ["GET", "POST", "DELETE"],
    );
    assert.deepEqual(calls[1].body?.permission_overwrites, overwrites);
    assert.equal(calls[1].body?.name, "magic-maid");
    assert.equal(calls[1].body?.parent_id, "333333333333333300");

    // Safety: if POST clone fails with 403, DELETE is NEVER called on the original channel
    let deleteCalled = false;
    const client403 = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (_input, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") {
          return jsonResponse({
            id: CHANNEL_ID,
            guild_id: GUILD_ID,
            type: 0,
            name: "magic-maid",
            permission_overwrites: overwrites,
          });
        }
        if (method === "POST") {
          return jsonResponse({ message: "Missing Permissions", code: 50013 }, 403);
        }
        if (method === "DELETE") {
          deleteCalled = true;
        }
        return new Response(null, { status: 204 });
      },
    });

    await assert.rejects(() => client403.nukeChannel(CHANNEL_ID), /403|Missing Permissions/i);
    assert.equal(deleteCalled, false);

    // Staged hidden nuke: GET -> POST hidden clone -> beforeDelete -> PATCH original overwrites -> DELETE old
    const stageEvents: string[] = [];
    let stagedPostOverwrites: unknown;
    let patchedOverwrites: unknown;
    const BOT_USER_ID = "999999999999999999";

    const stagedClient = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (input, init) => {
        const method = init?.method ?? "GET";
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        stageEvents.push(`${method} ${url.replace("https://mock.discord.test/api/v10", "")}`);

        if (method === "GET" && url.endsWith(`/channels/${CHANNEL_ID}`)) {
          return jsonResponse({
            id: CHANNEL_ID,
            guild_id: GUILD_ID,
            type: 0,
            name: "magic-maid",
            permission_overwrites: overwrites,
          });
        }
        if (method === "POST" && url.endsWith(`/guilds/${GUILD_ID}/channels`)) {
          stagedPostOverwrites = body?.permission_overwrites;
          return jsonResponse({ id: NEW_CHANNEL_ID, guild_id: GUILD_ID, type: 0, name: "magic-maid" });
        }
        if (method === "PATCH" && url.endsWith(`/channels/${NEW_CHANNEL_ID}`)) {
          patchedOverwrites = body?.permission_overwrites;
          return jsonResponse({ id: NEW_CHANNEL_ID, guild_id: GUILD_ID, type: 0, name: "magic-maid" });
        }
        if (method === "DELETE" && url.endsWith(`/channels/${CHANNEL_ID}`)) {
          return new Response(null, { status: 204 });
        }
        return jsonResponse({ message: "unexpected" }, 500);
      },
    });

    await stagedClient.nukeChannel(CHANNEL_ID, {
      stageHiddenForBotId: BOT_USER_ID,
      beforeDelete: async (created) => {
        assert.equal(created.new_channel_id, NEW_CHANNEL_ID);
        stageEvents.push("STAGE_UPLOAD_HEADER");
      },
    });

    assert.deepEqual(stageEvents, [
      `GET /channels/${CHANNEL_ID}`,
      `POST /guilds/${GUILD_ID}/channels`,
      "STAGE_UPLOAD_HEADER",
      `PATCH /channels/${NEW_CHANNEL_ID}`,
      `DELETE /channels/${CHANNEL_ID}`,
    ]);
    assert.deepEqual(stagedPostOverwrites, [
      { id: GUILD_ID, type: 0, allow: "0", deny: "3072" },
      { id: BOT_USER_ID, type: 1, allow: "3072", deny: "0" },
    ]);
    assert.deepEqual(patchedOverwrites, overwrites);
  });

  it("uploads file attachments via multipart/form-data and allows empty text content when files are attached", async () => {
    let capturedForm: FormData | undefined;
    let capturedContentType: string | undefined;

    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (_input, init) => {
        capturedForm = init?.body instanceof FormData ? init.body : undefined;
        capturedContentType = (init?.headers as Record<string, string> | undefined)?.[
          "Content-Type"
        ];
        return jsonResponse({
          id: MESSAGE_ID,
          channel_id: CHANNEL_ID,
          author: { id: "999", username: "Bot", discriminator: "0", bot: true },
          content: "",
          timestamp: "2026-12-10T00:00:00.000Z",
          attachments: [
            {
              id: "1",
              filename: "banner.mp4",
              url: "https://cdn.discordapp.test/banner.mp4",
              size: 4,
              content_type: "video/mp4",
            },
          ],
        });
      },
    });

    const sent = await client.sendMessage(CHANNEL_ID, "", {
      silent: true,
      files: [{ filename: "banner.mp4", data: new Uint8Array([1, 2, 3, 4]), contentType: "video/mp4" }],
    });

    assert.equal(sent.id, MESSAGE_ID);
    assert.equal(sent.attachments.length, 1);
    assert.equal(capturedContentType, undefined);
    assert.ok(capturedForm);
    assert.equal(JSON.parse(String(capturedForm.get("payload_json"))).flags, 4096);
    const uploaded = capturedForm.get("files[0]");
    assert.ok(uploaded instanceof File);
    assert.equal(uploaded.name, "banner.mp4");
    assert.equal(uploaded.type, "video/mp4");
    assert.equal(uploaded.size, 4);
  });

  it("replaces file attachments in place via multipart PATCH in editMessage", async () => {
    let capturedMethod: string | undefined;
    let capturedForm: FormData | undefined;

    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (_input, init) => {
        capturedMethod = init?.method;
        capturedForm = init?.body instanceof FormData ? init.body : undefined;
        return jsonResponse({
          id: MESSAGE_ID,
          channel_id: CHANNEL_ID,
          author: { id: "999", username: "Bot", discriminator: "0", bot: true },
          content: "",
          timestamp: "2026-12-10T00:00:00.000Z",
          edited_timestamp: "2026-12-11T00:00:00.000Z",
          attachments: [
            {
              id: "2",
              filename: "magic-maid.mp4",
              url: "https://cdn.discordapp.test/magic-maid.mp4",
              size: 4,
              content_type: "video/mp4",
            },
          ],
        });
      },
    });

    const edited = await client.editMessage(CHANNEL_ID, MESSAGE_ID, undefined, {
      files: [{ filename: "magic-maid.mp4", data: new Uint8Array([5, 6, 7, 8]), contentType: "video/mp4" }],
      replaceAttachments: true,
    });

    assert.equal(capturedMethod, "PATCH");
    assert.equal(edited.id, MESSAGE_ID);
    assert.equal(edited.attachments[0]?.filename, "magic-maid.mp4");
    assert.ok(capturedForm);
    assert.deepEqual(JSON.parse(String(capturedForm.get("payload_json"))), { attachments: [] });
    const uploaded = capturedForm.get("files[0]");
    assert.ok(uploaded instanceof File);
    assert.equal(uploaded.name, "magic-maid.mp4");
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

  it("sends a message again while Discord has problems, without posting it twice", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const waits: number[] = [];
    const answers = [
      () => jsonResponse({}, 503),
      () => { throw new TypeError("fetch failed"); },
      () => Object.assign(jsonResponse({}, 503), { text: async () => { throw new TypeError("terminated"); } }),
      () => jsonResponse({ id: MESSAGE_ID, channel_id: CHANNEL_ID, author: { id: REPLY_ID, username: "bot" }, content: "answer", timestamp: "" }),
      () => jsonResponse({ message: "Invalid Form Body", code: 50035 }, 400),
    ];
    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      sleepFn: async (ms) => void waits.push(ms),
      fetchFn: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return answers[bodies.length - 1]();
      },
    });
    assert.equal((await client.sendMessage(CHANNEL_ID, "answer")).id, MESSAGE_ID);
    assert.deepEqual(waits, [1_000, 2_000, 4_000]);
    assert.ok(bodies[0].nonce && bodies[0].enforce_nonce);
    assert.equal(new Set(bodies.map((b) => b.nonce)).size, 1, "Discord recognizes the repeat");

    await assert.rejects(client.sendMessage(CHANNEL_ID, "answer"), /HTTP 400|Invalid Form Body/);
    assert.equal(bodies.length, 5, "a refused message isn't sent again");
    assert.notEqual(bodies[4].nonce, bodies[0].nonce);
  });

  it("formats actionable errors for missing token, 401, 403, and never leaks the token", async () => {
    const missingClient = new DiscordClient({ envFilePath: "C:\\MagicMaid\\.env" });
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

  it("forwards messages with type=1 message_reference and executes webhooks without bot auth while redacting webhook tokens", async () => {
    const TARGET_THREAD_ID = "222222222222222229";
    const WEBHOOK_ID = "777777777777777777";
    const WEBHOOK_TOKEN = "super_secret_webhook_token_12345";

    let forwardPayload: Record<string, unknown> | undefined;
    let webhookUrl = "";
    let webhookAuthHeader: string | undefined;
    let webhookPayload: Record<string, unknown> | undefined;

    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (url.includes(`/channels/${TARGET_THREAD_ID}/messages`)) {
          forwardPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return jsonResponse({
            id: "888888888888888881",
            channel_id: TARGET_THREAD_ID,
            author: { id: "1", username: "Teto", discriminator: "0", bot: true },
            content: "",
            timestamp: "2026-12-14T00:00:00.000Z",
          });
        }
        if (url.includes(`/webhooks/${WEBHOOK_ID}/`)) {
          webhookUrl = url;
          webhookAuthHeader = headers.Authorization;
          webhookPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return jsonResponse({
            id: "888888888888888882",
            channel_id: TARGET_THREAD_ID,
            author: { id: WEBHOOK_ID, username: "Owner", discriminator: "0000", bot: true },
            content: "hello",
            timestamp: "2026-12-14T00:00:01.000Z",
          });
        }
        return jsonResponse({ message: "unexpected" }, 500);
      },
    });

    const fwd = await client.forwardMessage(TARGET_THREAD_ID, CHANNEL_ID, MESSAGE_ID, {
      silent: true,
    });
    assert.equal(fwd.id, "888888888888888881");
    assert.deepEqual(forwardPayload, {
      message_reference: {
        type: 1,
        channel_id: CHANNEL_ID,
        message_id: MESSAGE_ID,
      },
      flags: 4096,
    });

    const rep = await client.executeWebhook(WEBHOOK_ID, WEBHOOK_TOKEN, {
      content: "hello",
      username: "Owner",
      avatarUrl: "https://cdn.discordapp.com/avatars/1/abc.png",
      threadId: TARGET_THREAD_ID,
      silent: true,
      allowMentions: false,
    });
    assert.equal(rep.id, "888888888888888882");
    assert.equal(webhookAuthHeader, undefined);
    assert.match(webhookUrl, /wait=true/);
    assert.match(webhookUrl, new RegExp(`thread_id=${TARGET_THREAD_ID}`));
    assert.deepEqual(webhookPayload, {
      content: "hello",
      username: "Owner",
      avatar_url: "https://cdn.discordapp.com/avatars/1/abc.png",
      allowed_mentions: { parse: [] },
      flags: 4096,
    });

    const errClient = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async () => jsonResponse({ message: "Unknown Webhook", code: 10015 }, 404),
    });
    await assert.rejects(
      () => errClient.executeWebhook(WEBHOOK_ID, WEBHOOK_TOKEN, { content: "hi" }),
      (err: unknown) => {
        assert.ok(err instanceof DiscordApiError);
        assert.equal(err.status, 404);
        assert.equal(err.message.includes(WEBHOOK_TOKEN), false);
        return true;
      },
    );
  });

  it("opens outbound DM channels via POST /users/@me/channels and formats 50007 errors cleanly", async () => {
    const USER_ID = "200000000000000001";
    const DM_CHANNEL_ID = "555555555555555555";
    let capturedEndpoint = "";
    let capturedBody: Record<string, unknown> | undefined;

    const client = new DiscordClient({
      botToken: TEST_TOKEN,
      apiBaseUrl: "https://mock.discord.test/api/v10",
      fetchFn: async (input, init) => {
        capturedEndpoint = String(input);
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          id: DM_CHANNEL_ID,
          type: 1,
          recipients: [{ id: USER_ID, username: "owner_user", global_name: "Owner" }],
        });
      },
    });

    const dm = await client.openDm(USER_ID);
    assert.equal(capturedEndpoint, "https://mock.discord.test/api/v10/users/@me/channels");
    assert.deepEqual(capturedBody, { recipient_id: USER_ID });
    assert.equal(dm.channel_id, DM_CHANNEL_ID);
    assert.equal(dm.type_name, "dm");
    assert.equal(dm.recipient?.id, USER_ID);

    const blockedClient = new DiscordClient({
      botToken: TEST_TOKEN,
      fetchFn: async () =>
        jsonResponse({ message: "Cannot send messages to this user", code: 50007 }, 403),
    });
    await assert.rejects(
      () => blockedClient.sendMessage(DM_CHANNEL_ID, "hi"),
      /Cannot send Direct Messages to this user/i,
    );
  });
});
