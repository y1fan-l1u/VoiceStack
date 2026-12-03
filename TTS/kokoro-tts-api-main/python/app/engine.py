"""Kokoro-82M-v1.1-zh engine wrapper.

The rest of the service only ever talks to :class:`TTSEngine`; the model, the
G2P pipeline, chunking, threading and warm-up are all encapsulated here.  A
caller therefore only sends text and picks a voice -- swapping the model in the
future means editing this file alone.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any, Iterable

import numpy as np

from .config import Settings
from .text_utils import chunk_text, is_speakable, normalize

logger = logging.getLogger("tts.engine")

APP_DIR = Path(__file__).resolve().parent


class TTSError(RuntimeError):
    """Base class for engine errors surfaced as HTTP errors."""

    status_code = 500
    code = "engine_error"


class TTSEmptyText(TTSError):
    status_code = 400
    code = "empty_text"


class TTSUnknownVoice(TTSError):
    status_code = 400
    code = "unknown_voice"


class TTSTextTooLong(TTSError):
    status_code = 400
    code = "text_too_long"


class TTSBusy(TTSError):
    status_code = 503
    code = "busy"


def load_voice_catalog() -> dict[str, Any]:
    path = APP_DIR / "voices.json"
    if path.is_file():
        return json.loads(path.read_text(encoding="utf-8"))
    return {"model": "hexgrad/Kokoro-82M-v1.1-zh", "sample_rate": 24000, "default": "zf_001", "voices": []}


def _speed_curve(len_ps: int) -> float:
    """Pace long segments down, as recommended by the model card.

    The model was trained on segments up to ~100 tokens; beyond that it tends
    to rush.  This piecewise-linear curve keeps long paragraphs intelligible.
    """
    if len_ps <= 83:
        return 1.0
    if len_ps < 183:
        return 1.0 - (len_ps - 83) / 500.0
    return 0.8


class TTSEngine:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.model = None
        self.pipeline = None
        self.device = "cpu"
        self.sample_rate = settings.sample_rate
        self.ready = False
        self.load_started_at: float | None = None
        self.load_seconds: float | None = None
        self.load_error: str | None = None
        self.last_error: str | None = None
        self.total_requests = 0
        self.total_audio_seconds = 0.0
        self._lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(settings.max_concurrency)
        self._cache: "OrderedDict[str, np.ndarray]" = OrderedDict()
        self._cache_lock = threading.Lock()
        self.catalog = load_voice_catalog()
        self.voice_index = {v["id"]: v for v in self.catalog.get("voices", [])}

    # ---------------------------------------------------------------- voices
    def list_voices(self) -> list[dict[str, Any]]:
        return self.catalog.get("voices", [])

    def has_voice(self, voice_id: str) -> bool:
        # Unknown ids are still allowed if the catalog is incomplete/empty.
        return not self.voice_index or voice_id in self.voice_index

    # ------------------------------------------------------------------ load
    def resolve_device(self) -> str:
        wanted = (self.settings.device or "auto").lower()
        try:
            import torch
        except Exception:  # pragma: no cover - torch missing
            return "cpu"
        if wanted in {"cpu", "cuda", "mps"}:
            if wanted == "cuda" and not torch.cuda.is_available():
                logger.warning("TTS_DEVICE=cuda but CUDA is unavailable; falling back to CPU")
                return "cpu"
            return wanted
        if torch.cuda.is_available():
            return "cuda"
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            return "mps"
        return "cpu"

    def _build_en_callable(self):
        """Optional English G2P so embedded English words are read correctly.

        misaki's full English G2P needs spaCy's ``en_core_web_sm`` (and calls
        ``spacy download`` when it is missing, which can block for minutes on a
        machine without network).  We therefore use the espeak-ng fallback that
        misaki already ships for out-of-dictionary words: it maps to the same
        phoneme alphabet Kokoro was trained on, needs no model download, and
        covers any Latin text.
        """
        if not self.settings.en_fallback:
            return None

        result: dict[str, object] = {}

        def build() -> None:
            try:
                from misaki.espeak import EspeakFallback

                fallback = EspeakFallback(british=False)

                class _Token:
                    __slots__ = ("text",)

                    def __init__(self, text: str) -> None:
                        self.text = text

                def en_callable(text: str) -> str:
                    phonemes, _ = fallback(_Token(text))
                    return phonemes or ""

                result["callable"] = en_callable
            except Exception as exc:  # noqa: BLE001
                result["error"] = exc

        worker = threading.Thread(target=build, name="en-g2p", daemon=True)
        worker.start()
        worker.join(self.settings.en_timeout_s)
        if worker.is_alive():
            logger.warning(
                "English G2P init did not finish within %.0fs; English words will be skipped",
                self.settings.en_timeout_s,
            )
            return None
        if "error" in result:
            logger.warning("English G2P unavailable (%s); English words may be skipped", result["error"])
            return None
        logger.info("English fallback G2P ready (espeak-ng)")
        return result.get("callable")  # type: ignore[return-value]

    def load(self) -> None:
        import torch
        from kokoro import KModel, KPipeline

        self.load_started_at = time.time()
        if self.settings.torch_threads > 0:
            torch.set_num_threads(self.settings.torch_threads)
        self.device = self.resolve_device()
        logger.info("loading %s on %s", self.settings.repo_id, self.device)

        self.model = KModel(repo_id=self.settings.repo_id).to(self.device).eval()
        en_callable = self._build_en_callable()
        self.pipeline = KPipeline(
            lang_code="z",
            repo_id=self.settings.repo_id,
            model=self.model,
            en_callable=en_callable,
        )
        self.sample_rate = int(
            getattr(self.pipeline, "sample_rate", None)
            or getattr(self.model, "sample_rate", None)
            or self.settings.sample_rate
        )

        if self.settings.warmup:
            try:
                self._synthesize_uncached("你好，语音合成服务已就绪。", self.settings.default_voice, 1.0)
            except Exception as exc:  # noqa: BLE001
                logger.warning("warm-up synthesis failed: %s", exc)

        self.load_seconds = round(time.time() - self.load_started_at, 2)
        self.ready = True
        logger.info(
            "model ready in %.1fs (device=%s, sample_rate=%d, voices=%d)",
            self.load_seconds,
            self.device,
            self.sample_rate,
            len(self.voice_index),
        )

    def load_in_background(self) -> None:
        def runner() -> None:
            try:
                self.load()
            except Exception as exc:  # noqa: BLE001
                self.load_error = f"{type(exc).__name__}: {exc}"
                logger.exception("model load failed")

        threading.Thread(target=runner, name="tts-loader", daemon=True).start()

    # ------------------------------------------------------------- synthesis
    def _speed_callable(self, speed: float):
        def callable_(len_ps: int) -> float:
            return float(speed) * _speed_curve(len_ps)

        return callable_

    def _iter_audio(self, chunks: Iterable[str], voice: str, speed: float):
        pipeline = self.pipeline
        assert pipeline is not None
        speed_fn = self._speed_callable(speed)
        for chunk in chunks:
            for _gs, ps, audio in pipeline(chunk, voice=voice, speed=speed_fn):
                if not ps:
                    continue
                wave = audio
                if hasattr(wave, "detach"):
                    wave = wave.detach().cpu().numpy()
                wave = np.asarray(wave, dtype=np.float32).reshape(-1)
                if wave.size:
                    yield wave

    def _synthesize_uncached(self, text: str, voice: str, speed: float) -> np.ndarray:
        chunks = chunk_text(text, self.settings.max_chunk_chars)
        if not chunks:
            raise TTSEmptyText("text contains nothing speakable")

        gap = np.zeros(
            int(self.sample_rate * max(self.settings.chunk_gap_ms, 0) / 1000), dtype=np.float32
        )
        pieces: list[np.ndarray] = []
        with self._lock:
            for wave in self._iter_audio(chunks, voice, speed):
                if pieces and gap.size:
                    pieces.append(gap)
                pieces.append(wave)
        if not pieces:
            raise TTSEmptyText("the model produced no audio for this text")
        audio = np.concatenate(pieces) if len(pieces) > 1 else pieces[0]
        return np.clip(audio, -1.0, 1.0).astype(np.float32)

    def _cache_key(self, text: str, voice: str, speed: float) -> str:
        return f"{voice}|{speed:.3f}|{hash(normalize(text))}"

    def _cache_get(self, key: str) -> np.ndarray | None:
        with self._cache_lock:
            audio = self._cache.get(key)
            if audio is not None:
                self._cache.move_to_end(key)
            return audio

    def _cache_put(self, key: str, audio: np.ndarray) -> None:
        limit = self.settings.cache_size
        if limit <= 0:
            return
        with self._cache_lock:
            self._cache[key] = audio
            self._cache.move_to_end(key)
            while len(self._cache) > limit:
                self._cache.popitem(last=False)

    def synthesize(self, text: str, voice: str | None = None, speed: float | None = None) -> tuple[np.ndarray, int]:
        if not self.ready:
            raise TTSBusy(self.load_error or "model is still loading")
        text = (text or "").strip()
        if not is_speakable(text):
            raise TTSEmptyText("text contains nothing speakable")
        if len(normalize(text)) > self.settings.max_chars:
            raise TTSTextTooLong(
                f"text is too long ({len(normalize(text))} > {self.settings.max_chars} characters); "
                "split it into several requests"
            )

        voice = (voice or self.settings.default_voice).strip()
        if not self.has_voice(voice):
            raise TTSUnknownVoice(f"unknown voice '{voice}'")

        speed = float(speed) if speed is not None else float(self.settings.default_speed)
        speed = min(max(speed, 0.5), 2.0)

        key = self._cache_key(text, voice, speed)
        cached = self._cache_get(key)
        if cached is not None:
            self._record(len(cached))
            return cached, self.sample_rate

        if not self._slots.acquire(timeout=self.settings.queue_timeout_s):
            raise TTSBusy("server is busy; retry later")
        try:
            audio = self._synthesize_uncached(text, voice, speed)
        except TTSError:
            raise
        except Exception as exc:  # noqa: BLE001
            self.last_error = f"{type(exc).__name__}: {exc}"
            logger.exception("synthesis failed")
            raise TTSError(f"synthesis failed: {exc}") from exc
        finally:
            self._slots.release()

        self._cache_put(key, audio)
        self._record(len(audio))
        return audio, self.sample_rate

    def _record(self, samples: int) -> None:
        self.total_requests += 1
        self.total_audio_seconds += samples / float(self.sample_rate or 24000)

    # ------------------------------------------------------------------ info
    def info(self) -> dict[str, Any]:
        return {
            "ready": self.ready,
            "model": self.settings.repo_id,
            "device": self.device,
            "sample_rate": self.sample_rate,
            "voices": len(self.voice_index),
            "default_voice": self.settings.default_voice,
            "max_chars": self.settings.max_chars,
            "load_seconds": self.load_seconds,
            "load_error": self.load_error,
            "last_error": self.last_error,
            "requests": self.total_requests,
            "audio_seconds": round(self.total_audio_seconds, 1),
            "cache_size": len(self._cache),
        }
