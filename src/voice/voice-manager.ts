import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  AudioPlayerStatus,
  EndBehaviorType,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from "@discordjs/voice";
import OpusScript from "opusscript";
import {
  DEFAULT_WAKEWORD_THRESHOLD,
  OpenWakeWordEngine,
  hasWakeWordModels,
  type OpenWakeWordStream,
} from "./wake-word.js";

export const DEFAULT_ASR_URL = "http://127.0.0.1:8765/v1/audio/transcriptions";
export const DEFAULT_ASR_FALLBACK_URL = "";
export const DEFAULT_ASR_MODEL = "Qwen/Qwen3-ASR-0.6B";
export const DEFAULT_ASR_HOTWORDS = "";
export const DEFAULT_ASR_TIMEOUT_MS = 30_000;
export const DEFAULT_TTS_PROVIDER = "elvenreader" as const;
export const DEFAULT_ELVENREADER_TTS_URL = "http://127.0.0.1:3950/api/tts";
export const DEFAULT_ELVENREADER_VOICE_ID = "your-voice-id"; // Teto Cozy 3C (Breezy Cheerful VoxCPM2)
export const DEFAULT_TTS_URL = "";
export const DEFAULT_TTS_MODEL = "voxcpm";
export const DEFAULT_TTS_VOICE = "alloy";
export const DEFAULT_TTS_INSTRUCTIONS = "female, teenager, moderate pitch, japanese accent";
export const DEFAULT_TTS_SPEED = 1.05;
export const DEFAULT_TTS_TIMEOUT_MS = 30_000;
export const DEFAULT_VOICE_SILENCE_MS = 250;

export type TtsProvider = "elvenreader" | "openai";
export type VoiceSpeakStage = "generating" | "speaking" | "done";

export function parseAsrTranscript(rawText: string): { text: string; language: string | null } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { text: "", language: null };
  }
  const qwenMatch = /^(?:language\s+([^<\r\n]+?)\s*)?<asr_text>([\s\S]*)$/i.exec(trimmed);
  if (qwenMatch) {
    const rawLang = (qwenMatch[1] ?? "").trim();
    const language =
      rawLang && rawLang.toLowerCase() !== "none" && rawLang.toLowerCase() !== "unknown"
        ? rawLang
        : null;
    return { text: (qwenMatch[2] ?? "").trim(), language };
  }
  return { text: trimmed, language: null };
}

const DISCORD_SAMPLE_RATE = 48_000;
const DISCORD_CHANNELS = 2;
const ASR_SAMPLE_RATE = 16_000;
const MIN_UTTERANCE_MS = 350;
const MAX_UTTERANCE_MS = 30_000;
const PRE_ROLL_MS = 300; // Keep 300ms of pre-onset PCM so soft first syllables ("Hey...") are never clipped
const ONSET_SPEECH_RMS = 120; // Sensitive onset gate to capture breathy "H-" starts before full speech RMS
const MIN_SPEECH_RMS = 380; // Out of 32768 int16 full-scale; filters mic clicks, breaths & speaker bleed
const MIN_STOP_CHECK_MS = 200; // Minimum voiced audio while Teto is speaking before checking ASR for "stop"
const MAX_STOP_CHECK_MS = 2_500; // Upper bound for quick bare-"stop" check while Teto is speaking
const STOP_ABORT_REASON = Symbol("voice-stop");
const VOICE_JOIN_TIMEOUT_MS = 15_000;
const VOICE_RECONNECT_GRACE_MS = 5_000;
const MAX_DEBUG_RECORDING_FILES = 24;
// Missed wake words have their own quota so ordinary chatter can't push out the other recordings.
const MAX_MISSED_WAKE_RECORDING_FILES = 40;
const MAX_MISSED_WAKE_RECORDING_MS = 6_000;

export const DEFAULT_VOICE_WAKE_WORDS = [
  "hey teto",
  "hey tetto",
  "hey tito",
  "hey tatto",
  "hey tattoo",
  "hey tato",
  "hey peto",
  "hey petto",
  "hey peta",
  "hey petal",
  "hey petko",
  "hey kato",
  "hey teito",
  "hey teeto",
  "hey tetou",
  "hey tedo",
  "hey tetro",
  "hey テト",
  "hey てと",
] as const;

const SHORT_NOISE_HALLUCINATIONS = new Set([
  "嗯", "嗯嗯", "啊", "哦", "噢", "我", "是", "哀", "唉", "呃", "额", "好", "对", "这", "那",
  "うん", "うんうん", "あー", "えー",
  "uh", "um", "hm", "hmm", "mm", "mhm", "ah", "oh", "eh",
]);

export function isLikelyNoiseHallucination(text: string, durationSeconds: number): boolean {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[\s.,!?;:…，。！？、~-]+/g, "");
  if (!cleaned) return true;
  if (durationSeconds < 2.0 && SHORT_NOISE_HALLUCINATIONS.has(cleaned)) {
    return true;
  }
  return false;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface WakeWordMatchResult {
  matched: boolean;
  wakeWord: string | null;
  /** True when the utterance is ONLY a wake call like "Hey Teto" with no question/command yet. */
  wakeOnly: boolean;
}

/**
 * Checks whether a transcribed utterance addresses the bot by wake phrase
 * (e.g. "Hey Teto...", "Hey, Teto!", or common ASR phonetic variants).
 */
export function matchWakeWord(
  text: string,
  wakeWords: readonly string[] = DEFAULT_VOICE_WAKE_WORDS,
): WakeWordMatchResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { matched: false, wakeWord: null, wakeOnly: false };
  }
  for (const rawWord of wakeWords) {
    const word = rawWord.trim();
    if (!word) continue;
    const tokens = word.split(/\s+/).filter(Boolean);
    const patternBody = tokens.map(escapeRegExp).join("[\\s,.:;!?…~-]+");
    const startsAscii = /^[a-z0-9]/i.test(tokens[0] ?? "");
    const endsAscii = /[a-z0-9]$/i.test(tokens[tokens.length - 1] ?? "");
    const re = new RegExp(
      `${startsAscii ? "(?:^|[^a-z0-9])" : ""}(${patternBody})${endsAscii ? "(?:$|[^a-z0-9])" : ""}`,
      "i",
    );
    if (re.test(trimmed)) {
      const stripRe = new RegExp(
        `${startsAscii ? "(?<=^|[^a-z0-9])" : ""}${patternBody}${endsAscii ? "(?=$|[^a-z0-9])" : ""}`,
        "ig",
      );
      const remainder = trimmed.replace(stripRe, " ");
      const cleanedRem = remainder
        .toLowerCase()
        .replace(/[.,!?;:…"'~-]+/g, " ")
        .replace(/\b(?:hey|yo|hi|hello|ok|okay|um|uh|excuse|me|please)\b/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return { matched: true, wakeWord: word, wakeOnly: cleanedRem.length === 0 };
    }
  }
  return { matched: false, wakeWord: null, wakeOnly: false };
}

function normalizeVoiceCommand(
  text: string,
  wakeWords: readonly string[] = DEFAULT_VOICE_WAKE_WORDS,
): string {
  let normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.,!?;:…"'~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "";

  // Strip optional leading wake phrase or greeting + name ("hey teto stop" / "teto stop" -> "stop")
  let strippedWake = false;
  for (const rawWord of wakeWords) {
    const w = rawWord.trim().toLowerCase().replace(/\s+/g, " ");
    if (!w) continue;
    if (normalized.startsWith(`${w} `)) {
      normalized = normalized.slice(w.length).trim();
      strippedWake = true;
      break;
    }
  }
  if (!strippedWake) {
    normalized = normalized.replace(/^(?:hey|yo|ok|okay|hi|um|uh)\s+/, "");
    for (const rawWord of wakeWords) {
      const w = rawWord.trim().toLowerCase().replace(/\s+/g, " ");
      const tail = w.includes(" ") ? w.slice(w.lastIndexOf(" ") + 1) : w;
      if (!tail) continue;
      if (normalized.startsWith(`${tail} `)) {
        normalized = normalized.slice(tail.length).trim();
        break;
      }
    }
  }

  return normalized;
}

export function isVoiceCancelCommand(
  text: string,
  wakeWords: readonly string[] = DEFAULT_VOICE_WAKE_WORDS,
): boolean {
  return /^(?:stop|stop talking|shut up|be quiet|quiet|cancel|never\s*mind|hold on|wait|pause|abort|hush)(?:\s+please)?$/i.test(
    normalizeVoiceCommand(text, wakeWords),
  );
}

export function isCameraLinkRequest(
  text: string,
  wakeWords: readonly string[] = DEFAULT_VOICE_WAKE_WORDS,
): boolean {
  const command = normalizeVoiceCommand(text, wakeWords)
    .replace(/^(?:(?:can|could|would) you )?(?:please )?/, "")
    .replace(/(?: again)?(?: please)?$/, "");
  return /^(?:connect|reconnect|pair|open|reopen|start|enable|turn on)(?: me)?(?: to)? (?:(?:my|the|your) )?(?:camera|webcam|vision|teto vision)$/.test(command) ||
    /^(?:send|show|give|get)(?: me)? (?:the |a )?(?:camera|vision|teto vision) (?:link|url|pairing code)$/.test(command);
}

/**
 * Strict bare-utterance check used while Teto is actively speaking in openWakeWord mode:
 * only explicit "stop" phrases interrupt playback without saying "Hey Teto".
 */
export function isVoiceStopInterrupt(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.,!?;:…"'~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return false;
  return /^stop(?:\s+(?:talking|it))?(?:\s+please)?$/i.test(normalized);
}

export interface VoiceTranscriptEvent {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  userId: string;
  text: string;
  language: string | null;
  durationSeconds: number;
  /** True when acoustically verified by the local openWakeWord ONNX detector ("Hey Teto"). */
  wakeWordDetected?: boolean;
  /** True when this utterance already interrupted active TTS (e.g. "Hey Teto" or bare "stop"). */
  interruptedSpeaking?: boolean;
}

export interface VoiceTranscribeStateEvent {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  userId: string;
  state: "start" | "end";
  durationSeconds: number;
}

export interface VoiceNoWakeAudioEvent {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  userId: string;
  durationSeconds: number;
  peakScore: number;
}

export interface VoiceSessionStatus {
  guild_id: string;
  voice_channel_id: string;
  text_channel_id: string;
  state: string;
  speaking: boolean;
  speak_replies: boolean;
  active_listeners: number;
  utterances_transcribed: number;
  last_transcript_at: string | null;
  last_error: string | null;
}

export interface VoiceDebugRecording {
  kind: "tts_raw" | "tts_pcm48k" | "asr_in" | "ww_trigger" | "ww_miss";
  filename: string;
  filePath: string;
  text: string;
  timestamp: string;
  bytes: number;
}

export interface VoiceManagerStatus {
  enabled: boolean;
  connected_guilds: number;
  asr_model: string;
  tts_model: string;
  tts_voice: string;
  debug_recording: boolean;
  debug_dir: string | null;
  recent_recordings: number;
  sessions: VoiceSessionStatus[];
}

export interface DiscordVoiceManagerOptions {
  enabled?: boolean;
  allowedUserIds: readonly string[];
  asrUrl?: string;
  asrFallbackUrl?: string;
  asrModel?: string;
  asrHotwords?: string;
  asrTimeoutMs?: number;
  ttsProvider?: TtsProvider;
  elvenreaderUrl?: string;
  elvenreaderToken?: string;
  elvenreaderVoice?: string;
  elvenreaderDelivery?: string;
  ttsUrl?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsInstructions?: string;
  ttsRefAudioPath?: string;
  ttsRefText?: string;
  ttsSpeed?: number;
  ttsTimeoutMs?: number;
  silenceMs?: number;
  speakRepliesDefault?: boolean;
  voiceAutoJoin?: boolean;
  acousticWakeWordEnabled?: boolean;
  acousticWakeWordThreshold?: number;
  ttsCacheDir?: string;
  debugRecordEnabled?: boolean;
  debugRecordDir?: string;
  fetchFn?: typeof fetch;
  onTranscribeState?: (event: VoiceTranscribeStateEvent) => void;
  onNoWakeAudio?: (event: VoiceNoWakeAudioEvent) => void;
  /** When true for a user, acoustic mode transcribes their speech without requiring "Hey Teto". */
  isFollowupActive?: (guildId: string, userId: string) => boolean;
  onTranscript?: (event: VoiceTranscriptEvent) => void;
  onLeave?: (guildId: string) => void;
  onLog?: (message: string) => void;
}

interface SpeechQueueItem {
  text: string;
  sentencePauseMs?: number;
  wavPromise?: Promise<Buffer>;
  onStage?: (stage: VoiceSpeakStage) => void;
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface GuildVoiceSession {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  connection: VoiceConnection;
  player: AudioPlayer;
  speakReplies: boolean;
  activeStreams: Set<string>;
  listenerCleanups: Map<string, () => void>;
  speechQueue: SpeechQueueItem[];
  activeTtsAbort: AbortController | null;
  speakingNow: boolean;
  utterancesTranscribed: number;
  lastTranscriptAt: string | null;
  lastError: string | null;
  destroyed: boolean;
}

/**
 * Downsamples 48 kHz interleaved 16-bit signed LE stereo PCM into 16 kHz mono 16-bit LE PCM
 * using a fast 3-frame box filter (zero external process overhead).
 */
export function downsampleStereo48kToMono16k(pcm48kStereo: Buffer): Buffer {
  // 1 stereo frame = 4 bytes (2ch * 2B). 3 stereo frames (12 bytes) -> 1 mono 16kHz sample (2 bytes).
  const totalStereoFrames = Math.floor(pcm48kStereo.length / 4);
  const outSamples = Math.floor(totalStereoFrames / 3);
  if (outSamples <= 0) {
    return Buffer.alloc(0);
  }
  const out = Buffer.allocUnsafe(outSamples * 2);
  for (let i = 0; i < outSamples; i++) {
    const base = i * 12;
    const sum =
      pcm48kStereo.readInt16LE(base) +
      pcm48kStereo.readInt16LE(base + 2) +
      pcm48kStereo.readInt16LE(base + 4) +
      pcm48kStereo.readInt16LE(base + 6) +
      pcm48kStereo.readInt16LE(base + 8) +
      pcm48kStereo.readInt16LE(base + 10);
    const avg = Math.max(-32768, Math.min(32767, Math.round(sum / 6)));
    out.writeInt16LE(avg, i * 2);
  }
  return out;
}

/**
 * Computes root-mean-square amplitude (0..32768) of a 16-bit signed LE PCM buffer.
 */
export function computePcm16Rms(pcm16: Buffer): number {
  const sampleCount = Math.floor(pcm16.length / 2);
  if (sampleCount === 0) {
    return 0;
  }
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = pcm16.readInt16LE(i * 2);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Wraps raw 16-bit signed LE PCM samples with a standard 44-byte RIFF/WAVE header.
 */
export function encodePcm16ToWav(
  pcm16: Buffer,
  sampleRate = ASR_SAMPLE_RATE,
  channels = 1,
): Buffer {
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm16.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format = 1
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm16.length, 40);
  return Buffer.concat([header, pcm16]);
}

/**
 * Converts a mono 16-bit signed LE PCM buffer at `sampleRate` (default 48 kHz) into
 * Discord's 48 kHz stereo 16-bit LE PCM format with zero external process overhead.
 */
export function pcm16MonoTo48kStereo(monoPcm: Buffer, sampleRate = DISCORD_SAMPLE_RATE): Buffer {
  const inFrames = Math.floor(monoPcm.length / 2);
  if (inFrames <= 0) {
    return Buffer.alloc(0);
  }
  if (sampleRate === DISCORD_SAMPLE_RATE) {
    const out = Buffer.allocUnsafe(inFrames * 4);
    for (let i = 0; i < inFrames; i++) {
      const s = monoPcm.readInt16LE(i * 2);
      out.writeInt16LE(s, i * 4);
      out.writeInt16LE(s, i * 4 + 2);
    }
    return out;
  }
  const outFrames = Math.max(1, Math.round((inFrames * DISCORD_SAMPLE_RATE) / sampleRate));
  const out = Buffer.allocUnsafe(outFrames * 4);
  const step = sampleRate / DISCORD_SAMPLE_RATE;
  const maxIdx = inFrames - 1;
  for (let i = 0; i < outFrames; i++) {
    const pos = i * step;
    const i0 = Math.min(maxIdx, Math.floor(pos));
    const i1 = Math.min(maxIdx, i0 + 1);
    const frac = pos - i0;
    const s0 = monoPcm.readInt16LE(i0 * 2);
    const s1 = monoPcm.readInt16LE(i1 * 2);
    const val = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    out.writeInt16LE(val, i * 4);
    out.writeInt16LE(val, i * 4 + 2);
  }
  return out;
}

/**
 * Parses a standard 16-bit PCM RIFF/WAVE buffer (mono or stereo, any sample rate)
 * and linearly resamples it to 48 kHz 16-bit LE stereo PCM for zero-FFmpeg Discord playback.
 * Returns null if the buffer is not a recognized 16-bit PCM WAV (caller falls back to FFmpeg).
 */
export function wavToPcm48kStereo(wav: Buffer): Buffer | null {
  if (wav.length < 44) return null;
  if (wav.subarray(0, 4).toString("ascii") !== "RIFF") return null;
  if (wav.subarray(8, 12).toString("ascii") !== "WAVE") return null;

  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= wav.length) {
    const chunkId = wav.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt " && chunkSize >= 16 && bodyStart + 16 <= wav.length) {
      audioFormat = wav.readUInt16LE(bodyStart);
      channels = wav.readUInt16LE(bodyStart + 2);
      sampleRate = wav.readUInt32LE(bodyStart + 4);
      bitsPerSample = wav.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataOffset = bodyStart;
      // Some streaming WAV encoders set data chunk size to 0xFFFFFFFF -> use remainder of buffer
      const remaining = wav.length - bodyStart;
      dataSize = chunkSize === 0xffffffff || chunkSize > remaining ? remaining : chunkSize;
      break;
    }
    const step = chunkSize + (chunkSize % 2);
    if (step <= 0 || bodyStart + step > wav.length) break;
    offset = bodyStart + step;
  }

  if (
    audioFormat !== 1 ||
    bitsPerSample !== 16 ||
    (channels !== 1 && channels !== 2) ||
    sampleRate <= 0 ||
    dataOffset < 0 ||
    dataSize < channels * 2
  ) {
    return null;
  }

  const inFrames = Math.floor(dataSize / (channels * 2));
  if (inFrames <= 0) return null;

  const outFrames = Math.max(1, Math.round((inFrames * DISCORD_SAMPLE_RATE) / sampleRate));
  const out = Buffer.allocUnsafe(outFrames * 4);

  if (sampleRate === DISCORD_SAMPLE_RATE && channels === 2) {
    wav.copy(out, 0, dataOffset, dataOffset + outFrames * 4);
    return out;
  }

  const step = sampleRate / DISCORD_SAMPLE_RATE;
  const maxIdx = inFrames - 1;

  for (let i = 0; i < outFrames; i++) {
    const pos = i * step;
    const i0 = Math.min(maxIdx, Math.floor(pos));
    const i1 = Math.min(maxIdx, i0 + 1);
    const frac = pos - i0;

    if (channels === 1) {
      const s0 = wav.readInt16LE(dataOffset + i0 * 2);
      const s1 = wav.readInt16LE(dataOffset + i1 * 2);
      const val = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
      out.writeInt16LE(val, i * 4);
      out.writeInt16LE(val, i * 4 + 2);
    } else {
      const l0 = wav.readInt16LE(dataOffset + i0 * 4);
      const r0 = wav.readInt16LE(dataOffset + i0 * 4 + 2);
      const l1 = wav.readInt16LE(dataOffset + i1 * 4);
      const r1 = wav.readInt16LE(dataOffset + i1 * 4 + 2);
      const l = Math.max(-32768, Math.min(32767, Math.round(l0 + (l1 - l0) * frac)));
      const r = Math.max(-32768, Math.min(32767, Math.round(r0 + (r1 - r0) * frac)));
      out.writeInt16LE(l, i * 4);
      out.writeInt16LE(r, i * 4 + 2);
    }
  }

  return out;
}

function splitOversizedSegment(segment: string, maxChars: number): string[] {
  const trimmed = segment.trim();
  if (trimmed.length <= maxChars) return trimmed ? [trimmed] : [];

  // Prefer clause boundaries (: ; ,) near the allowed limit, falling back to word boundaries
  const findSplit = (text: string): number => {
    const searchSlice = text.slice(0, maxChars + 1);
    const minIdx = Math.floor(maxChars * 0.4);
    for (const re of [/[:;]\s+/g, /,\s+/g, /\s+/g]) {
      let best = -1;
      for (const m of searchSlice.matchAll(re)) {
        const end = (m.index ?? 0) + m[0].length;
        if (end >= minIdx && end <= maxChars + 1) {
          best = end;
        }
      }
      if (best > 0) return best;
    }
    return maxChars;
  };

  const parts: string[] = [];
  let rest = trimmed;
  while (rest.length > maxChars) {
    const cut = findSplit(rest);
    const head = rest.slice(0, cut).trim();
    if (head) parts.push(head);
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Splits clean spoken text into natural sentence/clause chunks (`<= maxChunkChars`) so TTS
 * starts quickly and VoxCPM2 maintains a steady speaking pace even on long single sentences.
 */
export function splitSpeechChunks(cleanText: string, maxChunkChars = 200): string[] {
  const trimmed = cleanText.trim();
  if (!trimmed) return [];
  if (trimmed.length <= 160) return [trimmed];

  const rawSentences = trimmed
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const pieces: string[] = [];
  for (const s of rawSentences) {
    pieces.push(...splitOversizedSegment(s, maxChunkChars));
  }
  if (pieces.length <= 1) return pieces;

  const chunks: string[] = [];
  // Keep first chunk short so TTS returns fast and starts speaking immediately
  chunks.push(pieces[0]);
  let buf = "";
  for (let i = 1; i < pieces.length; i++) {
    const next = pieces[i];
    if (!buf) {
      buf = next;
    } else if (buf.length + 1 + next.length <= maxChunkChars) {
      buf += ` ${next}`;
    } else {
      chunks.push(buf);
      buf = next;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

export interface VoiceDirectiveResult {
  spokenReply: string;
  delegateTask: string | null;
  delegateThread: string | null;
  interrupt: boolean;
  stopOnly: boolean;
  stopTarget: string | null;
  cameraAction?: "pair" | "stop" | null;
  lookRequested?: boolean;
  includeVision?: boolean;
}

/**
 * Heuristic detector for utterances clearly asking Teto to look at the live camera
 * when a camera is already paired (enables 1-turn vision without waiting on [[LOOK]]).
 */
export function isVisualLookupIntent(text: string): boolean {
  const s = text.trim().toLowerCase();
  if (!s) return false;
  if (
    /\b(?:look at|take a look|have a look|can you see|do you see|what am i holding|what's this|what is this|what's that|what is that|who's this|who is this|who's that|who is that|find this|identify this|what's on my|what is on my|what's in the|what is in the|read this|translate this|what does this say|this picture|this photo|this image|the camera|my camera|on camera|in front of me|show you|showing you|see this|see what|exact product|what brand|what color|calories|nutrition|ingredients)\b/i.test(
      s,
    )
  ) {
    return true;
  }
  // Deictic questions about a physical object ("How many calories is this?", "Is this ripe?", "What are these?")
  return (
    /\b(?:is|are|was|were|does|do|did|can|could|should|would|will)\s+(?:this|these|those)\b/i.test(s) ||
    /\b(?:this|these|those)(?:\s+(?:one|thing|stuff|item|here))?\s*\?\s*$/i.test(s) ||
    /\bhow\s+(?:many|much|old|big|heavy|long)\b[^.?!]*\b(?:this|these|those)\b/i.test(s)
  );
}

/**
 * Parses an optional delegation, camera/vision, or interrupt/stop directive emitted by the fast voice model:
 * - `[[CAMERA_PAIR]]` / `[[CAMERA_STOP]]` / `[[LOOK]]`
 * - `[[DELEGATE: <task>]]` / `[[DELEGATE_VISION: <task>]]`
 * - `[[DELEGATE_THREAD: <thread> | <task>]]` / `[[DELEGATE_THREAD_VISION: <thread> | <task>]]`
 * - `[[INTERRUPT: <new task>]]` / `[[INTERRUPT_THREAD: <thread> | <new task>]]`
 * - `[[STOP]]` / `[[STOP: <optional target>]]` / `[[STOP: <optional target> | <new task>]]`
 */
export function parseVoiceDelegateDirective(rawText: string): VoiceDirectiveResult {
  const stripTag = (tag: string) => rawText.replace(tag, "").replace(/\n{3,}/g, "\n\n").trim();

  const cameraPairMatch = /\[\[CAMERA_PAIR\]\]/i.exec(rawText);
  if (cameraPairMatch) {
    return {
      spokenReply: stripTag(cameraPairMatch[0]),
      delegateTask: null,
      delegateThread: null,
      interrupt: false,
      stopOnly: false,
      stopTarget: null,
      cameraAction: "pair",
    };
  }

  const cameraStopMatch = /\[\[CAMERA_STOP\]\]/i.exec(rawText);
  if (cameraStopMatch) {
    return {
      spokenReply: stripTag(cameraStopMatch[0]),
      delegateTask: null,
      delegateThread: null,
      interrupt: false,
      stopOnly: false,
      stopTarget: null,
      cameraAction: "stop",
    };
  }

  const lookMatch = /\[\[LOOK\]\]/i.exec(rawText);
  if (lookMatch) {
    return {
      spokenReply: stripTag(lookMatch[0]),
      delegateTask: null,
      delegateThread: null,
      interrupt: false,
      stopOnly: false,
      stopTarget: null,
      lookRequested: true,
    };
  }

  const delegateThreadVisionMatch =
    /\[\[DELEGATE_THREAD_VISION:\s*([^|\]]+?)\s*\|\s*([\s\S]*?)\]\]/i.exec(rawText);
  if (delegateThreadVisionMatch) {
    const delegateThread = (delegateThreadVisionMatch[1] ?? "").trim() || null;
    const delegateTask = (delegateThreadVisionMatch[2] ?? "").trim() || null;
    return {
      spokenReply: stripTag(delegateThreadVisionMatch[0]),
      delegateTask,
      delegateThread,
      interrupt: false,
      stopOnly: false,
      stopTarget: null,
      includeVision: true,
    };
  }

  const delegateVisionMatch = /\[\[DELEGATE_VISION:\s*([\s\S]*?)\]\]/i.exec(rawText);
  if (delegateVisionMatch) {
    const delegateTask = (delegateVisionMatch[1] ?? "").trim() || null;
    return {
      spokenReply: stripTag(delegateVisionMatch[0]),
      delegateTask,
      delegateThread: null,
      interrupt: false,
      stopOnly: false,
      stopTarget: null,
      includeVision: true,
    };
  }

  const interruptThreadMatch =
    /\[\[INTERRUPT_THREAD:\s*([^|\]]+?)\s*\|\s*([\s\S]*?)\]\]/i.exec(rawText);
  if (interruptThreadMatch) {
    const target = (interruptThreadMatch[1] ?? "").trim() || null;
    const delegateTask = (interruptThreadMatch[2] ?? "").trim() || null;
    return {
      spokenReply: stripTag(interruptThreadMatch[0]),
      delegateTask,
      delegateThread: target,
      interrupt: true,
      stopOnly: !delegateTask,
      stopTarget: target,
    };
  }

  const interruptMatch = /\[\[INTERRUPT:\s*([\s\S]*?)\]\]/i.exec(rawText);
  if (interruptMatch) {
    const inner = (interruptMatch[1] ?? "").trim();
    const pipeIdx = inner.indexOf("|");
    if (pipeIdx >= 0) {
      const target = inner.slice(0, pipeIdx).trim() || null;
      const delegateTask = inner.slice(pipeIdx + 1).trim() || null;
      return {
        spokenReply: stripTag(interruptMatch[0]),
        delegateTask,
        delegateThread: target,
        interrupt: true,
        stopOnly: !delegateTask,
        stopTarget: target ?? "",
      };
    }
    return {
      spokenReply: stripTag(interruptMatch[0]),
      delegateTask: inner || null,
      delegateThread: null,
      interrupt: true,
      stopOnly: !inner,
      stopTarget: "",
    };
  }

  const stopMatch = /\[\[STOP(?::\s*([\s\S]*?))?\]\]/i.exec(rawText);
  if (stopMatch) {
    const inner = (stopMatch[1] ?? "").trim();
    const pipeIdx = inner.indexOf("|");
    if (pipeIdx >= 0) {
      const target = inner.slice(0, pipeIdx).trim() || null;
      const delegateTask = inner.slice(pipeIdx + 1).trim() || null;
      return {
        spokenReply: stripTag(stopMatch[0]),
        delegateTask,
        delegateThread: target,
        interrupt: true,
        stopOnly: !delegateTask,
        stopTarget: target ?? "",
      };
    }
    return {
      spokenReply: stripTag(stopMatch[0]),
      delegateTask: null,
      delegateThread: null,
      interrupt: true,
      stopOnly: true,
      stopTarget: inner,
    };
  }

  const threadMatch = /\[\[DELEGATE_THREAD:\s*([^|\]]+?)\s*\|\s*([\s\S]*?)\]\]/i.exec(rawText);
  if (threadMatch) {
    const delegateThread = (threadMatch[1] ?? "").trim() || null;
    const delegateTask = (threadMatch[2] ?? "").trim() || null;
    return {
      spokenReply: stripTag(threadMatch[0]),
      delegateTask,
      delegateThread,
      interrupt: false,
      stopOnly: false,
      stopTarget: null,
    };
  }

  const match = /\[\[DELEGATE:\s*([\s\S]*?)\]\]/i.exec(rawText);
  if (!match) {
    return {
      spokenReply: rawText.trim(),
      delegateTask: null,
      delegateThread: null,
      interrupt: false,
      stopOnly: false,
      stopTarget: null,
    };
  }
  const delegateTask = (match[1] ?? "").trim() || null;
  return {
    spokenReply: stripTag(match[0]),
    delegateTask,
    delegateThread: null,
    interrupt: false,
    stopOnly: false,
    stopTarget: null,
  };
}

const SMALL_NUM_WORDS = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
  "eighteen", "nineteen",
];
const TENS_NUM_WORDS = [
  "", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
];

function intToEnglishWords(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n >= 1_000_000) return String(n);
  const v = Math.floor(n);
  if (v < 20) return SMALL_NUM_WORDS[v];
  if (v < 100) {
    const tens = Math.floor(v / 10);
    const rem = v % 10;
    return rem === 0 ? TENS_NUM_WORDS[tens] : `${TENS_NUM_WORDS[tens]}-${SMALL_NUM_WORDS[rem]}`;
  }
  if (v < 1_000) {
    const hundreds = Math.floor(v / 100);
    const rem = v % 100;
    return rem === 0
      ? `${SMALL_NUM_WORDS[hundreds]} hundred`
      : `${SMALL_NUM_WORDS[hundreds]} hundred ${intToEnglishWords(rem)}`;
  }
  const thousands = Math.floor(v / 1_000);
  const rem = v % 1_000;
  return rem === 0
    ? `${intToEnglishWords(thousands)} thousand`
    : `${intToEnglishWords(thousands)} thousand ${intToEnglishWords(rem)}`;
}

function numberStringToEnglish(rawNum: string): string {
  const cleaned = rawNum.replace(/,/g, "");
  if (cleaned.includes(".")) {
    const parts = cleaned.split(".");
    if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
      const whole = Number(parts[0]);
      if (whole >= 1_000_000) return rawNum;
      const fracWords = parts[1]
        .split("")
        .map((d) => SMALL_NUM_WORDS[Number(d)] ?? d)
        .join(" ");
      return `${intToEnglishWords(whole)} point ${fracWords}`;
    }
    return rawNum;
  }
  if (/^\d+$/.test(cleaned)) {
    const whole = Number(cleaned);
    if (whole < 1_000_000) {
      return intToEnglishWords(whole);
    }
  }
  return rawNum;
}

const SPEECH_UNIT_MAP: Record<string, [string, string]> = {
  ms: ["millisecond", "milliseconds"],
  s: ["second", "seconds"],
  sec: ["second", "seconds"],
  secs: ["second", "seconds"],
  kb: ["kilobyte", "kilobytes"],
  mb: ["megabyte", "megabytes"],
  gb: ["gigabyte", "gigabytes"],
  tb: ["terabyte", "terabytes"],
  hz: ["hertz", "hertz"],
  khz: ["kilohertz", "kilohertz"],
  mhz: ["megahertz", "megahertz"],
  ghz: ["gigahertz", "gigahertz"],
  mbps: ["megabits per second", "megabits per second"],
  gbps: ["gigabits per second", "gigabits per second"],
};

function expandEnglishNumbersAndUnits(text: string): string {
  // Only verbalize into English if the text is predominantly Latin/English (skip pure Japanese/CJK replies)
  const latinCount = (text.match(/[A-Za-z]/g) ?? []).length;
  const cjkCount = (text.match(/[\u3040-\u30ff\u4e00-\u9fff]/g) ?? []).length;
  if (latinCount < cjkCount) {
    return text;
  }

  let out = text;
  // Separate hyphenated model version tokens like "claude-haiku-5.5" -> "claude haiku 5.5"
  out = out.replace(/([A-Za-z])-(\d+(?:\.\d+)?)\b/g, "$1 $2");
  // Separate trailing digits attached to words like "Qwen3" -> "Qwen 3", "VoxCPM2" -> "VoxCPM 2"
  out = out.replace(/([A-Za-z]{2,})(\d+)\b/g, "$1 $2");
  // Expand percentage: "15.6%" -> "fifteen point six percent"
  out = out.replace(/\b(\d{1,6}(?:\.\d+)?)%/g, (_m, num: string) => `${numberStringToEnglish(num)} percent`);
  // Expand numbers followed by technical units: "500 ms", "3.5s", "48 kHz", "1.5 GB"
  out = out.replace(
    /\b(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*(ms|secs?|s|kb|mb|gb|tb|khz|mhz|ghz|hz|mbps|gbps)\b/gi,
    (_m, num: string, unitRaw: string) => {
      const entry = SPEECH_UNIT_MAP[unitRaw.toLowerCase()];
      if (!entry) return `${numberStringToEnglish(num)} ${unitRaw}`;
      const numeric = Number(num.replace(/,/g, ""));
      const unitWord = numeric === 1 ? entry[0] : entry[1];
      return `${numberStringToEnglish(num)} ${unitWord}`;
    },
  );
  // Expand remaining standalone decimals & integers (< 1,000,000) so bilingual VoxCPM2 reads them in English
  out = out.replace(/\b(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{1,6}(?:\.\d+)?)\b/g, (num) =>
    numberStringToEnglish(num),
  );
  return out;
}

/**
 * Converts a Markdown Discord reply into clean, natural spoken text for TTS.
 * Strips code blocks, links, custom Discord emojis, and formatting symbols.
 */
export function prepareTextForSpeech(markdown: string, maxChars = 650): string {
  let text = markdown;
  // Replace fenced code blocks with a brief spoken cue
  text = text.replace(/```[\s\S]*?```/g, " I posted the code block in chat. ");
  // Remove Markdown tables (piped rows + separator rows)
  text = text.replace(/(?:^|\n)\|[^\n]+\|\s*\n\|[\s:|-]+\|(?:\s*\n\|[^\n]+\|)*/g, " I posted the table in chat. ");
  // Replace custom Discord emojis <:name:id> / <a:name:id> and user/channel mentions
  text = text.replace(/<a?:[^:>]+:\d+>/g, "");
  text = text.replace(/<@!?\d+>|<@&\d+>|<#\d+>/g, "");
  // Convert markdown links [label](url) -> label, and strip raw URLs
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  text = text.replace(/https?:\/\/\S+/g, "");
  // Strip inline formatting while keeping readable text
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/~~([^~]+)~~/g, "$1");
  text = text.replace(/(^|[^\w*])\*([^*]+)\*(?!\*)/g, "$1$2");
  text = text.replace(/^#{1,6}\s+/gm, "");
  text = text.replace(/^-#\s*/gm, "");
  text = text.replace(/^\s*[-*•]\s+/gm, "");
  text = text.replace(/\s*[—–]\s*/g, ", ");
  text = text.replace(/\r?\n+/g, ". ");
  text = text.replace(/\.\s*\./g, ".");
  // Expand raw English numbers/units so bilingual TTS never slips into Chinese
  text = expandEnglishNumbersAndUnits(text);
  // Pure English phonetic respelling so VoxCPM2 pronounces "Teto" as "Teh-to" instead of "Ti-to"
  text = text.replace(/\bteto\b/gi, "Tetto");
  text = text.replace(/\s+/g, " ").trim();

  if (text.length <= maxChars) {
    return text;
  }
  const slice = text.slice(0, maxChars);
  const lastSentence = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
  if (lastSentence >= Math.floor(maxChars * 0.45)) {
    return `${slice.slice(0, lastSentence + 1)} Check chat for the full details.`;
  }
  return `${slice.trim()}... Check chat for the full details.`;
}

export async function transcribeWavBuffer(
  wavBuf: Buffer,
  options: {
    asrUrl?: string;
    asrModel?: string;
    asrPrompt?: string;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  } = {},
): Promise<{ text: string; language: string | null }> {
  const asrUrl = (options.asrUrl ?? DEFAULT_ASR_URL).trim();
  const asrModel = (options.asrModel ?? DEFAULT_ASR_MODEL).trim() || DEFAULT_ASR_MODEL;
  const asrPrompt = (options.asrPrompt ?? "").trim();
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? DEFAULT_ASR_TIMEOUT_MS);
  const fetchFn = options.fetchFn ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    const form = new FormData();
    form.append("model", asrModel);
    // Pass `prompt` whenever explicitly provided (including empty "") so local Qwen3-ASR uses no
    // hotword bias instead of falling back to any container default.
    if (options.asrPrompt !== undefined) {
      form.append("prompt", asrPrompt);
    }
    form.append("file", new Blob([new Uint8Array(wavBuf)], { type: "audio/wav" }), "vc-utterance.wav");

    const res = await fetchFn(asrUrl, {
      method: "POST",
      body: form,
      signal: controller.signal,
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`ASR HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 140)}` : ""}`);
    }
    const rawResp = await res.text();
    let rawText = rawResp;
    try {
      const parsedJson = JSON.parse(rawResp) as { text?: unknown };
      if (typeof parsedJson.text === "string") {
        rawText = parsedJson.text;
      }
    } catch {
      // Plain text fallback
    }
    return parseAsrTranscript(rawText);
  } finally {
    clearTimeout(timer);
  }
}

export async function synthesizeSpeechWav(
  text: string,
  options: {
    ttsUrl?: string;
    ttsModel?: string;
    ttsVoice?: string;
    ttsInstructions?: string;
    ttsRefAudioBase64?: string;
    ttsRefText?: string;
    ttsSpeed?: number;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  } = {},
): Promise<Buffer> {
  const ttsUrl = (options.ttsUrl ?? DEFAULT_TTS_URL).trim();
  if (!ttsUrl) {
    throw new Error("No OpenAI-compatible TTS URL configured");
  }
  const ttsModel = (options.ttsModel ?? DEFAULT_TTS_MODEL).trim() || DEFAULT_TTS_MODEL;
  const ttsVoice = (options.ttsVoice ?? DEFAULT_TTS_VOICE).trim() || DEFAULT_TTS_VOICE;
  const ttsInstructions = (options.ttsInstructions ?? DEFAULT_TTS_INSTRUCTIONS).trim();
  const ttsRefAudioBase64 = options.ttsRefAudioBase64?.trim() || "";
  const ttsRefText = options.ttsRefText?.trim() || "";
  const ttsSpeed = options.ttsSpeed;
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS);
  const fetchFn = options.fetchFn ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    const payload: Record<string, unknown> = {
      model: ttsModel,
      input: text,
      response_format: "wav",
    };
    if (typeof ttsSpeed === "number" && Number.isFinite(ttsSpeed) && ttsSpeed > 0) {
      payload.speed = ttsSpeed;
    }
    if (ttsRefAudioBase64) {
      payload.ref_audio = ttsRefAudioBase64;
      if (ttsRefText) {
        payload.ref_text = ttsRefText;
      }
    } else if (ttsInstructions) {
      payload.instructions = ttsInstructions;
      payload.instruct = ttsInstructions;
      if (ttsModel !== "omnivoice") {
        payload.voice = ttsVoice;
      }
    } else {
      payload.voice = ttsVoice;
    }

    const res = await fetchFn(ttsUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`TTS HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 140)}` : ""}`);
    }
    const wav = Buffer.from(await res.arrayBuffer());
    if (wav.byteLength < 44) {
      throw new Error(`TTS returned empty/invalid audio (${wav.byteLength} bytes)`);
    }
    return wav;
  } finally {
    clearTimeout(timer);
  }
}

export class DiscordVoiceManager {
  private readonly enabled: boolean;
  private readonly allowedUserIds: Set<string>;
  private readonly asrUrl: string;
  private readonly asrFallbackUrl: string;
  private readonly asrModel: string;
  private readonly asrHotwords: string;
  private readonly asrTimeoutMs: number;
  private readonly ttsProvider: TtsProvider;
  private readonly elvenreaderUrl: string;
  private readonly elvenreaderToken: string;
  private elvenreaderVoice: string;
  private readonly elvenreaderDelivery: string;
  private readonly ttsUrl: string;
  private readonly ttsModel: string;
  private ttsVoice: string;
  private readonly ttsInstructions: string;
  private readonly ttsRefAudioBase64: string;
  private readonly ttsRefText: string;
  private readonly ttsSpeed: number;
  private readonly ttsTimeoutMs: number;
  private readonly silenceMs: number;
  private readonly speakRepliesDefault: boolean;
  private readonly acousticWakeWordEnabled: boolean;
  private readonly acousticWakeWordThreshold: number;
  private wakeWordEngine: OpenWakeWordEngine | null = null;
  private wakeWordInitPromise: Promise<OpenWakeWordEngine | null> | null = null;
  private lastTtsWarmUpAtMs = 0;
  private readonly ttsCacheDir: string | null;
  private readonly ttsMemCache = new Map<string, Buffer>();
  private readonly prewarmQueue: string[] = [];
  private readonly prewarmQueuedKeys = new Set<string>();
  private prewarmingNow = false;
  private debugRecordEnabled: boolean;
  private readonly debugRecordDir: string | null;
  private readonly recentRecordings: VoiceDebugRecording[] = [];
  private readonly fetchFn: typeof fetch;
  private readonly onTranscribeState?: (event: VoiceTranscribeStateEvent) => void;
  private readonly onNoWakeAudio?: (event: VoiceNoWakeAudioEvent) => void;
  private readonly isFollowupActive?: (guildId: string, userId: string) => boolean;
  private readonly onTranscript?: (event: VoiceTranscriptEvent) => void;
  private readonly onLeave?: (guildId: string) => void;
  private readonly onLog?: (message: string) => void;

  private readonly sessions = new Map<string, GuildVoiceSession>();
  private disposed = false;

  constructor(options: DiscordVoiceManagerOptions) {
    this.enabled = options.enabled ?? true;
    this.allowedUserIds = new Set(options.allowedUserIds);
    this.asrUrl = (options.asrUrl ?? DEFAULT_ASR_URL).trim();
    this.asrFallbackUrl = (options.asrFallbackUrl ?? DEFAULT_ASR_FALLBACK_URL).trim();
    this.asrModel = (options.asrModel ?? DEFAULT_ASR_MODEL).trim() || DEFAULT_ASR_MODEL;
    this.asrHotwords = (options.asrHotwords ?? DEFAULT_ASR_HOTWORDS).trim();
    this.asrTimeoutMs = options.asrTimeoutMs ?? DEFAULT_ASR_TIMEOUT_MS;
    this.elvenreaderUrl = (options.elvenreaderUrl ?? DEFAULT_ELVENREADER_TTS_URL).trim();
    this.elvenreaderToken = (options.elvenreaderToken ?? "").trim();
    this.elvenreaderVoice = (options.elvenreaderVoice ?? DEFAULT_ELVENREADER_VOICE_ID).trim();
    this.elvenreaderDelivery = (options.elvenreaderDelivery ?? "").trim();
    const requestedProvider = options.ttsProvider ?? DEFAULT_TTS_PROVIDER;
    this.ttsProvider =
      requestedProvider === "elvenreader" && this.elvenreaderToken ? "elvenreader" : "openai";
    this.ttsUrl = (options.ttsUrl ?? DEFAULT_TTS_URL).trim();
    this.ttsModel =
      (options.ttsModel ?? (this.ttsProvider === "elvenreader" ? "voxcpm" : "omnivoice")).trim() ||
      DEFAULT_TTS_MODEL;
    this.ttsVoice =
      (options.ttsVoice ?? (this.ttsProvider === "elvenreader" ? this.elvenreaderVoice : DEFAULT_TTS_VOICE)).trim() ||
      DEFAULT_TTS_VOICE;
    this.ttsInstructions =
      options.ttsInstructions !== undefined
        ? options.ttsInstructions.trim()
        : DEFAULT_TTS_INSTRUCTIONS;
    let loadedRefB64 = "";
    if (options.ttsRefAudioPath && existsSync(options.ttsRefAudioPath)) {
      try {
        loadedRefB64 = readFileSync(options.ttsRefAudioPath).toString("base64");
      } catch {
        loadedRefB64 = "";
      }
    }
    this.ttsRefAudioBase64 = loadedRefB64;
    this.ttsRefText = (options.ttsRefText ?? "").trim();
    this.ttsSpeed =
      typeof options.ttsSpeed === "number" && Number.isFinite(options.ttsSpeed) && options.ttsSpeed > 0
        ? options.ttsSpeed
        : DEFAULT_TTS_SPEED;
    this.ttsTimeoutMs = options.ttsTimeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;
    this.silenceMs = Math.max(150, options.silenceMs ?? DEFAULT_VOICE_SILENCE_MS);
    this.speakRepliesDefault = options.speakRepliesDefault ?? true;
    this.acousticWakeWordEnabled = options.acousticWakeWordEnabled ?? false;
    this.acousticWakeWordThreshold =
      typeof options.acousticWakeWordThreshold === "number" &&
      Number.isFinite(options.acousticWakeWordThreshold) &&
      options.acousticWakeWordThreshold > 0 &&
      options.acousticWakeWordThreshold < 1
        ? options.acousticWakeWordThreshold
        : DEFAULT_WAKEWORD_THRESHOLD;
    this.ttsCacheDir = options.ttsCacheDir?.trim() || null;
    this.debugRecordEnabled = options.debugRecordEnabled ?? true;
    this.debugRecordDir = options.debugRecordDir?.trim() || null;
    this.fetchFn = options.fetchFn ?? fetch;
    this.onTranscribeState = options.onTranscribeState;
    this.onNoWakeAudio = options.onNoWakeAudio;
    this.isFollowupActive = options.isFollowupActive;
    this.onTranscript = options.onTranscript;
    this.onLeave = options.onLeave;
    this.onLog = options.onLog;

    // Pre-load openWakeWord ONNX sessions at startup so first VC join has 0ms model-load lag.
    if (this.enabled && this.acousticWakeWordEnabled) {
      void this.ensureWakeWordEngine();
    }
  }

  private saveDebugRecording(
    kind: VoiceDebugRecording["kind"],
    wavBuf: Buffer,
    text: string,
    tag?: string,
  ): void {
    if (!this.debugRecordEnabled || !this.debugRecordDir) {
      return;
    }
    try {
      mkdirSync(this.debugRecordDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const safeTag = tag ? `_${tag.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20)}` : "";
      const filename = `${ts}_${kind}${safeTag}.wav`;
      const filePath = path.join(this.debugRecordDir, filename);
      writeFileSync(filePath, wavBuf);
      this.recentRecordings.push({
        kind,
        filename,
        filePath,
        text: text.slice(0, 180),
        timestamp: new Date().toISOString(),
        bytes: wavBuf.byteLength,
      });
      const isMiss = kind === "ww_miss";
      const maxFiles = isMiss ? MAX_MISSED_WAKE_RECORDING_FILES : MAX_DEBUG_RECORDING_FILES;
      const sameQuota = this.recentRecordings.filter((r) => (r.kind === "ww_miss") === isMiss);
      if (sameQuota.length > maxFiles) {
        this.recentRecordings.splice(this.recentRecordings.indexOf(sameQuota[0]), 1);
      }
      const wavFiles = readdirSync(this.debugRecordDir)
        .filter((f) => f.endsWith(".wav") && f.includes("_ww_miss") === isMiss)
        .map((f) => ({
          name: f,
          full: path.join(this.debugRecordDir!, f),
          mtime: statSync(path.join(this.debugRecordDir!, f)).mtimeMs,
        }))
        .sort((a, b) => b.mtime - a.mtime);
      for (const stale of wavFiles.slice(maxFiles)) {
        try {
          unlinkSync(stale.full);
        } catch {
          // Ignore prune errors
        }
      }
    } catch (err) {
      this.log(`Debug recording write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  setDebugRecording(enabled: boolean): boolean {
    this.debugRecordEnabled = enabled;
    return this.debugRecordEnabled;
  }

  setVoiceId(voiceId: string): string {
    const trimmed = voiceId.trim();
    if (!trimmed) {
      throw new Error("Voice ID must not be empty.");
    }
    this.elvenreaderVoice = trimmed;
    this.ttsVoice = trimmed;
    this.log(`Switched active TTS voice to ${trimmed}`);
    return trimmed;
  }

  getRecentRecordings(limit = 4): VoiceDebugRecording[] {
    const safeLimit = Math.max(1, Math.min(8, Math.floor(limit)));
    if (this.recentRecordings.length > 0) {
      return this.recentRecordings
        .filter((r) => existsSync(r.filePath))
        .slice(-safeLimit)
        .reverse();
    }
    if (!this.debugRecordDir || !existsSync(this.debugRecordDir)) {
      return [];
    }
    try {
      return readdirSync(this.debugRecordDir)
        .filter((f) => f.endsWith(".wav"))
        .map((f) => {
          const full = path.join(this.debugRecordDir!, f);
          const st = statSync(full);
          const kind: VoiceDebugRecording["kind"] = f.includes("tts_pcm48k")
            ? "tts_pcm48k"
            : f.includes("asr_in")
              ? "asr_in"
              : f.includes("ww_miss")
                ? "ww_miss"
                : f.includes("ww_trigger")
                  ? "ww_trigger"
                  : "tts_raw";
          return {
            kind,
            filename: f,
            filePath: full,
            text: "",
            timestamp: new Date(st.mtimeMs).toISOString(),
            bytes: st.size,
            mtime: st.mtimeMs,
          };
        })
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, safeLimit)
        .map(({ mtime: _m, ...rest }) => rest);
    } catch {
      return [];
    }
  }

  private ttsCacheKey(cleanText: string): string {
    const voiceTag =
      this.ttsProvider === "elvenreader"
        ? `elvenreader|${this.elvenreaderVoice}|${this.elvenreaderDelivery}`
        : `openai|${this.ttsModel}|${this.ttsVoice}|${this.ttsInstructions}|${this.ttsSpeed}`;
    return createHash("sha256").update(`${voiceTag}|${cleanText}`).digest("hex").slice(0, 24);
  }

  private getCachedPcm48k(cleanText: string): Buffer | null {
    if (!this.ttsCacheDir || cleanText.length > 260) {
      return null;
    }
    const key = this.ttsCacheKey(cleanText);
    const inMem = this.ttsMemCache.get(key);
    if (inMem) {
      return inMem;
    }
    const filePath = path.join(this.ttsCacheDir, `${key}.pcm`);
    if (!existsSync(filePath)) {
      return null;
    }
    try {
      const pcm = readFileSync(filePath);
      if (pcm.byteLength < 100) return null;
      this.rememberInMemCache(key, pcm);
      return pcm;
    } catch {
      return null;
    }
  }

  private rememberInMemCache(key: string, pcm: Buffer): void {
    this.ttsMemCache.set(key, pcm);
    if (this.ttsMemCache.size > 128) {
      const oldest = this.ttsMemCache.keys().next().value;
      if (oldest) this.ttsMemCache.delete(oldest);
    }
  }

  private putCachedPcm48k(cleanText: string, pcm48kStereo: Buffer): void {
    if (!this.ttsCacheDir || cleanText.length > 260 || pcm48kStereo.byteLength < 100) {
      return;
    }
    const key = this.ttsCacheKey(cleanText);
    this.rememberInMemCache(key, pcm48kStereo);
    try {
      mkdirSync(this.ttsCacheDir, { recursive: true });
      const filePath = path.join(this.ttsCacheDir, `${key}.pcm`);
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      writeFileSync(tmpPath, pcm48kStereo);
      renameSync(tmpPath, filePath);
    } catch (err) {
      this.log(`TTS cache write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Lazily pre-synthesizes and caches phrases in the background (one at a time, yielding
   * whenever any guild is actively speaking so live replies stay unblocked).
   */
  prewarmPhrases(rawTexts: readonly string[]): { queued: number; already_cached: number } {
    if (!this.ttsCacheDir || this.disposed) {
      return { queued: 0, already_cached: 0 };
    }
    let queued = 0;
    let alreadyCached = 0;
    for (const raw of rawTexts) {
      const clean = prepareTextForSpeech(raw);
      if (!clean || clean.length > 260) continue;
      if (this.getCachedPcm48k(clean)) {
        alreadyCached += 1;
        continue;
      }
      const key = this.ttsCacheKey(clean);
      if (this.prewarmQueuedKeys.has(key)) continue;
      this.prewarmQueuedKeys.add(key);
      this.prewarmQueue.push(clean);
      queued += 1;
    }
    if (queued > 0 && !this.prewarmingNow) {
      void this.drainPrewarmQueue();
    }
    return { queued, already_cached: alreadyCached };
  }

  private isAnyGuildSpeaking(): boolean {
    for (const s of this.sessions.values()) {
      if (!s.destroyed && (s.speakingNow || s.speechQueue.length > 0)) {
        return true;
      }
    }
    return false;
  }

  private async synthesizePcm48kForCache(cleanText: string): Promise<Buffer | null> {
    if (this.ttsProvider === "elvenreader" && this.elvenreaderToken) {
      const payload: Record<string, unknown> = {
        text: cleanText,
        voice: this.elvenreaderVoice,
        cache: true,
        sentence_pause_ms: 0,
        format: "pcm",
      };
      if (this.elvenreaderDelivery) {
        payload.delivery = this.elvenreaderDelivery;
      }
      const res = await this.fetchFn(this.elvenreaderUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.elvenreaderToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.ttsTimeoutMs),
      });
      if (!res.ok) {
        throw new Error(`ElvenReader prewarm HTTP ${res.status}`);
      }
      const sr = Number(res.headers.get("x-sample-rate") || "48000") || DISCORD_SAMPLE_RATE;
      const mono = Buffer.from(await res.arrayBuffer());
      const evenLen = mono.length - (mono.length % 2);
      if (evenLen <= 0) return null;
      return pcm16MonoTo48kStereo(mono.subarray(0, evenLen), sr);
    }

    if (!this.ttsUrl) {
      return null;
    }

    const wav = await synthesizeSpeechWav(cleanText, {
      ttsUrl: this.ttsUrl,
      ttsModel: this.ttsModel,
      ttsVoice: this.ttsVoice,
      ttsInstructions: this.ttsInstructions,
      ttsRefAudioBase64: this.ttsRefAudioBase64 || undefined,
      ttsRefText: this.ttsRefText || undefined,
      ttsSpeed: this.ttsSpeed,
      timeoutMs: this.ttsTimeoutMs,
      fetchFn: this.fetchFn,
    });
    return wavToPcm48kStereo(wav);
  }

  private async drainPrewarmQueue(): Promise<void> {
    if (this.prewarmingNow || this.disposed) return;
    this.prewarmingNow = true;
    try {
      while (!this.disposed && this.prewarmQueue.length > 0) {
        // Yield politely while a live voice reply is actively playing
        if (this.isAnyGuildSpeaking()) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
        const text = this.prewarmQueue.shift()!;
        const key = this.ttsCacheKey(text);
        this.prewarmQueuedKeys.delete(key);
        if (this.getCachedPcm48k(text)) {
          continue;
        }
        const t0 = Date.now();
        try {
          const pcm = await this.synthesizePcm48kForCache(text);
          if (pcm && pcm.byteLength >= 100) {
            this.putCachedPcm48k(text, pcm);
            this.log(`TTS cached "${text.slice(0, 60)}" (${Math.round(pcm.byteLength / 1024)}KB, ${Date.now() - t0}ms)`);
          }
        } catch (err) {
          this.log(`TTS prewarm failed for "${text.slice(0, 50)}": ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      this.prewarmingNow = false;
    }
  }

  private log(message: string): void {
    this.onLog?.(`[voice] ${message}`);
  }

  getStatus(): VoiceManagerStatus {
    return {
      enabled: this.enabled,
      connected_guilds: this.sessions.size,
      asr_model: this.asrModel,
      tts_model: this.ttsModel,
      tts_voice: this.ttsVoice,
      debug_recording: this.debugRecordEnabled,
      debug_dir: this.debugRecordDir,
      recent_recordings: this.getRecentRecordings(8).length,
      sessions: Array.from(this.sessions.values()).map((s) => ({
        guild_id: s.guildId,
        voice_channel_id: s.voiceChannelId,
        text_channel_id: s.textChannelId,
        state: s.connection.state.status,
        speaking: s.speakingNow,
        speak_replies: s.speakReplies,
        active_listeners: s.activeStreams.size,
        utterances_transcribed: s.utterancesTranscribed,
        last_transcript_at: s.lastTranscriptAt,
        last_error: s.lastError,
      })),
    };
  }

  getSessionStatus(guildId: string): VoiceSessionStatus | null {
    return this.getStatus().sessions.find((s) => s.guild_id === guildId) ?? null;
  }

  isConnected(guildId: string): boolean {
    const s = this.sessions.get(guildId);
    return Boolean(s && !s.destroyed);
  }

  setSpeakReplies(guildId: string, enabled: boolean): boolean {
    const session = this.sessions.get(guildId);
    if (!session || session.destroyed) {
      return false;
    }
    session.speakReplies = enabled;
    if (!enabled) {
      this.stopSpeaking(guildId);
    }
    return true;
  }

  async warmUpBeforeJoin(): Promise<void> {
    if (!this.enabled || this.disposed) {
      return;
    }
    await Promise.all([
      this.ensureWakeWordEngine().catch(() => null),
      this.warmUpTts().catch(() => undefined),
    ]);
  }

  async join(options: {
    guildId: string;
    channelId: string;
    textChannelId: string;
    adapterCreator: DiscordGatewayAdapterCreator;
  }): Promise<VoiceSessionStatus> {
    if (!this.enabled) {
      throw new Error("Discord voice channel support is disabled in configuration.");
    }
    if (this.disposed) {
      throw new Error("Voice manager has been disposed.");
    }

    const existing = this.sessions.get(options.guildId);
    if (existing && !existing.destroyed) {
      if (existing.voiceChannelId === options.channelId) {
        existing.textChannelId = options.textChannelId;
        return this.getSessionStatus(options.guildId)!;
      }
      this.leave(options.guildId);
    }

    this.log(`Joining voice channel ${options.channelId} in guild ${options.guildId}...`);
    const connection = joinVoiceChannel({
      channelId: options.channelId,
      guildId: options.guildId,
      adapterCreator: options.adapterCreator,
      selfDeaf: false,
      selfMute: false,
    });

    const player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
        // Default is 5 frames (100ms), which kills streaming TTS whenever a model
        // pauses >100ms between chunk #1 (often ~50ms) and chunk #2 (~500ms later).
        maxMissedFrames: 150,
      },
    });
    connection.subscribe(player);

    const session: GuildVoiceSession = {
      guildId: options.guildId,
      voiceChannelId: options.channelId,
      textChannelId: options.textChannelId,
      connection,
      player,
      speakReplies: this.speakRepliesDefault,
      activeStreams: new Set(),
      listenerCleanups: new Map(),
      speechQueue: [],
      activeTtsAbort: null,
      speakingNow: false,
      utterancesTranscribed: 0,
      lastTranscriptAt: null,
      lastError: null,
      destroyed: false,
    };
    this.sessions.set(options.guildId, session);

    player.on("error", (err) => {
      session.lastError = err.message;
      this.log(`AudioPlayer error in guild ${options.guildId}: ${err.message}`);
    });

    connection.on("error", (err) => {
      session.lastError = err.message;
      this.log(`VoiceConnection error in guild ${options.guildId}: ${err.message}`);
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (session.destroyed) return;
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, VOICE_RECONNECT_GRACE_MS),
          entersState(connection, VoiceConnectionStatus.Connecting, VOICE_RECONNECT_GRACE_MS),
        ]);
      } catch {
        this.log(`Voice connection lost in guild ${options.guildId}; cleaning up.`);
        this.leave(options.guildId);
      }
    });

    // Pre-warm TTS if not already warmed right before join (e.g. direct MCP join_voice_channel call)
    if (Date.now() - this.lastTtsWarmUpAtMs > 30_000) {
      void this.warmUpTts();
    }

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, VOICE_JOIN_TIMEOUT_MS);
    } catch (err) {
      this.leave(options.guildId);
      throw new Error(
        `Failed to connect to voice channel <#${options.channelId}> within ${Math.round(
          VOICE_JOIN_TIMEOUT_MS / 1000,
        )}s: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.attachReceiver(session);
    this.log(`Connected and listening in voice channel ${options.channelId} (guild ${options.guildId}).`);
    return this.getSessionStatus(options.guildId)!;
  }

  private ensureWakeWordEngine(): Promise<OpenWakeWordEngine | null> {
    if (!this.acousticWakeWordEnabled) {
      return Promise.resolve(null);
    }
    if (this.wakeWordEngine) {
      return Promise.resolve(this.wakeWordEngine);
    }
    if (this.wakeWordInitPromise) {
      return this.wakeWordInitPromise;
    }
    if (!hasWakeWordModels()) {
      this.log("No wake-word model (assets/wakeword/hey_teto.onnx, or run `npm run setup` for .data/vendor/openwakeword); listening for the wake word in speech recognition text instead. See the README to train one.");
      return Promise.resolve(null);
    }
    this.wakeWordInitPromise = OpenWakeWordEngine.create({
      threshold: this.acousticWakeWordThreshold,
    })
      .then((engine) => {
        this.wakeWordEngine = engine;
        this.log(
          `Loaded local openWakeWord ONNX detector ("Hey Teto", threshold=${engine.threshold.toFixed(2)}, CPU ~1ms/frame).`,
        );
        return engine;
      })
      .catch((err) => {
        this.log(
          `Failed to load openWakeWord ONNX detector (${err instanceof Error ? err.message : String(err)}); using ASR fallback.`,
        );
        this.wakeWordInitPromise = null;
        return null;
      });
    return this.wakeWordInitPromise;
  }

  private async warmUpTts(): Promise<void> {
    if (this.disposed) return;
    if (this.ttsProvider === "elvenreader") {
      if (!this.elvenreaderToken) {
        this.log(`Using persistent ElvenReader VoxCPM2 streaming TTS (voice=${this.elvenreaderVoice})`);
        return;
      }
      const t0 = Date.now();
      const abortController = new AbortController();
      const timer = setTimeout(() => abortController.abort(), 15_000);
      timer.unref();
      try {
        const payload: Record<string, unknown> = {
          text: "Ready.",
          voice: this.elvenreaderVoice,
          cache: false,
          sentence_pause_ms: 0,
          format: "pcm",
        };
        if (this.elvenreaderDelivery) {
          payload.delivery = this.elvenreaderDelivery;
        }
        const res = await this.fetchFn(this.elvenreaderUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.elvenreaderToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: abortController.signal,
        });
        if (res.ok) {
          await res.arrayBuffer();
          this.lastTtsWarmUpAtMs = Date.now();
          this.log(
            `ElvenReader VoxCPM2 pre-warmed/unparked (voice=${this.elvenreaderVoice}, ${Date.now() - t0}ms)`,
          );
        } else {
          this.log(`ElvenReader pre-warm HTTP ${res.status}`);
        }
      } catch (err) {
        this.log(
          `ElvenReader pre-warm skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        clearTimeout(timer);
      }
      return;
    }
    if (!this.ttsUrl) return;
    const t0 = Date.now();
    try {
      await synthesizeSpeechWav("Ready.", {
        ttsUrl: this.ttsUrl,
        ttsModel: this.ttsModel,
        ttsVoice: this.ttsVoice,
        ttsInstructions: this.ttsInstructions,
        ttsRefAudioBase64: this.ttsRefAudioBase64 || undefined,
        ttsRefText: this.ttsRefText || undefined,
        ttsSpeed: this.ttsSpeed,
        timeoutMs: this.ttsTimeoutMs,
        fetchFn: this.fetchFn,
      });
      this.log(`TTS pre-warmed (${this.ttsModel}, ${Date.now() - t0}ms)`);
    } catch (err) {
      this.log(`TTS pre-warm skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  leave(guildId: string): boolean {
    const session = this.sessions.get(guildId);
    if (!session) {
      return false;
    }
    session.destroyed = true;
    this.sessions.delete(guildId);
    if (session.listenerCleanups) {
      for (const cleanup of session.listenerCleanups.values()) {
        try {
          cleanup();
        } catch {
          // Ignore cleanup errors
        }
      }
      session.listenerCleanups.clear();
    }
    session.activeStreams?.clear();
    this.stopSpeakingSession(session);
    try {
      session.connection.destroy();
    } catch {
      // Ignore already-destroyed errors
    }
    this.log(`Left voice channel ${session.voiceChannelId} (guild ${guildId}).`);
    try {
      this.onLeave?.(guildId);
    } catch {
      // Ignore onLeave listener errors
    }
    return true;
  }

  stopSpeaking(guildId?: string): void {
    if (guildId) {
      const session = this.sessions.get(guildId);
      if (session) {
        this.stopSpeakingSession(session);
      }
      return;
    }
    for (const session of this.sessions.values()) {
      this.stopSpeakingSession(session);
    }
  }

  private stopSpeakingSession(session: GuildVoiceSession): void {
    const queued = session.speechQueue.splice(0, session.speechQueue.length);
    for (const item of queued) {
      try {
        item.onStage?.("done");
      } catch {
        // Ignore callback errors
      }
      item.resolve();
    }
    if (session.activeTtsAbort) {
      session.activeTtsAbort.abort(STOP_ABORT_REASON);
      session.activeTtsAbort = null;
    }
    session.speakingNow = false;
    try {
      session.player.stop(true);
    } catch {
      // Ignore player stop errors
    }
  }

  async speak(
    guildId: string,
    rawText: string,
    options: { force?: boolean; interrupt?: boolean; onStage?: (stage: VoiceSpeakStage) => void } = {},
  ): Promise<boolean> {
    const session = this.sessions.get(guildId);
    if (!session || session.destroyed) {
      return false;
    }
    if (!options.force && !session.speakReplies) {
      return false;
    }
    const cleanText = prepareTextForSpeech(rawText);
    if (!cleanText) {
      return false;
    }

    if (options.interrupt) {
      this.stopSpeakingSession(session);
    }

    const emitStage = options.onStage
      ? (stage: VoiceSpeakStage) => {
          try {
            options.onStage?.(stage);
          } catch {
            // Ignore stage listener errors
          }
        }
      : undefined;

    const promises: Promise<void>[] = [];
    if (this.ttsProvider === "elvenreader") {
      // Short replies stream as one request; longer replies split at sentence/clause boundaries
      // (<= 200 chars) with a natural 180ms pause so VoxCPM2 never accelerates its cadence.
      const chunks = cleanText.length > 200 ? splitSpeechChunks(cleanText, 200) : [cleanText];
      for (let i = 0; i < chunks.length; i += 1) {
        const chunkText = chunks[i];
        const isFirst = i === 0;
        const isLast = i === chunks.length - 1;
        const chunkStage = emitStage
          ? (stage: VoiceSpeakStage) => {
              if (stage === "generating" && isFirst) emitStage("generating");
              if (stage === "speaking" && isFirst) emitStage("speaking");
              if (stage === "done" && isLast) emitStage("done");
            }
          : undefined;
        promises.push(
          new Promise<void>((resolve, reject) => {
            session.speechQueue.push({
              text: chunkText,
              sentencePauseMs: isLast ? 0 : 180,
              onStage: chunkStage,
              resolve,
              reject,
            });
          }),
        );
      }
    } else if (!this.ttsUrl) {
      this.log(`TTS skipped in guild ${guildId}: no TTS backend configured`);
      return false;
    } else {
      const chunks = splitSpeechChunks(cleanText);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunkText = chunks[i];
        const isFirst = i === 0;
        const isLast = i === chunks.length - 1;
        const cached = this.getCachedPcm48k(chunkText);
        if (isFirst && !cached) {
          emitStage?.("generating");
        }
        const wavPromise = cached
          ? undefined
          : synthesizeSpeechWav(chunkText, {
              ttsUrl: this.ttsUrl,
              ttsModel: this.ttsModel,
              ttsVoice: this.ttsVoice,
              ttsInstructions: this.ttsInstructions,
              ttsRefAudioBase64: this.ttsRefAudioBase64 || undefined,
              ttsRefText: this.ttsRefText || undefined,
              ttsSpeed: this.ttsSpeed,
              timeoutMs: this.ttsTimeoutMs,
              fetchFn: this.fetchFn,
            });
        wavPromise?.catch(() => {});
        const chunkStage = emitStage
          ? (stage: VoiceSpeakStage) => {
              if (stage === "generating" && isFirst) emitStage("generating");
              if (stage === "speaking" && isFirst) emitStage("speaking");
              if (stage === "done" && isLast) emitStage("done");
            }
          : undefined;
        promises.push(
          new Promise<void>((resolve, reject) => {
            session.speechQueue.push({
              text: chunkText,
              wavPromise,
              onStage: chunkStage,
              resolve,
              reject,
            });
          }),
        );
      }
    }

    if (!session.speakingNow) {
      void this.drainSpeechQueue(session);
    }
    await Promise.all(promises);
    return true;
  }

  private async playElvenReaderStream(
    session: GuildVoiceSession,
    text: string,
    onStage?: (stage: VoiceSpeakStage) => void,
    sentencePauseMs = 0,
  ): Promise<void> {
    const startedAt = Date.now();
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), this.ttsTimeoutMs);
    timer.unref();
    session.activeTtsAbort = abortController;
    onStage?.("generating");

    const payload: Record<string, unknown> = {
      text,
      voice: this.elvenreaderVoice,
      cache: false,
      sentence_pause_ms: sentencePauseMs,
      format: "pcm",
    };
    if (this.elvenreaderDelivery) {
      payload.delivery = this.elvenreaderDelivery;
    }

    try {
      let res: Response;
      try {
        res = await this.fetchFn(this.elvenreaderUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.elvenreaderToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: abortController.signal,
        });
      } catch (err) {
        if (abortController.signal.aborted && abortController.signal.reason === STOP_ABORT_REASON) {
          return;
        }
        throw err;
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new Error(`ElvenReader TTS HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 140)}` : ""}`);
      }
      if (!res.body) {
        throw new Error("ElvenReader TTS returned no response stream");
      }

      const sr = Number(res.headers.get("x-sample-rate") || "48000") || DISCORD_SAMPLE_RATE;
      const engine = res.headers.get("x-engine") || "voxcpm";
      const pcmOut = new PassThrough({ highWaterMark: 4 * 1024 * 1024 });
      const recordedChunks: Buffer[] = [];
      const prebufferChunks: Buffer[] = [];
      let prebufferBytes = 0;
      // Hold ~250ms of 48kHz stereo PCM (48,000 B) before starting AudioPlayer so a tiny
      // chunk #1 (~50ms) followed by a ~500ms chunk #2 gap never starves playback.
      const STREAM_PREBUFFER_BYTES = (DISCORD_SAMPLE_RATE * DISCORD_CHANNELS * 2) / 4;
      let totalStereoBytes = 0;
      let startedPlayback = false;
      let carry: Buffer | null = null;
      let ttfaMs = 0;

      const startPlaybackNow = () => {
        if (startedPlayback || prebufferBytes === 0) return;
        startedPlayback = true;
        ttfaMs = Date.now() - startedAt;
        for (const chunk of prebufferChunks) {
          pcmOut.write(chunk);
        }
        prebufferChunks.length = 0;
        const resource = createAudioResource(pcmOut, { inputType: StreamType.Raw });
        onStage?.("speaking");
        session.player.play(resource);
        this.log(
          `TTS streaming (${engine}@${sr}Hz, TTFA=${ttfaMs}ms, voice=${this.elvenreaderVoice}) for guild ${session.guildId}`,
        );
      };

      const reader = res.body.getReader();
      const pumpPromise = (async () => {
        try {
          while (!session.destroyed && !abortController.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            let monoChunk: Buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            if (carry) {
              monoChunk = Buffer.concat([carry, monoChunk]);
              carry = null;
            }
            if (monoChunk.length % 2 !== 0) {
              carry = monoChunk.subarray(monoChunk.length - 1);
              monoChunk = monoChunk.subarray(0, monoChunk.length - 1);
            }
            if (monoChunk.length === 0) continue;

            const stereoChunk = pcm16MonoTo48kStereo(monoChunk, sr);
            if (stereoChunk.length === 0) continue;

            if (!startedPlayback) {
              prebufferChunks.push(stereoChunk);
              prebufferBytes += stereoChunk.length;
              if (prebufferBytes >= STREAM_PREBUFFER_BYTES) {
                startPlaybackNow();
              }
            } else {
              pcmOut.write(stereoChunk);
            }
            if ((this.debugRecordEnabled && this.debugRecordDir) || this.ttsCacheDir) {
              recordedChunks.push(stereoChunk);
            }
            totalStereoBytes += stereoChunk.length;
          }
          // Flush short clips (<250ms) that finished before hitting the prebuffer threshold
          if (!session.destroyed && !abortController.signal.aborted && !startedPlayback && prebufferBytes > 0) {
            startPlaybackNow();
          }
        } catch (err) {
          if (!abortController.signal.aborted && !session.destroyed) {
            this.log(`ElvenReader stream pump error: ${err instanceof Error ? err.message : String(err)}`);
          }
        } finally {
          pcmOut.end();
          reader.releaseLock();
        }
      })();

      await pumpPromise;
      const completedCleanly = !session.destroyed && !abortController.signal.aborted;
      if (completedCleanly && recordedChunks.length > 0 && totalStereoBytes > 0) {
        const fullStereo = Buffer.concat(recordedChunks, totalStereoBytes);
        this.putCachedPcm48k(text, fullStereo);
        if (this.debugRecordEnabled && this.debugRecordDir) {
          this.saveDebugRecording(
            "tts_pcm48k",
            encodePcm16ToWav(fullStereo, DISCORD_SAMPLE_RATE, DISCORD_CHANNELS),
            text,
          );
        }
      }

      if (startedPlayback && completedCleanly) {
        try {
          if (session.player.state.status !== AudioPlayerStatus.Idle) {
            await entersState(session.player, AudioPlayerStatus.Idle, 120_000);
          }
        } catch {
          // Player interrupted by barge-in or !stop
        }
      }
    } finally {
      clearTimeout(timer);
      if (session.activeTtsAbort === abortController) {
        session.activeTtsAbort = null;
      }
    }
  }

  private async drainSpeechQueue(session: GuildVoiceSession): Promise<void> {
    if (session.speakingNow || session.destroyed) {
      return;
    }
    session.speakingNow = true;
    try {
      while (!session.destroyed && session.speechQueue.length > 0) {
        const next = session.speechQueue.shift()!;
        session.lastError = null;
        try {
          // Instant (<2ms) cached 48kHz stereo PCM playback path!
          const cachedPcm = this.getCachedPcm48k(next.text);
          if (cachedPcm) {
            this.log(
              `TTS cache HIT (${Math.round(cachedPcm.byteLength / 1024)}KB, 0ms synth) for guild ${session.guildId}`,
            );
            next.onStage?.("speaking");
            const resource = createAudioResource(Readable.from([cachedPcm]), {
              inputType: StreamType.Raw,
            });
            session.player.play(resource);
            try {
              await entersState(session.player, AudioPlayerStatus.Playing, 5_000);
              await entersState(session.player, AudioPlayerStatus.Idle, 120_000);
            } catch {
              // Player interrupted by barge-in or !stop
            }
            next.onStage?.("done");
            next.resolve();
            continue;
          }

          if (this.ttsProvider === "elvenreader" && !next.wavPromise) {
            try {
              await this.playElvenReaderStream(
                session,
                next.text,
                next.onStage,
                next.sentencePauseMs ?? 0,
              );
              next.onStage?.("done");
              next.resolve();
              continue;
            } catch (elvenErr) {
              if (session.destroyed) {
                next.onStage?.("done");
                next.resolve();
                break;
              }
              const elvenMsg = elvenErr instanceof Error ? elvenErr.message : String(elvenErr);
              if (!this.ttsUrl) {
                throw new Error(`ElvenReader TTS failed (${elvenMsg}); no fallback TTS configured`);
              }
              this.log(
                `ElvenReader TTS failed (${elvenMsg}); falling back to OpenAI TTS (${this.ttsUrl})`,
              );
              // Fall through to configured OpenAI TTS fallback
            }
          }

          const startedAt = Date.now();
          if (!next.wavPromise) {
            next.onStage?.("generating");
          }
          const wav = next.wavPromise
            ? await next.wavPromise
            : await synthesizeSpeechWav(next.text, {
                ttsUrl: this.ttsUrl,
                ttsModel: this.ttsProvider === "elvenreader" ? "omnivoice" : this.ttsModel,
                ttsVoice: this.ttsProvider === "elvenreader" ? DEFAULT_TTS_VOICE : this.ttsVoice,
                ttsInstructions: this.ttsInstructions,
                ttsRefAudioBase64: this.ttsRefAudioBase64 || undefined,
                ttsRefText: this.ttsRefText || undefined,
                ttsSpeed: this.ttsSpeed,
                timeoutMs: this.ttsTimeoutMs,
                fetchFn: this.fetchFn,
              });
          if (session.destroyed) {
            next.onStage?.("done");
            next.resolve();
            break;
          }
          const pcm48k = wavToPcm48kStereo(wav);
          this.saveDebugRecording("tts_raw", wav, next.text);
          if (pcm48k) {
            this.putCachedPcm48k(next.text, pcm48k);
            this.saveDebugRecording(
              "tts_pcm48k",
              encodePcm16ToWav(pcm48k, DISCORD_SAMPLE_RATE, DISCORD_CHANNELS),
              next.text,
            );
          }
          const resource = pcm48k
            ? createAudioResource(Readable.from([pcm48k]), { inputType: StreamType.Raw })
            : createAudioResource(Readable.from([wav]), { inputType: StreamType.Arbitrary });
          this.log(
            `TTS playing (${this.ttsModel}, ${wav.byteLength}B, wait ${Date.now() - startedAt}ms, mode=${
              pcm48k ? "raw-pcm" : "ffmpeg"
            }) for guild ${session.guildId}`,
          );
          next.onStage?.("speaking");
          session.player.play(resource);
          try {
            await entersState(session.player, AudioPlayerStatus.Playing, 5_000);
            await entersState(session.player, AudioPlayerStatus.Idle, 120_000);
          } catch {
            // Player stopped (e.g. barge-in or !stop) or timed out
          }
          next.onStage?.("done");
          next.resolve();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          session.lastError = msg;
          this.log(`TTS playback failed in guild ${session.guildId}: ${msg}`);
          next.onStage?.("done");
          next.resolve(); // Never crash turn delivery on TTS failure
        }
      }
    } finally {
      session.speakingNow = false;
    }
  }

  private attachReceiver(session: GuildVoiceSession): void {
    const { receiver } = session.connection;
    const bytesPerSecond = DISCORD_SAMPLE_RATE * DISCORD_CHANNELS * 2;
    const maxPcmBytes = (bytesPerSecond * MAX_UTTERANCE_MS) / 1000;
    const preRollMaxBytes = (bytesPerSecond * PRE_ROLL_MS) / 1000;
    const postWakeTailMaxBytes = (bytesPerSecond * 220) / 1000; // 220ms overlap preserves the first word right after "Hey Teto"
    const wwDebugRingMaxBytes = (ASR_SAMPLE_RATE * 2 * 1600) / 1000; // Keep last 1.6s of 16kHz PCM for ww_trigger debug WAV
    const AWAIT_COMMAND_MS = 1_500;
    const WW_GAP_FLUSH_MS = 160;
    const WW_IDLE_RESET_MS = 2_500;
    const MIN_TRIMMED_COMMAND_MS = 220;
    const silenceFlush320ms = Buffer.alloc(ASR_SAMPLE_RATE * 2 * 0.32);

    // Kick off async openWakeWord initialization (cached after first VC join)
    const wakeEnginePromise = this.ensureWakeWordEngine();

    const ensureUserStream = (userId: string) => {
      if (session.destroyed || this.disposed) return;
      if (!this.allowedUserIds.has(userId)) return;
      if (session.listenerCleanups.has(userId)) return;

      const opusStream = receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.Manual },
      });
      const decoder = new OpusScript(DISCORD_SAMPLE_RATE, DISCORD_CHANNELS, OpusScript.Application.AUDIO);
      session.activeStreams.add(userId);

      // Acoustic wake-word streaming state (active whenever openWakeWord models are loaded)
      let wwStream: OpenWakeWordStream | null = null;
      let wwMode: "idle" | "wake_armed" | "capturing_command" = "idle";
      let wakeInterruptedSpeaking = false;
      let captureIsFollowup = false;
      let postWakeTail: Buffer[] = [];
      let postWakeTailBytes = 0;
      let wwDebugRing: Buffer[] = [];
      let wwDebugRingBytes = 0;
      let speakingCheckChunks: Buffer[] = [];
      let speakingCheckBytes = 0;
      let missedWakeChunks: Buffer[] = [];
      let missedWakeBytes = 0;
      const maxMissedWakeBytes = (ASR_SAMPLE_RATE * 2 * MAX_MISSED_WAKE_RECORDING_MS) / 1000;
      const maxStopCheckBytes = (ASR_SAMPLE_RATE * 2 * MAX_STOP_CHECK_MS) / 1000;
      let idleVoicedMs = 0;
      let idlePeakScore = 0;
      let wwAwaitCommandTimer: ReturnType<typeof setTimeout> | null = null;
      let wwGapFlushTimer: ReturnType<typeof setTimeout> | null = null;
      let wwIdleResetTimer: ReturnType<typeof setTimeout> | null = null;

      // Fallback ASR-gated utterance state (used when acoustic wake word is disabled/unavailable)
      let preRollChunks: Buffer[] = [];
      let preRollBytes = 0;
      let inUtterance = false;
      let pcmChunks: Buffer[] = [];
      let totalPcmBytes = 0;
      let silenceTimer: ReturnType<typeof setTimeout> | null = null;
      let closed = false;

      const clearAllTimers = () => {
        if (silenceTimer) {
          clearTimeout(silenceTimer);
          silenceTimer = null;
        }
        if (wwAwaitCommandTimer) {
          clearTimeout(wwAwaitCommandTimer);
          wwAwaitCommandTimer = null;
        }
        if (wwGapFlushTimer) {
          clearTimeout(wwGapFlushTimer);
          wwGapFlushTimer = null;
        }
        if (wwIdleResetTimer) {
          clearTimeout(wwIdleResetTimer);
          wwIdleResetTimer = null;
        }
      };

      const clearSilenceTimer = () => {
        if (silenceTimer) {
          clearTimeout(silenceTimer);
          silenceTimer = null;
        }
      };

      const emitWakeOnlyEvent = () => {
        if (session.destroyed || this.disposed) return;
        session.utterancesTranscribed += 1;
        session.lastTranscriptAt = new Date().toISOString();
        session.lastError = null;
        this.log(`VC wake-only call from ${userId} (acoustic openWakeWord, 0ms ASR)`);
        this.onTranscript?.({
          guildId: session.guildId,
          voiceChannelId: session.voiceChannelId,
          textChannelId: session.textChannelId,
          userId,
          text: "Hey Teto",
          language: "English",
          durationSeconds: 0.8,
          wakeWordDetected: true,
        });
      };

      const flushAcousticCommand = () => {
        clearSilenceTimer();
        if (wwAwaitCommandTimer) {
          clearTimeout(wwAwaitCommandTimer);
          wwAwaitCommandTimer = null;
        }
        const capturedChunks = pcmChunks;
        const capturedBytes = totalPcmBytes;
        const interruptedSpeaking = wakeInterruptedSpeaking;
        const followup = captureIsFollowup;
        wwMode = "idle";
        wakeInterruptedSpeaking = false;
        captureIsFollowup = false;
        pcmChunks = [];
        totalPcmBytes = 0;
        postWakeTail = [];
        postWakeTailBytes = 0;
        if (wwStream && !closed && !session.destroyed) {
          void wwStream.warmSilence().catch(() => {});
        }
        if (session.destroyed || this.disposed) {
          return;
        }
        const durationSeconds = capturedBytes / bytesPerSecond;
        const minCaptureMs = followup ? MIN_UTTERANCE_MS : MIN_TRIMMED_COMMAND_MS;
        if (capturedBytes === 0 || durationSeconds * 1000 < minCaptureMs) {
          if (!followup) emitWakeOnlyEvent();
          return;
        }
        const pcm48kStereo = Buffer.concat(capturedChunks, capturedBytes);
        const pcm16kMono = downsampleStereo48kToMono16k(pcm48kStereo);
        const rms = computePcm16Rms(pcm16kMono);
        if (rms < MIN_SPEECH_RMS) {
          if (!followup) emitWakeOnlyEvent();
          return;
        }
        const wav = encodePcm16ToWav(pcm16kMono, ASR_SAMPLE_RATE, 1);
        void this.transcribeAndEmit(session, userId, wav, durationSeconds, {
          wakeWordDetected: !followup,
          interruptedSpeaking,
        });
      };

      const triggerAcousticWake = (score: number) => {
        if (closed || session.destroyed || wwMode !== "idle") return;
        if (wwGapFlushTimer) {
          clearTimeout(wwGapFlushTimer);
          wwGapFlushTimer = null;
        }
        if (wwIdleResetTimer) {
          clearTimeout(wwIdleResetTimer);
          wwIdleResetTimer = null;
        }
        this.log(`Wake word "Hey Teto" detected for ${userId} (score=${score.toFixed(3)})`);
        if (wwDebugRingBytes > 0) {
          const triggerPcm = Buffer.concat(wwDebugRing, wwDebugRingBytes);
          this.saveDebugRecording(
            "ww_trigger",
            encodePcm16ToWav(triggerPcm, ASR_SAMPLE_RATE, 1),
            `score=${score.toFixed(3)}`,
            userId.slice(-6),
          );
          wwDebugRing = [];
          wwDebugRingBytes = 0;
        }
        speakingCheckChunks = [];
        speakingCheckBytes = 0;
        missedWakeChunks = [];
        missedWakeBytes = 0;
        wakeInterruptedSpeaking = session.speakingNow;
        if (session.speakingNow) {
          this.stopSpeakingSession(session);
        }
        wwMode = "wake_armed";
        idleVoicedMs = 0;
        idlePeakScore = 0;
        pcmChunks = postWakeTail;
        totalPcmBytes = postWakeTailBytes;
        postWakeTail = [];
        postWakeTailBytes = 0;
        wwAwaitCommandTimer = setTimeout(() => {
          wwAwaitCommandTimer = null;
          if (wwMode === "wake_armed") {
            flushAcousticCommand();
          }
        }, AWAIT_COMMAND_MS);
        wwAwaitCommandTimer.unref();
      };

      void wakeEnginePromise.then((engine) => {
        if (!engine || closed || session.destroyed) return;
        const stream = engine.createStream();
        void stream.warmSilence().then(() => {
          if (!closed && !session.destroyed) {
            wwStream = stream;
          }
        });
      });

      const flushFallbackUtterance = () => {
        clearSilenceTimer();
        if (!inUtterance) return;
        const capturedChunks = pcmChunks;
        const capturedBytes = totalPcmBytes;
        inUtterance = false;
        pcmChunks = [];
        totalPcmBytes = 0;
        preRollChunks = [];
        preRollBytes = 0;

        if (session.destroyed || this.disposed || capturedBytes === 0) {
          return;
        }
        const durationSeconds = capturedBytes / bytesPerSecond;
        if (durationSeconds * 1000 < MIN_UTTERANCE_MS) {
          return;
        }
        const pcm48kStereo = Buffer.concat(capturedChunks, capturedBytes);
        const pcm16kMono = downsampleStereo48kToMono16k(pcm48kStereo);
        const rms = computePcm16Rms(pcm16kMono);
        if (rms < MIN_SPEECH_RMS) {
          return;
        }
        const wav = encodePcm16ToWav(pcm16kMono, ASR_SAMPLE_RATE, 1);
        void this.transcribeAndEmit(session, userId, wav, durationSeconds);
      };

      const armSilenceTimer = (onFire: () => void) => {
        clearSilenceTimer();
        silenceTimer = setTimeout(() => {
          silenceTimer = null;
          onFire();
        }, this.silenceMs);
        silenceTimer.unref();
      };

      const teardown = () => {
        if (closed) return;
        closed = true;
        clearAllTimers();
        session.listenerCleanups.delete(userId);
        session.activeStreams.delete(userId);
        try {
          opusStream.destroy();
        } catch {
          // Ignore destroy errors
        }
        try {
          decoder.delete();
        } catch {
          // Ignore double-delete
        }
      };

      session.listenerCleanups.set(userId, teardown);

      opusStream.on("data", (packet: Buffer) => {
        if (closed || session.destroyed) return;
        try {
          const decoded = Buffer.from(decoder.decode(packet));
          if (decoded.length === 0) return;

          const frameRms = computePcm16Rms(decoded);

          // Path A: Streaming in-process openWakeWord acoustic detector ("Hey Teto")
          // Only "Hey Teto" (above) or an explicit "stop" (checked below while speaking) interrupts TTS.
          if (wwStream) {
            if (wwMode === "idle") {
              // Follow-up window: the user was just talking with Teto, so capture this utterance
              // without requiring "Hey Teto" (never while Teto is speaking — barge-in still needs the wake phrase).
              if (
                frameRms >= ONSET_SPEECH_RMS &&
                !session.speakingNow &&
                this.isFollowupActive?.(session.guildId, userId)
              ) {
                if (wwGapFlushTimer) {
                  clearTimeout(wwGapFlushTimer);
                  wwGapFlushTimer = null;
                }
                if (wwIdleResetTimer) {
                  clearTimeout(wwIdleResetTimer);
                  wwIdleResetTimer = null;
                }
                captureIsFollowup = true;
                wakeInterruptedSpeaking = false;
                wwMode = "capturing_command";
                pcmChunks = postWakeTail;
                totalPcmBytes = postWakeTailBytes;
                pcmChunks.push(decoded);
                totalPcmBytes += decoded.length;
                postWakeTail = [];
                postWakeTailBytes = 0;
                idleVoicedMs = 0;
                idlePeakScore = 0;
                speakingCheckChunks = [];
                speakingCheckBytes = 0;
                missedWakeChunks = [];
                missedWakeBytes = 0;
                wwDebugRing = [];
                wwDebugRingBytes = 0;
                armSilenceTimer(flushAcousticCommand);
                return;
              }

              postWakeTail.push(decoded);
              postWakeTailBytes += decoded.length;
              while (postWakeTailBytes > postWakeTailMaxBytes && postWakeTail.length > 1) {
                const dropped = postWakeTail.shift()!;
                postWakeTailBytes -= dropped.length;
              }

              if (frameRms >= MIN_SPEECH_RMS) {
                idleVoicedMs += (decoded.length / bytesPerSecond) * 1000;
              }
              const pcm16k = downsampleStereo48kToMono16k(decoded);
              wwDebugRing.push(pcm16k);
              wwDebugRingBytes += pcm16k.length;
              while (wwDebugRingBytes > wwDebugRingMaxBytes && wwDebugRing.length > 1) {
                const dropped = wwDebugRing.shift()!;
                wwDebugRingBytes -= dropped.length;
              }
              if (session.speakingNow && speakingCheckBytes < maxStopCheckBytes) {
                speakingCheckChunks.push(pcm16k);
                speakingCheckBytes += pcm16k.length;
              }
              if (this.debugRecordEnabled && missedWakeBytes < maxMissedWakeBytes) {
                missedWakeChunks.push(pcm16k);
                missedWakeBytes += pcm16k.length;
              }
              const activeStream = wwStream;
              void activeStream
                .feedPcm16k(pcm16k)
                .then((res) => {
                  if (res.maxScore > idlePeakScore) {
                    idlePeakScore = res.maxScore;
                  }
                  if (res.triggered && wwMode === "idle") {
                    triggerAcousticWake(res.maxScore);
                  }
                })
                .catch(() => {});

              // Flush 320ms of trailing silence on Discord VAD packet gap so bare "Hey Teto"
              // triggers immediately without waiting for more UDP packets
              if (wwGapFlushTimer) clearTimeout(wwGapFlushTimer);
              wwGapFlushTimer = setTimeout(() => {
                wwGapFlushTimer = null;
                if (closed || session.destroyed || wwMode !== "idle" || !wwStream) return;
                void wwStream
                  .feedPcm16k(silenceFlush320ms)
                  .then((res) => {
                    if (res.maxScore > idlePeakScore) {
                      idlePeakScore = res.maxScore;
                    }
                    if (res.triggered && wwMode === "idle") {
                      triggerAcousticWake(res.maxScore);
                      return;
                    }
                    if (wwMode !== "idle") return;
                    const durMs = idleVoicedMs;
                    const dur = durMs / 1000;
                    const peak = idlePeakScore;
                    const stopChunks = speakingCheckChunks;
                    const stopBytes = speakingCheckBytes;
                    const missedPcm = Buffer.concat(missedWakeChunks, missedWakeBytes);
                    idleVoicedMs = 0;
                    idlePeakScore = 0;
                    speakingCheckChunks = [];
                    speakingCheckBytes = 0;
                    missedWakeChunks = [];
                    missedWakeBytes = 0;

                    if (
                      session.speakingNow &&
                      stopBytes > 0 &&
                      durMs >= MIN_STOP_CHECK_MS &&
                      durMs <= MAX_STOP_CHECK_MS
                    ) {
                      void this.checkSpeakingStopCommand(
                        session,
                        userId,
                        Buffer.concat(stopChunks, stopBytes),
                        dur,
                        peak,
                      );
                      return;
                    }

                    this.reportMissedWake(session, userId, missedPcm, dur, peak);
                  })
                  .catch(() => {});
              }, WW_GAP_FLUSH_MS);
              wwGapFlushTimer.unref();

              // Reset embedding ring cleanly after extended silence so old chatter never bleeds into new speech
              if (wwIdleResetTimer) clearTimeout(wwIdleResetTimer);
              wwIdleResetTimer = setTimeout(() => {
                wwIdleResetTimer = null;
                if (closed || session.destroyed || wwMode !== "idle" || !wwStream) return;
                void wwStream.warmSilence().catch(() => {});
              }, WW_IDLE_RESET_MS);
              wwIdleResetTimer.unref();
              return;
            }

            if (wwMode === "wake_armed") {
              if (frameRms >= ONSET_SPEECH_RMS) {
                wwMode = "capturing_command";
                if (wwAwaitCommandTimer) {
                  clearTimeout(wwAwaitCommandTimer);
                  wwAwaitCommandTimer = null;
                }
                pcmChunks.push(decoded);
                totalPcmBytes += decoded.length;
                armSilenceTimer(flushAcousticCommand);
              }
              return;
            }

            // wwMode === "capturing_command"
            pcmChunks.push(decoded);
            totalPcmBytes += decoded.length;
            if (frameRms >= ONSET_SPEECH_RMS) {
              armSilenceTimer(flushAcousticCommand);
            }
            if (totalPcmBytes >= maxPcmBytes) {
              flushAcousticCommand();
            }
            return;
          }

          // Path B: Fallback ASR-gated capture (300ms pre-roll + silence framing)
          if (!inUtterance) {
            if (frameRms >= ONSET_SPEECH_RMS) {
              inUtterance = true;
              pcmChunks = preRollChunks;
              totalPcmBytes = preRollBytes;
              preRollChunks = [];
              preRollBytes = 0;
              pcmChunks.push(decoded);
              totalPcmBytes += decoded.length;
              armSilenceTimer(flushFallbackUtterance);
            } else {
              preRollChunks.push(decoded);
              preRollBytes += decoded.length;
              while (preRollBytes > preRollMaxBytes && preRollChunks.length > 1) {
                const dropped = preRollChunks.shift()!;
                preRollBytes -= dropped.length;
              }
            }
          } else {
            pcmChunks.push(decoded);
            totalPcmBytes += decoded.length;
            if (frameRms >= ONSET_SPEECH_RMS) {
              armSilenceTimer(flushFallbackUtterance);
            }
          }

          if (inUtterance && totalPcmBytes >= maxPcmBytes) {
            flushFallbackUtterance();
          }
        } catch {
          // Ignore transient undecodable packet (e.g. DAVE epoch transition)
        }
      });

      opusStream.once("end", () => {
        if (wwMode === "capturing_command") flushAcousticCommand();
        else flushFallbackUtterance();
        teardown();
      });
      opusStream.once("close", () => {
        if (wwMode === "capturing_command") flushAcousticCommand();
        else flushFallbackUtterance();
        teardown();
      });
      opusStream.once("error", (err) => {
        this.log(`Audio receive stream error (user ${userId}): ${err.message}`);
        if (wwMode === "capturing_command") flushAcousticCommand();
        else flushFallbackUtterance();
        teardown();
        // Auto-recover from transient DAVE E2EE handshake DecryptionFailed errors on initial VC join
        if (!session.destroyed && !this.disposed && /decrypt/i.test(err.message)) {
          const retryTimer = setTimeout(() => {
            ensureUserStream(userId);
          }, 150);
          retryTimer.unref();
        }
      });
    };

    // Pre-subscribe all allowlisted speakers immediately on join so the very first frames of
    // "Hey Teto..." are buffered instead of dropped while lazily subscribing on `speaking: start`.
    for (const userId of this.allowedUserIds) {
      ensureUserStream(userId);
    }
    receiver.speaking.on("start", (userId: string) => {
      ensureUserStream(userId);
    });
  }

  private reportMissedWake(
    session: GuildVoiceSession,
    userId: string,
    pcm16k: Buffer,
    durationSeconds: number,
    peakScore: number,
  ): void {
    if (durationSeconds * 1000 < MIN_UTTERANCE_MS) return;
    if (pcm16k.length > 0) {
      this.saveDebugRecording(
        "ww_miss",
        encodePcm16ToWav(pcm16k, ASR_SAMPLE_RATE, 1),
        `score=${peakScore.toFixed(3)}`,
        `${userId.slice(-6)}_${Math.round(peakScore * 100)}pct`,
      );
    }
    try {
      this.onNoWakeAudio?.({
        guildId: session.guildId,
        voiceChannelId: session.voiceChannelId,
        textChannelId: session.textChannelId,
        userId,
        durationSeconds,
        peakScore,
      });
    } catch {
      // Ignore callback errors
    }
  }

  private async checkSpeakingStopCommand(
    session: GuildVoiceSession,
    userId: string,
    pcm16k: Buffer,
    durationSeconds: number,
    peakScore: number,
  ): Promise<void> {
    if (session.destroyed || this.disposed) return;
    const emitNoWake = () => this.reportMissedWake(session, userId, pcm16k, durationSeconds, peakScore);

    const rms = computePcm16Rms(pcm16k);
    if (rms < MIN_SPEECH_RMS) {
      emitNoWake();
      return;
    }

    const wav = encodePcm16ToWav(pcm16k, ASR_SAMPLE_RATE, 1);
    try {
      const parsed = await transcribeWavBuffer(wav, {
        asrUrl: this.asrUrl,
        asrModel: this.asrModel,
        asrPrompt: "stop, stop talking, stop please",
        timeoutMs: Math.min(this.asrTimeoutMs, 5_000),
        fetchFn: this.fetchFn,
      });
      const text = parsed.text.trim();
      if (text && isVoiceStopInterrupt(text)) {
        if (session.speakingNow) {
          this.stopSpeakingSession(session);
        }
        this.log(`VC stop interrupt from ${userId} (${durationSeconds.toFixed(1)}s): "${text}"`);
        this.onTranscript?.({
          guildId: session.guildId,
          voiceChannelId: session.voiceChannelId,
          textChannelId: session.textChannelId,
          userId,
          text,
          language: parsed.language,
          durationSeconds,
          interruptedSpeaking: true,
        });
        return;
      }
    } catch {
      // Ignore transient ASR error during background stop-word check; keep speaking
    }
    emitNoWake();
  }

  private async transcribeAndEmit(
    session: GuildVoiceSession,
    userId: string,
    wav: Buffer,
    durationSeconds: number,
    options: { wakeWordDetected?: boolean; interruptedSpeaking?: boolean } = {},
  ): Promise<void> {
    const startedAt = Date.now();
    let transcribeEnded = false;
    const emitTranscribeEnd = () => {
      if (transcribeEnded) return;
      transcribeEnded = true;
      try {
        this.onTranscribeState?.({
          guildId: session.guildId,
          voiceChannelId: session.voiceChannelId,
          textChannelId: session.textChannelId,
          userId,
          state: "end",
          durationSeconds,
        });
      } catch {
        // Ignore callback errors
      }
    };
    try {
      this.onTranscribeState?.({
        guildId: session.guildId,
        voiceChannelId: session.voiceChannelId,
        textChannelId: session.textChannelId,
        userId,
        state: "start",
        durationSeconds,
      });
    } catch {
      // Ignore callback errors
    }
    try {
      let parsed: { text: string; language: string | null };
      try {
        parsed = await transcribeWavBuffer(wav, {
          asrUrl: this.asrUrl,
          asrModel: this.asrModel,
          asrPrompt: this.asrHotwords,
          timeoutMs: this.asrTimeoutMs,
          fetchFn: this.fetchFn,
        });
      } catch (primaryErr) {
        if (this.asrFallbackUrl && this.asrFallbackUrl !== this.asrUrl) {
          this.log(
            `Primary ASR failed (${
              primaryErr instanceof Error ? primaryErr.message : String(primaryErr)
            }); falling back to ${this.asrFallbackUrl}`,
          );
          parsed = await transcribeWavBuffer(wav, {
            asrUrl: this.asrFallbackUrl,
            asrModel: "qwen3-asr",
            timeoutMs: this.asrTimeoutMs,
            fetchFn: this.fetchFn,
          });
        } else {
          throw primaryErr;
        }
      }
      emitTranscribeEnd();
      const text = parsed.text.trim();
      if (!text || isLikelyNoiseHallucination(text, durationSeconds)) {
        return;
      }
      this.saveDebugRecording("asr_in", wav, text, userId.slice(-6));
      session.utterancesTranscribed += 1;
      session.lastTranscriptAt = new Date().toISOString();
      session.lastError = null;
      this.log(
        `VC utterance from ${userId} (${durationSeconds.toFixed(1)}s, ASR ${Date.now() - startedAt}ms): "${text.slice(0, 120)}"`,
      );
      this.onTranscript?.({
        guildId: session.guildId,
        voiceChannelId: session.voiceChannelId,
        textChannelId: session.textChannelId,
        userId,
        text,
        language: parsed.language,
        durationSeconds,
        wakeWordDetected: options.wakeWordDetected,
        interruptedSpeaking: options.interruptedSpeaking,
      });
    } catch (err) {
      emitTranscribeEnd();
      const msg = err instanceof Error ? err.message : String(err);
      session.lastError = msg;
      this.log(`VC ASR error (user ${userId}): ${msg}`);
    } finally {
      emitTranscribeEnd();
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const guildId of Array.from(this.sessions.keys())) {
      this.leave(guildId);
    }
  }
}
