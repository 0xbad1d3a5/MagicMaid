import { existsSync } from "node:fs";
import path from "node:path";
import * as ort from "onnxruntime-node";
import { resolveAssetsPath, resolveVendorPath } from "../core/paths.js";

const SAMPLE_RATE = 16_000;
const CHUNK_SAMPLES = 1_280; // 80 ms @ 16 kHz (official openWakeWord step)
const MEL_OVERLAP_SAMPLES = 480; // 30 ms overlap so 480 + 1280 = 1760 samples yields 8 clean mel frames
const MEL_BINS = 32;
const MEL_WINDOW_FRAMES = 76;
const EMB_DIM = 96;
const CLASSIFIER_WINDOW_FRAMES = 16;

export const DEFAULT_WAKEWORD_THRESHOLD = 0.7;
export const DEFAULT_WAKEWORD_PATIENCE = 1;
export const DEFAULT_WAKEWORD_COOLDOWN_MS = 1_200;

export interface WakeWordEnginePaths {
  melModelPath: string;
  embeddingModelPath: string;
  classifierModelPath: string;
}

export function resolveDefaultWakeWordPaths(): WakeWordEnginePaths {
  const featureDir = resolveVendorPath("openwakeword");
  return {
    melModelPath: path.join(featureDir, "melspectrogram.onnx"),
    embeddingModelPath: path.join(featureDir, "embedding_model.onnx"),
    classifierModelPath: resolveAssetsPath("wakeword", "hey_teto.onnx"),
  };
}

export function hasWakeWordModels(paths: WakeWordEnginePaths = resolveDefaultWakeWordPaths()): boolean {
  return (
    existsSync(paths.melModelPath) &&
    existsSync(paths.embeddingModelPath) &&
    existsSync(paths.classifierModelPath)
  );
}

/**
 * Shared in-process openWakeWord ONNX engine (`melspectrogram.onnx` -> `embedding_model.onnx` -> `hey_teto.onnx`).
 * Runs on CPU in ~1-2 ms per 80 ms audio chunk with zero GPU usage.
 */
export class OpenWakeWordEngine {
  private readonly melSession: ort.InferenceSession;
  private readonly embSession: ort.InferenceSession;
  private readonly clsSession: ort.InferenceSession;
  private readonly melInputName: string;
  private readonly embInputName: string;
  private readonly clsInputName: string;
  readonly threshold: number;
  readonly patience: number;
  readonly cooldownMs: number;

  private constructor(
    melSession: ort.InferenceSession,
    embSession: ort.InferenceSession,
    clsSession: ort.InferenceSession,
    options: { threshold?: number; patience?: number; cooldownMs?: number } = {},
  ) {
    this.melSession = melSession;
    this.embSession = embSession;
    this.clsSession = clsSession;
    this.melInputName = melSession.inputNames[0];
    this.embInputName = embSession.inputNames[0];
    this.clsInputName = clsSession.inputNames[0];
    this.threshold = options.threshold ?? DEFAULT_WAKEWORD_THRESHOLD;
    this.patience = Math.max(1, Math.floor(options.patience ?? DEFAULT_WAKEWORD_PATIENCE));
    this.cooldownMs = options.cooldownMs ?? DEFAULT_WAKEWORD_COOLDOWN_MS;
  }

  static async create(
    options: Partial<WakeWordEnginePaths> & {
      threshold?: number;
      patience?: number;
      cooldownMs?: number;
    } = {},
  ): Promise<OpenWakeWordEngine> {
    const defaults = resolveDefaultWakeWordPaths();
    const melModelPath = options.melModelPath ?? defaults.melModelPath;
    const embeddingModelPath = options.embeddingModelPath ?? defaults.embeddingModelPath;
    const classifierModelPath = options.classifierModelPath ?? defaults.classifierModelPath;

    const sessionOpts: ort.InferenceSession.SessionOptions = {
      executionProviders: ["cpu"],
      intraOpNumThreads: 2,
      interOpNumThreads: 1,
    };

    const [melSession, embSession, clsSession] = await Promise.all([
      ort.InferenceSession.create(melModelPath, sessionOpts),
      ort.InferenceSession.create(embeddingModelPath, sessionOpts),
      ort.InferenceSession.create(classifierModelPath, sessionOpts),
    ]);

    return new OpenWakeWordEngine(melSession, embSession, clsSession, {
      threshold: options.threshold,
      patience: options.patience,
      cooldownMs: options.cooldownMs,
    });
  }

  createStream(): OpenWakeWordStream {
    return new OpenWakeWordStream(this);
  }

  /** @internal */
  async runMelChunk(samplesInt16Scale: Float32Array): Promise<{ data: Float32Array; frames: number }> {
    const tensor = new ort.Tensor("float32", samplesInt16Scale, [1, samplesInt16Scale.length]);
    const out = await this.melSession.run({ [this.melInputName]: tensor });
    const first = out[this.melSession.outputNames[0]];
    const raw = first.data as Float32Array;
    const frames = Math.floor(raw.length / MEL_BINS);
    const transformed = new Float32Array(frames * MEL_BINS);
    for (let i = 0; i < transformed.length; i++) {
      transformed[i] = raw[i] / 10.0 + 2.0;
    }
    return { data: transformed, frames };
  }

  /** @internal */
  async runEmbeddingWindow(mel76x32: Float32Array): Promise<Float32Array> {
    const tensor = new ort.Tensor("float32", mel76x32, [1, MEL_WINDOW_FRAMES, MEL_BINS, 1]);
    const out = await this.embSession.run({ [this.embInputName]: tensor });
    const first = out[this.embSession.outputNames[0]];
    return new Float32Array(first.data as Float32Array);
  }

  /** @internal */
  async runClassifier(emb16x96: Float32Array): Promise<number> {
    const tensor = new ort.Tensor("float32", emb16x96, [1, CLASSIFIER_WINDOW_FRAMES, EMB_DIM]);
    const out = await this.clsSession.run({ [this.clsInputName]: tensor });
    const first = out[this.clsSession.outputNames[0]];
    return Number((first.data as Float32Array)[0] ?? 0);
  }
}

export interface WakeWordFrameResult {
  triggered: boolean;
  score: number;
  maxScore: number;
}

/**
 * Per-speaker streaming state for incremental 80 ms openWakeWord inference.
 */
export class OpenWakeWordStream {
  private readonly engine: OpenWakeWordEngine;
  private prevTail = new Float32Array(MEL_OVERLAP_SAMPLES);
  private pendingSamples: number[] = [];
  private melFrames: Float32Array[] = [];
  private embFrames: Float32Array[] = [];
  private consecutiveHits = 0;
  private lastTriggerAtMs = 0;
  private serialChain: Promise<WakeWordFrameResult> = Promise.resolve({
    triggered: false,
    score: 0,
    maxScore: 0,
  });

  constructor(engine: OpenWakeWordEngine) {
    this.engine = engine;
  }

  reset(): void {
    this.prevTail.fill(0);
    this.pendingSamples.length = 0;
    this.melFrames.length = 0;
    this.embFrames.length = 0;
    this.consecutiveHits = 0;
  }

  /** Pre-fills the streaming mel/embedding rings with silence so the first wake call triggers immediately. */
  warmSilence(): Promise<void> {
    const silence = Buffer.alloc(SAMPLE_RATE * 2 * 2.2);
    const done = this.serialChain
      .catch(() => ({ triggered: false, score: 0, maxScore: 0 }))
      .then(async () => {
        this.reset();
        await this.processPcm16k(silence, true);
        this.consecutiveHits = 0;
        this.lastTriggerAtMs = 0;
        return { triggered: false, score: 0, maxScore: 0 };
      });
    this.serialChain = done;
    return done.then(() => undefined);
  }

  /**
   * Feeds 16 kHz mono signed 16-bit LE PCM audio and returns whether "Hey Teto" triggered.
   * Serializes internal ONNX calls per speaker so frames are always processed in order.
   */
  feedPcm16k(pcm16kMono: Buffer): Promise<WakeWordFrameResult> {
    const copy = Buffer.from(pcm16kMono);
    this.serialChain = this.serialChain
      .catch(() => ({ triggered: false, score: 0, maxScore: 0 }))
      .then(() => this.processPcm16k(copy, false));
    return this.serialChain;
  }

  private async processPcm16k(
    pcm16kMono: Buffer,
    suppressTrigger = false,
  ): Promise<WakeWordFrameResult> {
    const sampleCount = Math.floor(pcm16kMono.length / 2);
    for (let i = 0; i < sampleCount; i++) {
      this.pendingSamples.push(pcm16kMono.readInt16LE(i * 2));
    }

    let triggered = false;
    let lastScore = 0;
    let maxScore = 0;

    while (this.pendingSamples.length >= CHUNK_SAMPLES) {
      const chunk = this.pendingSamples.splice(0, CHUNK_SAMPLES);
      const melInput = new Float32Array(MEL_OVERLAP_SAMPLES + CHUNK_SAMPLES);
      melInput.set(this.prevTail, 0);
      for (let i = 0; i < CHUNK_SAMPLES; i++) {
        melInput[MEL_OVERLAP_SAMPLES + i] = chunk[i];
      }
      this.prevTail.set(melInput.subarray(melInput.length - MEL_OVERLAP_SAMPLES));

      const { data: melData, frames } = await this.engine.runMelChunk(melInput);
      // 1760 samples produces 8 mel frames (matching openWakeWord's 80ms / 8-frame stride)
      for (let f = 0; f < frames; f++) {
        const frameSlice = melData.subarray(f * MEL_BINS, (f + 1) * MEL_BINS);
        this.melFrames.push(new Float32Array(frameSlice));
      }
      while (this.melFrames.length > MEL_WINDOW_FRAMES) {
        this.melFrames.shift();
      }

      if (this.melFrames.length === MEL_WINDOW_FRAMES) {
        const melFlat = new Float32Array(MEL_WINDOW_FRAMES * MEL_BINS);
        for (let f = 0; f < MEL_WINDOW_FRAMES; f++) {
          melFlat.set(this.melFrames[f], f * MEL_BINS);
        }
        const emb = await this.engine.runEmbeddingWindow(melFlat);
        this.embFrames.push(emb);
        while (this.embFrames.length > CLASSIFIER_WINDOW_FRAMES) {
          this.embFrames.shift();
        }

        if (this.embFrames.length === CLASSIFIER_WINDOW_FRAMES) {
          const embFlat = new Float32Array(CLASSIFIER_WINDOW_FRAMES * EMB_DIM);
          for (let e = 0; e < CLASSIFIER_WINDOW_FRAMES; e++) {
            embFlat.set(this.embFrames[e], e * EMB_DIM);
          }
          const score = await this.engine.runClassifier(embFlat);
          lastScore = score;
          if (score > maxScore) maxScore = score;

          if (suppressTrigger) {
            continue;
          }
          const now = Date.now();
          if (score >= this.engine.threshold) {
            this.consecutiveHits += 1;
            if (
              this.consecutiveHits >= this.engine.patience &&
              now - this.lastTriggerAtMs >= this.engine.cooldownMs
            ) {
              this.lastTriggerAtMs = now;
              this.consecutiveHits = 0;
              triggered = true;
            }
          } else {
            this.consecutiveHits = 0;
          }
        }
      }
    }

    return { triggered, score: lastScore, maxScore };
  }
}

export const WAKEWORD_SAMPLE_RATE = SAMPLE_RATE;
