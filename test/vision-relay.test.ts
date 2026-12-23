import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { RTCPeerConnection } from "werift";
import {
  MAX_VISION_FRAME_BYTES,
  VisionRelayManager,
  buildUntrustedVisionPromptNotice,
  formatCodeForSpeech,
  verifyImageMagicBytes,
} from "../dist/vision/vision-relay.js";
import { filterAnswerSdpCandidates } from "../dist/vision/vision-webrtc.js";
import {
  isCameraLinkRequest,
  isVisualLookupIntent,
  parseVoiceDelegateDirective,
} from "../dist/voice/voice-manager.js";
import type { AcpImageAttachment, CopilotAcpClient } from "../dist/acp/copilot-acp.js";
import {
  type BridgeVoiceController,
  type BridgeVoiceGateway,
  type CopilotBridgeDiscordClient,
} from "../dist/bridge/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { createTestBridge } from "./support/fake-copilot.ts";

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

async function pairViaBrowserEmoji(
  relay: VisionRelayManager,
  url: string,
  messageIdRef: { id: string },
  code: string,
  ip = "203.0.113.10",
  https = false,
): Promise<{ cookie: string; setCookie: string; requestId: string; pendingCookie: string }> {
  const reqRes = await fetch(`${url}/pair`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": ip,
      ...(https ? { "x-forwarded-proto": "https" } : {}),
    },
    body: JSON.stringify({ mode: "confirm", code }),
  });
  assert.equal(reqRes.status, 200);
  const reqData = (await reqRes.json()) as { requestId: string };
  const pendingCookie = extractCookiePair(reqRes.headers.get("set-cookie"));
  assert.equal(
    relay.handleReactionConfirm({
      guildId: GUILD_ID,
      channelId: VOICE_CHANNEL_ID,
      messageId: messageIdRef.id,
      userId: USER_ID,
      emojiName: "✅",
      isBot: false,
    }),
    true,
  );
  const claimRes = await fetch(`${url}/pair`, {
    method: "POST",
    headers: {
      cookie: pendingCookie,
      "content-type": "application/json",
      "cf-connecting-ip": ip,
      ...(https ? { "x-forwarded-proto": "https" } : {}),
    },
    body: JSON.stringify({ mode: "claim", requestId: reqData.requestId }),
  });
  assert.equal(claimRes.status, 200);
  const setCookie = claimRes.headers.get("set-cookie") ?? "";
  return {
    cookie: extractCookiePair(setCookie),
    setCookie,
    requestId: reqData.requestId,
    pendingCookie,
  };
}

describe("VisionRelayManager & VC vision integration", () => {
  it("removes manual Teto code entry, enforces CF-Connecting-IP rate limit, Secure HttpOnly cookie, and single active stream", async () => {
    const msgRef = { id: "" };
    let seq = 0;
    const relay = new VisionRelayManager({
      host: "127.0.0.1",
      port: 0,
      publicUrl: "https://teto.example.com",
      pairTtlMs: 60_000,
      getActiveVcTarget: () => ({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        allowedUserIds: [USER_ID],
      }),
      onBrowserPairRequested: async () => {
        msgRef.id = `confirm-msg-${++seq}`;
        return { messageId: msgRef.id };
      },
    });
    const { url } = await relay.start();

    try {
      // Root HTML page has only Connect Camera button — no manual code entry, stop button, or footer blurb
      const home = await fetch(`${url}/`);
      assert.equal(home.status, 200);
      const html = await home.text();
      assert.match(html, /Teto Vision/);
      assert.match(html, /Connect Camera/);
      assert.match(html, /class="stage-overlay-btn flip-overlay"/);
      assert.match(html, /class="stage-overlay-btn source-overlay hidden"/);
      assert.match(html, /getDisplayMedia/);
      assert.match(html, /Tap video to ask Teto/);
      assert.doesNotMatch(html, />Ask<\/button>/);
      assert.doesNotMatch(html, /id="camMsg"/);
      assert.doesNotMatch(html, /VC Live Feed/);
      assert.doesNotMatch(html, /Or enter a code from Teto/i);
      assert.doesNotMatch(html, /codeInput/);
      assert.doesNotMatch(html, /Stop Camera/);
      assert.doesNotMatch(html, /On-demand only/i);
      assert.equal(formatCodeForSpeech("482915"), "4 8 2, 9 1 5");

      // Unknown path returns 404
      const unknown = await fetch(`${url}/mcp`);
      assert.equal(unknown.status, 404);

      // Legacy manual code pairing mode is completely disabled (400)
      const legacyManual = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({ code: "482915" }),
      });
      assert.equal(legacyManual.status, 400);

      // Pair #1 over HTTPS -> __Host-teto_vision HttpOnly Secure SameSite=Strict
      const p1 = await pairViaBrowserEmoji(relay, url, msgRef, "482915", "203.0.113.12", true);
      assert.match(p1.setCookie, /^__Host-teto_vision=[A-Za-z0-9_-]{32,};/);
      assert.match(p1.setCookie, /HttpOnly/i);
      assert.match(p1.setCookie, /Secure/i);
      assert.match(p1.setCookie, /SameSite=Strict/i);

      // Claiming again with the old pending cookie fails.
      const replay = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.13",
          "x-forwarded-proto": "https", cookie: p1.pendingCookie },
        body: JSON.stringify({ mode: "claim", requestId: p1.requestId }),
      });
      assert.equal(replay.status, 403);

      // Per-IP rate limit triggers 429 after 6 attempts in a minute
      for (let i = 0; i < 6; i += 1) {
        await fetch(`${url}/pair`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
          body: JSON.stringify({ mode: "confirm", code: "111111" }),
        });
      }
      const rateLimited = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
        body: JSON.stringify({ mode: "confirm", code: "111111" }),
      });
      assert.equal(rateLimited.status, 429);

      // Single active camera stream: pairing #2 revokes cookie1 immediately
      await pairViaBrowserEmoji(relay, url, msgRef, "654321", "203.0.113.14", true);
      const stOld = await fetch(`${url}/status`, { headers: { cookie: p1.cookie } });
      assert.deepEqual(await stOld.json(), { paired: false, frame_count: 0 });
    } finally {
      await relay.close();
    }
  });

  it("validates JPEG/WebP MIME & magic bytes, enforces 512 KB cap, pulls live frames via SSE, and revokes on VC leave", async () => {
    assert.equal(verifyImageMagicBytes(TINY_JPEG, "image/jpeg"), true);
    assert.equal(verifyImageMagicBytes(TINY_WEBP, "image/webp"), true);
    assert.equal(verifyImageMagicBytes(Buffer.from("not-an-image"), "image/jpeg"), false);

    const msgRef = { id: "" };
    const relay = new VisionRelayManager({
      host: "127.0.0.1",
      port: 0,
      getActiveVcTarget: () => ({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        allowedUserIds: [USER_ID],
      }),
      loadChannelFeedHistory: async () => [
        {
          id: "hist-1",
          kind: "system",
          text: "🔇 Owner (1.2s audio, trigger match: 1%)",
          timestamp: "2026-12-17T06:00:00.000Z",
        },
      ],
      onBrowserPairRequested: async () => {
        msgRef.id = "sse-msg-1";
        return { messageId: msgRef.id };
      },
    });
    const { url } = await relay.start();

    try {
      const { cookie } = await pairViaBrowserEmoji(relay, url, msgRef, "222333");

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
              if (block.includes("event: ready")) {
                const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
                const ready = JSON.parse(dataLine!.slice(5).trim()) as { feed?: Array<{ text: string }> };
                for (const item of ready.feed ?? []) feedTexts.push(item.text);
              }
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
      assert.deepEqual(feedTexts, [
        "🔇 Owner (1.2s audio, trigger match: 1%)",
        "Owner: What do you see?",
        "Teto: A mug!",
      ]);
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
    assert.equal(isVisualLookupIntent("How many calories is this?"), true);
    assert.equal(isVisualLookupIntent("So is this ripe?"), true);
    assert.equal(isVisualLookupIntent("What are these?"), true);
    assert.equal(isVisualLookupIntent("Fix this bug in ElvenReader."), false);
    assert.equal(isVisualLookupIntent("So tell me about yourself."), false);
    assert.equal(isCameraLinkRequest("Hey Teto, please reconnect my camera."), true);
    assert.equal(isCameraLinkRequest("Disconnect the camera."), false);
    assert.equal(isCameraLinkRequest("Why won't my phone connect to the camera?"), false);
    assert.match(buildUntrustedVisionPromptNotice(400), /UNTRUSTED CAMERA FRAME/i);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vision-vc-"));
    const msgRef = { id: "" };
    const relay = new VisionRelayManager({
      host: "127.0.0.1",
      port: 0,
      publicUrl: "https://teto.example.com",
      getActiveVcTarget: () => ({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        allowedUserIds: [USER_ID],
      }),
      onBrowserPairRequested: async () => {
        msgRef.id = "vc-pair-msg-1";
        return { messageId: msgRef.id };
      },
    });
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

    const bridge = await createTestBridge({
      config: {
        enabled: true,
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
      // 1. User runs !camera in VC chat -> receives teto.example.com link (no bypass code issued)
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

      const pairMsg = sentMessages.find((m) => m.content.includes("https://teto.example.com"));
      assert.ok(pairMsg, "Expected !camera to reply with teto.example.com link");
      assert.match(pairMsg.content, /Connect Camera/i);
      assert.ok(!sentMessages.some((m) => /^\d{6}$/.test(m.content.trim())), "Must not emit Teto-issued codes");

      // 2. Pair via browser-generated code + ✅ reaction and upload a fresh frame
      const { cookie } = await pairViaBrowserEmoji(relay, url, msgRef, "314159");
      // The pairing survives browser closure. A reconnect request must still post the link.
      for (const text of ["Connect to the camera.", "Send me the camera link again."]) {
        const before = sentMessages.length;
        await bridge.handleVoiceTranscript({
          guildId: GUILD_ID,
          voiceChannelId: VOICE_CHANNEL_ID,
          textChannelId: TEXT_CHANNEL_ID,
          userId: USER_ID,
          text,
          language: "English",
          durationSeconds: 1.3,
          wakeWordDetected: true,
        });
        const links = sentMessages.slice(before).filter((m) => m.content.includes(relay.publicUrl));
        assert.equal(links.length, 1);
        assert.equal(links[0].channelId, VOICE_CHANNEL_ID);
        assert.match(links[0].content, /Reopen/);
        assert.match(spokenReplies.at(-1) ?? "", /link.*Goshujin-sama/);
      }
      assert.equal(fastCalls.length, 0);
      const up = await fetch(`${url}/frame`, {
        method: "POST",
        headers: { cookie, "content-type": "image/jpeg" },
        body: TINY_JPEG,
      });
      assert.equal(up.status, 200);

      // Camera page holds its control channel open → Teto sees camera: LIVE
      const pageSse = new AbortController();
      const pageRes = await fetch(`${url}/events`, { headers: { cookie }, signal: pageSse.signal });
      assert.equal(pageRes.status, 200);
      assert.equal(relay.isCameraLive(GUILD_ID, USER_ID), true);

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
      assert.match(fastCalls[0].prompt, /camera: LIVE/);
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
      assert.equal(relay.isCameraLive(GUILD_ID), false);
      pageSse.abort();
    } finally {
      bridge.stop();
      await relay.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists hashed session token across server reloads and revokes only once user leaves VC", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vision-persist-"));
    const stateFilePath = path.join(tmpDir, "vision-session.json");
    const msgRef = { id: "" };
    const relay1 = new VisionRelayManager({
      host: "127.0.0.1",
      port: 0,
      stateFilePath,
      getActiveVcTarget: () => ({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        allowedUserIds: [USER_ID],
      }),
      onBrowserPairRequested: async () => {
        msgRef.id = "persist-msg-1";
        return { messageId: msgRef.id };
      },
    });
    const { url: url1 } = await relay1.start();

    let relay2: VisionRelayManager | null = null;
    try {
      const { cookie } = await pairViaBrowserEmoji(relay1, url1, msgRef, "888999");

      // Graceful reload preserves session token hash on disk without revoking
      await relay1.close({ preserveSession: true });

      relay2 = new VisionRelayManager({
        host: "127.0.0.1",
        port: 0,
        stateFilePath,
        getActiveVcTarget: () => ({
          guildId: GUILD_ID,
          voiceChannelId: VOICE_CHANNEL_ID,
          allowedUserIds: [USER_ID],
        }),
      });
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
      // 1. Entire site fails closed (503) when Teto is not connected to VC
      const homeOffline = await fetch(`${url}/`);
      assert.equal(homeOffline.status, 503);
      const offlineHtml = await homeOffline.text();
      assert.match(offlineHtml, /Teto Vision — Offline/);
      assert.doesNotMatch(offlineHtml, /Connect Camera/);

      const statusOffline = await fetch(`${url}/status`);
      assert.equal(statusOffline.status, 503);

      const noVcRes = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.50" },
        body: JSON.stringify({ mode: "confirm", code: "482915" }),
      });
      assert.equal(noVcRes.status, 503);
      assert.equal(postedPrompts.length, 0);

      // 2. User joins VC -> browser generates code and requests emoji confirmation
      inVc = true;
      const reqRes = await fetch(`${url}/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.51",
          "x-forwarded-proto": "https",
          "user-agent": "Mozilla/5.0 (Linux; Android 15) Chrome/130.0.0.0 Mobile",
        },
        body: JSON.stringify({ mode: "confirm", code: "482915" }),
      });
      assert.equal(reqRes.status, 200);
      const reqData = (await reqRes.json()) as {
        requestId: string;
        formattedCode: string;
      };
      assert.equal("claimToken" in reqData, false);
      const pendingHeader = reqRes.headers.get("set-cookie")!;
      assert.match(pendingHeader, /^__Host-teto_vision_pending=[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=120; Secure/);
      const browser = { cookie: extractCookiePair(pendingHeader), "x-forwarded-proto": "https" };
      assert.equal(reqData.formattedCode, "482-915");
      assert.equal(postedPrompts.length, 1);
      assert.equal(postedPrompts[0].deviceLabel, "Android · Chrome/Brave");

      // A reopened tab has only the cookie, not the original request ID or JS state.
      const stPending = await (await fetch(`${url}/status`, { headers: browser })).json();
      assert.deepEqual(stPending, {
        paired: false, frame_count: 0, pending_status: "pending",
        requestId: reqData.requestId, formattedCode: "482-915",
      });
      const otherBrowser = await (await fetch(`${url}/status`)).json();
      assert.deepEqual(otherBrowser, { paired: false, frame_count: 0 });
      const earlyClaim = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { ...browser, "content-type": "application/json", "cf-connecting-ip": "203.0.113.52" },
        body: JSON.stringify({
          mode: "claim",
          requestId: reqData.requestId,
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
      const stApproved = await (await fetch(`${url}/status`, { headers: browser })).json() as {
        pending_status: string; requestId: string;
      };
      assert.equal(stApproved.pending_status, "approved");
      assert.equal(stApproved.requestId, reqData.requestId);

      // Knowing the request ID alone does not authorize a different browser.
      const badClaim = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.53" },
        body: JSON.stringify({ mode: "claim", requestId: reqData.requestId }),
      });
      assert.equal(badClaim.status, 403);

      const goodClaim = await fetch(`${url}/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.54",
          ...browser,
        },
        body: JSON.stringify({
          mode: "claim",
          requestId: stApproved.requestId,
        }),
      });
      assert.equal(goodClaim.status, 200);
      assert.ok(goodClaim.headers.getSetCookie().some((s) => /_pending=;.*Max-Age=0/.test(s)));
      const cookie = extractCookiePair(goodClaim.headers.get("set-cookie"));
      const stPaired = await (await fetch(`${url}/status`, { headers: { cookie } })).json();
      assert.equal((stPaired as { paired: boolean }).paired, true);

      // 3. ❌ reaction denies a subsequent browser pairing request
      const req2Res = await fetch(`${url}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.55" },
        body: JSON.stringify({ mode: "confirm", code: "731042" }),
      });
      const deniedCookie = extractCookiePair(req2Res.headers.get("set-cookie"));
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
      const stDenied = await (await fetch(`${url}/status`, { headers: { cookie: deniedCookie } })).json();
      assert.equal((stDenied as { pending_status?: string }).pending_status, "denied");
      assert.deepEqual(resolvedEvents, [
        { status: "approved", userId: USER_ID },
        { status: "denied", userId: USER_ID },
      ]);
    } finally {
      await relay.close();
    }
  });

  it("expires a reopened approval on the original deadline or when the approver leaves VC", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let allowedUserIds = [USER_ID];
    const relay = new VisionRelayManager({
      host: "127.0.0.1", port: 0,
      getActiveVcTarget: () => ({ guildId: GUILD_ID, voiceChannelId: VOICE_CHANNEL_ID, allowedUserIds }),
      onBrowserPairRequested: async () => ({ messageId: "test-approval" }),
    });
    const { url } = await relay.start();
    const approve = async () => {
      const res = await fetch(`${url}/pair`, {
        method: "POST", body: JSON.stringify({ mode: "confirm", code: "932405" }),
      });
      assert.equal(res.status, 200);
      const cookie = extractCookiePair(res.headers.get("set-cookie"));
      const { requestId } = await res.json() as { requestId: string };
      assert.ok(relay.handleReactionConfirm({
        guildId: GUILD_ID, channelId: VOICE_CHANNEL_ID, messageId: "test-approval",
        userId: USER_ID, emojiName: "✅", isBot: false,
      }));
      return {
        status: () => fetch(`${url}/status`, { headers: { cookie } }),
        claim: () => fetch(`${url}/pair`, {
          method: "POST", headers: { cookie }, body: JSON.stringify({ mode: "claim", requestId }),
        }),
      };
    };
    try {
      const first = await approve();
      t.mock.timers.tick(119_000);
      assert.match(await (await first.status()).text(), /"pending_status":"approved"/);
      t.mock.timers.tick(1_001);
      assert.equal((await first.claim()).status, 403);
      const second = await approve();
      allowedUserIds = ["111111111111111111"];
      assert.equal((await second.claim()).status, 403);
      allowedUserIds = [USER_ID];
      const third = await approve();
      relay.removePairApprover(GUILD_ID, USER_ID);
      assert.equal((await third.claim()).status, 403);
      assert.equal(relay.hasActiveCamera(GUILD_ID), false);
    } finally {
      await relay.close();
    }
  });

  it("negotiates WebRTC P2P DataChannel via POST /rtc/offer, pulls & validates chunked JPEG frames over P2P, and filters internal NAT candidates", async () => {
    const sampleSdp = [
      "v=0",
      "a=candidate:1 1 udp 2122260223 192.168.101.1 3850 typ host",
      "a=candidate:2 1 udp 2122260222 192.168.100.1 3851 typ host",
      "a=candidate:3 1 udp 2122260221 172.20.0.1 3852 typ host",
      "a=candidate:4 1 udp 2122260220 10.0.1.10 3853 typ host",
      "a=candidate:5 1 udp 2122260219 192.168.0.10 3854 typ host",
      "a=candidate:6 1 udp 2122260218 10.0.2.1 3855 typ host",
      "a=candidate:7 1 udp 2122260217 127.0.0.1 3856 typ host",
      "a=candidate:8 1 udp 1686052607 203.0.113.134 3856 typ srflx raddr 192.168.0.10 rport 3854",
    ].join("\r\n");
    const filtered = filterAnswerSdpCandidates(sampleSdp, ["192.168.100.", "192.168.101.", "10.0.1."]);
    assert.doesNotMatch(filtered, /192\.168\.101\.1/);
    assert.doesNotMatch(filtered, /192\.168\.100\.1/);
    assert.doesNotMatch(filtered, /172\.20\.0\.1/);
    assert.doesNotMatch(filtered, /10\.0\.1\.10/);
    assert.match(filtered, /192\.168\.0\.10/);
    assert.match(filtered, /10\.0\.2\.1/);
    assert.match(filtered, /127\.0\.0\.1/);
    assert.match(filtered, /typ srflx/);

    const msgRef = { id: "" };
    const askFrames: number[] = [];
    const relay = new VisionRelayManager({
      host: "127.0.0.1",
      port: 0,
      webrtcEnabled: true,
      webrtcPortRange: null,
      webrtcStunUrl: null,
      getActiveVcTarget: () => ({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        allowedUserIds: [USER_ID],
      }),
      onBrowserPairRequested: async () => {
        msgRef.id = "rtc-pair-msg-1";
        return { messageId: msgRef.id };
      },
      onAskFrame: (info) => {
        askFrames.push(info.frame.bytes);
      },
    });
    const { url } = await relay.start();

    const clientPc = new RTCPeerConnection({
      iceUseDefaultStunServer: false,
      iceServers: [],
      iceUseIpv4: true,
      iceUseIpv6: false,
      iceUseTcp: false,
      iceAdditionalHostAddresses: ["127.0.0.1"],
    });

    try {
      // Unauthenticated /rtc/offer -> 401
      const unauthOffer = await fetch(`${url}/rtc/offer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "offer", sdp: "v=0" }),
      });
      assert.equal(unauthOffer.status, 401);

      const { cookie } = await pairViaBrowserEmoji(relay, url, msgRef, "777888");
      const dc = clientPc.createDataChannel("teto-vision", { ordered: true });
      const dcOpen = new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("WebRTC DataChannel open timeout")), 5_000);
        dc.stateChanged.subscribe((state) => {
          if (state === "open") {
            clearTimeout(t);
            resolve();
          }
        });
      });

      const receivedMsgs: Array<Record<string, unknown>> = [];
      dc.onMessage.subscribe((raw) => {
        const msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as Record<string, unknown>;
        receivedMsgs.push(msg);
        if (msg.type === "snap" && typeof msg.requestId === "string") {
          // Respond to P2P snap trigger with chunked TINY_JPEG over DataChannel
          const fid = "p2p-snap-1";
          dc.send(
            JSON.stringify({
              type: "frame_start",
              frameId: fid,
              mimeType: "image/jpeg",
              totalBytes: TINY_JPEG.length,
              chunks: 2,
              requestId: msg.requestId,
              ask: false,
            }),
          );
          dc.send(
            JSON.stringify({
              type: "frame_chunk",
              frameId: fid,
              index: 0,
              b64: TINY_JPEG.subarray(0, 6).toString("base64"),
            }),
          );
          dc.send(
            JSON.stringify({
              type: "frame_chunk",
              frameId: fid,
              index: 1,
              b64: TINY_JPEG.subarray(6).toString("base64"),
            }),
          );
        }
      });

      const offer = await clientPc.createOffer();
      await clientPc.setLocalDescription(offer);
      const offerRes = await fetch(`${url}/rtc/offer`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ type: "offer", sdp: clientPc.localDescription!.sdp }),
      });
      assert.equal(offerRes.status, 200);
      const answer = (await offerRes.json()) as { type: "answer"; sdp: string };
      assert.equal(answer.type, "answer");
      await clientPc.setRemoteDescription(answer);
      await dcOpen;

      // Verify server status reports rtc_connected: true (with zero SSE!)
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(relay.getStatus().active_session?.rtc_connected, true);
      assert.equal(relay.getStatus().active_session?.sse_connected, false);
      assert.equal(relay.isCameraLive(GUILD_ID), true);

      // Push feed & activity over P2P
      relay.setLiveActivity({ voiceChannelId: VOICE_CHANNEL_ID }, "Thinking…");
      relay.pushFeedEvent({ voiceChannelId: VOICE_CHANNEL_ID }, { kind: "teto", text: "Hello over P2P!" });

      // Pull live frame over P2P DataChannel
      const pulled = await relay.requestLiveFrame(GUILD_ID, {
        userId: USER_ID,
        timeoutMs: 3_000,
        maxReuseAgeMs: 0,
      });
      assert.equal(pulled.ok, true);
      if (pulled.ok) {
        assert.equal(pulled.frame.mimeType, "image/jpeg");
        assert.equal(pulled.frame.data, TINY_JPEG.toString("base64"));
      }

      await new Promise((r) => setTimeout(r, 350)); // respect 300ms frame rate limit
      // Spoofed magic bytes over DataChannel -> frame_ack { ok: false }
      dc.send(
        JSON.stringify({
          type: "frame_start",
          frameId: "bad-1",
          mimeType: "image/jpeg",
          totalBytes: 5,
          chunks: 1,
          ask: true,
        }),
      );
      dc.send(
        JSON.stringify({
          type: "frame_chunk",
          frameId: "bad-1",
          index: 0,
          b64: Buffer.from("hello").toString("base64"),
        }),
      );
      await new Promise((r) => setTimeout(r, 60));
      const badAck = receivedMsgs.find((m) => m.type === "frame_ack" && m.frameId === "bad-1");
      assert.equal(badAck?.ok, false);
      assert.equal(askFrames.length, 0);
      assert.ok(receivedMsgs.some((m) => m.type === "feed"));
      assert.ok(receivedMsgs.some((m) => m.type === "activity" && m.text === "Thinking…"));
    } finally {
      await clientPc.close().catch(() => {});
      await relay.close();
    }
  });
});
