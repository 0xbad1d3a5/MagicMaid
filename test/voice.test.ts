import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import OpusScript from "opusscript";
import {
  DEFAULT_ASR_FALLBACK_URL,
  DEFAULT_TTS_URL,
  DEFAULT_VOICE_SILENCE_MS,
  DiscordVoiceManager,
  computePcm16Rms,
  downsampleStereo48kToMono16k,
  encodePcm16ToWav,
  isVoiceCancelCommand,
  isVoiceStopInterrupt,
  matchWakeWord,
  parseVoiceDelegateDirective,
  pcm16MonoTo48kStereo,
  prepareTextForSpeech,
  splitSpeechChunks,
  synthesizeSpeechWav,
  transcribeWavBuffer,
  wavToPcm48kStereo,
  type VoiceSessionStatus,
} from "../dist/voice/voice-manager.js";
import {
  OpenWakeWordEngine,
  hasWakeWordModels,
} from "../dist/voice/wake-word.js";
import { resolveUserThreadByName } from "../dist/voice/voice-coordinator.js";
import type { CopilotAcpClient } from "../dist/acp/copilot-acp.js";
import {
  type BridgeVoiceController,
  type BridgeVoiceGateway,
  type CopilotBridgeDiscordClient,
} from "../dist/bridge/copilot-bridge.js";
import type { DiscordEventRecord } from "../dist/discord/events.js";
import { createTestBridge, until } from "./support/fake-copilot.ts";
import { within } from "./support/timing.ts";

const GUILD_ID = "300000000000000001";
const TEXT_CHANNEL_ID = "1581159000000000070";
const VOICE_CHANNEL_ID = "1581432000000000001";
const USER_ID = "200000000000000001";
const BOT_ID = "1580397000000000002";

function makeMessageEvent(
  content: string,
  id = "1581432000000000000",
  channelId = TEXT_CHANNEL_ID,
): DiscordEventRecord {
  return {
    id,
    guild_id: GUILD_ID,
    channel_id: channelId,
    author: { id: USER_ID, username: "owner_user", global_name: "Owner", bot: false },
    content,
    timestamp: new Date().toISOString(),
    reply_to_message_id: null,
    referenced_message: null,
    mentions_bot: true,
    attachments: [],
    embed_count: 0,
  };
}

describe("voice (DSP helpers, ASR/TTS, and CopilotBridge voice flow)", () => {
  it("downsamples 48kHz stereo PCM to 16kHz mono PCM, measures RMS, and wraps valid WAV headers", () => {
    // 300 stereo frames at 48kHz -> 100 mono samples at 16kHz, constant amplitude 1200
    const stereo = Buffer.alloc(300 * 4);
    for (let i = 0; i < 300 * 2; i++) {
      stereo.writeInt16LE(1200, i * 2);
    }

    const mono = downsampleStereo48kToMono16k(stereo);
    assert.equal(mono.length, 100 * 2);
    assert.equal(mono.readInt16LE(0), 1200);
    assert.equal(Math.round(computePcm16Rms(mono)), 1200);
    assert.equal(computePcm16Rms(Buffer.alloc(200)), 0);

    const wav = encodePcm16ToWav(mono, 16_000, 1);
    assert.equal(wav.length, 44 + mono.length);
    assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
    assert.equal(wav.readUInt32LE(24), 16_000);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(40), mono.length);

    // Zero-FFmpeg upsample: 24kHz mono WAV -> 48kHz stereo PCM (2x frames, 4 bytes/frame)
    const mono24k = Buffer.alloc(120 * 2);
    for (let i = 0; i < 120; i++) mono24k.writeInt16LE(900, i * 2);
    const wav24k = encodePcm16ToWav(mono24k, 24_000, 1);
    const pcm48k = wavToPcm48kStereo(wav24k);
    assert.ok(pcm48k);
    assert.equal(pcm48k.length, 240 * 4);
    assert.equal(pcm48k.readInt16LE(0), 900);
    assert.equal(pcm48k.readInt16LE(2), 900);

    // 48kHz mono -> 48kHz stereo fast path (for streaming ElvenReader VoxCPM2)
    const mono48k = Buffer.alloc(60 * 2);
    for (let i = 0; i < 60; i++) mono48k.writeInt16LE(1400, i * 2);
    const stereo48k = pcm16MonoTo48kStereo(mono48k, 48_000);
    assert.equal(stereo48k.length, 60 * 4);
    assert.equal(stereo48k.readInt16LE(0), 1400);
    assert.equal(stereo48k.readInt16LE(2), 1400);

    // Multi-sentence speech chunking & [[DELEGATE: ...]] parsing
    const chunks = splitSpeechChunks(
      "First quick sentence! Second sentence is a bit longer to exceed the single chunk threshold. Third sentence adds even more words so it splits cleanly for pipelined TTS.",
    );
    assert.ok(chunks.length >= 2);
    assert.equal(chunks[0], "First quick sentence!");

    // Long single sentence with colons/commas (no internal period) still splits <= 200 chars
    const longSingle = splitSpeechChunks(
      "For your direct voice replies like Tell me about yourself and Tell me your story, end-to-end latency is down to two point two to two point three seconds: zero point two five seconds for silence detection, zero point two eight to zero point four five seconds for ASR, one point one seconds for Haiku, and zero point four seconds for streaming TTS.",
      200,
    );
    assert.ok(longSingle.length >= 2);
    assert.ok(longSingle.every((c) => c.length <= 200));

    assert.deepEqual(
      parseVoiceDelegateDirective("On it, Master! Handing that over now.\n[[DELEGATE: Restart the model server on the GPU host]]"),
      {
        spokenReply: "On it, Master! Handing that over now.",
        delegateTask: "Restart the model server on the GPU host",
        delegateThread: null,
        interrupt: false,
        stopOnly: false,
        stopTarget: null,
      },
    );
  });

  it("cleans Markdown, code blocks, links, and Discord tags for natural TTS speech", () => {
    const md = [
      "### **Status** <a:tea_pour:123456>",
      "- Check `192.0.2.4` [dashboard](https://example.com/status)!",
      "```ts",
      "console.log('secret');",
      "```",
    ].join("\n");
    const spoken = prepareTextForSpeech(md);
    assert.doesNotMatch(spoken, /```|https?:|<a:|###|\*\*/);
    assert.match(spoken, /Status/);
    assert.match(spoken, /dashboard/);
    assert.match(spoken, /posted the code block in chat/i);
    assert.equal(
      prepareTextForSpeech("Welcome back, Goshujin-sama! Kasane Teto and Teto's tea are ready."),
      "Welcome back, Goshujin-sama! Kasane Tetto and Tetto's tea are ready.",
    );
    assert.equal(
      prepareTextForSpeech("Latency is 3.1 to 3.5 seconds (500 ms silence, Qwen3 ASR, claude-haiku-5.5)."),
      "Latency is three point one to three point five seconds (five hundred milliseconds silence, Qwen three ASR, claude-haiku five point five).",
    );
  });

  it("calls ASR and TTS HTTP endpoints with expected payloads", async () => {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v1/audio/transcriptions")) {
        assert.ok(init?.body instanceof FormData);
        assert.equal(init.body.get("model"), "Qwen/Qwen3-ASR-0.6B");
        assert.equal(init.body.get("prompt"), "Teto, Goshujin-sama");
        return new Response(
          JSON.stringify({ text: "language English<asr_text>Hey Teto, check the server." }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/audio/speech")) {
        const body = JSON.parse(String(init?.body)) as { model: string; input: string; voice: string };
        assert.equal(body.model, "omnivoice");
        assert.equal(body.input, "Server looks great!");
        const wav = encodePcm16ToWav(Buffer.alloc(320), 24_000, 1);
        return new Response(new Uint8Array(wav), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const wavIn = encodePcm16ToWav(Buffer.alloc(320), 16_000, 1);
    const asr = await transcribeWavBuffer(wavIn, {
      asrPrompt: "Teto, Goshujin-sama",
      fetchFn: mockFetch,
    });
    assert.deepEqual(asr, { language: "English", text: "Hey Teto, check the server." });

    assert.equal(DEFAULT_ASR_FALLBACK_URL, "");
    assert.equal(DEFAULT_TTS_URL, "");

    const ttsOut = await synthesizeSpeechWav("Server looks great!", {
      ttsUrl: "http://127.0.0.1:9999/v1/audio/speech",
      ttsModel: "omnivoice",
      fetchFn: mockFetch,
    });
    assert.equal(ttsOut.subarray(0, 4).toString("ascii"), "RIFF");

    await assert.rejects(
      () => synthesizeSpeechWav("Server looks great!", { ttsModel: "omnivoice", fetchFn: mockFetch }),
      /No OpenAI-compatible TTS URL configured/i,
    );
  });

  it("does not fall back to 192.0.2.4 when ElvenReader TTS fails and no fallback URL is set", async () => {
    const requestedUrls: string[] = [];
    const logs: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      return new Response("upstream unavailable", { status: 503 });
    }) as typeof fetch;

    const vm = new DiscordVoiceManager({
      enabled: true,
      allowedUserIds: [USER_ID],
      ttsProvider: "elvenreader",
      elvenreaderUrl: "http://127.0.0.1:3950/api/tts",
      elvenreaderToken: "tok",
      elvenreaderVoice: "your-voice-id",
      fetchFn: mockFetch,
      onLog: (msg) => logs.push(msg),
    });

    try {
      const fakeSession = {
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        connection: { state: { status: "ready" }, destroy() {} },
        player: { state: { status: "idle" }, play() {}, stop() {} },
        speakReplies: true,
        activeStreams: new Set<string>(),
        speechQueue: [],
        activeTtsAbort: null,
        speakingNow: false,
        utterancesTranscribed: 0,
        lastTranscriptAt: null,
        lastError: null as string | null,
        destroyed: false,
      };
      (vm as unknown as { sessions: Map<string, unknown> }).sessions.set(GUILD_ID, fakeSession);

      const spoke = await vm.speak(GUILD_ID, "Testing ElvenReader outage.", { force: true });
      assert.equal(spoke, true);
      assert.deepEqual(requestedUrls, ["http://127.0.0.1:3950/api/tts"]);
      assert.match(fakeSession.lastError ?? "", /no fallback TTS configured/i);
      assert.ok(logs.some((l) => /no fallback TTS configured/i.test(l)));
    } finally {
      vm.dispose();
    }
  });

  it("supports auto-join, !mute/!unmute, VC-chat-only !say, and routes VC transcripts through Copilot + TTS reply", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-test-"));
    const sentMessages: Array<{ channelId: string; content: string }> = [];
    const spokenReplies: Array<{ guildId: string; text: string; force?: boolean }> = [];
    const joinedCalls: Array<{ guildId: string; channelId: string; textChannelId: string }> = [];
    let activeSession: VoiceSessionStatus | null = null;
    let promptCount = 0;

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
      listChannels: async () => [
        {
          id: VOICE_CHANNEL_ID,
          name: "Lounge",
          type: 2,
          type_name: "voice",
          category_id: null,
          category_name: null,
          position: 0,
          topic: null,
          nsfw: false,
        },
      ],
    };

    const fakeVoiceManager: BridgeVoiceController = {
      join: async (opts) => {
        joinedCalls.push({
          guildId: opts.guildId,
          channelId: opts.channelId,
          textChannelId: opts.textChannelId,
        });
        activeSession = {
          guild_id: opts.guildId,
          voice_channel_id: opts.channelId,
          text_channel_id: opts.textChannelId,
          state: "ready",
          speaking: false,
          speak_replies: true,
          active_listeners: 0,
          utterances_transcribed: 0,
          last_transcript_at: null,
          last_error: null,
        };
        return activeSession;
      },
      leave: (guildId) => {
        if (!activeSession || activeSession.guild_id !== guildId) return false;
        activeSession = null;
        return true;
      },
      speak: async (guildId, rawText, opts) => {
        spokenReplies.push({ guildId, text: rawText, force: opts?.force });
        return true;
      },
      stopSpeaking: () => {},
      setSpeakReplies: (guildId, enabled) => {
        if (!activeSession || activeSession.guild_id !== guildId) return false;
        activeSession.speak_replies = enabled;
        return true;
      },
      getSessionStatus: (guildId) =>
        activeSession && activeSession.guild_id === guildId ? activeSession : null,
      dispose: () => {
        activeSession = null;
      },
    };

    const fakeVoiceGateway: BridgeVoiceGateway = {
      getUserVoiceChannelId: () => VOICE_CHANNEL_ID,
      getVoiceChannelMembers: () => [USER_ID],
      getKnownUserLabel: () => ({ username: "owner_user", global_name: "Owner" }),
      getVoiceAdapterCreator: () => () => ({
        sendPayload: () => true,
        destroy: () => {},
      }),
    };

    const bridge = await createTestBridge({
      config: {
        enabled: true,
        allowedUserIds: [USER_ID],
        userRoles: { [USER_ID]: "admin" },
        channelIds: [TEXT_CHANNEL_ID, VOICE_CHANNEL_ID],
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
        ttsModel: "omnivoice",
        asrModel: "qwen3-asr",
      },
      client: fakeClient,
      voiceManager: fakeVoiceManager,
      voiceGateway: fakeVoiceGateway,
      copilot: async (req) => {
        if (req.prompt.includes("Silent voice session warm-up")) return "OK";
        assert.equal(req.workerKey, `voice:${USER_ID}`);
        promptCount += 1;
        assert.match(req.prompt, /ending in -(\w+);[\s\S]*<spoken-\1 from="Owner">/);
        return "All GPUs are cool and ready!";
      },
    });

    try {
      // 1. Auto-join connects to user's voice channel when they enter VC
      bridge.handleVoiceStateChange({
        guildId: GUILD_ID,
        userId: USER_ID,
        oldChannelId: null,
        newChannelId: VOICE_CHANNEL_ID,
        isBot: false,
      });
      await until(() => joinedCalls.length === 1, "the voice channel to be joined");
      assert.equal(joinedCalls[0].channelId, VOICE_CHANNEL_ID);

      // 2. Spoken utterance routes to Copilot, audits to VC text chat (not main text), and speaks back via TTS
      const beforeMainTextCount = sentMessages.filter((m) => m.channelId === TEXT_CHANNEL_ID).length;
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "Hey Teto, how are the GPUs?",
        language: "English",
        durationSeconds: 2.1,
      });
      await within(80, () => {
        assert.equal(promptCount, 1);
        assert.equal(
          sentMessages.filter((m) => m.channelId === TEXT_CHANNEL_ID).length,
          beforeMainTextCount,
        );
        assert.ok(
          sentMessages.some(
            (m) => m.channelId === VOICE_CHANNEL_ID && m.content.includes("Hey Teto, how are the GPUs?"),
          ),
        );
        assert.ok(
          sentMessages.some(
            (m) => m.channelId === VOICE_CHANNEL_ID && m.content.includes("All GPUs are cool and ready!"),
          ),
        );
        assert.equal(spokenReplies.length, 1);
        assert.equal(spokenReplies[0].text, "All GPUs are cool and ready!");
      });

      // 3. !say is rejected in main text chat, and speaks directly when posted inside VC's built-in chat
      bridge.handleEvent(makeMessageEvent(`<@${BOT_ID}> !say Blocked outside VC`, "1581432000000000002"), BOT_ID);
      await within(30, () => {
        assert.equal(spokenReplies.length, 1);
        assert.match(sentMessages.at(-1)?.content ?? "", /only works in the active voice channel's chat/i);
      });

      bridge.handleEvent(
        makeMessageEvent(`<@${BOT_ID}> !say Testing one two`, "1581432000000000005", VOICE_CHANNEL_ID),
        BOT_ID,
      );
      await within(40, () => {
        assert.equal(spokenReplies.length, 2);
        assert.equal(spokenReplies[1].text, "Testing one two");
        assert.equal(spokenReplies[1].force, true);
      });

      // Mentioning Teto in reply to it is the same, and a person or thread in it isn't a chat to write in.
      const said = `!say <@${USER_ID}> look at <#${TEXT_CHANNEL_ID}>`;
      bridge.handleEvent(
        {
          ...makeMessageEvent(`<@${BOT_ID}>`, "1581432000000000008", VOICE_CHANNEL_ID),
          reply_to_message_id: "1581432000000000007",
          referenced_message: { ...makeMessageEvent(said, "1581432000000000007", VOICE_CHANNEL_ID) },
        },
        BOT_ID,
      );
      await until(() => spokenReplies.length === 3, "the message to be read aloud");
      assert.equal(spokenReplies[2].text, said.slice("!say ".length));

      // 4. !mute & !unmute work cleanly
      bridge.handleEvent(makeMessageEvent(`<@${BOT_ID}> !mute`, "1581432000000000003"), BOT_ID);
      await within(30, () => {
        assert.equal(fakeVoiceManager.getSessionStatus(GUILD_ID)?.speak_replies, false);
      });

      bridge.handleEvent(
        makeMessageEvent(`<@${BOT_ID}> !unmute`, "1581432000000000006", VOICE_CHANNEL_ID),
        BOT_ID,
      );
      await within(30, () => {
        assert.equal(fakeVoiceManager.getSessionStatus(GUILD_ID)?.speak_replies, true);
      });
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-joins when an allowlisted user enters VC and auto-leaves once everyone leaves", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-auto-"));
    const membersByChannel = new Map<string, Set<string>>();
    let activeSession: VoiceSessionStatus | null = null;
    let joinCount = 0;
    let leaveCount = 0;
    const lifecycleOrder: string[] = [];

    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content) => ({
        id: "m-1",
        channel_id: channelId,
        author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
        content: content ?? "",
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        reply_to_message_id: null,
        attachments: [],
        embed_count: 0,
        reactions: [],
      }),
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
      addReaction: async (channelId, messageId, emoji) => ({
        added: true,
        channel_id: channelId,
        message_id: messageId,
        emoji,
      }),
      triggerTyping: async () => {},
    };

    const fakeVoiceManager: BridgeVoiceController = {
      warmUpBeforeJoin: async () => {
        lifecycleOrder.push("warmup:start");
        await new Promise((r) => setTimeout(r, 15));
        lifecycleOrder.push("warmup:done");
      },
      join: async (opts) => {
        lifecycleOrder.push("join");
        joinCount += 1;
        activeSession = {
          guild_id: opts.guildId,
          voice_channel_id: opts.channelId,
          text_channel_id: opts.textChannelId,
          state: "ready",
          speaking: false,
          speak_replies: true,
          active_listeners: 0,
          utterances_transcribed: 0,
          last_transcript_at: null,
          last_error: null,
        };
        return activeSession;
      },
      leave: (guildId) => {
        if (!activeSession || activeSession.guild_id !== guildId) return false;
        leaveCount += 1;
        activeSession = null;
        return true;
      },
      speak: async () => true,
      stopSpeaking: () => {},
      setSpeakReplies: () => true,
      getSessionStatus: (guildId) =>
        activeSession && activeSession.guild_id === guildId ? activeSession : null,
      dispose: () => {
        activeSession = null;
      },
    };

    const fakeVoiceGateway: BridgeVoiceGateway = {
      getUserVoiceChannelId: () => null,
      getVoiceChannelMembers: (_guildId, channelId) =>
        Array.from(membersByChannel.get(channelId) ?? []),
      getKnownUserLabel: () => ({ username: "owner_user", global_name: "Owner" }),
      getVoiceAdapterCreator: () => () => ({
        sendPayload: () => true,
        destroy: () => {},
      }),
    };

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
        voiceAutoJoin: true,
        voiceAutoLeaveDelayMs: 30,
      },
      client: fakeClient,
      voiceManager: fakeVoiceManager,
      voiceGateway: fakeVoiceGateway,
    });

    try {
      const OTHER_USER = "999999999999999999";

      // 1. Non-allowlisted user joining does NOT auto-join
      membersByChannel.set(VOICE_CHANNEL_ID, new Set([OTHER_USER]));
      bridge.handleVoiceStateChange({
        guildId: GUILD_ID,
        userId: OTHER_USER,
        isBot: false,
        oldChannelId: null,
        newChannelId: VOICE_CHANNEL_ID,
      });
      await within(20, () => {
        assert.equal(joinCount, 0);
      });

      // 2. Allowlisted user joins -> auto-joins immediately
      membersByChannel.get(VOICE_CHANNEL_ID)!.add(USER_ID);
      bridge.handleVoiceStateChange({
        guildId: GUILD_ID,
        userId: USER_ID,
        isBot: false,
        oldChannelId: null,
        newChannelId: VOICE_CHANNEL_ID,
      });
      await within(45, () => {
        assert.equal(joinCount, 1);
        assert.deepEqual(lifecycleOrder, ["warmup:start", "warmup:done", "join"]);
        assert.equal(fakeVoiceManager.getSessionStatus(GUILD_ID)?.voice_channel_id, VOICE_CHANNEL_ID);
      });

      // 3. Allowlisted user leaves while OTHER_USER is still in VC -> stays connected
      membersByChannel.get(VOICE_CHANNEL_ID)!.delete(USER_ID);
      bridge.handleVoiceStateChange({
        guildId: GUILD_ID,
        userId: USER_ID,
        isBot: false,
        oldChannelId: VOICE_CHANNEL_ID,
        newChannelId: null,
      });
      await within(60, () => {
        assert.equal(leaveCount, 0);
        assert.notEqual(activeSession, null);
      });

      // 4. Last user leaves -> auto-leaves after grace delay
      membersByChannel.get(VOICE_CHANNEL_ID)!.delete(OTHER_USER);
      bridge.handleVoiceStateChange({
        guildId: GUILD_ID,
        userId: OTHER_USER,
        isBot: false,
        oldChannelId: VOICE_CHANNEL_ID,
        newChannelId: null,
      });
      await within(70, () => {
        assert.equal(leaveCount, 1);
        assert.equal(activeSession, null);
      });
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("answers quick VC questions on persistent fast voice ACP and delegates big tasks to main session", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-fast-"));
    const spokenReplies: string[] = [];
    const mainPrompts: string[] = [];
    const channelReads: string[] = [];
    const fastPrompts: string[] = [];
    const sentToText: Array<{ id: string; content: string; replyTo?: string }> = [];
    let fastCalls = 0;

    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content, opts) => {
        const id = `5${String(Math.floor(Math.random() * 1e17)).padStart(17, "0")}`;
        if (channelId === TEXT_CHANNEL_ID) {
          sentToText.push({ id, content: content ?? "", replyTo: opts?.replyToMessageId });
        }
        return {
          id,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: content ?? "",
          timestamp: new Date().toISOString(),
          edited_timestamp: null,
          reply_to_message_id: opts?.replyToMessageId ?? null,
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
      getMessages: async () => ({ messages: [] }) as never,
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
      speak: async (_guildId, rawText) => {
        spokenReplies.push(rawText);
        return true;
      },
      stopSpeaking: () => {},
      setSpeakReplies: () => true,
      getSessionStatus: () => null,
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
      pid: 1234,
      currentSessionId: "voice-sess-1",
      ensureReady: async () => "voice-sess-1",
      prompt: async (promptText: string) => {
        fastPrompts.push(promptText);
        fastCalls += 1;
        if (fastCalls === 1) {
          return { text: "Loud and clear, Master!", stopReason: "end_turn", timedOut: false };
        }
        return {
          text: "On it, Master! Passing that to my main session now.\n[[DELEGATE: Refactor the render pipeline and run tests]]",
          stopReason: "end_turn",
          timedOut: false,
        };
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
        progressIntervalMs: 10,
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
      voiceAcpClientFactory: () => fakeFastAcp,
      copilot: async (req) => {
        mainPrompts.push(req.prompt);
        channelReads.push(await bridge.readOwnChannel(`main:${USER_ID}`, {}).then(() => "allowed", () => "refused"));
        await new Promise((r) => setTimeout(r, 25));
        return "Done! Render pipeline refactored and all tests pass.";
      },
    });

    try {
      // 1. Casual utterance handled directly by fast voice ACP (main session & main text channel untouched)
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "Can you hear me?",
        language: "English",
        durationSeconds: 1.5,
      });
      await within(40, () => {
        assert.equal(fastPrompts.length, 1);
        assert.equal(mainPrompts.length, 0);
        assert.equal(sentToText.length, 0);
        assert.deepEqual(spokenReplies, ["Loud and clear, Master!"]);
      });

      // 2. Heavy task prints handoff message, shows "working" progress, and posts final result in receiving channel + speaks in VC
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "Refactor the render pipeline and run tests",
        language: "English",
        durationSeconds: 3.0,
      });
      await within(120, () => {
        assert.equal(fastPrompts.length, 2);
        assert.equal(mainPrompts.length, 1);
        assert.match(mainPrompts[0], /Refactor the render pipeline and run tests/);
        const handoff = sentToText.find((m) => /handed off from/i.test(m.content));
        assert.ok(handoff, "Expected receiving session to print incoming delegated message");
        assert.match(handoff.content, /Refactor the render pipeline and run tests/);
        const working = sentToText.find((m) => m.content.includes(handoff.id) && /Working/i.test(m.content));
        assert.ok(working, "Expected receiving session to display working progress message");
        const finalReply = sentToText.find(
          (m) => m.replyTo === handoff.id && /Render pipeline refactored/i.test(m.content),
        );
        assert.ok(finalReply, "Expected receiving session to post final result");
        assert.deepEqual(channelReads, ["refused"], "nobody wrote it in that channel");
        assert.deepEqual(spokenReplies, [
          "Loud and clear, Master!",
          "On it, Master! Passing that to my main session now.",
          "Done! Render pipeline refactored and all tests pass.",
        ]);
      });
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses aloud instead of handing off to a chat whose model is unavailable", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-blocked-"));
    const spokenReplies: string[] = [];
    const mainPrompts: string[] = [];
    const vcAudits: string[] = [];
    const sentToText: string[] = [];
    const message = (channelId: string, content: string) => ({
      id: `m-${Math.random().toString(36).slice(2, 8)}`,
      channel_id: channelId,
      author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
      content,
      timestamp: new Date().toISOString(),
      edited_timestamp: null,
      reply_to_message_id: null,
      attachments: [],
      embed_count: 0,
      reactions: [],
    });
    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content) => {
        (channelId === VOICE_CHANNEL_ID ? vcAudits : sentToText).push(content ?? "");
        return message(channelId, content ?? "");
      },
      editMessage: async (channelId, _messageId, content) => message(channelId, content ?? ""),
      deleteMessage: async (channelId, messageId) => ({ deleted: true, channel_id: channelId, message_id: messageId }),
      addReaction: async (channelId, messageId, emoji) => ({ added: true, channel_id: channelId, message_id: messageId, emoji }),
      triggerTyping: async () => {},
    };
    const fakeVoiceManager: BridgeVoiceController = {
      join: async () => { throw new Error("not used"); },
      leave: () => true,
      speak: async (_guildId, rawText) => {
        spokenReplies.push(rawText);
        return true;
      },
      stopSpeaking: () => {},
      setSpeakReplies: () => true,
      getSessionStatus: () => null,
      dispose: () => {},
    };
    const fakeVoiceGateway: BridgeVoiceGateway = {
      getUserVoiceChannelId: () => VOICE_CHANNEL_ID,
      getVoiceChannelMembers: () => [USER_ID],
      getKnownUserLabel: () => ({ username: "friend_user", global_name: "friend_user" }),
      getVoiceAdapterCreator: () => () => ({ sendPayload: () => true, destroy: () => {} }),
    };
    const fakeFastAcp = {
      connected: true,
      pid: 1234,
      currentSessionId: "voice-sess-1",
      ensureReady: async () => "voice-sess-1",
      prompt: async () => ({
        text: "Right away, Goshujin-sama.\n[[DELEGATE: Look up the lab uptime]]",
        stopReason: "end_turn",
        timedOut: false,
      }),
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
        progressIntervalMs: 10,
        maxQueueSize: 5,
        model: "gemini-4-neon",
        voiceEnabled: true,
        voiceCoalesceMs: 0,
        voiceWakeWordEnabled: false,
        voiceModel: "claude-haiku-5.5",
        voiceReasoningEffort: "low",
      },
      client: fakeClient,
      voiceManager: fakeVoiceManager,
      voiceGateway: fakeVoiceGateway,
      voiceAcpClientFactory: () => fakeFastAcp,
      copilot: async (req) => {
        mainPrompts.push(req.prompt);
        return "ran";
      },
    });
    // Main chat's worker no longer lists the configured model.
    const { chats } = bridge as unknown as { chats: { main(userId: string): object } };
    (chats.main(USER_ID) as { currentWorker: unknown }).currentWorker = {
      connected: false,
      getAvailableModels: () => ["auto", "claude-opus-5.5"],
      stop: () => {},
    };

    try {
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "Check the lab uptime",
        language: "English",
        durationSeconds: 2.0,
      });
      await within(80, () => {
        assert.equal(mainPrompts.length, 0, "must not hand off to a paused chat");
        assert.equal(sentToText.filter((m) => /handed off/i.test(m)).length, 0);
        assert.equal(spokenReplies.length, 1);
        assert.match(spokenReplies[0], /gemini 4 neon, isn't available/);
        assert.ok(vcAudits.some((m) => /Not routed: main uses `gemini-4-neon`/.test(m)));
      });
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces wake-word gating, coalesces rapid fragments, serializes fast turns, handles cancel, and audits to VC chat", async () => {
    // 1. Unit-check wake-word & cancel phrase helpers
    assert.deepEqual(matchWakeWord("Hey Teto, what time is it?"), {
      matched: true,
      wakeWord: "hey teto",
      wakeOnly: false,
    });
    assert.equal(matchWakeWord("Hey Teto").wakeOnly, true);
    assert.equal(matchWakeWord("Hey, Teto!").wakeOnly, true);
    assert.equal(matchWakeWord("Hey Tito, can you hear me?").matched, true);
    assert.equal(matchWakeWord("Hey Tatto, can you hear me?").matched, true);
    assert.equal(matchWakeWord("Hey Petko, can you hear me?").matched, true);
    assert.equal(matchWakeWord("Teto").matched, false);
    assert.equal(matchWakeWord("I was talking about Teto earlier").matched, false);
    assert.equal(matchWakeWord("just talking to myself here").matched, false);
    assert.equal(isVoiceCancelCommand("stop"), true);
    assert.equal(isVoiceCancelCommand("Hey Teto nevermind!"), true);
    assert.equal(isVoiceCancelCommand("Teto stop talking please"), true);
    assert.equal(isVoiceCancelCommand("Hey Teto don't stop the music"), false);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-wake-"));
    const vcAuditMessages: string[] = [];
    const mainTextMessages: string[] = [];
    const fastPrompts: string[] = [];
    const spokenReplies: string[] = [];
    let stopSpeakingCalls = 0;

    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content) => {
        if (channelId === VOICE_CHANNEL_ID) vcAuditMessages.push(content ?? "");
        else mainTextMessages.push(content ?? "");
        return {
          id: `m-${Math.random().toString(36).slice(2, 8)}`,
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
      speak: async (_guildId, rawText) => {
        spokenReplies.push(rawText);
        return true;
      },
      stopSpeaking: () => {
        stopSpeakingCalls += 1;
      },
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

    let releaseFirstTurn: (() => void) | null = null;
    let abortedTurns = 0;
    const fakeFastAcp = {
      connected: true,
      pid: 4321,
      currentSessionId: "voice-sess-wake",
      ensureReady: async () => "voice-sess-wake",
      prompt: async (promptText: string, opts: { signal?: AbortSignal }) => {
        fastPrompts.push(promptText);
        if (fastPrompts.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve;
            opts.signal?.addEventListener("abort", () => {
              abortedTurns += 1;
              resolve();
            });
          });
          if (opts.signal?.aborted) {
            return { text: "", stopReason: "cancelled", timedOut: false, cancelled: true };
          }
          return { text: "Merged reply, Goshujin-sama!", stopReason: "end_turn", timedOut: false };
        }
        if (fastPrompts.length === 2) {
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener("abort", () => {
              abortedTurns += 1;
              resolve();
            });
            setTimeout(resolve, 250);
          });
          if (opts.signal?.aborted) {
            return { text: "", stopReason: "cancelled", timedOut: false, cancelled: true };
          }
          return { text: "Should have been cancelled", stopReason: "end_turn", timedOut: false };
        }
        return { text: "OK!", stopReason: "end_turn", timedOut: false };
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
        voiceWakeWordEnabled: true,
        voiceFollowupWindowMs: 5_000,
        voiceCoalesceMs: 40,
        voiceAuditToVcChat: true,
        voiceModel: "gemini-3.8-flash",
        voiceReasoningEffort: "low",
      },
      client: fakeClient,
      voiceManager: fakeVoiceManager,
      voiceGateway: fakeVoiceGateway,
      voiceAcpClientFactory: () => fakeFastAcp,
    });

    try {
      // A. Background chatter without wake word is ignored (but audited to VC chat)
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "just muttering to myself",
        language: "English",
        durationSeconds: 1.4,
      });
      await within(70, () => {
        assert.equal(fastPrompts.length, 0);
        assert.equal(mainTextMessages.length, 0);
        assert.ok(vcAuditMessages.some((m) => m.includes("ignored — no wake word")));
        assert.equal(bridge.isVoiceFollowupActive(USER_ID), false);
      });

      // B. Rapid split sentence ("Hey Teto..." + "...what is two plus two?") coalesces into ONE prompt
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "Hey Teto,",
        language: "English",
        durationSeconds: 0.8,
      });
      await new Promise((r) => setTimeout(r, 15));
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "what is two plus two?",
        language: "English",
        durationSeconds: 1.2,
      });
      await within(75, () => {
        assert.equal(fastPrompts.length, 1);
        assert.match(fastPrompts[0], /Hey Teto, what is two plus two\?/);
        // Accepted speech opens the follow-up window so acoustic mode transcribes without "Hey Teto"
        assert.equal(bridge.isVoiceFollowupActive(USER_ID), true);
      });

      // C. New utterance arriving while turn #1 is busy queues cleanly (no abort storm!)
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "actually tell me a joke",
        language: "English",
        durationSeconds: 1.3,
      });
      assert.equal(abortedTurns, 0);
      assert.equal(fastPrompts.length, 1);

      // Release turn #1 -> stale turn #1 TTS is skipped because turn #2 is waiting, then turn #2 starts
      releaseFirstTurn!();
      await within(75, () => {
        assert.equal(fastPrompts.length, 2);
        assert.equal(spokenReplies.length, 0);
      });

      // D. Explicit "stop" cancels turn #2 immediately and stops TTS
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "stop",
        language: "English",
        durationSeconds: 0.6,
      });
      await within(40, () => {
        assert.equal(abortedTurns, 1);
        assert.ok(stopSpeakingCalls >= 1);
        assert.ok(vcAuditMessages.some((m) => m.includes("stopped")));
        assert.equal(mainTextMessages.length, 0);
      });
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("lazily pre-records and caches 48kHz PCM clips on disk and skips already-cached phrases", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-tts-cache-"));
    let synthCalls = 0;
    const mockFetch = (async () => {
      synthCalls += 1;
      const mono = Buffer.alloc(4800 * 2, 1); // 0.1s 48kHz mono PCM
      return new Response(new Uint8Array(mono), {
        status: 200,
        headers: { "x-sample-rate": "48000", "x-engine": "voxcpm" },
      });
    }) as unknown as typeof fetch;

    const vm = new DiscordVoiceManager({
      enabled: true,
      allowedUserIds: [USER_ID],
      ttsProvider: "elvenreader",
      elvenreaderUrl: "http://127.0.0.1:3950/api/tts",
      elvenreaderToken: "tok",
      elvenreaderVoice: "your-voice-id",
      ttsCacheDir: tmpDir,
      fetchFn: mockFetch,
    });

    try {
      const r1 = vm.prewarmPhrases(["Gwen entered Mid Lane.", "Gwen entered Top River."]);
      assert.deepEqual(r1, { queued: 2, already_cached: 0 });
      await within(80, () => {
        assert.equal(synthCalls, 2);

        // Second prewarm request sees both phrases already cached (zero extra TTS calls!)
        const r2 = vm.prewarmPhrases(["Gwen entered Mid Lane.", "Gwen entered Top River."]);
        assert.deepEqual(r2, { queued: 0, already_cached: 2 });
        assert.equal(synthCalls, 2);
      });
    } finally {
      vm.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("routes [[DELEGATE_THREAD: <name> | <task>]] straight to the user's matching thread without touching main", async () => {
    assert.deepEqual(
      parseVoiceDelegateDirective(
        "Passing that to ElvenReader now.\n[[DELEGATE_THREAD: ElvenReader | Check streaming abort]]",
      ),
      {
        spokenReply: "Passing that to ElvenReader now.",
        delegateThread: "ElvenReader",
        delegateTask: "Check streaming abort",
        interrupt: false,
        stopOnly: false,
        stopTarget: null,
      },
    );

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-thread-delegate-"));
    const THREAD_ID = "1581926000000000087";
    const spokenReplies: string[] = [];
    const sentByChannel: Record<string, Array<{ id: string; content: string; replyTo?: string }>> = {};
    const receivedPrompts: Array<{ session: string; prompt: string }> = [];
    const fastPrompts: string[] = [];

    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content, opts) => {
        const id = `5${String(Math.floor(Math.random() * 1e17)).padStart(17, "0")}`;
        (sentByChannel[channelId] ??= []).push({
          id,
          content: content ?? "",
          replyTo: opts?.replyToMessageId,
        });
        return {
          id,
          channel_id: channelId,
          author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
          content: content ?? "",
          timestamp: new Date().toISOString(),
          edited_timestamp: null,
          reply_to_message_id: opts?.replyToMessageId ?? null,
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
      speak: async (_guildId, rawText) => {
        spokenReplies.push(rawText);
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
        active_listeners: 1,
        utterances_transcribed: 1,
        last_transcript_at: null,
        last_error: null,
      }),
      dispose: () => {},
    };

    const fakeVoiceGateway: BridgeVoiceGateway = {
      getUserVoiceChannelId: () => VOICE_CHANNEL_ID,
      getVoiceAdapterCreator: () => (() => ({ sendPayload: () => true, destroy: () => {} })) as never,
      getKnownUserLabel: () => ({ username: "owner_user", global_name: "Owner" }),
      getVoiceChannelMembers: () => [USER_ID],
    };

    const fakeFastAcp = {
      connected: true,
      pid: 99999,
      currentSessionId: "voice-fast-thread-test",
      ensureReady: async () => "voice-fast-thread-test",
      prompt: async (promptText: string) => {
        fastPrompts.push(promptText);
        return {
          text: "On it, Goshujin-sama! Routing that to your ElvenReader thread.\n[[DELEGATE_THREAD: elven reader | Check why TTS streaming aborted]]",
          sessionId: "voice-fast-thread-test",
          timedOut: false,
        };
      },
      stop: () => {},
    } as unknown as CopilotAcpClient;

    const bridge = await createTestBridge({
      config: {
        enabled: true,
        allowedUserIds: [USER_ID],
        channelIds: [TEXT_CHANNEL_ID],
        mentionsOnly: true,
        allowAll: true,
        allowAllTools: false,
        sessionIdFilePath: path.join(tmpDir, "session-id"),
        sessionsFilePath: path.join(tmpDir, "sessions.json"),
        owedAnswersFilePath: path.join(tmpDir, "progress.json"),
        pendingNukesFilePath: path.join(tmpDir, "nukes.json"),
        sandboxRootDir: path.join(tmpDir, "sandboxes"),
        settingsFilePath: path.join(tmpDir, "settings.json"),
        cwd: tmpDir,
        timeoutMs: 10_000,
        progressIntervalMs: 10,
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
      voiceAcpClientFactory: () => fakeFastAcp,
      copilot: async (req) => {
        receivedPrompts.push({ session: req.sessionId, prompt: req.prompt });
        await new Promise((r) => setTimeout(r, 25));
        return "Found it! ElvenReader aborted due to an overlapping stream.";
      },
    });

    try {
      bridge.handleThreadCreate({
        id: THREAD_ID,
        guildId: GUILD_ID,
        parentId: TEXT_CHANNEL_ID,
        ownerId: USER_ID,
        name: "⚲ ElvenReader",
        type: 11,
        archived: false,
        locked: false,
        autoArchiveDuration: 10080,
      });

      assert.equal(
        resolveUserThreadByName(bridge.getThreadSessions(), "elven reader")?.thread_id,
        THREAD_ID,
      );

      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "Tell my ElvenReader thread to check why TTS streaming aborted",
        language: "English",
        durationSeconds: 3.2,
      });
      const { threadEntry } = await within(140, () => {
        // Fast voice prompt included the user's active thread name
        assert.match(fastPrompts[0] ?? "", /<threads-(\w+)>\nactive threads: "ElvenReader"/);

        // Executed on the thread's own session ID (NOT main session, NOT main text channel!)
        const threadEntry = bridge.getThreadSessions().find((t) => t.thread_id === THREAD_ID);
        assert.equal(receivedPrompts.length, 1);
        assert.equal(receivedPrompts[0].session, threadEntry?.session_id);
        assert.equal(sentByChannel[TEXT_CHANNEL_ID]?.length ?? 0, 0, "Main text channel must stay untouched");

        // Thread received handoff message, working indicator, and final reply
        const threadMsgs = sentByChannel[THREAD_ID] ?? [];
        const handoff = threadMsgs.find((m) => /handed off from/i.test(m.content));
        assert.ok(handoff, "Expected handoff message posted inside target thread");
        assert.ok(
          threadMsgs.some((m) => m.content.includes(handoff.id) && /Working/i.test(m.content)),
          "Expected working progress message inside target thread",
        );
        assert.ok(
          threadMsgs.some((m) => m.replyTo === handoff.id && /overlapping stream/i.test(m.content)),
          "Expected final result posted inside target thread",
        );

        // VC chat audit shows thread name & reply was spoken aloud in VC
        const vcMsgs = sentByChannel[VOICE_CHANNEL_ID] ?? [];
        assert.ok(vcMsgs.some((m) => m.content.includes(`<#${THREAD_ID}>`)));
        assert.ok(vcMsgs.some((m) => m.content.includes("*(ElvenReader)*")));
        assert.deepEqual(spokenReplies, [
          "On it, Goshujin-sama! Routing that to your ElvenReader thread.",
          "Found it! ElvenReader aborted due to an overlapping stream.",
        ]);
        return { threadEntry };
      });

      // What a sandboxed Copilot said mustn't turn into a task somewhere with more access.
      const speakAgain = async (check: () => void) => {
        await bridge.handleVoiceTranscript({
          guildId: GUILD_ID, voiceChannelId: VOICE_CHANNEL_ID, textChannelId: TEXT_CHANNEL_ID, userId: USER_ID,
          text: "Yes, do that in my ElvenReader thread", language: "English", durationSeconds: 2,
        });
        await within(140, check);
      };
      threadEntry!.sandboxed = true;
      await speakAgain(() => {
        assert.equal(receivedPrompts.length, 2);
        assert.equal(spokenReplies.filter((reply) => reply.startsWith("Found it!")).length, 2);
      });
      threadEntry!.name = "📦 Проверка";
      assert.equal(resolveUserThreadByName(bridge.getThreadSessions(), "📦 проверка")?.thread_id, THREAD_ID);
      await speakAgain(() => {
        assert.match(fastPrompts[1], /<last_reply-/);
        assert.doesNotMatch(fastPrompts[2], /<last_reply-/, "the sandboxed reply isn't offered for a yes");
        assert.equal(receivedPrompts.length, 2, "a thread that can't be found doesn't mean main");
        assert.match(spokenReplies.at(-1)!, /couldn't find that thread/);
      });
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("displays VC working indicator for model thinking and voice generation, then clears cleanly on playback/completion", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-indicator-"));
    const vcEvents: Array<{ op: "send" | "edit" | "delete"; id: string; content?: string }> = [];
    let nextId = 1;

    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content) => {
        const id = `vc-msg-${nextId++}`;
        if (channelId === VOICE_CHANNEL_ID) {
          vcEvents.push({ op: "send", id, content: content ?? "" });
        }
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
      editMessage: async (channelId, messageId, content) => {
        if (channelId === VOICE_CHANNEL_ID) {
          vcEvents.push({ op: "edit", id: messageId, content: content ?? "" });
        }
        return {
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
        };
      },
      deleteMessage: async (channelId, messageId) => {
        if (channelId === VOICE_CHANNEL_ID) {
          vcEvents.push({ op: "delete", id: messageId });
        }
        return { deleted: true, channel_id: channelId, message_id: messageId };
      },
      addReaction: async (channelId, messageId, emoji) => ({
        added: true,
        channel_id: channelId,
        message_id: messageId,
        emoji,
      }),
      triggerTyping: async () => {},
    };

    let releasePrompt: (() => void) | null = null;
    let releaseTts: (() => void) | null = null;
    let triggerSpeaking: (() => void) | null = null;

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
      speak: async (_guildId, _rawText, opts) => {
        opts?.onStage?.("generating");
        await new Promise<void>((resolve) => {
          triggerSpeaking = () => {
            opts?.onStage?.("speaking");
          };
          releaseTts = () => {
            opts?.onStage?.("done");
            resolve();
          };
        });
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
      pid: 7777,
      currentSessionId: "voice-sess-ind",
      ensureReady: async () => "voice-sess-ind",
      prompt: async () => {
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
        return { text: "Four, Goshujin-sama!", stopReason: "end_turn", timedOut: false };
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
        voiceAuditToVcChat: true,
        voiceModel: "claude-haiku-5.5",
        voiceReasoningEffort: "low",
        ttsProvider: "elvenreader",
        ttsModel: "voxcpm",
      },
      client: fakeClient,
      voiceManager: fakeVoiceManager,
      voiceGateway: fakeVoiceGateway,
      voiceAcpClientFactory: () => fakeFastAcp,
    });

    try {
      assert.equal(DEFAULT_VOICE_SILENCE_MS, 250);

      // 0. Transcribing step: posts Transcribing indicator on ASR start and clears it on ASR end
      bridge.handleVoiceTranscribeState({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        state: "start",
        durationSeconds: 1.5,
      });
      const { transcribeMsg } = await within(20, () => {
        const transcribeMsg = vcEvents.find(
          (e) => e.op === "send" && /Transcribing…/i.test(e.content ?? ""),
        );
        assert.ok(transcribeMsg, "Expected VC Transcribing indicator while ASR runs");
        assert.match(transcribeMsg.content ?? "", /Qwen3-ASR/);
        return { transcribeMsg };
      });

      bridge.handleVoiceTranscribeState({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        state: "end",
        durationSeconds: 1.5,
      });
      await within(20, () => {
        assert.ok(vcEvents.some((e) => e.op === "delete" && e.id === transcribeMsg.id));
      });

      // 1. Spoken voice command: Thinking -> Generating voice -> clears indicator & posts final reply on speaking
      const turnPromise = bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "What is two plus two?",
        language: "English",
        durationSeconds: 1.5,
      });
      const { thinkingMsg } = await within(20, () => {
        const thinkingMsg = vcEvents.find((e) => e.op === "send" && /Thinking…/i.test(e.content ?? ""));
        assert.ok(thinkingMsg, "Expected VC Thinking indicator while fast model is running");
        assert.match(thinkingMsg.content ?? "", /claude-haiku-5\.5/);
        assert.doesNotMatch(thinkingMsg.content ?? "", /What is two plus two\?/);
        return { thinkingMsg };
      });

      // Finish LLM thinking -> transitions same indicator message to Generating voice
      releasePrompt!();
      await turnPromise;
      await within(20, () => {
        const genEdit = vcEvents.find(
          (e) => e.op === "edit" && e.id === thinkingMsg.id && /Generating voice…/i.test(e.content ?? ""),
        );
        assert.ok(genEdit, "Expected VC indicator to transition to Generating voice");
        assert.match(genEdit.content ?? "", /VoxCPM2/);
      });

      // Start speaking -> deletes working indicator and posts final reply
      triggerSpeaking!();
      await within(20, () => {
        assert.ok(vcEvents.some((e) => e.op === "delete" && e.id === thinkingMsg.id));
        assert.ok(
          vcEvents.some((e) => e.op === "send" && /🔊 \*\*Teto:\*\* Four, Goshujin-sama!/.test(e.content ?? "")),
        );
      });
      releaseTts!();
      await new Promise((r) => setTimeout(r, 20));

      // 2. !say command in VC chat: Generating voice -> Speaking -> deletes indicator & replies Spoke
      vcEvents.length = 0;
      const sayEvent: DiscordEventRecord = {
        guild_id: GUILD_ID,
        channel_id: VOICE_CHANNEL_ID,
        id: "1582599000000000001",
        author: { id: USER_ID, username: "owner_user", global_name: "Owner", bot: false },
        content: `<@${BOT_ID}> !say Hello VC!`,
        timestamp: new Date().toISOString(),
        reply_to_message_id: null,
        mentions_bot: true,
        attachments: [],
        embed_count: 0,
      };
      bridge.handleEvent(sayEvent, BOT_ID);
      const { sayGen } = await within(20, () => {
        const sayGen = vcEvents.find((e) => e.op === "send" && /Generating voice…/i.test(e.content ?? ""));
        assert.ok(sayGen, "Expected !say to show Generating voice indicator");
        assert.match(sayGen.content ?? "", /Hello VC!/);
        return { sayGen };
      });

      triggerSpeaking!();
      await within(20, () => {
        assert.ok(
          vcEvents.some((e) => e.op === "edit" && e.id === sayGen.id && /Speaking…/i.test(e.content ?? "")),
        );
      });

      releaseTts!();
      await within(30, () => {
        assert.ok(vcEvents.some((e) => e.op === "delete" && e.id === sayGen.id));
        assert.ok(vcEvents.some((e) => e.op === "send" && /Spoke in <#/.test(e.content ?? "")));
      });
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to delegating to main session instead of silently dropping when fast voice returns empty text", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-empty-fallback-"));
    const mainPrompts: string[] = [];
    const spokenReplies: string[] = [];

    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content) => ({
        id: `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        channel_id: channelId,
        author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
        content: content ?? "",
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        reply_to_message_id: null,
        attachments: [],
        embed_count: 0,
        reactions: [],
      }),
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
      speak: async (_guildId, rawText) => {
        spokenReplies.push(rawText);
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
      pid: 7778,
      currentSessionId: "voice-empty-sess",
      ensureReady: async () => "voice-empty-sess",
      prompt: async () => ({ text: "", stopReason: "end_turn", timedOut: false }),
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
      },
      client: fakeClient,
      copilot: async (req) => {
        mainPrompts.push(req.prompt);
        return "Latency is 3 seconds, Goshujin-sama.";
      },
      voiceManager: fakeVoiceManager,
      voiceGateway: fakeVoiceGateway,
      voiceAcpClientFactory: () => fakeFastAcp,
    });

    try {
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "Hey Teto, measure the latency.",
        language: "English",
        durationSeconds: 2.0,
      });
      await bridge.waitForIdle();

      assert.equal(mainPrompts.length, 1);
      assert.match(mainPrompts[0], /measure the latency/i);
      assert.ok(spokenReplies.some((s) => /Goshujin-sama/i.test(s) && !/main session/i.test(s)));
      assert.ok(spokenReplies.some((s) => /Latency is 3 seconds/i.test(s)));
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports [[STOP]] and [[INTERRUPT: <new task>]] to cancel an active delegated task and optionally replace it immediately", async () => {
    // 1. Parser unit checks
    assert.deepEqual(
      parseVoiceDelegateDirective("On it, Goshujin-sama!\n[[INTERRUPT: check GPU temps instead]]"),
      {
        spokenReply: "On it, Goshujin-sama!",
        delegateTask: "check GPU temps instead",
        delegateThread: null,
        interrupt: true,
        stopOnly: false,
        stopTarget: "",
      },
    );
    assert.deepEqual(
      parseVoiceDelegateDirective(
        "Right away, Goshujin-sama.\n[[INTERRUPT_THREAD: ElvenReader | inspect stream logs]]",
      ),
      {
        spokenReply: "Right away, Goshujin-sama.",
        delegateTask: "inspect stream logs",
        delegateThread: "ElvenReader",
        interrupt: true,
        stopOnly: false,
        stopTarget: "ElvenReader",
      },
    );
    assert.deepEqual(parseVoiceDelegateDirective("Stopped, Goshujin-sama.\n[[STOP]]"), {
      spokenReply: "Stopped, Goshujin-sama.",
      delegateTask: null,
      delegateThread: null,
      interrupt: true,
      stopOnly: true,
      stopTarget: "",
    });
    assert.deepEqual(
      parseVoiceDelegateDirective("Switching over, Goshujin-sama.\n[[STOP: ElvenReader | restart worker]]"),
      {
        spokenReply: "Switching over, Goshujin-sama.",
        delegateTask: "restart worker",
        delegateThread: "ElvenReader",
        interrupt: true,
        stopOnly: false,
        stopTarget: "ElvenReader",
      },
    );

    // 2. End-to-end interrupt + replace flow on CopilotBridge
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-interrupt-"));
    const mainPrompts: string[] = [];
    const abortedIndices: number[] = [];
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });

    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content) => ({
        id: `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        channel_id: channelId,
        author: { id: BOT_ID, username: "Teto", global_name: "Teto", bot: true },
        content: content ?? "",
        timestamp: new Date().toISOString(),
        edited_timestamp: null,
        reply_to_message_id: null,
        attachments: [],
        embed_count: 0,
        reactions: [],
      }),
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
      speak: async () => true,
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

    let fastTurn = 0;
    const fakeFastAcp = {
      connected: true,
      pid: 7779,
      currentSessionId: "voice-interrupt-sess",
      ensureReady: async () => "voice-interrupt-sess",
      prompt: async () => {
        fastTurn += 1;
        if (fastTurn === 1) {
          return {
            text: "Give me a moment, Goshujin-sama.\n[[DELEGATE: run a slow full scan]]",
            stopReason: "end_turn",
            timedOut: false,
          };
        }
        return {
          text: "Right away, Goshujin-sama—I'll check GPU temps instead.\n[[INTERRUPT: check GPU temps instead]]",
          stopReason: "end_turn",
          timedOut: false,
        };
      },
      stop: () => {},
    } as unknown as CopilotAcpClient;

    let runIdx = 0;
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
      },
      client: fakeClient,
      copilot: async (req) => {
        const myIdx = ++runIdx;
        mainPrompts.push(req.prompt);
        if (myIdx === 1) {
          firstStarted();
          await new Promise<void>((resolve) => {
            req.signal?.addEventListener("abort", () => {
              abortedIndices.push(myIdx);
              resolve();
            });
            setTimeout(resolve, 5_000);
          });
          return "";
        }
        return "GPUs are at 38C, Goshujin-sama.";
      },
      voiceManager: fakeVoiceManager,
      voiceGateway: fakeVoiceGateway,
      voiceAcpClientFactory: () => fakeFastAcp,
    });

    try {
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "Hey Teto, run a slow full scan.",
        language: "English",
        durationSeconds: 1.5,
      });
      await firstStartedPromise;

      bridge.handleEvent(makeMessageEvent(`<@${BOT_ID}> !queue pending text task`), BOT_ID);
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "Hey Teto, stop that and check GPU temps instead.",
        language: "English",
        durationSeconds: 2.0,
      });
      await bridge.waitForIdle();

      assert.deepEqual(abortedIndices, [1]);
      assert.equal(mainPrompts.length, 3);
      assert.match(mainPrompts[1], /check GPU temps instead/i);
      assert.match(mainPrompts[2], /pending text task/);
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("loads local openWakeWord ONNX models, stays silent on zero PCM, and dispatches acoustically woken commands with 0ms coalesce", async () => {
    // The trained classifier is not in the repo.
    if (hasWakeWordModels()) {
      const engine = await OpenWakeWordEngine.create({ threshold: 0.6, cooldownMs: 1200 });
      const stream = engine.createStream();
      await stream.warmSilence();
      const silenceRes = await stream.feedPcm16k(Buffer.alloc(16_000 * 2 * 0.24));
      assert.equal(silenceRes.triggered, false);
      assert.ok(silenceRes.maxScore < 0.2, `Expected silence score < 0.2, got ${silenceRes.maxScore}`);
    }

    // Verify voiceCoordinator bypasses text wake-word gating and 150ms coalesce when wakeWordDetected=true
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "magicmaid-vc-oww-"));
    const fastPrompts: string[] = [];
    const vcMsgs: string[] = [];
    const fakeClient: CopilotBridgeDiscordClient = {
      sendMessage: async (channelId, content) => {
        if (channelId === VOICE_CHANNEL_ID) vcMsgs.push(content ?? "");
        return {
          id: `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`,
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
      speak: async () => true,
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
      pid: 7780,
      currentSessionId: "voice-oww-sess",
      ensureReady: async () => "voice-oww-sess",
      prompt: async (promptText: string) => {
        fastPrompts.push(promptText);
        return { text: "Loud and clear, Goshujin-sama.", stopReason: "end_turn", timedOut: false };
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
        voiceCoalesceMs: 500, // Should be bypassed (0ms!) when wakeWordDetected=true
        voiceWakeWordEnabled: true,
        voiceAuditToVcChat: true,
      },
      client: fakeClient,
      voiceManager: fakeVoiceManager,
      voiceGateway: fakeVoiceGateway,
      voiceAcpClientFactory: () => fakeFastAcp,
    });

    try {
      const t0 = Date.now();
      await bridge.handleVoiceTranscript({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        userId: USER_ID,
        text: "can you hear me?",
        language: "English",
        durationSeconds: 0.9,
        wakeWordDetected: true,
      });
      const elapsed = Date.now() - t0;
      assert.equal(fastPrompts.length, 1);
      assert.ok(elapsed < 300, `Expected immediate 0ms coalesce dispatch, took ${elapsed}ms`);
      assert.ok(vcMsgs.some((m) => m.includes("Hey Teto, can you hear me?")));

      // Verify a spoken reply from main is forwarded into Haiku's next voice turn context
      // (so affirmative follow-ups like "Oh yes." know what main just asked!)
      const followUpPrompts: string[] = [];
      let mainCount = 0;
      const bridge2 = await createTestBridge({
        config: {
          enabled: true,
          allowedUserIds: [USER_ID],
          userRoles: { [USER_ID]: "admin" },
          channelIds: [TEXT_CHANNEL_ID],
          mentionsOnly: true,
          sessionIdFilePath: path.join(tmpDir, "session-id-2"),
          settingsFilePath: path.join(tmpDir, "settings-2.json"),
          cwd: tmpDir,
          allowAll: true,
          allowAllTools: true,
          timeoutMs: 10_000,
          progressIntervalMs: 0,
          maxQueueSize: 5,
          voiceEnabled: true,
          voiceCoalesceMs: 0,
          voiceWakeWordEnabled: false,
        },
        client: fakeClient,
        copilot: async () => {
          mainCount += 1;
          return "Want me to wire both cold-start speedups in?";
        },
        voiceManager: fakeVoiceManager,
        voiceGateway: fakeVoiceGateway,
        voiceAcpClientFactory: () =>
          ({
            connected: true,
            pid: 7781,
            currentSessionId: "voice-ctx-sess",
            ensureReady: async () => "voice-ctx-sess",
            prompt: async (promptText: string) => {
              followUpPrompts.push(promptText);
              if (followUpPrompts.length === 1) {
                return {
                  text: "Let me look into that.\n[[DELEGATE: check cold start]]",
                  stopReason: "end_turn",
                  timedOut: false,
                };
              }
              return {
                text: "Right away!\n[[DELEGATE: wire both cold-start speedups in]]",
                stopReason: "end_turn",
                timedOut: false,
              };
            },
            stop: () => {},
          }) as unknown as CopilotAcpClient,
      });
      try {
        await bridge2.handleVoiceTranscript({
          guildId: GUILD_ID,
          voiceChannelId: VOICE_CHANNEL_ID,
          textChannelId: TEXT_CHANNEL_ID,
          userId: USER_ID,
          text: "How do we make cold start faster?",
          language: "English",
          durationSeconds: 1.8,
          wakeWordDetected: true,
        });
        await bridge2.waitForIdle();
        assert.equal(mainCount, 1);

        await bridge2.handleVoiceTranscript({
          guildId: GUILD_ID,
          voiceChannelId: VOICE_CHANNEL_ID,
          textChannelId: TEXT_CHANNEL_ID,
          userId: USER_ID,
          text: "Oh yes.",
          language: "English",
          durationSeconds: 0.4,
          wakeWordDetected: true,
        });
        await bridge2.waitForIdle();
        assert.equal(followUpPrompts.length, 2);
        assert.match(
          followUpPrompts[1],
          /<last_reply-(\w+) target="main">\nWant me to wire both cold-start speedups in\?\n<\/last_reply-\1>/,
        );
        assert.equal(mainCount, 2);
      } finally {
        bridge2.stop();
      }
    } finally {
      bridge.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("only interrupts TTS on Hey Teto or stop (ignoring background speech) and aborts cleanly without TTS error", async () => {
    assert.equal(isVoiceStopInterrupt("stop"), true);
    assert.equal(isVoiceStopInterrupt("Stop."), true);
    assert.equal(isVoiceStopInterrupt("stop talking please"), true);
    assert.equal(isVoiceStopInterrupt("wait"), false);
    assert.equal(isVoiceStopInterrupt("hold on"), false);
    assert.equal(isVoiceStopInterrupt("don't stop"), false);
    assert.equal(isVoiceStopInterrupt("just talking in the background"), false);

    let asrReply = "oh cool let me see";
    const transcripts: Array<{ text: string; interruptedSpeaking?: boolean }> = [];
    const noWakeEvents: number[] = [];
    const logs: string[] = [];
    let abortableFetchStarted = false;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v1/audio/transcriptions")) {
        return new Response(JSON.stringify({ text: asrReply }), { status: 200 });
      }
      if (url.endsWith("/api/tts")) {
        abortableFetchStarted = true;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("This operation was aborted", "AbortError"));
          });
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const vm = new DiscordVoiceManager({
      enabled: true,
      allowedUserIds: [USER_ID],
      ttsProvider: "elvenreader",
      elvenreaderUrl: "http://127.0.0.1:3950/api/tts",
      elvenreaderToken: "tok",
      elvenreaderVoice: "your-voice-id",
      fetchFn: mockFetch,
      onTranscript: (ev) => transcripts.push({ text: ev.text, interruptedSpeaking: ev.interruptedSpeaking }),
      onNoWakeAudio: () => noWakeEvents.push(1),
      onLog: (m) => logs.push(m),
    });

    try {
      const fakeSession = {
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        connection: { state: { status: "ready" }, destroy() {} },
        player: { state: { status: "idle" }, play() {}, stop() {} },
        speakReplies: true,
        activeStreams: new Set<string>(),
        listenerCleanups: new Map<string, () => void>(),
        speechQueue: [],
        activeTtsAbort: null as AbortController | null,
        speakingNow: false,
        utterancesTranscribed: 0,
        lastTranscriptAt: null,
        lastError: null as string | null,
        destroyed: false,
      };
      (vm as unknown as { sessions: Map<string, unknown> }).sessions.set(GUILD_ID, fakeSession);

      // Start an ElvenReader TTS request that stays in-flight (simulating generation before first audio)
      const speakPromise = vm.speak(GUILD_ID, "Here is a long summary of all projects.", { force: true });
      await within(15, () => {
        assert.equal(abortableFetchStarted, true);
        assert.equal(fakeSession.speakingNow, true);
      });

      // Loud 16kHz mono PCM above MIN_SPEECH_RMS
      const loudPcm = Buffer.alloc(16_000 * 2 * 0.6);
      for (let i = 0; i < loudPcm.length / 2; i += 1) {
        loudPcm.writeInt16LE(i % 2 === 0 ? 4000 : -4000, i * 2);
      }

      // 1. Non-stop chatter while Teto is speaking does NOT interrupt TTS
      await (
        vm as unknown as {
          checkSpeakingStopCommand: (
            s: typeof fakeSession,
            u: string,
            pcm: Buffer,
            d: number,
            p: number,
          ) => Promise<void>;
        }
      ).checkSpeakingStopCommand(fakeSession, USER_ID, loudPcm, 0.6, 0.01);
      assert.equal(fakeSession.speakingNow, true, "Casual speech must not interrupt active TTS");
      assert.equal(transcripts.length, 0);
      assert.equal(noWakeEvents.length, 1);

      // 2. Explicit "Stop." while Teto is speaking DOES interrupt TTS cleanly with no error
      asrReply = "Stop.";
      await (
        vm as unknown as {
          checkSpeakingStopCommand: (
            s: typeof fakeSession,
            u: string,
            pcm: Buffer,
            d: number,
            p: number,
          ) => Promise<void>;
        }
      ).checkSpeakingStopCommand(fakeSession, USER_ID, loudPcm, 0.6, 0.01);
      await speakPromise;
      assert.equal(fakeSession.speakingNow, false);
      assert.equal(fakeSession.lastError, null, "Intentional stop must not record a TTS failure");
      assert.ok(
        !logs.some((l) => /TTS playback failed/i.test(l)),
        "Intentional stop must not log TTS playback failed",
      );
      assert.deepEqual(transcripts, [{ text: "Stop.", interruptedSpeaking: true }]);
    } finally {
      vm.dispose();
    }
  });

  it("saves audio that missed the wake word and deletes recordings by age, not count", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ww-miss-"));
    const writeAged = (name: string, days: number) => {
      const file = path.join(dir, name);
      writeFileSync(file, "x");
      const at = new Date(Date.now() - days * 86_400_000);
      utimesSync(file, at, at);
    };
    for (let i = 0; i < 60; i += 1) writeAged(`recent${i}_asr_in_000001.wav`, 6.9);
    writeAged("old_asr_in_000001.wav", 7.1);
    writeAged("old_tts_pcm48k.wav", 7.1);
    writeAged("old_ww_miss_000001_5pct.wav", 7.1);
    writeAged("my-own-song.wav", 30);

    const encoder = new OpusScript(48_000, 2, OpusScript.Application.AUDIO);
    const frame = Buffer.alloc(960 * 4);
    for (let i = 0; i < 960; i += 1) {
      const v = Math.round(8_000 * Math.sin((2 * Math.PI * 440 * i) / 48_000));
      frame.writeInt16LE(v, i * 4);
      frame.writeInt16LE(v, i * 4 + 2);
    }
    const packet = Buffer.from(encoder.encode(frame, 960));

    let reported: (ev: { peakScore: number }) => void = () => {};
    const miss = new Promise<{ peakScore: number }>((resolve) => (reported = resolve));
    const vm = new DiscordVoiceManager({
      enabled: true,
      allowedUserIds: [USER_ID],
      debugRecordDir: dir,
      onNoWakeAudio: (ev) => reported(ev),
    });
    try {
      const audio = Object.assign(new EventEmitter(), { destroy() {} });
      const internals = vm as unknown as {
        acousticWakeWordEnabled: boolean;
        wakeWordEngine: unknown;
        attachReceiver: (session: unknown) => void;
      };
      internals.acousticWakeWordEnabled = true;
      internals.wakeWordEngine = {
        createStream: () => ({
          warmSilence: async () => {},
          feedPcm16k: async () => ({ triggered: false, score: 0.34, maxScore: 0.34 }),
        }),
      };
      internals.attachReceiver({
        guildId: GUILD_ID,
        voiceChannelId: VOICE_CHANNEL_ID,
        textChannelId: TEXT_CHANNEL_ID,
        connection: { receiver: { subscribe: () => audio, speaking: new EventEmitter() } },
        activeStreams: new Set<string>(),
        listenerCleanups: new Map<string, () => void>(),
        speakingNow: false,
        destroyed: false,
      });
      await new Promise((r) => setTimeout(r, 20));
      for (let i = 0; i < 40; i += 1) audio.emit("data", packet);

      assert.equal((await miss).peakScore, 0.34);
      const files = readdirSync(dir);
      const saved = files.filter((f) => f.endsWith("_34pct.wav"));
      assert.equal(saved.length, 1);
      assert.equal(files.filter((f) => f.startsWith("recent")).length, 60);
      assert.deepEqual(files.filter((f) => f.startsWith("old")), []);
      assert.ok(files.includes("my-own-song.wav"));
      // 40 frames of 20 ms as 16 kHz mono 16-bit PCM after a 44-byte header
      assert.equal(readFileSync(path.join(dir, saved[0])).length, 44 + 40 * 640);
    } finally {
      vm.dispose();
      encoder.delete();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
