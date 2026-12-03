[中文](README.md) | [English](README.en.md)

# Local STT Service

Microphone in, text out. A speech-recognition module for other programs / agents on the same machine to call.

**Pure CPU inference, VRAM usage permanently 0** — it will not compete with your games for the 3 GB of VRAM on that GTX 1060.

> **This copy (`ASR API/`) is already wired to Volcano Engine's "Doubao Streaming Speech Recognition 2.0"**, and that is the default engine.
> See [Cloud engine: Doubao Streaming Speech Recognition 2.0](#cloud-engine-doubao-streaming-speech-recognition-20) below.
> To go back to purely local: `python stt_server.py --engine sensevoice`, or click a row in the GUI.

---

## GUI (recommended entry point)

**Double-click `打开模型切换.bat`** (open the model switcher) to bring up:

```
┌─ Local STT ─────────────────────────────────────────────┐
│  ● Service running  127.0.0.1:8765    Current model: sensevoice │
├─────────────────────────────────────────────────────────┤
│  Engine              Type   Model                Size    Status    │
│  sensevoice          cmd    sensevoice-small…   242 MB ● in use    │
│  whisper-turbo       cmd    ggml-large-v3-t…    547 MB ○ available │
│  whisper-turbo-auto  cmd    ggml-large-v3-t…    547 MB ○ available │
│  qwen3-asr           http   qwen3-asr                  ○ no response │
│  …                                                               │
├─────────────────────────────────────────────────────────┤
│  Most accurate for Chinese, 242 MB, 5.5 s audio recognized in 0.35 s │
│  [Switch to this model] [Refresh]     [Open in browser] [Start service] │
└─────────────────────────────────────────────────────────┘
```

**A single click on `切换到此模型` (switch to this model) applies it immediately** —
if the service is running it hot-switches on the spot; if it is not, the choice is written to `engines.json` and loaded the next time the service starts.
**Double-clicking a row** also switches.

The interface can also **start / stop the service** directly, so there is no need to open a terminal.

You can open it from the command line as well:

```powershell
python stt_gui.py
```

> Zero dependencies: only Python's standard-library tkinter, nothing to install with pip.

---

## Quick start (command line)

```powershell
cd "F:\dl\Project\DSH 1st test\ASR Lynas Local"
python stt_server.py
```

Once started, the service listens on `http://127.0.0.1:8765`.

Command-line self-test (it reports `no_speech` if you do not speak):

```powershell
python stt_server.py --once
```

Transcribe a single audio file directly:

```powershell
python stt_server.py --file sample.wav
```

---

## API

### `GET /health` — service status

```json
{"status":"ok","model":"sensevoice-small-q8.gguf","sample_rate":16000,"engine":"SenseVoice-Small (CPU)"}
```

### `POST /listen` — record the microphone until you finish speaking, return the text ⭐ main endpoint

Optional JSON parameters:

| Parameter | Default | Description |
|---|---|---|
| `max_seconds` | 15 | Maximum recording length in seconds |
| `silence_ms` | 800 | Amount of silence that counts as "finished speaking" |
| `start_timeout` | 8 | Seconds to wait for speech before giving up |
| `min_speech_ms` | 200 | Minimum valid speech duration (filters out coughing and similar noise) |

Returns:

```json
{"text":"今天天气不错","reason":"ok","speech_ms":1840,"record_ms":2650,"asr_ms":410}
```

`reason` values: `ok` (normal), `no_speech` (no human speech detected), `max_seconds` (truncated by the time limit), `too_short` (too short).

### `POST /transcribe` — transcribe a piece of audio (raw bytes in the body)

Supports wav / mp3 / flac, any sample rate and any number of channels.

```json
{"text":"..."}
```

---

## How other programs call it

**PowerShell**

```powershell
(Invoke-RestMethod -Uri http://127.0.0.1:8765/listen -Method Post).text
```

**Python**

```python
import requests
text = requests.post("http://127.0.0.1:8765/listen", json={}).json()["text"]
```

**Node / TypeScript**

```js
const { text } = await (await fetch("http://127.0.0.1:8765/listen", { method: "POST" })).json();
```

**curl**

```bash
curl -X POST http://127.0.0.1:8765/listen
```

**For agents / MCP**: `/listen` is blocking — the call does not return until you have finished speaking.
An agent can simply treat it as a "listen to one sentence from me" tool. If you want it wrapped as an MCP tool, tell me; it only takes a very thin layer.

---

## Resource usage

| State | CPU | Memory | VRAM | Disk |
|---|---|---|---|---|
| Service idle | ~0% | ~25 MB | **0** | — |
| While you speak | bursty | +~250 MB | **0** | — |
| Disk total | — | — | — | **~250 MB** |

Measured (on your i7-7700):

- 5.5 s of audio → **recognized in 0.35 s** (about 16× real time)
- Full call including model load → **about 1 s**

### Three measures so it does not compete for resources

1. **Pure CPU** — the engine ships without a GPU backend, so VRAM usage is permanently 0
2. **The engine process starts with `BELOW_NORMAL_PRIORITY_CLASS`** — under the Windows scheduler, games and voice always win; it cannot compete
3. **It only computes when called** — when idle the service holds 25 MB of memory and 0% CPU, with no background polling at all

Recognition processes **exit as soon as they are done**, so there is no need for any "unload when idle" logic — the memory is handed back to you automatically.

---

## Files

| Path | Description |
|---|---|
| `打开模型切换.bat` | **Double-click to open the GUI** |
| `stt_gui.py` | The GUI itself (tkinter, zero dependencies) |
| `stt_server.py` | The service itself, **zero third-party dependencies** (standard library + ctypes) |
| `engines.json` | **Engine configuration — change the model here** |
| `runtime/` | FunASR engines (SenseVoice / Paraformer / VAD / Nano) |
| `tools/Release/whisper-cli.exe` | whisper.cpp BLAS build (CPU accelerated, no VRAM) |
| `models/sensevoice-small-q8.gguf` | SenseVoice-Small quantized model, 242 MB |
| `models/ggml-large-v3-turbo-q5_0.bin` | Whisper large-v3-turbo q5_0, 547 MB |
| `models/fsmn-vad.gguf` | Voice activity detection, 1.6 MB |
| `download-models.mjs` | Re-download / update the SenseVoice model |
| `volc_stream.py` | **Volcano Doubao streaming ASR client** (hand-written WebSocket + v3 protocol on the standard library; it also runs standalone from the command line) |
| `test_http_engine.py` | Self-test for the http engine (simulates the server, no real model needed) |
| `bench_whisper.py` | Whisper speed benchmark |
| `sample.wav` | Chinese test audio |

The recording part talks to the Windows `waveIn` API directly through `ctypes`, so **nothing needs to be installed with pip**, and it does not care which Python environment you use.

---

## Changing models (pluggable engines)

All engines are defined in **`engines.json`**, so **changing the model requires no code changes**.

```powershell
python stt_server.py --list-engines      # see which engines exist, which are ready, what is missing
```

Three ways to switch, from most explicit to easiest:

**1. Switch the quantization level** (q8 / f16 / f32 of the same model)
```powershell
python stt_server.py --model .\models\sensevoice-small-f16.gguf
```

**2. Switch to another FunASR model** (Paraformer / Fun-ASR-Nano)
Edit `engines.json`, change `"active"` to `"paraformer"` / `"nano"`, and restart.
(Download the model first — `--list-engines` tells you which file is missing.)

**3. Hot-switch while running** (no restart)
```powershell
curl -X POST http://127.0.0.1:8765/engine -d '{\"name\":\"paraformer\"}'
```
```powershell
(Invoke-RestMethod http://127.0.0.1:8765/engine -Method Post -Body '{"name":"paraformer"}')
```

### `GET /engines` — list all engines

```json
{"active":"sensevoice","engines":[
  {"name":"sensevoice","model":"sensevoice-small-q8.gguf","ready":true,"missing":[],"note":"..."},
  {"name":"paraformer","model":"paraformer-q8.gguf","ready":false,"missing":["paraformer-q8.gguf"]}
]}
```

### `POST /engine` — hot-switch

A failed switch returns 400 and says which file is missing; it never takes the service down.

### Three engine types

| Type | What it does | Good for |
|---|---|---|
| `cmd` (default) | Starts a command-line program on every call | Small models that load fast: SenseVoice, whisper.cpp |
| `http` | Calls an **always-running service** | Large models that cannot be reloaded repeatedly: Qwen3-ASR via llama-server |
| `volc-stream` | Goes through the **Volcano Doubao streaming speech recognition** cloud API (WebSocket + proprietary protocol) | When you want the strongest Chinese robustness without running a model locally |

#### `cmd` — plug in any command-line ASR

```json
"whisper-turbo": {
  "bin": "tools/whisper-cli.exe",
  "args": ["-m", "{model}", "-f", "{audio}", "-l", "zh", "-nt", "-t", "4"],
  "model": "models/ggml-large-v3-turbo.bin",
  "vad": ""
}
```

Placeholders: `{audio}` / `{model}` / `{vad}`, plus custom `vars`.
If `{vad}` is empty, the whole `--vad` argument pair is omitted automatically.

Output is taken from stdout as plain text by default; for unusual formats use `"format": "regex"` + `"pattern"`, or `"source": "stderr"` to read from stderr instead.

#### `http` — plug in an always-running service

```json
"qwen3-asr": {
  "type": "http",
  "url": "http://127.0.0.1:8080/v1/chat/completions",
  "api": "openai-chat",
  "model": "qwen3-asr",
  "prompt": "请把这段音频转成文字。",
  "extract": "choices.0.message.content"
}
```

| Field | Description |
|---|---|
| `api` | `openai-chat` (JSON + base64 audio), `openai-transcriptions` (multipart file upload), `raw` (raw bytes) |
| `extract` | Dot-separated path used to pull a value out of the response JSON |
| `headers` | Extra request headers (for authentication) |
| `extra_body` | Extra fields merged into the request body |

`--list-engines` **actually probes the port** and tells you whether the backend is up:

```
   qwen3-asr      qwen3-asr     missing: service not responding http://127.0.0.1:8080/v1/chat/completions
```
test

---

### Whisper large-v3-turbo (already installed)

**The q5_0 quantized build (547 MB) is installed**, not f16 — you only have 4.7 GB of free memory, while f16 needs 1.5 GB.
`engines.json` already contains three entries, all verified:

| Engine name | Language | Description |
|---|---|---|
| `whisper-turbo` | Chinese (`-l zh`) | Main choice |
| `whisper-turbo-auto` | Auto-detect | For foreign languages or mixed Chinese/English speech |
| `whisper-turbo-f16` | Chinese | Full precision, 1549 MB, download it yourself |

```powershell
python stt_server.py --engine whisper-turbo-auto
```

#### ⚠️ But its speed is a real problem

Measured (your i7-7700, 5.55 s of audio):

| Engine | Time | Real-time factor |
|---|---|---|
| **SenseVoice q8** | **0.35 s** | **16×** |
| Whisper turbo (t8) | 11.95 s | **0.46×** |
| Whisper turbo (t4) | 16.32 s | 0.34× |

**On this machine Whisper is slower than real time — one sentence takes 12–16 seconds to transcribe.** That is roughly 40× worse than SenseVoice.

The reason is Whisper's fixed architecture: **it pads any audio to 30 seconds before processing**,
so 3 seconds of speech costs almost the same computation as 30 seconds. For short utterances that is pure waste.
A 2017 i7-7700 (4 cores, no AVX-512) genuinely cannot drive a large-class model well.

**So the recommendation:**

| Scenario | Use |
|---|---|
| Push-to-talk, interactive input | `sensevoice` (0.35 s) |
| Occasional long-audio transcription / foreign-language ability | `whisper-turbo` (waiting a dozen seconds does not matter) |

To switch:
```powershell
python stt_server.py --engine whisper-turbo
# or hot-switch
(Invoke-RestMethod http://127.0.0.1:8765/engine -Method Post -Body '{"name":"whisper-turbo"}')
```

> To re-run the benchmark: `python bench_whisper.py`

### Qwen3-ASR

It uses the `qwen3vl` architecture plus mmproj, going through llama.cpp's multimodal path,
and the vendor recommends keeping it resident, so it uses the `http` type:

```powershell
llama-server -hf ggml-org/Qwen3-ASR-0.6B-GGUF --port 8080 --host 127.0.0.1 -t 4
```

Two model files: `Qwen3-ASR-0.6B-Q8_0.gguf` (767 MB) + `mmproj-...-Q8_0.gguf` (204 MB).
`-hf` downloads the mmproj along with the model automatically.

> ⚠️ Order matters: **start llama-server first, then start this service**. The other way round,
> `--list-engines` reports the backend as not responding, and switching to it with `POST /engine` is rejected too.

### Comparison of the three

| Option | Disk | Chinese CER ↓ | Speed on this machine | Resident memory |
|---|---|---|---|---|
| **SenseVoice q8** | **242 MB** | **7.99%** | **16× real time** | released when done |
| Whisper turbo q5_0 | 547 MB | ~23% | **0.4× real time** | released when done |
| Qwen3-ASR-0.6B | 971 MB | not measured | not measured | ~1 GB resident |

Qwen3-ASR's strengths are **multilingual support + language identification + timestamps**, not Chinese accuracy.
Whisper turbo's strengths are multilingual support and translation; Chinese is its weak spot (CER is 3× that of SenseVoice).

---

## Cloud engine: Doubao Streaming Speech Recognition 2.0

This copy adds a new engine type, `volc-stream`, which talks to Volcano Engine's **Doubao Streaming Speech Recognition 2.0**
(`volc.seedasr.sauc.duration`, the hourly edition). The default engine is already set to it.

```powershell
python stt_server.py --list-engines          # check status; doubao-stream is marked with *
python stt_server.py --engine doubao-stream  # start with it explicitly
```

Once the service is running, both `/listen` and `/transcribe` go to the Volcano cloud, with the API and response format **exactly as before**,
so callers do not change a single line of code.

### Measured (this machine → Volcano, 5.55 s Chinese audio)

| Engine | Time | Notes |
|---|---|---|
| **doubao-stream** (`bigmodel_nostream`) | **≈2.0 s** | Cloud round trip; the whole clip is pushed before results come back |
| doubao-stream-realtime (`bigmodel_async`) | ≈2.5 s | Text appears while speaking, good for live captioning |
| bigmodel (old bidirectional streaming path) | ≈3.5 s | |
| sensevoice (local CPU) | 0.35 s | No network, no cost, no audio upload |

A 22.2 s long clip took 5.3 s and produced 4 complete sentences with no truncation. The result matches local SenseVoice:
`欢迎大家来体验达摩院推出的语音识别模型。`

> The cloud is about 6× slower than local; what you get in return is much better robustness to noise and accents.
> For "zero latency + zero cost + audio never leaves this machine", use `sensevoice`;
> for more stability in complex Chinese scenarios, use `doubao-stream`. You can hot-switch between them at any time.

### Configuration fields (`engines.json`)

```json
"doubao-stream": {
  "type": "volc-stream",
  "endpoint": "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream",
  "resource_id": "volc.seedasr.sauc.duration",
  "api_key": "你的 API Key",
  "model": "bigmodel",
  "chunk_ms": 200,
  "pace_ms": 0,
  "timeout": 30,
  "request": { "enable_itn": true, "enable_punc": true }
}
```

| Field | Description |
|---|---|
| `endpoint` | `bigmodel_nostream` (push the whole clip, then get the result — **default**) / `bigmodel_async` (text appears as you speak) / `bigmodel` (old path) |
| `resource_id` | 2.0 hourly edition `volc.seedasr.sauc.duration`; 2.0 concurrent edition `volc.seedasr.sauc.concurrent`; for 1.0 replace `seedasr` with `bigasr` |
| `api_key` | Key issued by the Doubao speech console. You can also use `"api_key_env": "VOLC_API_KEY"` to read it from an environment variable, **so the secret never lands in a file** |
| `chunk_ms` | Milliseconds of audio per packet; the vendor recommends 100–200 |
| `pace_ms` | Delay between packets; measured 0 is fastest and stable |
| `request` | Merged directly into the vendor's `request` parameters; you can add `context` (hot words), `enable_ddc` (smoothing), etc. |

> ⚠️ **`api_key` is stored in plain text in `engines.json`.** This key can spend real money,
> so do not commit this configuration to git and do not pass it around. If it leaks, disable/delete it in the console and issue a new one.
> To avoid storing it on disk, change it to `"api_key_env": "VOLC_API_KEY"` and then `$env:VOLC_API_KEY="..."`.

### Authentication

The new Doubao speech console uses a **single API key**; one header at handshake time is enough, no AppID:

```
x-api-key: <API Key>
X-Api-Resource-Id: volc.seedasr.sauc.duration
```

The old console's "APP ID + Access Token" pair of headers is also supported; put them in the `headers` field.
Console sign-up page: <https://console.volcengine.com/speech/new/setting/apikeys>

> The account must first **subscribe to** "Doubao Streaming Speech Recognition Model 2.0", otherwise the handshake is rejected.
> Protocol details are in the official docs <https://www.volcengine.com/docs/6561/1354869>.

### Testing the Volcano path on its own (without this service)

```powershell
python volc_stream.py sample.wav --api-key <your key> --verbose
```

`volc_stream.py` is a zero-dependency Volcano client: a hand-written WebSocket (RFC6455) on the standard library plus
Volcano's openspeech v3 binary protocol (4-byte header / big-endian length / gzip payload).
It does not go through an OpenAI-compatible layer and **does not need `websockets`, `requests` or similar packages**.

---

## Cloud API options (the `http` engine can already use them)

If you want "no local resources + most accurate Chinese", a cloud API is another route. `engines.json` already has templates
(disabled by default; fill in a key to use them).

**Price (per hour of audio, lower is cheaper)**

| Service | Model | Price/hour | Direct from China | Notes |
|---|---|---|---|---|
| **Groq** | whisper-large-v3-turbo | **$0.04** (≈¥0.29) | ❌ proxy needed | Cheapest and fastest (216× real time) |
| **Unisound (云知声)** | U2-ASR (10,000-hour package) | **¥0.30** | ✅ | Cheapest public price in China |
| Groq | whisper-large-v3 | $0.111 (≈¥0.80) | ❌ proxy needed | More accurate than turbo |
| OpenAI | gpt-4o-mini-transcribe | $0.18 (≈¥1.3) | ❌ | |
| Xiaomi MiMo | ASR | ¥0.5 | ✅ | |
| OpenAI | whisper-1 / gpt-4o-transcribe | $0.36 (≈¥2.6) | ❌ | |
| Volcano Engine | **Doubao Streaming Speech Recognition 2.0** | **¥1.00** (hourly edition) | ✅ | **Top-tier for Chinese · already wired in this copy** |
| Tencent Cloud | Recording file recognition | see console | ✅ | Has a free quota |
| SiliconFlow | SenseVoice | free quota available | ✅ | Runs the same model as the local option |

**Free quotas**: Tencent Cloud 5 hours/month · Gladia 10 hours/month · SiliconFlow has free models · Deepgram gives credit to new users

> ⚠️ **Groq has a 10-second minimum billing unit**. A three-to-five-second push-to-talk sentence is billed as 10 seconds — the effective price is 2–3× higher.
> Still the cheapest.

> ⚠️ Cloud APIs mean **your speech is uploaded to a third party**. Do not use them for sensitive content.

### How to wire them in

For Groq / SiliconFlow / any OpenAI-compatible service, just fill in the key:

```json
"groq-whisper": {
  "type": "http",
  "url": "https://api.groq.com/openai/v1/audio/transcriptions",
  "api": "openai-transcriptions",
  "model": "whisper-large-v3-turbo",
  "extract": "text",
  "headers": { "Authorization": "Bearer 你的key" }
}
```

Volcano Engine's Doubao streaming recognition uses a **proprietary binary protocol** (not OpenAI-compatible),
so it has been implemented separately as the `volc-stream` engine type — see "Cloud engine: Doubao Streaming Speech Recognition 2.0" above.

---

## Common parameters

```powershell
python stt_server.py --port 9000          # change the port
python stt_server.py --device 1           # pick a recording device (default -1 = system default microphone)
python stt_server.py --verbose            # print VAD and HTTP logs
python stt_server.py --engine paraformer  # pick an engine
python stt_server.py --config my.json     # use a different config file
python stt_server.py --list-engines       # list all engines
```

---

## Start automatically at logon (optional)

Use Task Scheduler with the trigger set to "At log on":

```powershell
schtasks /create /tn "LocalSTT" /tr "pythonw.exe \"F:\dl\Project\DSH 1st test\ASR Lynas Local\stt_server.py\"" /sc onlogon
```

> Using `pythonw.exe` prevents any console window from flashing up.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `waveIn error 4` | The microphone is exclusively held by another program, or is not plugged in properly |
| `waveIn error 32` | The device does not exist; check `--device` |
| Always returns `no_speech` | The threshold is too high — increase `noise_mult`; or the microphone volume is too low |
| A sentence gets cut off halfway | Increase `silence_ms` (e.g. 1200) |
| Ambient noise is treated as speech | Increase `min_speech_ms` or the `min_speech` threshold |

---

## Why these technical choices

Why SenseVoice-Small rather than something else:

| Option | Size | Chinese CER ↓ | VRAM |
|---|---|---|---|
| **SenseVoice q8 (this option)** | **242 MB** | **7.99%** | **0** |
| Paraformer q8 | 237 MB | 9.78% | 0 |
| whisper.cpp small | 466 MB | 22.12% | 0 |
| whisper.cpp large-v3-turbo | 1.6 GB | 23.15% | 0 |

Data sources: [FunASR release notes](https://github.com/modelscope/FunASR/releases/tag/runtime-llamacpp-v0.2.6), [SenseVoice CPU benchmark](https://raw.githubusercontent.com/FunAudioLLM/SenseVoice/main/runtime/llama.cpp/BENCHMARKS.md).
