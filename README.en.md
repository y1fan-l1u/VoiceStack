[中文](README.md) | [English](README.en.md)

# Voice Stack — Local ASR + Kokoro TTS + Voice Hub

A local speech stack for Windows: **speech-to-text (ASR) → text → text-to-speech (TTS)**, plus a web dashboard that ties the two together.
All three services bind to `127.0.0.1` only; audio and text never leave the machine.

```
Browser / your app
        │
        ├── HTTP ──► Voice Hub     :8790   (dashboard + /api proxy)
        │                 │
        │                 ├── HTTP ──► ASR API      :8765   (audio → text)
        │                 └── HTTP ──► Kokoro TTS   :8020   (text → audio)
        │
        └── or call the ASR / TTS HTTP APIs directly
```

## Layout

| Path | Contents | Runtime |
|---|---|---|
| `ASR/ASR API/` | Local STT service, `stt_server.py`, pluggable engines (SenseVoice / whisper.cpp / Volcano Doubao) | Python 3.10+, no third-party dependencies |
| `TTS/kokoro-tts-api-main/` | Kokoro-82M-v1.1-zh speech synthesis API (FastAPI + PyTorch), including a Node gateway | Python 3.10+, Node.js 18+ |
| `hub/` | Voice Hub: web dashboard that proxies both backends | Node.js 18+, no dependencies |

Each subproject has its own Chinese/English README. For API details, parameters, and troubleshooting, see those docs.

## Requirements

- Windows 10 / 11
- Python 3.10 or newer (the `py` launcher must be available)
- Node.js 18 or newer
- Disk: about 80 MB for the code; another ~1.2 GB for model weights (not shipped with the repo)

## Quick start

The three services are independent; start only the ones you need.

### 1. ASR (audio → text)

```powershell
cd "ASR\ASR API"

# First run: create your own engine config (the repo has no engines.json with secrets)
copy engines.example.json engines.json

# Download the SenseVoice model + VAD (~244 MB; falls back to mirrors)
node download-models.mjs

# Start the service (default port 8765)
python stt_server.py --engine sensevoice
```

Test it:

```powershell
curl.exe -X POST http://127.0.0.1:8765/transcribe --data-binary "@sample.wav"
```

GUI: double-click `打开模型切换.bat` ("open model switcher"), or run `python stt_gui.py`.

> The cloud engine `doubao-stream` needs a Volcano Engine API key.
> Put `api_key` in `engines.json`, or set `VOLC_API_KEY` and use `api_key_env`.
> **Never commit the key.** See `ASR/ASR API/README.en.md`.

### 2. TTS (text → speech)

```powershell
cd "TTS\kokoro-tts-api-main"

# One-time setup: create .venv and install CPU PyTorch + dependencies
install.bat

# Start the service (default port 8020)
start-api.bat
```

The first start downloads the Kokoro model (~330 MB, cached under `models\hf`).
Once running, <http://127.0.0.1:8020/> is a playground and <http://127.0.0.1:8020/docs> is the API reference.

```powershell
curl.exe -X POST http://127.0.0.1:8020/v1/tts `
  -H "Content-Type: application/json" `
  -d '{"text":"你好，欢迎使用语音合成接口。","voice":"zf_001"}' `
  --output hello.wav
```

### 3. Voice Hub (dashboard)

```powershell
cd hub
start.bat
```

Open <http://127.0.0.1:8790>. The Hub only proxies requests; if ASR or TTS is down, the page shows it as offline.

## Ports

| Service | Default | How to change |
|---|---|---|
| ASR API | http://127.0.0.1:8765 | `--port` flag / config in `stt_server.py` |
| Kokoro TTS | http://127.0.0.1:8020 | `TTS_PORT` env var |
| TTS Node gateway | http://127.0.0.1:8030 | `NODE_TTS_PORT` env var |
| Voice Hub | http://127.0.0.1:8790 | `HUB_PORT` env var |

## Why models and `.venv` are not in the repo

GitHub caps individual files at 100 MB and recommends keeping repositories under 1 GB, while model weights and virtual environments easily reach 1–2 GB.
This repo therefore contains only source, scripts, and docs. These items are generated or downloaded locally:

- `ASR/ASR API/models/` — re-download with `node download-models.mjs`
- `TTS/kokoro-tts-api-main/models/` — downloaded automatically on the first TTS start
- `TTS/kokoro-tts-api-main/.venv/` — recreate with `install.bat`
- `.tmp/`, `__pycache__/`, logs, and other runtime artifacts
- Project reports and local secret/config files

`.gitignore` already encodes these rules. Before deleting or editing it, make sure no large file or secret can slip into a commit.

## Sources and licenses

- Kokoro-82M-v1.1-zh model: <https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh> (Apache-2.0)
- whisper.cpp: <https://github.com/ggml-org/whisper.cpp> (MIT)
- FunASR / SenseVoice: <https://github.com/modelscope/FunASR>

Third-party components and models keep their original licenses; preserve the copyright and license notices when redistributing.
