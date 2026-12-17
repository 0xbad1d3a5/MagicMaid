import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  MAX_VISION_FRAME_BYTES,
  VisionRelayManager,
  buildUntrustedVisionPromptNotice,
  formatCodeForSpeech,
  verifyImageMagicBytes,
} from "../dist/voice/vision-relay.js";
import {
  isVisualLookupIntent,
  parseVoiceDelegateDirective,
} from "../dist/voice/bridge-voice.js";
import type { AcpImageAttachment, CopilotAcpClient } from "../dist/acp/copilot-acp.js";
import {
  CopilotBridge,
  type BridgeVoiceController,
  type BridgeVoiceGateway,
  type CopilotBridgeDiscordClient,
} from "../dist/bridge/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";

const GUILD_ID = "300000000000000001";
const TEXT_CHANNEL_ID = "1581159000000000070";
const VOICE_CHANNEL_ID = "1582720000000000095";
const USER_ID = "200000000000000001";
const BOT_ID = "1580397000000000002";

const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const TINY_WEBP = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 \x04\x00\x00\x00\x00\x00\x00\x00", "binary");

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, "Expected Set-Cookie header");
  return setCookieHeader.split(";")[0] ?? "";
}

describe("VisionRelayManager & VC vision integration", () => {
  it("enforces single-use 6-digit pairing, 3-failure lockout, CF-Connecting-IP rate limit, Secure HttpOnly cookie, and single active stream", async () => {
    const relay = new VisionRelayManager({
      host: "127.0.0.1",
      port: 0,
      publicUrl: "https://teto.example.com",
      pairTtlMs: 60_000,
    });
    const { url } = await relay.start();

    try {
      // Root HTML page renders camera UI without stop button or footer blurb
      const home = await fetch(`${url}/`);
      assert.equal(home.status, 200);
      const html = await home.text();
      assert.match(html, /Teto Vision/);
      assert.match(html, />Ask<\/button>/);
      assert.doesNotMatch(html, /Stop Camera/);
      assert.doesNotMatch(html, /On-demand only/i);

      // Unknown path returns 404
      const unknown = await fetch(`${url}/mcp`);
      assert.equal(unknown.status, 404);

      // Issue code #1 and fail 3 times -> code invalidated on 3rd failure
      const p1 = relay.issuePairingCode({
        guildId: GUILD_ID,
        userId: USER_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
      });
      assert.match(p1.code, /^\d{6}$/);
      assert.match(p1.formattedCode, /^\d{3}-\d{3}$/);
      assert.equal(formatCodeForSpeech("482915"), "4 8 2, 9 1 5");

      for (let i = 0; i < 3; i += 1) {
        const bad = await fetch(`${url}/pair`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.10",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({ code: "000000" }),
        });
        assert.equal(bad.status, 403);
      }

      // Correct code #1 must now fail because it was invalidated after 3 failures
      const afterLockout = await fetch(`${url}/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.11",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ code: p1.code }),
      });
      assert.equal(afterLockout.status, 403);

      // Issue code #2 and pair cleanly over HTTPS -> __Host-teto_vision HttpOnly Secure SameSite=Strict
      const p2 = relay.issuePairingCode({
        guildId: GUILD_ID,
        userId: USER_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
      });
      const pairOk = await fetch(`${url}/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.12",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ code: p2.formattedCode }),
      });
      assert.equal(pairOk.status, 200);
      const setCookie1 = pairOk.headers.get("set-cookie") ?? "";
      assert.match(setCookie1, /^__Host-teto_vision=[A-Za-z0-9_-]{32,};/);
      assert.match(setCookie1, /HttpOnly/i);
      assert.match(setCookie1, /Secure/i);
      assert.match(setCookie1, /SameSite=Strict/i);
      const cookie1 = extractCookiePair(setCookie1);

      // Single-use: replaying code #2 fails
      const replay = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.13" },
        body: JSON.stringify({ code: p2.code }),
      });
      assert.equal(replay.status, 403);

      // Per-IP rate limit triggers 429 after 6 attempts in a minute
      for (let i = 0; i < 6; i += 1) {
        await fetch(`${url}/pair`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
          body: JSON.stringify({ code: "111111" }),
        });
      }
      const rateLimited = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
        body: JSON.stringify({ code: "111111" }),
      });
      assert.equal(rateLimited.status, 429);

      // Single active camera stream: pairing code #3 revokes cookie1 immediately
      const p3 = relay.issuePairingCode({
        guildId: GUILD_ID,
        userId: USER_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
      });
      const pair2 = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.14" },
        body: JSON.stringify({ code: p3.code }),
      });
      assert.equal(pair2.status, 200);
      const stOld = await fetch(`${url}/status`, { headers: { cookie: cookie1 } });
      assert.deepEqual(await stOld.json(), { paired: false, frame_count: 0 });
    } finally {
      await relay.close();
    }
  });

  it("validates JPEG/WebP MIME & magic bytes, enforces 512 KB cap, pulls live frames via SSE, and revokes on VC leave", async () => {
    assert.equal(verifyImageMagicBytes(TINY_JPEG, "image/jpeg"), true);
    assert.equal(verifyImageMagicBytes(TINY_WEBP, "image/webp"), true);
    assert.equal(verifyImageMagicBytes(Buffer.from("not-an-image"), "image/jpeg"), false);

    const relay = new VisionRelayManager({ host: "127.0.0.1", port: 0 });
    const { url } = await relay.start();

    try {
      const p = relay.issuePairingCode({
        guildId: GUILD_ID,
        userId: USER_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
      });
      const pairRes = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: p.code }),
      });
      const cookie = extractCookiePair(pairRes.headers.get("set-cookie"));

      // Unauthenticated upload -> 401
      const unauth = await fetch(`${url}/frame`, {
        method: "POST",
        headers: { "content-type": "image/jpeg" },
        body: TINY_JPEG,
      });
      assert.equal(unauth.status, 401);

      // Disallowed MIME -> 415
      const badMime = await fetch(`${url}/frame`, {
        method: "POST",
        headers: { cookie, "content-type": "image/png" },
        body: TINY_JPEG,
      });
      assert.equal(badMime.status, 415);

      // Spoofed magic bytes -> 415
      const badMagic = await fetch(`${url}/frame`, {
        method: "POST",
        headers: { cookie, "content-type": "image/jpeg" },
        body: Buffer.from("hello world"),
      });
      assert.equal(badMagic.status, 415);

      // Oversized payload (> 512 KB) -> 413
      const oversized = Buffer.alloc(MAX_VISION_FRAME_BYTES + 128, 0);
      TINY_JPEG.copy(oversized, 0);
      const tooBig = await fetch(`${url}/frame`, {
        method: "POST",
        headers: { cookie, "content-type": "image/jpeg" },
        body: oversized,
      });
      assert.equal(tooBig.status, 413);

      // Open SSE /events stream and test strict on-demand pull (requestLiveFrame -> event: snap -> POST /frame)
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${url}/events`, {
        headers: { cookie },
        signal: sseAbort.signal,
      });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let sseBuf = "";
      let sawRevoked = false;
      const feedTexts: string[] = [];
      const activities: string[] = [];

      const pumpSse = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            sseBuf += decoder.decode(value, { stream: true });
            const blocks = sseBuf.split("\n\n");
            sseBuf = blocks.pop() ?? "";
            for (const block of blocks) {
              if (block.includes("event: feed")) {
                const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
                const item = JSON.parse(dataLine!.slice(5).trim()) as { text: string };
                feedTexts.push(item.text);
              }
              if (block.includes("event: activity")) {
                const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
                const ev = JSON.parse(dataLine!.slice(5).trim()) as { text: string };
                activities.push(ev.text);
              }
              if (block.includes("event: snap")) {
                const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
                const reqId = (JSON.parse(dataLine!.slice(5).trim()) as { requestId: string }).requestId;
                await fetch(`${url}/frame`, {
                  method: "POST",
                  headers: {
                    cookie,
                    "content-type": "image/webp",
                    "x-vision-request-id": reqId,
                  },
                  body: TINY_WEBP,
                });
              }
              if (block.includes("event: revoked")) {
                sawRevoked = true;
              }
            }
          }
        } catch {
          // Stream closed
        }
      })();

      await new Promise((r) => setTimeout(r, 40));
      relay.setLiveActivity({ voiceChannelId: VOICE_CHANNEL_ID }, "Thinking…");
      relay.pushFeedEvent({ voiceChannelId: VOICE_CHANNEL_ID }, { kind: "user", text: "Owner: What do you see?" });
      relay.pushFeedEvent({ voiceChannelId: VOICE_CHANNEL_ID }, { kind: "teto", text: "Teto: A mug!" });
      relay.setLiveActivity({ voiceChannelId: VOICE_CHANNEL_ID }, null);

      // Parallel background snap during ASR populates RAM frame so requestLiveFrame returns immediately
      assert.equal(relay.triggerBackgroundSnap(GUILD_ID, { userId: USER_ID }), true);
      const pulled = await relay.requestLiveFrame(GUILD_ID, {
        userId: USER_ID,
        timeoutMs: 2_000,
        maxReuseAgeMs: 6_000,
      });
      assert.equal(pulled.ok, true);
      if (pulled.ok) {
        assert.equal(pulled.frame.mimeType, "image/webp");
        assert.equal(pulled.frame.data, TINY_WEBP.toString("base64"));
      }
      assert.deepEqual(feedTexts, ["Owner: What do you see?", "Teto: A mug!"]);
      assert.deepEqual(activities, ["Thinking…", ""]);

      // Revoking guild on VC leave clears session, sends SSE revoked event, and blocks subsequent uploads
      assert.equal(relay.revokeGuild(GUILD_ID, "Left voice channel"), true);
      await pumpSse;
      assert.equal(sawRevoked, true);
      assert.equal(relay.hasActiveCamera(GUILD_ID), false);
      const afterRevoke = await fetch(`${url}/frame`, {
        method: "POST",
        headers: { cookie, "content-type": "image/jpeg" },
        body: TINY_JPEG,
      });
      assert.equal(afterRevoke.status, 401);
      sseAbort.abort();
    } finally {
      await relay.close();
    }
  });

  it("parses vision voice directives, pairs via !camera, attaches live frame with untrusted notice, and revokes on VC leave", async () => {
    assert.equal(parseVoiceDelegateDirective("Sure!\n[[CAMERA_PAIR]]").cameraAction, "pair");
    assert.equal(parseVoiceDelegateDirective("Done.\n[[CAMERA_STOP]]").cameraAction, "stop");
    assert.equal(parseVoiceDelegateDirective("[[LOOK]]").lookRequested, true);
    const dv = parseVoiceDelegateDirective("Checking!\n[[DELEGATE_VISION: Fix the error shown on monitor]]");
    assert.equal(dv.includeVision, true);
    assert.equal(dv.delegateTask, "Fix the error shown on monitor");
    assert.equal(isVisualLookupIntent("Hey Teto, what am I holding right now?"), true);
    assert.equal(isVisualLookupIntent("What's in the camera?"), true);
    assert.equal(isVisualLookupIntent("Find this person."), true);
    assert.equal(isVisualLookupIntent("Tell me about this picture."), true);
    assert.equal(isVisualLookupIntent("What time is it?"), false);
    assert.match(buildUntrustedVisionPromptNotice(400), /UNTRUSTED CAMERA FRAME/i);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vision-vc-"));
    const relay = new VisionRelayManager({ host: "127.0.0.1", port: 0, publicUrl: "https://teto.example.com" });
    const { url } = await relay.start();

    const sentMessages: Array<{ channelId: string; content: string }> = [];
    const spokenReplies: string[] = [];
    const fastCalls: Array<{ prompt: string; images?: AcpImageAttachment[] }> = [];

    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content) => {
        const id = `msg-${sentMessages.length + 1}`;
        sentMessages.push({ channelId, content: content ?? "" });
        return {
          id,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: content ?? "",
          timestamp: new Date().toISOString(),
          edited_timestamp: null,
          reply_to_message_id: null,
          attachments: [],
          embed_count: 0,
          reactions: [],
        };
      },
      editMessage: async (channelId, messageId, content) => ({
        id: messageId,
        channel_id: channelId,
        author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
        content: content ?? "",
        timestamp: new Date().toISOString(),
        edited_timestamp: new Date().toISOString(),
        reply_to_message_id: null,
        attachments: [],
        embed_count: 0,
        reactions: [],
      }),
      deleteMessage: async (channelId, messageId) => ({
        deleted: true,
        channel_id: channelId,
        message_id: messageId,
      }),
      addReaction: async (channelId, messageId, emoji) => ({
        added: true,
        channel_id: channelId,
        message_id: messageId,
        emoji,
      }),
      triggerTyping: async () => {},
    };

    const fakeVoiceManager: BridgeVoiceController = {
      join: async () => ({
        guild_id: GUILD_ID,
        voice_channel_id: VOICE_CHANNEL_ID,
        text_channel_id: TEXT_CHANNEL_ID,
        state: "ready",
        speaking: false,
        speak_replies: true,
        active_listeners: 0,
        utterances_transcribed: 0,
        last_transcript_at: null,
        last_error: null,
      }),
      leave: () => true,
      speak: async (_guildId, rawText, opts) => {
        spokenReplies.push(rawText);
        opts?.onStage?.("speaking");
        opts?.onStage?.("done");
        return true;
      },
      stopSpeaking: () => {},
      setSpeakReplies: () => true,
      getSessionStatus: () => ({
        guild_id: GUILD_ID,
        voice_channel_id: VOICE_CHANNEL_ID,
        text_channel_id: TEXT_CHANNEL_ID,
        state: "ready",
        speaking: false,
        speak_replies: true,
        active_listeners: 0,
        utterances_transcribed: 0,
        last_transcript_at: null,
        last_error: null,
      }),
      dispose: () => {},
    };

    const fakeVoiceGateway: BridgeVoiceGateway = {
      getUserVoiceChannelId: () => VOICE_CHANNEL_ID,
      getVoiceChannelMembers: () => [USER_ID],
      getKnownUserLabel: () => ({ username: "owner_user", global_name: "Owner" }),
      getVoiceAdapterCreator: () => () => ({ sendPayload: () => true, destroy: () => {} }),
    };

    const fakeFastAcp = {
      connected: true,
      pid: 8888,
      currentSessionId: "voice-vision-sess",
      ensureReady: async () => "voice-vision-sess",
      prompt: async (promptText: string, opts?: { images?: AcpImageAttachment[] }) => {
        fastCalls.push({ prompt: promptText, images: opts?.images });
        return { text: "That looks like a red teacup, Goshujin-sama.", stopReason: "end_turn", timedOut: false };
      },
      stop: () => {},
    } as unknown as CopilotAcpClient;

    const bridge = new CopilotBridge({
      config: {
        enabled: true,
        mode: "cli",
        allowedUserIds: [USER_ID],
        userRoles: { [USER_ID]: "admin" },
        channelIds: [TEXT_CHANNEL_ID],
        mentionsOnly: true,
        sessionIdFilePath: path.join(tmpDir, "session-id"),
        settingsFilePath: path.join(tmpDir, "settings.json"),
        cwd: tmpDir,
        allowAll: true,
        allowAllTools: true,
        timeoutMs: 10_000,
        progressIntervalMs: 0,
        maxQueueSize: 5,
        voiceEnabled: true,
        voiceCoalesceMs: 0,
        voiceWakeWordEnabled: false,
        voiceModel: "claude-haiku-5.5",
        voiceReasoningEffort: "low",
      },
      client: fakeClient,
      voiceManager: fakeVoiceManager,
      voiceGateway: fakeVoiceGateway,
      visionRelay: relay,
      voiceAcpClientFactory: () => fakeFastAcp,
    });

    try {
      // 1. User runs !camera in VC chat -> receives 6-digit pairing code & spoken code
      const camEvent: DiscordEventRecord = {
        guild_id: GUILD_ID,
        channel_id: VOICE_CHANNEL_ID,
        id: "1582955000000000001",
        author: { id: USER_ID, username: "owner_user", global_name: "Owner", bot: false },
        content: `<@${BOT_ID}> !camera`,
        timestamp: new Date().toISOString(),
        reply_to_message_id: null,
        mentions_bot: true,
        attachments: [],
        embed_count: 0,
      };
      bridge.handleEvent(camEvent, BOT_ID);
      await new Promise((r) => setTimeout(r, 30));

      const pairMsg = sentMessages.find((m) => /Camera Pairing Code/i.test(m.content));
      assert.ok(pairMsg, "Expected !camera to reply with pairing info");
      const codeOnlyMsg = sentMessages.find((m) => /^\d{6}$/.test(m.content.trim()));
      assert.ok(codeOnlyMsg, "Expected 6-digit pairing code in its own standalone message");
      const codeStr = codeOnlyMsg.content.trim();
      assert.ok(
        pairMsg.content.includes(`https://teto.example.com/#code=${codeStr}`),
        "Expected #code= auto-fill link",
      );

      // 2. Pair and upload a fresh frame
      const pairRes = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: codeStr }),
      });
      assert.equal(pairRes.status, 200);
      const cookie = extractCookiePair(pairRes.headers.get("set-cookie"));
      const up = await fetch(`${url}/frame`, {
        method: "POST",
        headers: { cookie, "content-type": "image/jpeg" },
        body: TINY_JPEG,
      });
      assert.equal(up.status, 200);

      // 3. Spoken visual question attaches the live frame + UNTRUSTED CAMERA FRAME notice
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "What am I holding right now?",
        language: "English",
        durationSeconds: 1.8,
        wakeWordDetected: true,
      });
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(fastCalls.length, 1);
      assert.match(fastCalls[0].prompt, /UNTRUSTED CAMERA FRAME/);
      assert.equal(fastCalls[0].images?.length, 1);
      assert.equal(fastCalls[0].images?.[0].mimeType, "image/jpeg");
      assert.equal(fastCalls[0].images?.[0].data, TINY_JPEG.toString("base64"));

      // 4. User leaving VC immediately revokes camera session
      bridge.handleVoiceStateChange({
        guildId: GUILD_ID,
        userId: USER_ID,
        oldChannelId: VOICE_CHANNEL_ID,
        newChannelId: null,
        isBot: false,
      });
      assert.equal(relay.hasActiveCamera(GUILD_ID), false);
    } finally {
      bridge.stop();
      await relay.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists hashed session token across server reloads and revokes only once user leaves VC", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vision-persist-"));
    const stateFilePath = path.join(tmpDir, "vision-session.json");
    const relay1 = new VisionRelayManager({ host: "127.0.0.1", port: 0, stateFilePath });
    const { url: url1 } = await relay1.start();

    let relay2: VisionRelayManager | null = null;
    try {
      const p = relay1.issuePairingCode({
        guildId: GUILD_ID,
        userId: USER_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
      });
      const pairRes = await fetch(`${url1}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: p.code }),
      });
      assert.equal(pairRes.status, 200);
      const cookie = extractCookiePair(pairRes.headers.get("set-cookie"));

      // Graceful reload preserves session token hash on disk without revoking
      await relay1.close({ preserveSession: true });

      relay2 = new VisionRelayManager({ host: "127.0.0.1", port: 0, stateFilePath });
      const { url: url2 } = await relay2.start();

      // User still in VC -> token stays valid!
      relay2.reconcileVoiceStates(GUILD_ID, [{ userId: USER_ID, channelId: VOICE_CHANNEL_ID }]);
      const st = await fetch(`${url2}/status`, { headers: { cookie } });
      assert.deepEqual(await st.json(), { paired: true, frame_count: 0 });

      // User no longer in VC -> token is immediately revoked!
      relay2.reconcileVoiceStates(GUILD_ID, []);
      const stAfter = await fetch(`${url2}/status`, { headers: { cookie } });
      assert.deepEqual(await stAfter.json(), { paired: false, frame_count: 0 });
    } finally {
      await relay2?.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports browser-generated pairing code with VC chat emoji confirmation (fail-closed outside VC, ✅ approves, ❌ denies)", async () => {
    let inVc = false;
    const postedPrompts: Array<{ code: string; formattedCode: string; deviceLabel: string; messageId: string }> = [];
    const resolvedEvents: Array<{ status: string; userId?: string }> = [];

    const relay = new VisionRelayManager({
      host: "127.0.0.1",
      port: 0,
      getActiveVcTarget: () =>
        inVc
          ? { guildId: GUILD_ID, voiceChannelId: VOICE_CHANNEL_ID, allowedUserIds: [USER_ID] }
          : null,
      onBrowserPairRequested: async (info) => {
        const messageId = `pair-msg-${postedPrompts.length + 1}`;
        postedPrompts.push({
          code: info.code,
          formattedCode: info.formattedCode,
          deviceLabel: info.deviceLabel,
          messageId,
        });
        return { messageId };
      },
      onBrowserPairResolved: (info) => {
        resolvedEvents.push({ status: info.status, userId: info.userId });
      },
    });
    const { url } = await relay.start();

    try {
      // 1. Fail-closed when no allowlisted user is in VC
      const noVcRes = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.50" },
        body: JSON.stringify({ mode: "confirm", code: "482915" }),
      });
      assert.equal(noVcRes.status, 403);
      assert.equal(postedPrompts.length, 0);

      // 2. User joins VC -> browser generates code and requests emoji confirmation
      inVc = true;
      const reqRes = await fetch(`${url}/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.51",
          "user-agent": "Mozilla/5.0 (Linux; Android 15) Chrome/130.0.0.0 Mobile",
        },
        body: JSON.stringify({ mode: "confirm", code: "482915" }),
      });
      assert.equal(reqRes.status, 200);
      const reqData = (await reqRes.json()) as {
        requestId: string;
        claimToken: string;
        formattedCode: string;
      };
      assert.equal(reqData.formattedCode, "482-915");
      assert.equal(postedPrompts.length, 1);
      assert.equal(postedPrompts[0].deviceLabel, "Android · Chrome/Brave");

      // Status is pending before emoji confirmation; claiming early fails
      const stPending = await (
        await fetch(`${url}/status?request_id=${encodeURIComponent(reqData.requestId)}`)
      ).json();
      assert.equal((stPending as { pending_status?: string }).pending_status, "pending");
      const earlyClaim = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.52" },
        body: JSON.stringify({
          mode: "claim",
          requestId: reqData.requestId,
          claimToken: reqData.claimToken,
        }),
      });
      assert.equal(earlyClaim.status, 403);

      // Bot's own seed ✅ reaction & unauthorized user's ✅ reaction are ignored
      assert.equal(
        relay.handleReactionConfirm({
          guildId: GUILD_ID,
          channelId: VOICE_CHANNEL_ID,
          messageId: postedPrompts[0].messageId,
          userId: BOT_ID,
          emojiName: "✅",
          isBot: true,
        }),
        false,
      );
      assert.equal(
        relay.handleReactionConfirm({
          guildId: GUILD_ID,
          channelId: VOICE_CHANNEL_ID,
          messageId: postedPrompts[0].messageId,
          userId: "999999999999999999",
          emojiName: "✅",
          isBot: false,
        }),
        false,
      );

      // Allowlisted VC user reacts ✅ -> status flips to approved
      assert.equal(
        relay.handleReactionConfirm({
          guildId: GUILD_ID,
          channelId: VOICE_CHANNEL_ID,
          messageId: postedPrompts[0].messageId,
          userId: USER_ID,
          emojiName: "✅",
          isBot: false,
        }),
        true,
      );
      const stApproved = await (
        await fetch(`${url}/status?request_id=${encodeURIComponent(reqData.requestId)}`)
      ).json();
      assert.equal((stApproved as { pending_status?: string }).pending_status, "approved");

      // Wrong claimToken is rejected; valid claimToken succeeds and issues Secure HttpOnly cookie
      const badClaim = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.53" },
        body: JSON.stringify({ mode: "claim", requestId: reqData.requestId, claimToken: "wrong-token" }),
      });
      assert.equal(badClaim.status, 403);

      const goodClaim = await fetch(`${url}/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.54",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          mode: "claim",
          requestId: reqData.requestId,
          claimToken: reqData.claimToken,
        }),
      });
      assert.equal(goodClaim.status, 200);
      const cookie = extractCookiePair(goodClaim.headers.get("set-cookie"));
      const stPaired = await (await fetch(`${url}/status`, { headers: { cookie } })).json();
      assert.equal((stPaired as { paired: boolean }).paired, true);

      // 3. ❌ reaction denies a subsequent browser pairing request
      const req2Res = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.55" },
        body: JSON.stringify({ mode: "confirm", code: "731042" }),
      });
      const req2 = (await req2Res.json()) as { requestId: string };
      assert.equal(
        relay.handleReactionConfirm({
          guildId: GUILD_ID,
          channelId: VOICE_CHANNEL_ID,
          messageId: postedPrompts[1].messageId,
          userId: USER_ID,
          emojiName: "❌",
          isBot: false,
        }),
        true,
      );
      const stDenied = await (
        await fetch(`${url}/status?request_id=${encodeURIComponent(req2.requestId)}`)
      ).json();
      assert.equal((stDenied as { pending_status?: string }).pending_status, "denied");
      assert.deepEqual(resolvedEvents, [
        { status: "approved", userId: USER_ID },
        { status: "denied", userId: USER_ID },
      ]);
    } finally {
      await relay.close();
    }
  });
});
