import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { EventRingBuffer, type DiscordEventRecord } from "../dist/discord/events.js";
import {
  DEFAULT_GATEWAY_INTENTS,
  DiscordGateway,
  GATEWAY_INTENT_GUILD_MESSAGE_REACTIONS,
  GATEWAY_INTENT_GUILD_MESSAGES,
  GATEWAY_INTENT_GUILD_VOICE_STATES,
  GATEWAY_INTENT_GUILDS,
  GATEWAY_INTENT_MESSAGE_CONTENT,
  GATEWAY_OP,
  type GatewayWebSocketLike,
} from "../dist/discord/gateway.js";
import { within } from "./support/timing.ts";

const BOT_ID = "999999999999999999";
const GUILD_ID = "111111111111111111";
const CHANNEL_A = "222222222222222222";
const CHANNEL_B = "222222222222222223";
const TEST_TOKEN = "MTIzNDU2Nzg5MDEyMzQ1Njc4.GW.TESTBOTTOKENVALUE12345";

class FakeGatewaySocket implements GatewayWebSocketLike {
  readyState = 1; // OPEN
  readonly sent: Array<{ op: number; d: unknown }> = [];
  readonly url: string;
  closedWith: { code?: number; reason?: string } | null = null;

  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code: number; reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: string, listener: (ev: never) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener as (ev: unknown) => void);
    this.listeners.set(type, existing);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as { op: number; d: unknown });
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = { code, reason };
    this.emit("close", { code: code ?? 1000, reason: reason ?? "" });
  }

  emitOpen(): void {
    this.emit("open", undefined);
  }

  emitPayload(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function makeEvent(overrides: Partial<DiscordEventRecord> & { id: string }): DiscordEventRecord {
  return {
    guild_id: GUILD_ID,
    channel_id: CHANNEL_A,
    author: { id: "777777777777777777", username: "alice", global_name: "Alice", bot: false },
    content: "hello",
    timestamp: "2026-01-01T00:00:00.000Z",
    reply_to_message_id: null,
    mentions_bot: false,
    attachments: [],
    embed_count: 0,
    ...overrides,
  };
}

describe("EventRingBuffer", () => {
  it("enforces bounded capacity, filters queries, and persists across restarts", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magic-maid-events-"));
    try {
      const storePath = path.join(tmpDir, "events.json");
      const buffer = new EventRingBuffer({
        capacity: 4,
        storePath,
        persistDebounceMs: 0,
      });

      buffer.push(makeEvent({ id: "100000000000000001", content: "oldest" }));
      buffer.push(makeEvent({ id: "100000000000000002", content: "second", channel_id: CHANNEL_B }));
      buffer.push(
        makeEvent({
          id: "100000000000000003",
          content: "ping <@bot>",
          mentions_bot: true,
        }),
      );
      buffer.push(
        makeEvent({
          id: "100000000000000004",
          content: "bot msg",
          author: { id: BOT_ID, username: "Bot", global_name: null, bot: true },
        }),
      );
      buffer.push(
        makeEvent({
          id: "100000000000000005",
          content: "newest mention",
          channel_id: CHANNEL_B,
          mentions_bot: true,
        }),
      );

      // Capacity 4 drops oldest (..001)
      assert.equal(buffer.size, 4);
      assert.equal(buffer.mentionCount, 2);

      // Default query excludes bot messages and returns newest first
      const defaultRes = buffer.query();
      assert.deepEqual(
        defaultRes.map((e) => e.id),
        ["100000000000000005", "100000000000000003", "100000000000000002"],
      );

      // include_bot includes bot message
      const withBot = buffer.query({ include_bot: true });
      assert.equal(withBot.length, 4);

      // mentions_only + channel_id
      const mentionsInB = buffer.query({ mentions_only: true, channel_id: CHANNEL_B });
      assert.deepEqual(
        mentionsInB.map((e) => e.id),
        ["100000000000000005"],
      );

      // after_message_id
      const after3 = buffer.query({ after_message_id: "100000000000000003" });
      assert.deepEqual(
        after3.map((e) => e.id),
        ["100000000000000005"],
      );

      buffer.dispose();

      // Reload from disk into a fresh buffer instance
      const reloaded = new EventRingBuffer({ capacity: 4, storePath });
      assert.equal(reloaded.size, 4);
      assert.equal(reloaded.mentionCount, 2);
      reloaded.dispose();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("DiscordGateway", () => {
  it("requests only server-channel intents (GUILDS | GUILD_VOICE_STATES | GUILD_MESSAGES | GUILD_MESSAGE_REACTIONS | MESSAGE_CONTENT)", () => {
    const DIRECT_MESSAGES_INTENT = 1 << 12;
    assert.equal(
      DEFAULT_GATEWAY_INTENTS,
      GATEWAY_INTENT_GUILDS |
        GATEWAY_INTENT_GUILD_VOICE_STATES |
        GATEWAY_INTENT_GUILD_MESSAGES |
        GATEWAY_INTENT_GUILD_MESSAGE_REACTIONS |
        GATEWAY_INTENT_MESSAGE_CONTENT,
    );
    assert.equal(DEFAULT_GATEWAY_INTENTS & DIRECT_MESSAGES_INTENT, 0);
  });

  it("handles HELLO, IDENTIFY, READY, guild MESSAGE_CREATE, DM ignore, heartbeats, and RESUME", async () => {
    const sockets: FakeGatewaySocket[] = [];
    const eventStore = new EventRingBuffer({ capacity: 50, storePath: null });
    const changes: unknown[] = [];
    const gateway = new DiscordGateway({
      onMessageEdit: ({ id, content, mentions_bot }) => void changes.push([id, content, mentions_bot]),
      onMessageDelete: (ids) => void changes.push([...ids]),
      client: {
        getGatewayBot: async () => ({ url: "wss://gateway.mock.test" }),
      },
      eventStore,
      tokenProvider: () => TEST_TOKEN,
      webSocketFactory: (url) => {
        const ws = new FakeGatewaySocket(url);
        sockets.push(ws);
        return ws;
      },
      jitterFn: () => 0.5,
      initialReconnectDelayMs: 25,
      maxReconnectDelayMs: 100,
    });

    try {
      await gateway.start();
      assert.equal(sockets.length, 1);
      assert.equal(sockets[0].url, "wss://gateway.mock.test/?v=10&encoding=json");

      sockets[0].emitOpen();
      sockets[0].emitPayload({ op: GATEWAY_OP.HELLO, d: { heartbeat_interval: 60 } });

      // Sent IDENTIFY with server-channel intents
      assert.equal(sockets[0].sent.length, 1);
      assert.equal(sockets[0].sent[0].op, GATEWAY_OP.IDENTIFY);
      const identifyData = sockets[0].sent[0].d as { intents: number; token: string };
      assert.equal(identifyData.intents, DEFAULT_GATEWAY_INTENTS);
      assert.equal(identifyData.token, TEST_TOKEN);

      // READY establishes session and bot user
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 1,
        t: "READY",
        d: {
          session_id: "sess_abc123",
          resume_gateway_url: "wss://resume.mock.test",
          user: { id: BOT_ID, username: "CopilotBot", discriminator: "0", global_name: "Copilot" },
        },
      });

      assert.equal(gateway.getStatus().connected, true);
      assert.equal(gateway.getStatus().bot_user?.id, BOT_ID);

      // Dispatch guild message mentioning bot + non-guild DM (must be ignored)
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 2,
        t: "MESSAGE_CREATE",
        d: {
          id: "300000000000000001",
          guild_id: GUILD_ID,
          channel_id: CHANNEL_A,
          author: { id: "777777777777777777", username: "alice", discriminator: "0" },
          content: `Hey <@${BOT_ID}> check build`,
          timestamp: "2026-01-01T10:00:00.000Z",
          mentions: [{ id: BOT_ID }],
          attachments: [],
          embeds: [],
        },
      });
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 3,
        t: "MESSAGE_CREATE",
        d: {
          id: "300000000000000002",
          // No guild_id -> DM message must be ignored
          channel_id: "999000000000000001",
          author: { id: "777777777777777777", username: "alice", discriminator: "0" },
          content: "DM should be ignored",
          timestamp: "2026-01-01T10:00:01.000Z",
        },
      });

      assert.equal(eventStore.size, 1);
      assert.equal(eventStore.mentionCount, 1);

      // A reply to a forward: the forwarded message is empty itself, and its reference isn't a reply.
      const forward = {
        id: "300000000000000003",
        channel_id: CHANNEL_A,
        author: { id: "777777777777777777", username: "alice", discriminator: "0" },
        content: "",
        timestamp: "2026-01-01T10:00:02.000Z",
        message_reference: { type: 1, guild_id: GUILD_ID, channel_id: "444000000000000001", message_id: "300000000000000000" },
        message_snapshots: [{ message: { content: "status?", attachments: [] } }],
      };
      const reply = {
        ...forward,
        id: "300000000000000004",
        content: `<@${BOT_ID}> why?`,
        message_reference: { type: 0, channel_id: CHANNEL_A, message_id: forward.id },
        message_snapshots: undefined,
        referenced_message: forward,
      };
      for (const d of [forward, reply]) sockets[0].emitPayload({ op: GATEWAY_OP.DISPATCH, s: 3, t: "MESSAGE_CREATE", d: { ...d, guild_id: GUILD_ID } });
      const forwarded = [
        {
          id: forward.id,
          original_channel_id: "444000000000000001",
          original_message_id: "300000000000000000",
          content: "status?",
          attachments: [],
        },
      ];
      const [quoting, direct] = eventStore.query({ after_message_id: "300000000000000001" });
      assert.deepEqual([direct.reply_to_message_id, direct.forwarded], [null, forwarded]);
      assert.deepEqual([quoting.reply_to_message_id, quoting.referenced_message?.forwarded], [forward.id, forwarded]);

      const edited = { ...reply, content: `<@${BOT_ID}> why not?`, guild_id: GUILD_ID };
      const events: Array<[string, unknown]> = [
        ["MESSAGE_UPDATE", edited],
        ["MESSAGE_UPDATE", { id: reply.id, channel_id: CHANNEL_A, guild_id: GUILD_ID, embeds: [{ title: "A link preview" }] }],
        ["MESSAGE_DELETE", { id: reply.id, channel_id: CHANNEL_A, guild_id: GUILD_ID }],
        ["MESSAGE_DELETE_BULK", { ids: [forward.id, reply.id], channel_id: CHANNEL_A, guild_id: GUILD_ID }],
      ];
      const before = eventStore.size;
      for (const [t, d] of events) sockets[0].emitPayload({ op: GATEWAY_OP.DISPATCH, s: 3, t, d });
      assert.deepEqual(changes, [[reply.id, edited.content, true], [reply.id], [forward.id, reply.id]]);
      assert.equal(eventStore.size, before, "an edit isn't a new message");

      // Wait for first heartbeat and ACK it
      await within(45, () => {
        const heartbeats = sockets[0].sent.filter((p) => p.op === GATEWAY_OP.HEARTBEAT);
        assert.ok(heartbeats.length >= 1);
        assert.equal(heartbeats[0].d, 3);
      });
      sockets[0].emitPayload({ op: GATEWAY_OP.HEARTBEAT_ACK, d: null });

      // Trigger RECONNECT (op 7) -> reconnects to resume_gateway_url and sends RESUME (op 6)
      sockets[0].emitPayload({ op: GATEWAY_OP.RECONNECT, d: null });
      await within(60, () => {
        assert.equal(sockets.length, 2);
        assert.equal(sockets[1].url, "wss://resume.mock.test/?v=10&encoding=json");
      });
      sockets[1].emitOpen();
      sockets[1].emitPayload({ op: GATEWAY_OP.HELLO, d: { heartbeat_interval: 5000 } });

      assert.equal(sockets[1].sent[0].op, GATEWAY_OP.RESUME);
      assert.deepEqual(sockets[1].sent[0].d, {
        token: TEST_TOKEN,
        session_id: "sess_abc123",
        seq: 3,
      });

      sockets[1].emitPayload({ op: GATEWAY_OP.DISPATCH, s: 4, t: "RESUMED", d: {} });
      const status = gateway.getStatus();
      assert.equal(status.connected, true);
      assert.equal(status.reconnect_count, 1);
    } finally {
      gateway.stop();
    }
  });

  it("stops reconnecting and surfaces actionable error on fatal close code 4014", async () => {
    const sockets: FakeGatewaySocket[] = [];
    const eventStore = new EventRingBuffer({ capacity: 10, storePath: null });
    const gateway = new DiscordGateway({
      client: { getGatewayBot: async () => ({ url: "wss://gateway.mock.test" }) },
      eventStore,
      tokenProvider: () => TEST_TOKEN,
      webSocketFactory: (url) => {
        const ws = new FakeGatewaySocket(url);
        sockets.push(ws);
        return ws;
      },
      initialReconnectDelayMs: 10,
    });

    try {
      await gateway.start();
      sockets[0].emitClose(4014, "Disallowed intent(s)");
      await within(30, () => {
        assert.equal(sockets.length, 1);
        const status = gateway.getStatus();
        assert.equal(status.state, "error");
        assert.equal(status.connected, false);
        assert.match(status.last_error ?? "", /Message Content Intent/i);
      });
    } finally {
      gateway.stop();
    }
  });

  it("tracks bot-managed roles from GUILD_CREATE/GUILD_ROLE_* and marks managed role mentions as mentions_bot", async () => {
    const BOT_ROLE_ID = "555555555555555501";
    const OTHER_ROLE_ID = "555555555555555502";
    const SECOND_BOT_ROLE_ID = "555555555555555503";

    const sockets: FakeGatewaySocket[] = [];
    const eventStore = new EventRingBuffer({ capacity: 50, storePath: null });
    const gateway = new DiscordGateway({
      client: { getGatewayBot: async () => ({ url: "wss://gateway.mock.test" }) },
      eventStore,
      tokenProvider: () => TEST_TOKEN,
      webSocketFactory: (url) => {
        const ws = new FakeGatewaySocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    try {
      await gateway.start();
      sockets[0].emitOpen();
      sockets[0].emitPayload({ op: GATEWAY_OP.HELLO, d: { heartbeat_interval: 30_000 } });
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 1,
        t: "READY",
        d: {
          session_id: "sess_roles",
          resume_gateway_url: "wss://resume.mock.test",
          user: { id: BOT_ID, username: "OwnerBot", discriminator: "0", global_name: "OwnerBot" },
        },
      });

      // GUILD_CREATE includes the bot's managed role plus an unrelated role
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 2,
        t: "GUILD_CREATE",
        d: {
          id: GUILD_ID,
          roles: [
            { id: BOT_ROLE_ID, name: "OwnerBot", tags: { bot_id: BOT_ID } },
            { id: OTHER_ROLE_ID, name: "Moderators" },
          ],
        },
      });
      assert.deepEqual(gateway.getBotRoleIds(GUILD_ID), [BOT_ROLE_ID]);

      // Mentioning the bot's managed role marks mentions_bot: true
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 3,
        t: "MESSAGE_CREATE",
        d: {
          id: "310000000000000001",
          guild_id: GUILD_ID,
          channel_id: CHANNEL_A,
          author: { id: "777777777777777777", username: "alice", discriminator: "0" },
          content: `<@&${BOT_ROLE_ID}> check status`,
          timestamp: "2026-01-01T11:00:00.000Z",
          mentions: [],
          mention_roles: [BOT_ROLE_ID],
        },
      });

      // Mentioning an unrelated role keeps mentions_bot: false
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 4,
        t: "MESSAGE_CREATE",
        d: {
          id: "310000000000000002",
          guild_id: GUILD_ID,
          channel_id: CHANNEL_A,
          author: { id: "777777777777777777", username: "alice", discriminator: "0" },
          content: `<@&${OTHER_ROLE_ID}> hello mods`,
          timestamp: "2026-01-01T11:00:01.000Z",
          mentions: [],
          mention_roles: [OTHER_ROLE_ID],
        },
      });

      const events = eventStore.query({ include_bot: true });
      const byId = new Map(events.map((e) => [e.id, e]));
      assert.equal(byId.get("310000000000000001")?.mentions_bot, true);
      assert.equal(byId.get("310000000000000002")?.mentions_bot, false);

      // GUILD_ROLE_CREATE adds a new bot role; GUILD_ROLE_DELETE removes the old one
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 5,
        t: "GUILD_ROLE_CREATE",
        d: {
          guild_id: GUILD_ID,
          role: { id: SECOND_BOT_ROLE_ID, name: "OwnerBot2", tags: { bot_id: BOT_ID } },
        },
      });
      assert.deepEqual(gateway.getBotRoleIds(GUILD_ID).sort(), [BOT_ROLE_ID, SECOND_BOT_ROLE_ID]);

      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 6,
        t: "GUILD_ROLE_DELETE",
        d: { guild_id: GUILD_ID, role_id: BOT_ROLE_ID },
      });
      assert.deepEqual(gateway.getBotRoleIds(GUILD_ID), [SECOND_BOT_ROLE_ID]);

      // GUILD_ROLE_UPDATE removing bot_id tag removes it from tracking
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 7,
        t: "GUILD_ROLE_UPDATE",
        d: {
          guild_id: GUILD_ID,
          role: { id: SECOND_BOT_ROLE_ID, name: "OwnerBot2" },
        },
      });
      assert.deepEqual(gateway.getBotRoleIds(GUILD_ID), []);
    } finally {
      gateway.stop();
    }
  });

  it("tracks user voice states and bridges VOICE_STATE_UPDATE/VOICE_SERVER_UPDATE to voice adapters", async () => {
    const VOICE_CH = "999999999999999901";
    const USER_ID = "777777777777777777";
    const sockets: FakeGatewaySocket[] = [];
    const eventStore = new EventRingBuffer({ capacity: 10, storePath: null });
    const gateway = new DiscordGateway({
      client: { getGatewayBot: async () => ({ url: "wss://gateway.mock.test" }) },
      eventStore,
      tokenProvider: () => TEST_TOKEN,
      webSocketFactory: (url) => {
        const ws = new FakeGatewaySocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    try {
      await gateway.start();
      sockets[0].emitOpen();
      sockets[0].emitPayload({ op: GATEWAY_OP.HELLO, d: { heartbeat_interval: 30_000 } });
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 1,
        t: "READY",
        d: {
          session_id: "sess_voice",
          resume_gateway_url: "wss://resume.mock.test",
          user: { id: BOT_ID, username: "Teto", discriminator: "0", global_name: "Teto" },
        },
      });
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 2,
        t: "GUILD_CREATE",
        d: {
          id: GUILD_ID,
          roles: [],
          voice_states: [{ user_id: USER_ID, channel_id: VOICE_CH }],
        },
      });
      assert.equal(gateway.getUserVoiceChannelId(GUILD_ID, USER_ID), VOICE_CH);

      const receivedStates: unknown[] = [];
      const receivedServers: unknown[] = [];
      const creator = gateway.getVoiceAdapterCreator(GUILD_ID);
      const impl = creator({
        onVoiceStateUpdate: (d) => receivedStates.push(d),
        onVoiceServerUpdate: (d) => receivedServers.push(d),
        destroy: () => {},
      });

      assert.equal(
        impl.sendPayload({ op: GATEWAY_OP.VOICE_STATE_UPDATE, d: { guild_id: GUILD_ID, channel_id: VOICE_CH } }),
        true,
      );
      assert.equal(sockets[0].sent.at(-1)?.op, GATEWAY_OP.VOICE_STATE_UPDATE);

      // Bot's own VOICE_STATE_UPDATE forwards to adapter; other user's updates voice map only
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 3,
        t: "VOICE_STATE_UPDATE",
        d: { guild_id: GUILD_ID, user_id: BOT_ID, channel_id: VOICE_CH, session_id: "vsess_1" },
      });
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 4,
        t: "VOICE_SERVER_UPDATE",
        d: { guild_id: GUILD_ID, token: "vtok_1", endpoint: "us-west.discord.media:443" },
      });
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 5,
        t: "VOICE_STATE_UPDATE",
        d: { guild_id: GUILD_ID, user_id: USER_ID, channel_id: null },
      });

      assert.equal(receivedStates.length, 1);
      assert.equal(receivedServers.length, 1);
      assert.equal(gateway.getUserVoiceChannelId(GUILD_ID, USER_ID), null);
      impl.destroy();
    } finally {
      gateway.stop();
    }
  });

  it("tracks Discord threads across GUILD_CREATE, THREAD_CREATE, THREAD_UPDATE, and THREAD_DELETE", async () => {
    const THREAD_1 = "888888888888888801";
    const THREAD_2 = "888888888888888802";
    const PARENT_CH = "888888888888888800";
    const OWNER_ID = "777777777777777777";
    const created: string[] = [];
    const updated: Array<{ id: string; archived: boolean }> = [];
    const deleted: string[] = [];

    const sockets: FakeGatewaySocket[] = [];
    const eventStore = new EventRingBuffer({ capacity: 10, storePath: null });
    const gateway = new DiscordGateway({
      client: { getGatewayBot: async () => ({ url: "wss://gateway.mock.test" }) },
      eventStore,
      tokenProvider: () => TEST_TOKEN,
      webSocketFactory: (url) => {
        const ws = new FakeGatewaySocket(url);
        sockets.push(ws);
        return ws;
      },
      onThreadCreate: (t) => created.push(t.id),
      onThreadUpdate: (t) => updated.push({ id: t.id, archived: t.archived }),
      onThreadDelete: (t) => deleted.push(t.id),
    });

    try {
      await gateway.start();
      sockets[0].emitOpen();
      sockets[0].emitPayload({ op: GATEWAY_OP.HELLO, d: { heartbeat_interval: 30_000 } });
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 1,
        t: "READY",
        d: {
          session_id: "sess_threads",
          resume_gateway_url: "wss://resume.mock.test",
          user: { id: BOT_ID, username: "Teto", discriminator: "0", global_name: "Teto" },
        },
      });
      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 2,
        t: "GUILD_CREATE",
        d: {
          id: GUILD_ID,
          roles: [],
          threads: [
            {
              id: THREAD_1,
              guild_id: GUILD_ID,
              parent_id: PARENT_CH,
              owner_id: OWNER_ID,
              name: "existing-thread",
              type: 11,
              thread_metadata: { archived: false, auto_archive_duration: 1440 },
            },
          ],
        },
      });
      assert.equal(gateway.getThreadInfo(THREAD_1)?.ownerId, OWNER_ID);
      assert.equal(gateway.getThreadInfo(THREAD_1)?.parentId, PARENT_CH);

      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 3,
        t: "THREAD_CREATE",
        d: {
          id: THREAD_2,
          guild_id: GUILD_ID,
          parent_id: PARENT_CH,
          owner_id: OWNER_ID,
          name: "new-thread",
          type: 11,
          thread_metadata: { archived: false, auto_archive_duration: 1440 },
        },
      });
      assert.deepEqual(created, [THREAD_2]);
      assert.equal(gateway.getThreadInfo(THREAD_2)?.name, "new-thread");

      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 4,
        t: "THREAD_UPDATE",
        d: {
          id: THREAD_2,
          guild_id: GUILD_ID,
          parent_id: PARENT_CH,
          owner_id: OWNER_ID,
          name: "renamed-thread",
          type: 11,
          thread_metadata: { archived: true, auto_archive_duration: 1440 },
        },
      });
      assert.deepEqual(updated, [{ id: THREAD_2, archived: true }]);
      assert.equal(gateway.getThreadInfo(THREAD_2)?.archived, true);

      sockets[0].emitPayload({
        op: GATEWAY_OP.DISPATCH,
        s: 5,
        t: "THREAD_DELETE",
        d: { id: THREAD_2, guild_id: GUILD_ID, parent_id: PARENT_CH, type: 11 },
      });
      assert.deepEqual(deleted, [THREAD_2]);
      assert.equal(gateway.getThreadInfo(THREAD_2), null);
    } finally {
      gateway.stop();
    }
  });
});
