"""Speech to text for voice search, for browsers whose Web Speech API is missing or blocked (Firefox, Brave).

A small English Whisper model, downloaded into models/hf on first use and kept loaded.
  transcribe(audio_bytes) -> text      any format ffmpeg reads (webm/ogg/mp4/wav)
  python -m roomkit.asr [clip.wav]     download the model (and transcribe a clip, with timing)
"""

import subprocess
import sys
import tempfile
import threading
import time

import numpy as np

from .config import ASR_MODEL, MODELS_DIR

RATE = 16000
MAX_SECONDS = 15
_model = None
_load_lock = threading.Lock()
_run_lock = threading.Lock()

# What Whisper tends to "hear" in silence or noise.
_HALLUCINATIONS = {"", "you", "thank you", "thanks for watching", "bye", "okay", "so"}


def load():
    global _model
    with _load_lock:
        if _model is None:
            import torch
            from transformers import WhisperForConditionalGeneration, WhisperProcessor
            from transformers.utils import logging

            logging.set_verbosity_error()             # generate() deprecation chatter on every call

            proc = WhisperProcessor.from_pretrained(ASR_MODEL, cache_dir=MODELS_DIR / "hf")
            model = WhisperForConditionalGeneration.from_pretrained(ASR_MODEL, cache_dir=MODELS_DIR / "hf").eval()
            with torch.inference_mode():   # warm-up so the first real request is not the slow one
                model.generate(proc(np.zeros(RATE, np.float32), sampling_rate=RATE, return_tensors="pt").input_features,
                               max_new_tokens=4)
            _model = (proc, model)
    return _model


def decode(data: bytes) -> np.ndarray:
    """Any audio container -> 16 kHz mono float32 (first MAX_SECONDS seconds)."""
    with tempfile.NamedTemporaryFile(suffix=".audio") as f:   # a file, not a pipe: mp4 needs to seek
        f.write(data)
        f.flush()
        r = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", f.name, "-t", str(MAX_SECONDS),
                            "-vn", "-ac", "1", "-ar", str(RATE), "-f", "f32le", "pipe:1"],
                           capture_output=True, timeout=30)
    if r.returncode != 0:
        raise ValueError(r.stderr.decode(errors="replace").strip()[-300:] or "ffmpeg failed")
    return np.frombuffer(r.stdout, np.float32)


def transcribe(data: bytes, wait: float = 20) -> str:
    """Raises ValueError for undecodable audio, TimeoutError if another transcription holds the model too long."""
    audio = decode(data)
    if audio.size < RATE // 4 or float(np.abs(audio).max(initial=0)) < 0.01:
        return ""                                  # too short or silent
    proc, model = load()
    if not _run_lock.acquire(timeout=wait):
        raise TimeoutError("busy")
    try:
        import torch

        feats = proc(audio, sampling_rate=RATE, return_tensors="pt").input_features
        with torch.inference_mode():
            ids = model.generate(feats, max_new_tokens=64)
        text = proc.batch_decode(ids, skip_special_tokens=True)[0].strip()
    finally:
        _run_lock.release()
    return "" if text.lower().strip(" .!?,") in _HALLUCINATIONS else text


if __name__ == "__main__":
    t = time.time()
    load()
    print(f"{ASR_MODEL} loaded in {time.time() - t:.1f}s")
    for path in sys.argv[1:]:
        data = open(path, "rb").read()
        t = time.time()
        print(f"{path}: {transcribe(data)!r} ({time.time() - t:.2f}s)")
