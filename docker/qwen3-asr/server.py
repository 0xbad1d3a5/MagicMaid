import asyncio
import inspect
import io
import os
import tempfile
import time
from contextlib import asynccontextmanager

import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from qwen_asr import Qwen3ASRModel

MODEL_ID = os.environ.get("QWEN_ASR_MODEL", "Qwen/Qwen3-ASR-0.6B")
DEFAULT_HOTWORDS = os.environ.get(
    "QWEN_ASR_HOTWORDS",
    "Teto, Kasane Teto, Goshujin-sama, Magic Maid, ElvenReader, VoxCPM, OmniVoice",
)

_model: Qwen3ASRModel | None = None
_supports_context: bool = False
_gpu_lock = asyncio.Lock()


def _transcribe_sync(audio_np: np.ndarray, sr: int, language: str | None, prompt: str | None) -> tuple[str, str | None]:
    assert _model is not None
    kwargs: dict = {
        "audio": (audio_np, sr),
        "language": language or None,
    }
    ctx = (prompt if prompt is not None else DEFAULT_HOTWORDS).strip()
    if ctx and _supports_context:
        kwargs["context"] = ctx
    results = _model.transcribe(**kwargs)
    if not results:
        return "", None
    r0 = results[0]
    text = (getattr(r0, "text", None) or "").strip()
    lang = (getattr(r0, "language", None) or None)
    return text, lang


def _load_audio_bytes(raw: bytes, filename: str) -> tuple[np.ndarray, int, float]:
    try:
        data, sr = sf.read(io.BytesIO(raw), dtype="float32", always_2d=False)
        if data.ndim > 1:
            data = data.mean(axis=1)
        dur = float(len(data)) / float(sr) if sr > 0 else 0.0
        return data, int(sr), dur
    except Exception:
        # Fallback through ffmpeg for OGG/OPUS/MP3/M4A inputs
        import subprocess

        suffix = os.path.splitext(filename or "audio.wav")[1] or ".wav"
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as fin:
            fin.write(raw)
            in_path = fin.name
        out_path = in_path + ".wav"
        try:
            subprocess.run(
                ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", in_path, "-ar", "16000", "-ac", "1", out_path],
                check=True,
            )
            data, sr = sf.read(out_path, dtype="float32", always_2d=False)
            if data.ndim > 1:
                data = data.mean(axis=1)
            dur = float(len(data)) / float(sr) if sr > 0 else 0.0
            return data, int(sr), dur
        finally:
            for p in (in_path, out_path):
                try:
                    os.unlink(p)
                except OSError:
                    pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global _model, _supports_context
    t0 = time.perf_counter()
    print(f"[qwen3-asr-local] Loading {MODEL_ID} on CUDA (bfloat16)...", flush=True)
    _model = Qwen3ASRModel.from_pretrained(
        MODEL_ID,
        dtype=torch.bfloat16,
        device_map="cuda:0",
        max_inference_batch_size=4,
        max_new_tokens=256,
    )
    sig = inspect.signature(_model.transcribe)
    _supports_context = "context" in sig.parameters
    # Pre-warm CUDA kernels with a short 0.5s buffer
    dummy = np.zeros(8000, dtype=np.float32)
    _transcribe_sync(dummy, 16000, None, DEFAULT_HOTWORDS)
    vram_mb = round(torch.cuda.memory_allocated(0) / (1024 * 1024), 1) if torch.cuda.is_available() else 0.0
    print(
        f"[qwen3-asr-local] Ready in {time.perf_counter() - t0:.2f}s "
        f"(context_bias={_supports_context}, vram_alloc={vram_mb} MiB)",
        flush=True,
    )
    yield
    _model = None
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


app = FastAPI(title="MagicMaid Local Qwen3-ASR", lifespan=lifespan)


@app.get("/health")
async def health():
    vram_alloc = round(torch.cuda.memory_allocated(0) / (1024 * 1024), 1) if torch.cuda.is_available() else 0.0
    vram_reserved = round(torch.cuda.memory_reserved(0) / (1024 * 1024), 1) if torch.cuda.is_available() else 0.0
    return {
        "status": "ok" if _model is not None else "loading",
        "model": MODEL_ID,
        "context_bias": _supports_context,
        "vram_allocated_mb": vram_alloc,
        "vram_reserved_mb": vram_reserved,
    }


@app.post("/v1/audio/transcriptions")
async def transcriptions(
    file: UploadFile = File(...),
    model: str = Form(default=MODEL_ID),
    language: str | None = Form(default=None),
    prompt: str | None = Form(default=None),
):
    if _model is None:
        raise HTTPException(status_code=503, detail="Model is still loading")
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Empty audio upload")

    audio_np, sr, dur = await asyncio.to_thread(_load_audio_bytes, raw, file.filename or "audio.wav")
    if len(audio_np) == 0:
        return {"text": "", "language": None, "usage": {"type": "duration", "seconds": 0}}

    lang_arg = None
    if language:
        low = language.strip().lower()
        lang_map = {"en": "English", "ja": "Japanese", "zh": "Chinese"}
        lang_arg = lang_map.get(low, language.strip())

    async with _gpu_lock:
        text, detected_lang = await asyncio.to_thread(_transcribe_sync, audio_np, sr, lang_arg, prompt)

    formatted = f"language {detected_lang}<asr_text>{text}" if detected_lang else text
    return {
        "text": formatted,
        "language": detected_lang,
        "usage": {"type": "duration", "seconds": round(dur, 2)},
    }
