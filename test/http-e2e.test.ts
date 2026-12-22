import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { Duplex } from "node:stream";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { DiscordMcpConfig } from "../dist/config.js";
import { GATEWAY_OP } from "../dist/discord/gateway.js";
import { ChatTokens } from "../dist/access/chat-tokens.js";
import { startDiscordHttpServer, type RunningDiscordHttpServer } from "../dist/http.js";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MOCK_TOKEN = "MTIzNDU2Nzg5MDEyMzQ1Njc4.HTTP.MOCKBOTTOKENVALUE99999";
const BOT_ID = "999999999999999999";
const GUILD_ID = "111111111111111111";
const ADMIN_ID = "111111111111111111";
const USER_ID = "222222222222222222";
const CHANNEL_ID = "222222222222222222";

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x81, len]), payload]);
  }
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function decodeWsClientFrames(
  buffer: Buffer,
): { messages: Array<{ opcode: number; text: string }>; remaining: Buffer } {
  const messages: Array<{ opcode: number; text: string }> = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const byte1 = buffer[offset];
    const byte2 = buffer[offset + 1];
    const opcode = byte1 & 0x0f;
    const masked = (byte2 & 0x80) !== 0;
    let payloadLen = byte2 & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }

    const maskLen = masked ? 4 : 0;
    const frameLen = headerLen + maskLen + payloadLen;
    if (offset + frameLen > buffer.length) break;

    const payloadStart = offset + headerLen + maskLen;
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLen));
    if (masked) {
      const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4);
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i % 4];
      }
    }

    messages.push({ opcode, text: payload.toString("utf8") });
    offset += frameLen;
  }

  return { messages, remaining: buffer.subarray(offset) };
}

function extractText(result: { content?: Array<{ type: string; text?: string }> }): string {
  const first = result.content?.[0];
  assert.ok(first && first.type === "text" && typeof first.text === "string");
  return first.text;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("Shared Streamable HTTP MCP server + live Discord Gateway E2E", () => {
  let mockDiscordServer: http.Server;
  let mockPort = 0;
  let runningHttp: RunningDiscordHttpServer;
  let config: DiscordMcpConfig;
  let tmpDir = "";
  let eventStorePath = "";
  const gatewaySockets = new Set<Duplex>();
  let gatewaySeq = 1;
  let gatewayConnectionCount = 0;

  function broadcastGateway(payload: unknown): void {
    const frame = encodeWsTextFrame(JSON.stringify(payload));
    for (const sock of gatewaySockets) {
      if (!sock.destroyed) {
        sock.write(frame);
      }
    }
  }

  before(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "magic-maid-http-e2e-"));
    eventStorePath = path.join(tmpDir, "events.json");

    mockDiscordServer = http.createServer((req, res) => {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";

      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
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

        if (method === "GET" && url === "/api/v10/gateway/bot") {
          return sendJson(200, { url: `ws://127.0.0.1:${mockPort}/gateway`, shards: 1 });
        }

        if (method === "GET" && url === "/api/v10/users/@me") {
          return sendJson(200, {
            id: BOT_ID,
            username: "LiveGatewayBot",
            discriminator: "0",
            global_name: "Live Gateway Bot",
            bot: true,
          });
        }

        if (method === "GET" && url === "/api/v10/users/@me/guilds") {
          return sendJson(200, [{ id: GUILD_ID, name: "Shared Guild", owner: false }]);
        }

        if (method === "POST" && url === `/api/v10/channels/${CHANNEL_ID}/messages`) {
          return sendJson(200, {
            id: "400000000000000099",
            channel_id: CHANNEL_ID,
            author: { id: BOT_ID, username: "LiveGatewayBot", discriminator: "0", bot: true },
            content: String(parsedBody?.content ?? ""),
            timestamp: "2026-01-01T12:10:00.000Z",
          });
        }

        return sendJson(404, { message: `Unhandled mock route: ${method} ${url}` });
      });
    });

    mockDiscordServer.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      if (!key || typeof key !== "string") {
        socket.destroy();
        return;
      }

      const accept = createHash("sha1")
        .update(key + WS_MAGIC_GUID)
        .digest("base64");

      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n"),
      );

      gatewayConnectionCount += 1;
      gatewaySockets.add(socket);

      // Send HELLO (op 10)
      socket.write(
        encodeWsTextFrame(JSON.stringify({ op: GATEWAY_OP.HELLO, d: { heartbeat_interval: 30_000 } })),
      );

      let pending: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        pending = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
        const decoded = decodeWsClientFrames(pending);
        pending = decoded.remaining;

        for (const frame of decoded.messages) {
          if (frame.opcode === 0x8) {
            socket.end();
            return;
          }
          if (frame.opcode !== 0x1) continue;
          const msg = JSON.parse(frame.text) as { op: number; d: Record<string, unknown> };
          if (msg.op === GATEWAY_OP.IDENTIFY && msg.d.token === MOCK_TOKEN) {
            socket.write(
              encodeWsTextFrame(
                JSON.stringify({
                  op: GATEWAY_OP.DISPATCH,
                  s: gatewaySeq++,
                  t: "READY",
                  d: {
                    session_id: "live_sess_1",
                    resume_gateway_url: `ws://127.0.0.1:${mockPort}/gateway`,
                    user: {
                      id: BOT_ID,
                      username: "LiveGatewayBot",
                      discriminator: "0",
                      global_name: "Live Gateway Bot",
                      bot: true,
                    },
                  },
                }),
              ),
            );
          } else if (msg.op === GATEWAY_OP.HEARTBEAT) {
            socket.write(encodeWsTextFrame(JSON.stringify({ op: GATEWAY_OP.HEARTBEAT_ACK, d: null })));
          }
        }
      });

      socket.on("close", () => {
        gatewaySockets.delete(socket);
      });
    });

    await new Promise<void>((resolve) => {
      mockDiscordServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = mockDiscordServer.address();
    assert.ok(addr && typeof addr !== "string");
    mockPort = addr.port;

    config = {
      botToken: MOCK_TOKEN,
      tokenSource: "env",
      apiBaseUrl: `http://127.0.0.1:${mockPort}/api/v10`,
      requestTimeoutMs: 5000,
      envFilePath: "",
      httpHost: "127.0.0.1",
      httpPort: 0,
      gatewayEnabled: true,
      gatewayUrl: undefined,
      eventBufferSize: 100,
      eventStorePath,
      copilotBridge: {
        enabled: true,
        mode: "cli",
        allowedUserIds: [ADMIN_ID, USER_ID],
        userRoles: { [ADMIN_ID]: "admin", [USER_ID]: "user" },
        sandboxMode: "none",
        channelIds: [],
        mentionsOnly: true,
        sessionIdFilePath: path.join(tmpDir, "copilot-session-id"),
        settingsFilePath: path.join(tmpDir, "copilot-bridge-settings.json"),
        cwd: tmpDir,
        allowAll: false,
        allowAllTools: true,
        timeoutMs: 30_000,
        progressIntervalMs: 5_000,
        maxQueueSize: 20,
      },
    };

    runningHttp = await startDiscordHttpServer({
      config,
      onLog: () => {},
    });

    await waitFor(() => runningHttp.gateway.getStatus().connected);
  });

  after(async () => {
    await runningHttp.close();
    for (const sock of gatewaySockets) {
      sock.destroy();
    }
    await new Promise<void>((resolve, reject) => {
      mockDiscordServer.close((err) => (err ? reject(err) : resolve()));
    });
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves /health, enforces Origin/session checks, and shares one Gateway across two concurrent MCP clients", async () => {
    // 1. Verify /health (no secrets leaked)
    const bearer = (id: string) => ({ authorization: `Bearer ${runningHttp.copilotBridge.chatTokenFor(`main:${id}`, id)}` });
    let auth = bearer(ADMIN_ID);
    assert.deepEqual(await (await fetch(runningHttp.healthUrl)).json(), { status: "ok" }, "no details without a token");
    assert.deepEqual(await (await fetch(runningHttp.healthUrl, { headers: bearer(USER_ID) })).json(), { status: "ok" });
    const healthRes = await fetch(runningHttp.healthUrl, { headers: auth });
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.equal(healthText.includes(MOCK_TOKEN), false);
    const healthJson = JSON.parse(healthText);
    assert.equal(healthJson.status, "ok");
    assert.equal(healthJson.gateway.connected, true);
    assert.equal(healthJson.gateway.bot_user.username, "LiveGatewayBot");
    assert.equal(healthJson.copilot_bridge.enabled, true);
    assert.equal(healthJson.copilot_bridge.mode, "cli");
    assert.equal(healthJson.copilot_bridge.acp_connected, false);
    assert.equal(healthJson.copilot_bridge.acp_pid, null);
    assert.equal(healthJson.copilot_bridge.busy, false);
    assert.equal(healthJson.copilot_bridge.allow_all, false);
    assert.equal(healthJson.copilot_bridge.model, null);
    assert.equal(healthJson.copilot_bridge.reasoning_effort, null);
    assert.equal(healthJson.copilot_bridge.context_tier, null);

    // 2. Verify non-local Origin is rejected with 403 and unknown session returns 404
    const badOrigin = await fetch(runningHttp.mcpUrl, {
      method: "POST",
      headers: { ...auth, Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(badOrigin.status, 403);
    // A website that points its own domain at this PC sends that domain as the Host.
    const badHost = await new Promise<number>((resolve, reject) => {
      http.get(runningHttp.healthUrl, { headers: { Host: "evil.example" } }, (res) => resolve(res.resume().statusCode!)).on("error", reject);
    });
    assert.equal(badHost, 403);
    // Malformed addresses are refused without stopping the server.
    for (const target of ["//", "//?x", "/schedules/%/run"]) {
      const { port } = new URL(runningHttp.url);
      const status = await new Promise<number>((resolve, reject) => {
        http.request({ host: "127.0.0.1", port, path: target, method: "POST", headers: auth }, (res) => resolve(res.resume().statusCode!)).on("error", reject).end();
      });
      assert.equal(status, 400, target);
    }
    for (const [headers, status] of [[{}, 401], [bearer(USER_ID), 403]] as const) {
      const refused = await fetch(runningHttp.mcpUrl, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: "{}" });
      assert.equal(refused.status, status);
    }

    const missingSession = await fetch(runningHttp.mcpUrl, {
      method: "POST",
      headers: { ...auth, "mcp-session-id": "nonexistent-session", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(missingSession.status, 404);

    // 3. Connect TWO concurrent Streamable HTTP MCP clients
    const clientA = new Client({ name: "copilot-project-a", version: "1.0.0" });
    const clientB = new Client({ name: "copilot-project-b", version: "1.0.0" });
    const transportA = new StreamableHTTPClientTransport(new URL(runningHttp.mcpUrl), { requestInit: { headers: auth } });
    const transportB = new StreamableHTTPClientTransport(new URL(runningHttp.mcpUrl), { requestInit: { headers: auth } });

    await Promise.all([clientA.connect(transportA), clientB.connect(transportB)]);

    try {
      assert.equal(runningHttp.getActiveSessionCount(), 2);
      assert.equal(gatewayConnectionCount, 1);

      const [toolsA, toolsB] = await Promise.all([clientA.listTools(), clientB.listTools()]);
      const expectedTools = [
        "add_reaction",
        "delete_message",
        "edit_message",
        "get_bot_info",
        "get_gateway_status",
        "get_messages",
        "get_recent_events",
        "get_voice_status",
        "handoff_to_thread",
        "join_voice_channel",
        "leave_voice_channel",
        "list_channels",
        "list_guilds",
        "schedule_create",
        "schedule_delete",
        "schedule_list",
        "schedule_run_now",
        "send_message",
        "speak_in_voice",
      ];
      assert.deepEqual(toolsA.tools.map((t) => t.name).sort(), expectedTools);
      assert.deepEqual(toolsB.tools.map((t) => t.name).sort(), expectedTools);

      // 4. Push live Gateway MESSAGE_CREATE events (regular guild msg, bot mention, bot msg, DM ignored)
      broadcastGateway({
        op: GATEWAY_OP.DISPATCH,
        s: gatewaySeq++,
        t: "MESSAGE_CREATE",
        d: {
          id: "400000000000000001",
          guild_id: GUILD_ID,
          channel_id: CHANNEL_ID,
          author: { id: "777777777777777777", username: "alice", discriminator: "0" },
          content: "Regular guild message",
          timestamp: "2026-01-01T12:00:00.000Z",
        },
      });
      broadcastGateway({
        op: GATEWAY_OP.DISPATCH,
        s: gatewaySeq++,
        t: "MESSAGE_CREATE",
        d: {
          id: "400000000000000002",
          guild_id: GUILD_ID,
          channel_id: CHANNEL_ID,
          author: { id: "777777777777777778", username: "bob", discriminator: "0" },
          content: `Hey <@${BOT_ID}> run status check`,
          timestamp: "2026-01-01T12:01:00.000Z",
          mentions: [{ id: BOT_ID }],
        },
      });
      broadcastGateway({
        op: GATEWAY_OP.DISPATCH,
        s: gatewaySeq++,
        t: "MESSAGE_CREATE",
        d: {
          id: "400000000000000003",
          guild_id: GUILD_ID,
          channel_id: CHANNEL_ID,
          author: { id: BOT_ID, username: "LiveGatewayBot", discriminator: "0", bot: true },
          content: "Bot own message",
          timestamp: "2026-01-01T12:02:00.000Z",
        },
      });
      broadcastGateway({
        op: GATEWAY_OP.DISPATCH,
        s: gatewaySeq++,
        t: "MESSAGE_CREATE",
        d: {
          id: "400000000000000004",
          channel_id: "888000000000000001",
          author: { id: "777777777777777777", username: "alice", discriminator: "0" },
          content: "DM must not be captured",
          timestamp: "2026-01-01T12:03:00.000Z",
        },
      });

      await waitFor(() => runningHttp.eventStore.size === 3);

      // 5. Query concurrently from both clients (Gateway tools + REST tools)
      const [statusA, mentionsB, allA, botInfoA, guildsB, sentA] = await Promise.all([
        clientA.callTool({ name: "get_gateway_status", arguments: {} }),
        clientB.callTool({ name: "get_recent_events", arguments: { mentions_only: true } }),
        clientA.callTool({
          name: "get_recent_events",
          arguments: { channel_id: CHANNEL_ID, after_message_id: "400000000000000001" },
        }),
        clientA.callTool({ name: "get_bot_info", arguments: {} }),
        clientB.callTool({ name: "list_guilds", arguments: {} }),
        clientA.callTool({
          name: "send_message",
          arguments: { channel_id: CHANNEL_ID, content: "Reply from Project A" },
        }),
      ]);

      const statusJson = JSON.parse(extractText(statusA as never));
      assert.equal(statusJson.connected, true);
      assert.equal(statusJson.buffered_events, 3);
      assert.equal(statusJson.buffered_mentions, 1);
      assert.equal(statusJson.copilot_bridge.enabled, true);
      assert.equal(statusJson.copilot_bridge.processed_count, 0);

      const mentionsJson = JSON.parse(extractText(mentionsB as never));
      assert.equal(mentionsJson.count, 1);
      assert.equal(mentionsJson.events[0].id, "400000000000000002");
      assert.equal(mentionsJson.events[0].mentions_bot, true);

      const allAfterJson = JSON.parse(extractText(allA as never));
      // Excludes bot message (..003) and DM (..004)
      assert.deepEqual(
        allAfterJson.events.map((e: { id: string }) => e.id),
        ["400000000000000002"],
      );

      assert.equal(JSON.parse(extractText(botInfoA as never)).username, "LiveGatewayBot");
      assert.equal(JSON.parse(extractText(guildsB as never)).guilds[0].name, "Shared Guild");
      assert.equal(JSON.parse(extractText(sentA as never)).content, "Reply from Project A");

      // Verify POST /messages/send posts silently
      const msgRes = await fetch(`${runningHttp.url}/messages/send`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          channel_id: CHANNEL_ID,
          content: "Plugin callout without bot token",
          silent: true,
        }),
      });
      assert.equal(msgRes.status, 200);
      const msgJson = (await msgRes.json()) as { content: string };
      assert.equal(msgJson.content, "Plugin callout without bot token");

      const badMsgRes = await fetch(`${runningHttp.url}/messages/send`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ channel_id: "invalid", content: "hi" }),
      });
      assert.equal(badMsgRes.status, 400);

      const handoff = await clientA.callTool({ name: "handoff_to_thread", arguments: { thread_id: CHANNEL_ID, prompt: "hello" } });
      assert.match(extractText(handoff as never), /Unknown thread session/);

      // After a restart the same connection carries on, unless its tools are outdated.
      const session = transportA.sessionId!;
      const list = (id: string, port: number, method = "POST") =>
        fetch(`http://127.0.0.1:${port}/mcp`, {
          method,
          headers: { ...auth, "mcp-session-id": id, "content-type": "application/json", accept: "application/json, text/event-stream" },
          ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }) } : {}),
        });
      const tokens = new ChatTokens();
      const restarted = await startDiscordHttpServer({
        config: { ...config, gatewayEnabled: false, eventStorePath: null },
        services: { tokens, manager: null, lifecycle: { restart: async () => ({ message: "" }) } },
        onLog: () => {},
      });
      try {
        auth = { authorization: `Bearer ${tokens.issue(`main:${ADMIN_ID}`, ADMIN_ID)}` };
        const carriedOn = await list(session, restarted.port);
        assert.equal(carriedOn.status, 200);
        assert.match(await carriedOn.text(), /"restart_teto"/);
        assert.equal(restarted.getActiveSessionCount(), 1);
        assert.equal((await list(session.replace(/^./, (c) => (c === "0" ? "1" : "0")), restarted.port)).status, 404);
        assert.equal((await list(session, restarted.port, "GET")).status, 405);
        assert.equal((await list(session, restarted.port, "DELETE")).status, 200);
        assert.equal(restarted.getActiveSessionCount(), 0);
      } finally {
        await restarted.close();
      }

      // Verify persistence flush writes events.json
      runningHttp.eventStore.flush();
      assert.equal(existsSync(eventStorePath), true);
      const saved = JSON.parse(readFileSync(eventStorePath, "utf8")) as Array<{ id: string }>;
      assert.equal(saved.length, 3);
    } finally {
      await Promise.allSettled([clientA.close(), clientB.close()]);
    }
  });
});
