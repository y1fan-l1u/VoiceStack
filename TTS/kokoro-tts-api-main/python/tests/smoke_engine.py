"""Engine smoke test with a UTF-8 report:  python tests/smoke_engine.py

Writes logs/smoke-report.txt (UTF-8, safe to read directly), saves wav files to
.tmp/samples and prints a per-case timing table.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

PY_DIR = Path(__file__).resolve().parents[1]
ROOT = PY_DIR.parent
sys.path.insert(0, str(PY_DIR))

import numpy as np  # noqa: E402

from app.audio_utils import to_wav_bytes  # noqa: E402
from app.config import settings  # noqa: E402
from app.engine import TTSEngine  # noqa: E402

CASES = [
    ("short", "你好，欢迎使用语音合成接口。", "zf_001", 1.0),
    ("mixed", "我们使用 Kokoro 模型来做 TTS，效果不错。", "zf_001", 1.0),
    ("male", "人工智能正在改变世界，语音合成也越来越自然了。", "zm_010", 1.0),
    ("long", "人工智能正在改变世界。" * 10, "zf_001", 1.0),
    ("slow", "这句话用较慢的语速朗读。", "zf_001", 0.8),
    ("fast", "这句话用较快的语速朗读。", "zf_001", 1.2),
]


def main() -> int:
    out_dir = ROOT / ".tmp" / "samples"
    out_dir.mkdir(parents=True, exist_ok=True)
    report_path = ROOT / "logs" / "smoke-report.txt"
    report_path.parent.mkdir(parents=True, exist_ok=True)

    engine = TTSEngine(settings)
    lines: list[str] = []
    started = time.time()
    engine.load()
    lines.append(f"load: {time.time() - started:.1f}s device={engine.device} sr={engine.sample_rate}")

    # Show what the G2P actually produced for a sample sentence.
    with engine._lock:
        for _gs, ps, audio in engine.pipeline("你好，欢迎使用语音合成接口。", voice="zf_001"):
            lines.append(f"phonemes: {ps!r}")
            lines.append(f"samples: {len(audio)}")

    for name, text, voice, speed in CASES:
        t0 = time.time()
        audio, sr = engine.synthesize(text, voice, speed)
        elapsed = time.time() - t0
        seconds = len(audio) / sr
        wav = to_wav_bytes(audio, sr)
        (out_dir / f"{name}.wav").write_bytes(wav)
        lines.append(
            f"{name:6s} chars={len(text):3d} voice={voice} speed={speed} "
            f"audio={seconds:6.2f}s synth={elapsed:6.2f}s rtf={elapsed / max(seconds, 1e-6):.2f} "
            f"peak={float(np.abs(audio).max()):.3f} bytes={len(wav)}"
        )

    # second call for the same text should hit the cache
    t0 = time.time()
    engine.synthesize(CASES[0][1], CASES[0][2], CASES[0][3])
    lines.append(f"cache-hit: {(time.time() - t0) * 1000:.1f} ms")

    lines.append(json.dumps(engine.info(), ensure_ascii=False))
    report_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines).encode("ascii", "replace").decode("ascii"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
