"""Local speech-to-text with faster-whisper (open source, MIT).

The model is downloaded from Hugging Face on first use and cached. Pick the
size with WHISPER_MODEL: tiny, base, small (default), medium, large-v3,
or distil-large-v3. Set TRAVIA_MOCK_STT=1 to skip transcription entirely.
"""

from __future__ import annotations

import logging
import os
import tempfile
import threading

log = logging.getLogger("travia.stt")

MOCK = os.environ.get("TRAVIA_MOCK_STT", "0") == "1"
MODEL_SIZE = os.environ.get("WHISPER_MODEL", "small")
# Model the browser loads when transcription runs client-side (Transformers.js).
BROWSER_MODEL = os.environ.get("TRAVIA_BROWSER_WHISPER_MODEL", "onnx-community/whisper-base")


def _server_whisper_installed() -> bool:
    try:
        import importlib.util

        return importlib.util.find_spec("faster_whisper") is not None
    except Exception:
        return False


# "server": faster-whisper on this machine. "browser": Whisper runs in the
# visitor's browser and only text reaches the server (used on Vercel).
MODE = os.environ.get("TRAVIA_STT") or ("server" if MOCK or _server_whisper_installed() else "browser")


class Unavailable(RuntimeError):
    pass


LANGUAGE = os.environ.get("WHISPER_LANGUAGE") or None  # e.g. "en"; None = auto-detect

_model = None
_lock = threading.Lock()


def _get_model():
    global _model
    with _lock:
        if _model is None:
            try:
                from faster_whisper import WhisperModel
            except ImportError as e:
                raise Unavailable("Server transcription is not installed here; use browser transcription.") from e

            log.info("Loading Whisper model %s (first run downloads it)", MODEL_SIZE)
            _model = WhisperModel(MODEL_SIZE, device="auto", compute_type="int8")
    return _model


def transcribe(audio: bytes, suffix: str = ".webm", prompt: str | None = None) -> str:
    """Transcribe one short audio segment. `prompt` passes recent text so
    Whisper keeps names and spelling consistent across segments."""
    if MOCK:
        return f"(mock transcript of a {len(audio) // 1024} KB audio segment)"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=True) as f:
        f.write(audio)
        f.flush()
        segments, _info = _get_model().transcribe(
            f.name,
            language=LANGUAGE,
            vad_filter=True,  # drop silence so quiet segments return nothing
            initial_prompt=prompt,
            beam_size=5,
        )
        return " ".join(s.text.strip() for s in segments).strip()
