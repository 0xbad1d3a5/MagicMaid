#!/usr/bin/env python3
"""
Train a custom openWakeWord ONNX classifier (`hey_teto.onnx`) for "Hey Teto".

Uses openWakeWord's frozen `melspectrogram.onnx` + `embedding_model.onnx` feature
pipeline (16 kHz mono int16-scaled float32 -> (16, 96) speech embeddings) so the
exported `hey_teto.onnx` runs in ~1 ms on CPU directly inside Node.js (`onnxruntime-node`).
"""

from __future__ import annotations

import asyncio
import glob
import io
import math
import os
import random
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import edge_tts
import numpy as np
import onnxruntime as ort
import scipy.signal
import soundfile as sf
import torch
import torch.nn as nn
from torch.utils.data import DataLoader, TensorDataset

SEED = 42
random.seed(SEED)
np.random.seed(SEED)
torch.manual_seed(SEED)

REPO_ROOT = Path("/mnt/c/MagicMaid")
WORK_DIR = Path.home() / "oww-train"
TTS_CACHE_DIR = WORK_DIR / "tts_cache"
VAL_FEATURES_PATH = WORK_DIR / "data" / "validation_set_features.npy"
ASSETS_DIR = REPO_ROOT / "assets" / "wakeword"
VOICE_DEBUG_DIR = REPO_ROOT / ".data" / "voice-debug"
WAKE_CAPTURE_DIR = REPO_ROOT / ".data" / "wake-capture"
REAL_CAPTURE_POS_DIR = WAKE_CAPTURE_DIR / "split_013120"
REAL_CAPTURE_NEG_DIR = WAKE_CAPTURE_DIR / "split_013249"

MEL_ONNX_PATH = ASSETS_DIR / "melspectrogram.onnx"
EMB_ONNX_PATH = ASSETS_DIR / "embedding_model.onnx"
OUT_ONNX_PATH = ASSETS_DIR / "hey_teto.onnx"

SR = 16_000
WINDOW_FRAMES = 16
EMB_DIM = 96

# 28 diverse English neural voices (22 train, 6 held-out validation speakers)
TRAIN_VOICES = [
    "en-US-AndrewNeural",
    "en-US-AriaNeural",
    "en-US-AvaNeural",
    "en-US-BrianNeural",
    "en-US-ChristopherNeural",
    "en-US-EmmaNeural",
    "en-US-EricNeural",
    "en-US-GuyNeural",
    "en-US-JennyNeural",
    "en-US-MichelleNeural",
    "en-US-RogerNeural",
    "en-US-SteffanNeural",
    "en-GB-LibbyNeural",
    "en-GB-MaisieNeural",
    "en-GB-RyanNeural",
    "en-GB-SoniaNeural",
    "en-AU-NatashaNeural",
    "en-AU-WilliamNeural",
    "en-CA-ClaraNeural",
    "en-CA-LiamNeural",
    "en-IE-ConnorNeural",
    "en-NZ-MitchellNeural",
]

VAL_VOICES = [
    "en-US-AnaNeural",
    "en-US-AndrewMultilingualNeural",
    "en-GB-ThomasNeural",
    "en-AU-WilliamMultilingualNeural",
    "en-IE-EmilyNeural",
    "en-NZ-MollyNeural",
]

# Positive phrases: ONLY short-/ɛ/ "Teh-toh" spellings so English TTS never generates "Tee-toh" ("Tito")
POSITIVE_PHRASES = [
    "Hey Tetto",
    "Hey, Tetto",
    "Hey Tetto!",
    "Hey Tet-o",
    "Hey, Tet-o",
    "Hey Teh-toh",
    "Hey, Teh-toh",
    "Hey Tett-o",
]

# Adversarial hard negatives: bare "Teto", other "Hey <X>", and general speech
HARD_NEGATIVE_PHRASES = [
    # Bare Teto (MUST NOT trigger!)
    "Teto",
    "Tetto",
    "Toto",
    "Tito",
    "Kasane Teto",
    "Teto, can you hear me",
    "Teto, can you hear this",
    "Teto, tell me about the projects",
    "Teto, measure the latency",
    "Teto voice",
    "What is Teto",
    "Talk about Teto",
    "Ask Teto later",
    "Tetto is working",
    # Other "Hey <X>" phrases (MUST NOT trigger!)
    "Hey",
    "Hey there",
    "Hey Google",
    "Hey Siri",
    "Hey Alexa",
    "Hey bro",
    "Hey dude",
    "Hey man",
    "Hey guys",
    "Hey everyone",
    "Hey Jordan",
    "Hey Yuki",
    "Hey Tito",
    "Hey, Tito",
    "Hey Teeto",
    "Hey Toto",
    "Hey, Toto",
    "Hey Tuto",
    "Hey Tattoo",
    "Hey Tatto",
    "Hey Tato",
    "Hey Dodo",
    "Hey Otto",
    "Hey Motto",
    "Hey Ted",
    "Hey Teddy",
    "Hey Taco",
    "Hey Peter",
    "Hey Pedro",
    "Hey Theo",
    "Hey Kato",
    "Hey potato",
    "Hey tomato",
    "Hey Taylor",
    "Hey Tyler",
    "Hey Tony",
    "Hey Tommy",
    "Hey wait",
    "Hey stop",
    "Hey listen",
    "Hey check this out",
    "Hey can you hear this",
    "Hey can you hear me",
    # Normal English speech
    "Can you hear me",
    "Can you hear this",
    "Testing one two three",
    "Tell me about my projects",
    "Check the server status",
    "Measure the latency please",
    "Okay sounds good",
    "Never mind",
    "Hello how are you doing",
]

# All 6 real user "Hey Teto, can you hear me?" clips kept 100% HELD OUT for honest real-voice testing
# (never used in training so the model cannot overfit to speaker identity or "can you hear me"!)
REAL_POS_TEST = [
    "2026-12-16T06-54-02-796Z_asr_in_968064.wav",
    "2026-12-16T06-54-24-808Z_asr_in_968064.wav",
    "2026-12-16T06-54-31-881Z_asr_in_968064.wav",
    "2026-12-16T06-54-37-532Z_asr_in_968064.wav",
    "2026-12-16T06-54-53-686Z_asr_in_968064.wav",
    "2026-12-16T06-55-02-964Z_asr_in_968064.wav",
]


def mp3_bytes_to_pcm16k(mp3_bytes: bytes) -> np.ndarray:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-f",
            "s16le",
            "-acodec",
            "pcm_s16le",
            "-ar",
            str(SR),
            "-ac",
            "1",
            "pipe:1",
        ],
        input=mp3_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    return np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32)


def trim_silence(x: np.ndarray, thresh: float = 180.0, pad_samples: int = 800) -> np.ndarray:
    idx = np.where(np.abs(x) > thresh)[0]
    if len(idx) == 0:
        return x
    start = max(0, int(idx[0]) - pad_samples)
    end = min(len(x), int(idx[-1]) + pad_samples)
    return x[start:end]


async def synth_one(
    sem: asyncio.Semaphore,
    phrase: str,
    voice: str,
    rate: str,
    pitch: str,
    out_path: Path,
) -> Path | None:
    if out_path.exists() and out_path.stat().st_size > 1000:
        return out_path
    async with sem:
        for attempt in range(3):
            try:
                comm = edge_tts.Communicate(phrase, voice=voice, rate=rate, pitch=pitch)
                buf = bytearray()
                async for chunk in comm.stream():
                    if chunk["type"] == "audio":
                        buf.extend(chunk["data"])
                if len(buf) < 400:
                    continue
                pcm = trim_silence(mp3_bytes_to_pcm16k(bytes(buf)))
                if len(pcm) < 3200:
                    return None
                out_path.parent.mkdir(parents=True, exist_ok=True)
                sf.write(str(out_path), np.clip(pcm, -32768, 32767).astype(np.int16), SR, subtype="PCM_16")
                return out_path
            except Exception:
                await asyncio.sleep(0.5 * (attempt + 1))
    return None


async def generate_tts_corpus() -> tuple[list[Path], list[Path], list[Path], list[Path]]:
    sem = asyncio.Semaphore(14)
    tasks_pos_tr, tasks_pos_va, tasks_neg_tr, tasks_neg_va = [], [], [], []

    rates_pos = ["-12%", "+0%", "+12%"]
    pitches_pos = ["-5Hz", "+0Hz", "+5Hz"]

    # Clear stale neg_train/neg_val cache index collisions only for new phrases (hash-keyed filenames!)
    import hashlib
    def cache_key(voice: str, phrase: str, rate: str, pitch: str) -> str:
        h = hashlib.sha1(f"{voice}|{phrase}|{rate}|{pitch}".encode()).hexdigest()[:12]
        return f"{voice}_{h}.wav"

    idx = 0
    for voice in TRAIN_VOICES:
        for phrase in POSITIVE_PHRASES:
            for rate in rates_pos:
                pitch = pitches_pos[idx % len(pitches_pos)]
                idx += 1
                fn = TTS_CACHE_DIR / "pos_train_v22" / cache_key(voice, phrase, rate, pitch)
                tasks_pos_tr.append(synth_one(sem, phrase, voice, rate, pitch, fn))

    idx = 0
    for voice in VAL_VOICES:
        for phrase in POSITIVE_PHRASES[:6]:
            for rate in ["-10%", "+0%", "+10%"]:
                idx += 1
                fn = TTS_CACHE_DIR / "pos_val_v22" / cache_key(voice, phrase, rate, "+0Hz")
                tasks_pos_va.append(synth_one(sem, phrase, voice, rate, "+0Hz", fn))

    idx = 0
    for voice in TRAIN_VOICES:
        for phrase in HARD_NEGATIVE_PHRASES:
            rate = rates_pos[idx % len(rates_pos)]
            idx += 1
            fn = TTS_CACHE_DIR / "neg_train_v2" / cache_key(voice, phrase, rate, "+0Hz")
            tasks_neg_tr.append(synth_one(sem, phrase, voice, rate, "+0Hz", fn))

    idx = 0
    for voice in VAL_VOICES:
        for phrase in HARD_NEGATIVE_PHRASES:
            idx += 1
            fn = TTS_CACHE_DIR / "neg_val_v2" / cache_key(voice, phrase, "+0%", "+0Hz")
            tasks_neg_va.append(synth_one(sem, phrase, voice, "+0%", "+0Hz", fn))

    print(
        f"[tts] Synthesizing (cached where present): pos_train={len(tasks_pos_tr)}, "
        f"pos_val={len(tasks_pos_va)}, neg_train={len(tasks_neg_tr)}, neg_val={len(tasks_neg_va)}",
        flush=True,
    )
    t0 = time.perf_counter()
    pos_tr = [p for p in await asyncio.gather(*tasks_pos_tr) if p is not None]
    pos_va = [p for p in await asyncio.gather(*tasks_pos_va) if p is not None]
    neg_tr = [p for p in await asyncio.gather(*tasks_neg_tr) if p is not None]
    neg_va = [p for p in await asyncio.gather(*tasks_neg_va) if p is not None]
    print(
        f"[tts] Ready in {time.perf_counter() - t0:.1f}s: pos_tr={len(pos_tr)}, pos_va={len(pos_va)}, "
        f"neg_tr={len(neg_tr)}, neg_va={len(neg_va)}",
        flush=True,
    )
    return pos_tr, pos_va, neg_tr, neg_va


def augment_clip(pcm: np.ndarray, is_positive: bool, rng: np.random.Generator) -> np.ndarray:
    x = pcm.astype(np.float32).copy()

    # 1. Speed / pitch perturbation via resampling (0.90x - 1.12x)
    if rng.random() < 0.75:
        factor = float(rng.uniform(0.90, 1.12))
        new_len = max(1600, int(len(x) / factor))
        x = scipy.signal.resample(x, new_len).astype(np.float32)

    # 2. Simulate Bluetooth HFP / headset bandpass (Galaxy Buds2 Pro / Discord voice)
    if rng.random() < 0.50:
        hi = float(rng.uniform(3200.0, 6800.0))
        lo = float(rng.uniform(80.0, 220.0))
        sos = scipy.signal.butter(3, [lo, hi], btype="bandpass", fs=SR, output="sos")
        x = scipy.signal.sosfilt(sos, x).astype(np.float32)

    # 3. Short room echo / reverb
    if rng.random() < 0.35:
        delay = int(rng.uniform(0.015, 0.055) * SR)
        decay = float(rng.uniform(0.12, 0.32))
        if delay < len(x):
            y = x.copy()
            y[delay:] += decay * x[:-delay]
            x = y

    # 4. Random gain scaling (simulate soft & loud mics)
    rms = float(np.sqrt(np.mean(x * x)) + 1e-6)
    target_rms = float(rng.uniform(900.0, 6500.0))
    x = x * (target_rms / rms)

    # 5. Pad into a ~2.2s - 2.6s clip so openWakeWord extracts clean 16-frame embedding windows
    #    For positives, place the end of "Hey Teto" near the tail of the clip (0.08s - 0.42s trailing)
    total_len = int(SR * 2.4)  # 38,400 samples -> ~236 mel frames -> 21 embeddings (>= 16)
    if len(x) >= total_len - 1600:
        x = x[: total_len - 1600]

    if is_positive:
        trail = int(rng.uniform(0.06, 0.38) * SR)
        lead = max(0, total_len - len(x) - trail)
    else:
        max_lead = max(0, total_len - len(x))
        lead = int(rng.integers(0, max_lead + 1)) if max_lead > 0 else 0
        trail = max(0, total_len - len(x) - lead)

    out = np.zeros(lead + len(x) + trail, dtype=np.float32)
    out[lead : lead + len(x)] = x

    # 6. Additive white/pink noise
    if rng.random() < 0.80:
        snr_db = float(rng.uniform(10.0, 35.0))
        sig_power = float(np.mean(x * x) + 1e-6)
        noise_power = sig_power / (10.0 ** (snr_db / 10.0))
        noise = rng.normal(0.0, math.sqrt(noise_power), size=len(out)).astype(np.float32)
        if rng.random() < 0.5:
            # Pinkish low-pass noise (room HVAC / fan hum)
            sos = scipy.signal.butter(2, 1200.0, btype="lowpass", fs=SR, output="sos")
            noise = scipy.signal.sosfilt(sos, noise).astype(np.float32)
        out = out + noise

    return np.clip(out, -32768.0, 32767.0).astype(np.float32)


class OwwFeatureExtractor:
    def __init__(self) -> None:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(2, (os.cpu_count() or 4) // 2)
        self.mel_sess = ort.InferenceSession(str(MEL_ONNX_PATH), sess_options=opts, providers=["CPUExecutionProvider"])
        self.emb_sess = ort.InferenceSession(str(EMB_ONNX_PATH), sess_options=opts, providers=["CPUExecutionProvider"])
        self.mel_in = self.mel_sess.get_inputs()[0].name
        self.emb_in = self.emb_sess.get_inputs()[0].name

    def extract_embeddings(self, pcm_int16_f32: np.ndarray) -> np.ndarray:
        """Returns (T, 96) float32 openWakeWord embeddings for a 16 kHz mono clip."""
        if len(pcm_int16_f32) < 12800:
            pad = np.zeros(12800, dtype=np.float32)
            pad[-len(pcm_int16_f32) :] = pcm_int16_f32
            pcm_int16_f32 = pad
        m = self.mel_sess.run(None, {self.mel_in: pcm_int16_f32[None, :]})[0].squeeze()
        if m.ndim != 2 or m.shape[0] < 76:
            return np.zeros((0, EMB_DIM), dtype=np.float32)
        m = m / 10.0 + 2.0
        wins = np.stack([m[i : i + 76] for i in range(0, m.shape[0] - 76 + 1, 8)])[..., None].astype(np.float32)
        emb = self.emb_sess.run(None, {self.emb_in: wins})[0].reshape(-1, EMB_DIM)
        return emb.astype(np.float32)

    def extract_last_window(self, pcm_int16_f32: np.ndarray) -> np.ndarray | None:
        emb = self.extract_embeddings(pcm_int16_f32)
        if emb.shape[0] < WINDOW_FRAMES:
            return None
        return emb[-WINDOW_FRAMES:]


def load_wav_int16_f32(p: Path) -> np.ndarray:
    data, sr = sf.read(str(p), dtype="int16")
    if data.ndim > 1:
        data = data.mean(axis=1).astype(np.int16)
    x = data.astype(np.float32)
    if sr != SR:
        new_len = int(len(x) * SR / sr)
        x = scipy.signal.resample(x, new_len).astype(np.float32)
    return x


def build_feature_sets(
    fe: OwwFeatureExtractor,
    pos_tr_files: list[Path],
    pos_va_files: list[Path],
    neg_tr_files: list[Path],
    neg_va_files: list[Path],
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(SEED)
    t0 = time.perf_counter()

    pos_train_wins: list[np.ndarray] = []
    for p in pos_tr_files:
        raw = load_wav_int16_f32(p)
        # 5 diverse augmented variants per synthetic clip (~2,600 multi-speaker positive windows)
        for _ in range(5):
            aug = augment_clip(raw, is_positive=True, rng=rng)
            w = fe.extract_last_window(aug)
            if w is not None:
                pos_train_wins.append(w)

    # Add balanced real user positive captures (hold out last 4 clips as 100% unseen real-voice test!)
    real_cap_pos_all = sorted(REAL_CAPTURE_POS_DIR.glob("seg_*.wav")) if REAL_CAPTURE_POS_DIR.exists() else []
    real_cap_pos_train = real_cap_pos_all[:-4] if len(real_cap_pos_all) > 4 else real_cap_pos_all
    real_pos_added = 0
    for p in real_cap_pos_train:
        raw = trim_silence(load_wav_int16_f32(p))
        for _ in range(65):
            aug = augment_clip(raw, is_positive=True, rng=rng)
            w = fe.extract_last_window(aug)
            if w is not None:
                pos_train_wins.append(w)
                real_pos_added += 1

    print(f"[features] pos_train={len(pos_train_wins)} (incl. {real_pos_added} balanced real-user windows from {len(real_cap_pos_train)} clips)", flush=True)

    pos_val_wins: list[np.ndarray] = []
    for p in pos_va_files:
        raw = load_wav_int16_f32(p)
        for _ in range(3):
            aug = augment_clip(raw, is_positive=True, rng=rng)
            w = fe.extract_last_window(aug)
            if w is not None:
                pos_val_wins.append(w)

    neg_train_wins: list[np.ndarray] = []
    for p in neg_tr_files:
        raw = load_wav_int16_f32(p)
        for _ in range(4):
            aug = augment_clip(raw, is_positive=False, rng=rng)
            w = fe.extract_last_window(aug)
            if w is not None:
                neg_train_wins.append(w)

    # Add 1:1 balanced real user hard negatives (hold out last 4 clips as 100% unseen real-voice test!)
    real_cap_neg_all = sorted(REAL_CAPTURE_NEG_DIR.glob("seg_*.wav")) if REAL_CAPTURE_NEG_DIR.exists() else []
    real_cap_neg_train = real_cap_neg_all[:-4] if len(real_cap_neg_all) > 4 else real_cap_neg_all
    real_neg_added = 0
    for p in real_cap_neg_train:
        raw = trim_silence(load_wav_int16_f32(p))
        # Use BOTH positive-style tail alignment AND random alignment so real negatives reject at every offset!
        for k in range(65):
            aug = augment_clip(raw, is_positive=(k % 2 == 0), rng=rng)
            w = fe.extract_last_window(aug)
            if w is not None:
                neg_train_wins.append(w)
                real_neg_added += 1

    # Also add the user's non-wake voice-debug clips as real training negatives!
    pos_set = set(REAL_POS_TEST)
    for p in sorted(VOICE_DEBUG_DIR.glob("*_asr_in_*.wav")):
        if p.name in pos_set:
            continue
        raw = load_wav_int16_f32(p)
        for _ in range(6):
            aug = augment_clip(raw, is_positive=False, rng=rng)
            w = fe.extract_last_window(aug)
            if w is not None:
                neg_train_wins.append(w)
                real_neg_added += 1

    neg_val_wins: list[np.ndarray] = []
    for p in neg_va_files:
        raw = load_wav_int16_f32(p)
        for _ in range(2):
            aug = augment_clip(raw, is_positive=False, rng=rng)
            w = fe.extract_last_window(aug)
            if w is not None:
                neg_val_wins.append(w)

    print(
        f"[features] Done in {time.perf_counter() - t0:.1f}s: "
        f"pos_tr={len(pos_train_wins)}, pos_va={len(pos_val_wins)}, "
        f"neg_tr={len(neg_train_wins)} (incl. {real_neg_added} real), neg_va={len(neg_val_wins)}",
        flush=True,
    )
    return (
        np.stack(pos_train_wins).astype(np.float32),
        np.stack(pos_val_wins).astype(np.float32),
        np.stack(neg_train_wins).astype(np.float32),
        np.stack(neg_val_wins).astype(np.float32),
    )


class WakeWordNet(nn.Module):
    def __init__(self, input_frames: int = WINDOW_FRAMES, emb_dim: int = EMB_DIM, hidden: int = 128):
        super().__init__()
        self.net = nn.Sequential(
            nn.Flatten(),
            nn.Linear(input_frames * emb_dim, hidden),
            nn.LayerNorm(hidden),
            nn.ReLU(),
            nn.Dropout(0.30),
            nn.Linear(hidden, hidden // 2),
            nn.LayerNorm(hidden // 2),
            nn.ReLU(),
            nn.Dropout(0.20),
            nn.Linear(hidden // 2, 1),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return torch.sigmoid(self.net(x))


def sample_val_feature_windows(val_arr: np.ndarray, start_idx: int, end_idx: int, count: int, rng: np.random.Generator) -> np.ndarray:
    max_start = end_idx - WINDOW_FRAMES
    starts = rng.integers(start_idx, max_start, size=count)
    return np.stack([val_arr[s : s + WINDOW_FRAMES] for s in starts]).astype(np.float32)


def train_and_export(
    fe: OwwFeatureExtractor,
    pos_tr: np.ndarray,
    pos_va: np.ndarray,
    neg_tr: np.ndarray,
    neg_va: np.ndarray,
) -> None:
    rng = np.random.default_rng(SEED + 1)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"[train] Using device: {device}", flush=True)

    val_bg = np.load(str(VAL_FEATURES_PATH), mmap_mode="r")
    n_total = val_bg.shape[0]
    split_idx = int(n_total * 0.75)  # ~361k train frames (~8.0h), ~120k holdout frames (~2.7h)
    print(f"[train] Background real-speech embeddings: train={split_idx} frames (~{split_idx*0.08/3600:.1f}h), holdout={n_total-split_idx} frames (~{(n_total-split_idx)*0.08/3600:.1f}h)", flush=True)

    # Initial negative pool: 3x adversarial hard negatives + 18,000 random windows from 8h real-world speech
    bg_neg_tr = sample_val_feature_windows(val_bg, 0, split_idx, 18_000, rng)
    all_neg_tr = np.concatenate([neg_tr, neg_tr, neg_tr, bg_neg_tr], axis=0)

    model = WakeWordNet().to(device)

    def run_stage(X_pos: np.ndarray, X_neg: np.ndarray, epochs: int, lr: float, pos_weight: float, neg_weight: float) -> None:
        X = np.concatenate([X_pos, X_neg], axis=0)
        # Mild label smoothing (0.03 / 0.97) keeps probabilities calibrated instead of saturating at 1.000
        y = np.concatenate([np.full(len(X_pos), 0.97, dtype=np.float32), np.full(len(X_neg), 0.01, dtype=np.float32)], axis=0)
        w = np.concatenate(
            [np.ones(len(X_pos), dtype=np.float32) * pos_weight, np.ones(len(X_neg), dtype=np.float32) * neg_weight],
            axis=0,
        )
        ds = TensorDataset(torch.from_numpy(X), torch.from_numpy(y), torch.from_numpy(w))
        dl = DataLoader(ds, batch_size=256, shuffle=True)
        opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=5e-3)
        sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)

        for ep in range(1, epochs + 1):
            model.train()
            loss_sum = 0.0
            for xb, yb, wb in dl:
                xb, yb, wb = xb.to(device), yb.to(device), wb.to(device)
                opt.zero_grad()
                probs = model(xb).squeeze(-1).clamp(1e-6, 1.0 - 1e-6)
                bce = -(yb * torch.log(probs) + (1.0 - yb) * torch.log(1.0 - probs))
                loss = (bce * wb).mean()
                loss.backward()
                opt.step()
                loss_sum += float(loss.item()) * len(xb)
            sched.step()
            if ep == 1 or ep % 5 == 0 or ep == epochs:
                model.eval()
                with torch.no_grad():
                    p_va = model(torch.from_numpy(pos_va).to(device)).squeeze(-1).cpu().numpy()
                    n_va = model(torch.from_numpy(neg_va).to(device)).squeeze(-1).cpu().numpy()
                print(
                    f"  ep {ep:2d}/{epochs} | loss={loss_sum/len(X):.4f} | "
                    f"val_pos@0.75={(p_va>=0.75).mean()*100:.1f}% | val_hardneg_fp@0.75={(n_va>=0.75).mean()*100:.2f}%",
                    flush=True,
                )

    print("[train] Stage 1: Initial training...", flush=True)
    run_stage(pos_tr, all_neg_tr, epochs=18, lr=1.0e-3, pos_weight=2.0, neg_weight=1.0)

    # Stage 2: Hard-negative mining across the entire 8-hour training background speech + adversarial negatives!
    print("[train] Stage 2: Hard-negative mining over 8 hours of real speech...", flush=True)
    model.eval()
    hard_starts: list[int] = []
    stride = 2
    batch_starts = list(range(0, split_idx - WINDOW_FRAMES, stride))
    with torch.no_grad():
        for i in range(0, len(batch_starts), 2048):
            chunk = batch_starts[i : i + 2048]
            wins = np.stack([val_bg[s : s + WINDOW_FRAMES] for s in chunk]).astype(np.float32)
            scores = model(torch.from_numpy(wins).to(device)).squeeze(-1).cpu().numpy()
            for s, sc in zip(chunk, scores):
                if sc >= 0.10:
                    hard_starts.append(s)
    print(f"[train] Mined {len(hard_starts)} hard-negative windows (score >= 0.10)", flush=True)
    if hard_starts:
        rng.shuffle(hard_starts)
        hard_starts = hard_starts[:12_000]
        mined_wins = np.stack([val_bg[s : s + WINDOW_FRAMES] for s in hard_starts]).astype(np.float32)
        all_neg_tr_2 = np.concatenate([all_neg_tr, mined_wins], axis=0)
    else:
        all_neg_tr_2 = all_neg_tr

    print("[train] Stage 2: Fine-tuning with strict negative penalty...", flush=True)
    run_stage(pos_tr, all_neg_tr_2, epochs=14, lr=3.5e-4, pos_weight=1.5, neg_weight=2.5)

    # Evaluate on held-out sets + 2.7 hours of completely unseen real speech + untouched real user clips!
    model.eval()
    with torch.no_grad():
        p_va = model(torch.from_numpy(pos_va).to(device)).squeeze(-1).cpu().numpy()
        n_va = model(torch.from_numpy(neg_va).to(device)).squeeze(-1).cpu().numpy()

        # Full sliding evaluation over 2.7 hours of unseen real speech/noise
        holdout_len = n_total - split_idx - WINDOW_FRAMES
        holdout_scores = np.empty(holdout_len, dtype=np.float32)
        for i in range(0, holdout_len, 2048):
            end = min(holdout_len, i + 2048)
            wins = np.stack([val_bg[split_idx + j : split_idx + j + WINDOW_FRAMES] for j in range(i, end)]).astype(np.float32)
            holdout_scores[i:end] = model(torch.from_numpy(wins).to(device)).squeeze(-1).cpu().numpy()

    holdout_hours = holdout_len * 0.08 / 3600.0
    print(f"\n=== EVALUATION SUMMARY (holdout real speech = {holdout_hours:.2f} hours) ===", flush=True)
    for thr in (0.3, 0.5, 0.65, 0.8):
        # Count distinct false-positive events (with 1.5s / 19-frame refractory cooldown)
        fp_events = 0
        last_fp = -999
        for idx_s, sc in enumerate(holdout_scores):
            if sc >= thr and idx_s - last_fp >= 19:
                fp_events += 1
                last_fp = idx_s
        print(
            f"  thr={thr:.2f} | val_pos_recall={(p_va>=thr).mean()*100:5.1f}% | "
            f"hard_neg_fp={(n_va>=thr).mean()*100:5.2f}% | "
            f"unseen_speech_FP/hr={fp_events/holdout_hours:.2f} ({fp_events} events)",
            flush=True,
        )

    # Test held-out unseen real user POSITIVES & NEGATIVES from voice memos!
    print("\n=== HELD-OUT UNSEEN REAL USER VOICE MEMO CLIPS ===", flush=True)
    for label, folder in [
        ("UNSEEN_REAL_POS", REAL_CAPTURE_POS_DIR),
        ("UNSEEN_REAL_NEG", REAL_CAPTURE_NEG_DIR),
    ]:
        clips = sorted(folder.glob("seg_*.wav"))[-4:] if folder.exists() else []
        for rp in clips:
            raw = load_wav_int16_f32(rp)
            padded = np.concatenate([np.zeros(int(1.6 * SR), dtype=np.float32), raw, np.zeros(int(0.4 * SR), dtype=np.float32)])
            emb = fe.extract_embeddings(padded)
            if emb.shape[0] >= WINDOW_FRAMES:
                wins = np.stack([emb[i : i + WINDOW_FRAMES] for i in range(emb.shape[0] - WINDOW_FRAMES + 1)])
                with torch.no_grad():
                    scs = model(torch.from_numpy(wins).to(device)).squeeze(-1).cpu().numpy()
                peak_idx = int(np.argmax(scs))
                print(f"  [{label}] {rp.name} -> peak={float(scs[peak_idx]):.4f}", flush=True)

    # Export to ONNX (single self-contained file, opset 17, verified with onnxruntime)
    model_cpu = model.cpu().eval()
    dummy = torch.zeros(1, WINDOW_FRAMES, EMB_DIM, dtype=torch.float32)
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    torch.onnx.export(
        model_cpu,
        dummy,
        str(OUT_ONNX_PATH),
        input_names=["input"],
        output_names=["output"],
        dynamic_axes={"input": {0: "batch"}, "output": {0: "batch"}},
        opset_version=17,
        dynamo=False,
    )
    # Verify exported ONNX matches PyTorch output
    ort_sess = ort.InferenceSession(str(OUT_ONNX_PATH), providers=["CPUExecutionProvider"])
    ort_out = ort_sess.run(None, {"input": pos_va[:8]})[0].squeeze(-1)
    with torch.no_grad():
        pt_out = model_cpu(torch.from_numpy(pos_va[:8])).squeeze(-1).numpy()
    max_diff = float(np.max(np.abs(ort_out - pt_out)))
    print(f"\n[export] Saved {OUT_ONNX_PATH} ({OUT_ONNX_PATH.stat().st_size:,} bytes), max ONNX/PyTorch diff={max_diff:.2e}", flush=True)


def main() -> None:
    pos_tr_files, pos_va_files, neg_tr_files, neg_va_files = asyncio.run(generate_tts_corpus())
    fe = OwwFeatureExtractor()
    pos_tr, pos_va, neg_tr, neg_va = build_feature_sets(fe, pos_tr_files, pos_va_files, neg_tr_files, neg_va_files)
    train_and_export(fe, pos_tr, pos_va, neg_tr, neg_va)


if __name__ == "__main__":
    main()
