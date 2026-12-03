"""Configuration for the Kokoro TTS HTTP service.

Everything is controlled through environment variables (or a ``.env`` file at
the project root) so the same code runs unchanged on a laptop and on a server.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]


def _load_dotenv() -> None:
    """Minimal .env loader: KEY=VALUE lines, '#' comments, no expansion."""
    for candidate in (PROJECT_ROOT / ".env", Path.cwd() / ".env"):
        if not candidate.is_file():
            continue
        for raw in candidate.read_text(encoding="utf-8-sig").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            # Real environment variables always win over the file.
            os.environ.setdefault(key, value)
        break


def _str(name: str, default: str) -> str:
    return os.environ.get(name, default).strip()


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def _float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def _bool(name: str, default: bool) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on", "y"}


def _list(name: str) -> tuple[str, ...]:
    raw = os.environ.get(name, "")
    return tuple(part.strip() for part in raw.split(",") if part.strip())


@dataclass(frozen=True)
class Settings:
    # --- model -----------------------------------------------------------
    repo_id: str = "hexgrad/Kokoro-82M-v1.1-zh"
    device: str = "auto"                # auto | cpu | cuda | mps
    default_voice: str = "zf_001"
    default_speed: float = 1.0
    # --- text handling ---------------------------------------------------
    max_chars: int = 2000               # hard limit for one request
    max_chunk_chars: int = 120          # soft limit per synthesis chunk
    chunk_gap_ms: int = 200             # silence inserted between chunks
    en_fallback: bool = True            # read embedded English words too
    en_timeout_s: float = 20.0          # max time to build the English G2P
    # --- audio -----------------------------------------------------------
    sample_rate: int = 24000            # native rate of the model
    default_format: str = "wav"         # wav | mp3
    mp3_bitrate: str = "128k"
    ffmpeg: str = ""                    # empty -> search PATH / bundled copy
    temp_dir: str = ""
    # --- http ------------------------------------------------------------
    host: str = "127.0.0.1"
    port: int = 8020
    api_keys: tuple[str, ...] = ()
    cors_origins: tuple[str, ...] = ("*",)
    max_concurrency: int = 1
    queue_timeout_s: float = 120.0
    cache_size: int = 64                 # identical requests served from RAM
    # --- runtime ---------------------------------------------------------
    warmup: bool = True
    torch_threads: int = 0              # 0 => let torch decide
    hf_home: str = ""
    hf_endpoint: str = ""
    hf_offline: bool = False
    log_level: str = "info"
    # --- meta ------------------------------------------------------------
    root: Path = field(default=PROJECT_ROOT)

    @classmethod
    def load(cls) -> "Settings":
        _load_dotenv()
        root = PROJECT_ROOT
        hf_home = _str("HF_HOME", "")
        if not hf_home:
            hf_home = str(root / "models" / "hf")
        os.environ.setdefault("HF_HOME", hf_home)
        endpoint = _str("HF_ENDPOINT", "")
        if endpoint:
            os.environ.setdefault("HF_ENDPOINT", endpoint)
        if _bool("HF_HUB_OFFLINE", False):
            os.environ.setdefault("HF_HUB_OFFLINE", "1")
        temp_dir = _str("TTS_TEMP_DIR", "") or str(root / ".tmp" / "tts")
        Path(temp_dir).mkdir(parents=True, exist_ok=True)

        return cls(
            repo_id=_str("TTS_MODEL_REPO", "hexgrad/Kokoro-82M-v1.1-zh"),
            device=_str("TTS_DEVICE", "auto").lower(),
            default_voice=_str("TTS_DEFAULT_VOICE", "zf_001"),
            default_speed=_float("TTS_DEFAULT_SPEED", 1.0),
            max_chars=_int("TTS_MAX_CHARS", 2000),
            max_chunk_chars=_int("TTS_MAX_CHUNK_CHARS", 120),
            chunk_gap_ms=_int("TTS_CHUNK_GAP_MS", 200),
            en_fallback=_bool("TTS_EN_FALLBACK", True),
            en_timeout_s=_float("TTS_EN_TIMEOUT", 20.0),
            sample_rate=_int("TTS_SAMPLE_RATE", 24000),
            default_format=_str("TTS_DEFAULT_FORMAT", "wav").lower(),
            mp3_bitrate=_str("TTS_MP3_BITRATE", "128k"),
            ffmpeg=_str("TTS_FFMPEG", ""),
            temp_dir=temp_dir,
            host=_str("TTS_HOST", "127.0.0.1"),
            port=_int("TTS_PORT", 8020),
            api_keys=_list("TTS_API_KEYS"),
            cors_origins=_list("TTS_CORS_ORIGINS") or ("*",),
            max_concurrency=max(1, _int("TTS_MAX_CONCURRENCY", 1)),
            queue_timeout_s=_float("TTS_QUEUE_TIMEOUT", 120.0),
            cache_size=max(0, _int("TTS_CACHE_SIZE", 64)),
            warmup=_bool("TTS_WARMUP", True),
            torch_threads=_int("TTS_TORCH_THREADS", 0),
            hf_home=hf_home,
            hf_endpoint=endpoint,
            hf_offline=_bool("HF_HUB_OFFLINE", False),
            log_level=_str("TTS_LOG_LEVEL", "info").lower(),
            root=root,
        )


settings = Settings.load()
