"""Start the TTS API:  python run.py  [--host 0.0.0.0] [--port 8020]"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

PY_DIR = Path(__file__).resolve().parent
if str(PY_DIR) not in sys.path:
    sys.path.insert(0, str(PY_DIR))


def main() -> int:
    parser = argparse.ArgumentParser(description="Kokoro-82M-v1.1-zh TTS API server")
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--log-level", default=None)
    args = parser.parse_args()

    from app.config import settings

    host = args.host or settings.host
    port = args.port or settings.port
    log_level = args.log_level or settings.log_level

    import uvicorn

    uvicorn.run("app.main:app", host=host, port=port, log_level=log_level, reload=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
