import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { EventRingBuffer, type DiscordEventRecord } from "../dist/events.js";
import {
  DEFAULT_GATEWAY_INTENTS,
  DiscordGateway,
  GATEWAY_INTENT_GUILD_MESSAGES,
  GATEWAY_INTENT_GUILDS,
  GATEWAY_INTENT_MESSAGE_CONTENT,
  GATEWAY_OP,
  type GatewayWebSocketLike,
} from "../dist/gateway.js";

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
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-mcp-events-"));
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
  it("requests only server-channel intents (GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT)", () => {
    const DIRECT_MESSAGES_INTENT = 1 << 12;
    assert.equal(
      DEFAULT_GATEWAY_INTENTS,
      GATEWAY_INTENT_GUILDS | GATEWAY_INTENT_GUILD_MESSAGES | GATEWAY_INTENT_MESSAGE_CONTENT,
    );
    assert.equal(DEFAULT_GATEWAY_INTENTS & DIRECT_MESSAGES_INTENT, 0);
  });

  it("handles HELLO, IDENTIFY, READY, guild MESSAGE_CREATE, DM ignore, heartbeats, and RESUME", async () => {
    const sockets: FakeGatewaySocket[] = [];
    const eventStore = new EventRingBuffer({ capacity: 50, storePath: null });
    const gateway = new DiscordGateway({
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

      // Wait for first heartbeat and ACK it
      await new Promise((r) => setTimeout(r, 45));
      const heartbeats = sockets[0].sent.filter((p) => p.op === GATEWAY_OP.HEARTBEAT);
      assert.ok(heartbeats.length >= 1);
      assert.equal(heartbeats[0].d, 3);
      sockets[0].emitPayload({ op: GATEWAY_OP.HEARTBEAT_ACK, d: null });

      // Trigger RECONNECT (op 7) -> reconnects to resume_gateway_url and sends RESUME (op 6)
      sockets[0].emitPayload({ op: GATEWAY_OP.RECONNECT, d: null });
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(sockets.length, 2);
      assert.equal(sockets[1].url, "wss://resume.mock.test/?v=10&encoding=json");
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
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(sockets.length, 1);
      const status = gateway.getStatus();
      assert.equal(status.state, "error");
      assert.equal(status.connected, false);
      assert.match(status.last_error ?? "", /Message Content Intent/i);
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
});
