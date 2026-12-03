"""Audio encoding helpers: float32 PCM -> WAV / MP3, resampling, duration.

Nothing here needs ffmpeg for the common paths:

* WAV  -> libsndfile (via soundfile), 16-bit PCM
* MP3  -> libsndfile >= 1.2 (bundled with soundfile wheels) or `lameenc`,
          with an ffmpeg fallback for older setups
* rate -> scipy polyphase resampling (24 kHz native -> any 8-48 kHz)

ffmpeg is only used when neither encoder is available, which keeps the service
portable to machines that have no external binaries at all.
"""

from __future__ import annotations

import io
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np

WAV_MIME = "audio/wav"
MP3_MIME = "audio/mpeg"
FORMATS = {"wav": WAV_MIME, "mp3": MP3_MIME}


class AudioError(RuntimeError):
    pass


class EncoderUnavailable(AudioError):
    """Requested container cannot be produced on this machine (-> HTTP 501)."""


# --------------------------------------------------------------------- ffmpeg
def _candidates(configured: str, root: Path) -> list[str]:
    out: list[str] = []
    if configured:
        out.append(configured)
    found = shutil.which("ffmpeg")
    if found:
        out.append(found)
    out.append(str(root / "tools" / "ffmpeg" / "ffmpeg.exe"))
    out.append(str(root / "tools" / "ffmpeg.exe"))
    return out


def find_ffmpeg(configured: str = "", root: Path | None = None) -> str | None:
    for candidate in _candidates(configured, root or Path.cwd()):
        if not candidate:
            continue
        path = Path(candidate)
        if path.is_file():
            return str(path)
        resolved = shutil.which(candidate)
        if resolved:
            return resolved
    return None


def _library_mp3_support() -> bool:
    import soundfile as sf

    try:
        return "MP3" in sf.available_formats()
    except Exception:  # noqa: BLE001
        return False


def _lameenc_available() -> bool:
    try:
        import lameenc  # noqa: F401

        return True
    except Exception:  # noqa: BLE001
        return False


# ------------------------------------------------------------------ resampling
def resample(audio: np.ndarray, source_rate: int, target_rate: int) -> np.ndarray:
    if source_rate == target_rate or not len(audio):
        return audio
    from math import gcd

    from scipy.signal import resample_poly

    factor = gcd(int(source_rate), int(target_rate))
    up = int(target_rate) // factor
    down = int(source_rate) // factor
    out = resample_poly(audio.astype(np.float32), up, down)
    return np.ascontiguousarray(np.clip(out, -1.0, 1.0), dtype=np.float32)


# ------------------------------------------------------------------- encoding
def to_wav_bytes(audio: np.ndarray, sample_rate: int) -> bytes:
    """Encode float32 mono PCM as a 16-bit PCM WAV file."""
    import soundfile as sf

    audio = np.asarray(audio, dtype=np.float32).reshape(-1)
    buffer = io.BytesIO()
    sf.write(buffer, np.clip(audio, -1.0, 1.0), sample_rate, format="WAV", subtype="PCM_16")
    return buffer.getvalue()


def to_mp3_bytes(audio: np.ndarray, sample_rate: int, bitrate: str = "128k") -> bytes:
    """Encode MP3 with libsndfile first, then lameenc, then ffmpeg."""
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)

    if _library_mp3_support():
        import soundfile as sf

        buffer = io.BytesIO()
        try:
            sf.write(buffer, np.clip(audio, -1.0, 1.0), sample_rate, format="MP3")
            data = buffer.getvalue()
            if len(data) > 256:
                return data
        except Exception:  # noqa: BLE001 - fall through to the other encoders
            pass

    if _lameenc_available():
        import lameenc

        pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2")
        encoder = lameenc.Encoder()
        encoder.set_bit_rate(int(bitrate.rstrip("k")) if bitrate.endswith("k") else 128)
        encoder.set_in_sample_rate(int(sample_rate))
        encoder.set_channels(1)
        encoder.set_quality(2)
        data = encoder.encode(pcm.tobytes()) + encoder.flush()
        if len(data) > 256:
            return data

    raise EncoderUnavailable(
        "cannot encode MP3: no MP3 encoder available "
        "(upgrade soundfile/libsndfile, install lameenc, or point TTS_FFMPEG at ffmpeg)"
    )


def encode_with_ffmpeg(
    audio: np.ndarray,
    sample_rate: int,
    fmt: str,
    ffmpeg: str,
    *,
    bitrate: str = "128k",
    target_sample_rate: int | None = None,
    temp_dir: str | None = None,
) -> bytes:
    wav_bytes = to_wav_bytes(audio, sample_rate)
    directory = tempfile.mkdtemp(prefix="tts-", dir=temp_dir or None)
    src = Path(directory) / "in.wav"
    dst = Path(directory) / ("out.wav" if fmt == "wav" else "out.mp3")
    log_path = Path(directory) / "ffmpeg.log"
    try:
        src.write_bytes(wav_bytes)
        command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y"]
        # Version 4.x wants an explicit demuxer for WAV when the build is trimmed.
        command += ["-f", "wav", "-i", str(src)]
        if target_sample_rate and target_sample_rate != sample_rate:
            command += ["-ar", str(int(target_sample_rate))]
        if fmt == "mp3":
            command += ["-codec:a", "libmp3lame", "-b:a", bitrate]
        else:
            command += ["-codec:a", "pcm_s16le"]
        command.append(str(dst))

        # Redirect to a file instead of pipes: pipes are unavailable in some
        # restricted environments and can deadlock on long stderr.
        with log_path.open("wb") as log_file:
            result = subprocess.run(
                command,
                stdin=subprocess.DEVNULL,
                stdout=log_file,
                stderr=log_file,
                timeout=120,
                check=False,
            )
        if result.returncode != 0 or not dst.is_file():
            detail = log_path.read_bytes().decode("utf-8", "replace").strip() if log_path.is_file() else ""
            raise AudioError(f"ffmpeg exited with {result.returncode}: {detail[:400]}")
        return dst.read_bytes()
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def encode(
    audio: np.ndarray,
    sample_rate: int,
    fmt: str,
    *,
    target_sample_rate: int | None = None,
    ffmpeg: str | None = None,
    bitrate: str = "128k",
    temp_dir: str | None = None,
) -> tuple[bytes, str]:
    """Return ``(bytes, mime)`` for the requested container / sample rate."""
    fmt = (fmt or "wav").lower()
    if fmt not in FORMATS:
        raise AudioError(f"unsupported format: {fmt}")

    samples = np.asarray(audio, dtype=np.float32).reshape(-1)
    rate = int(target_sample_rate or sample_rate)
    if rate != sample_rate:
        samples = resample(samples, sample_rate, rate)

    if fmt == "wav":
        return to_wav_bytes(samples, rate), WAV_MIME

    try:
        return to_mp3_bytes(samples, rate, bitrate), MP3_MIME
    except EncoderUnavailable:
        if ffmpeg:
            try:
                return encode_with_ffmpeg(
                    samples,
                    rate,
                    "mp3",
                    ffmpeg,
                    bitrate=bitrate,
                    temp_dir=temp_dir,
                ), MP3_MIME
            except AudioError:
                pass
        raise


def duration_seconds(audio: np.ndarray, sample_rate: int) -> float:
    if not len(audio):
        return 0.0
    return round(float(len(audio)) / float(sample_rate), 3)


def cleanup_temp_dir(path: str, max_age_hours: float = 24.0) -> None:
    """Remove stale ffmpeg temp folders (best effort)."""
    base = Path(path)
    if not base.is_dir():
        return
    import time

    cutoff = time.time() - max_age_hours * 3600
    for child in base.iterdir():
        try:
            if child.is_dir() and child.stat().st_mtime < cutoff:
                shutil.rmtree(child, ignore_errors=True)
        except OSError:
            pass
