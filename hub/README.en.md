[中文](README.md) | [English](README.en.md)

# Voice Hub · Voice Control Center (Windows)

> **Windows 10 / 11 only.** The start scripts, UI, docs and tests are maintained for Windows;
> no other OS launcher is provided.

A small web dashboard that is **independent of** `ASR API/` and `kokoro-tts-api-main/`:

- Tune **ASR** (speech recognition) on the left and **Kokoro TTS** (speech synthesis) on the right
- Buttons, sliders and dropdowns change parameters directly, no commands to type
- Service status, engine hot-switching, voice preview, file transcription and the activity log all live on one page
- Recognized text can be sent to TTS and spoken with one click, or fully automated with "speak automatically after recognition"
- The UI switches between Chinese and English (top-right `中文 / EN`)
- **Zero third-party dependencies**, only Node.js 18+ is required; not a single line of either project is changed

![Voice Hub UI preview (screenshot uses mock test data)](docs/dashboard-active.png)

```
Browser dashboard
      │  same-origin /api/*
      ▼
Voice Hub (:8790)  ── HTTP ──►  ASR API (:8765)
      │
      └────────── HTTP ──►  Kokoro TTS (:8020)
```

---

## 1. Quick start

### 1.1 Requirements

| Item | Requirement |
|---|---|
| OS | Windows 10 / 11 |
| Node.js | 18 or newer (22 / 24 LTS recommended) |
| Browser | Edge or Chrome |
| The two speech services | ASR defaults to `127.0.0.1:8765`, TTS to `127.0.0.1:8020` |

Node.js installer: <https://nodejs.org/>. After installing, `node -v` in cmd should print a version number.

### 1.2 Start the two speech services first

| Service | Default address | How to start |
|---|---|---|
| ASR API | `http://127.0.0.1:8765` | Run `python stt_server.py` inside `ASR API\` |
| Kokoro TTS | `http://127.0.0.1:8020` | Double-click `start-api.bat` inside `kokoro-tts-api-main\` |

Installation and model downloads for both services are covered in their own READMEs. Voice Hub only calls them over HTTP and never reads or writes their directories.

### 1.3 Start the Hub

In Explorer, go into the `hub\` directory and **double-click `start.bat`**.

Or start it from cmd:

```bat
cd /d "D:\你的路径\Project\hub"
node server.mjs
```

Seeing the line below means it is up:

```
Dashboard   http://127.0.0.1:8790
```

Open <http://127.0.0.1:8790> in Edge or Chrome.

> No `npm install` needed — the Hub only uses Node's built-in modules.
> If the window flashes and disappears after double-clicking, type `cmd` in the address bar of the `hub\` folder and press Enter,
> then run `start.bat` — that way you see the actual error (usually Node is missing or too old).

If the port is already in use, in cmd:

```bat
set HUB_PORT=8791
node server.mjs
```

PowerShell:

```powershell
$env:HUB_PORT = "8791"
node server.mjs
```

### 1.4 Where is the microphone

`ASR API`'s `/listen` relies on the Windows `waveIn` microphone interface, so:

- **Hub and ASR on the same Windows machine**: just use "Start listening".
- **Hub on another machine**: change the ASR address in settings to the IP of the machine running ASR, and prefer
  "Transcribe audio file"; `/listen` always records from the microphone of the machine where the ASR service runs.

---

## 2. What is on the interface

### 2.1 ASR panel

| Control | Parameter | Range | Default |
|---|---|---|---|
| Engine dropdown + switch | `POST /engine {name}` | read from `/engines` | `active` in the config |
| Max recording | `max_seconds` | 3–60 s | 15 |
| Silence detection | `silence_ms` | 200–3000 ms | 800 |
| Min speech | `min_speech_ms` | 50–1000 ms | 200 |
| Wait for speech | `start_timeout` | 1–30 s | 8 |
| Start listening | `POST /listen` | — | — |
| Select file + transcribe | `POST /transcribe` | wav / mp3 / flac | — |

- "Start listening" calls `POST /listen`; the request stays open until you finish speaking or it times out, and the UI shows a timer and a cancel button.
- The result can be copied with one click, and `reason / speech_ms / record_ms / asr_ms` are shown below it.
- The speaker button at the top-right of the result sends the text straight to the TTS panel, synthesizes and plays it immediately (see 2.5).
- The engine dropdown marks "in use / unavailable"; engines with missing files are greyed out so you do not find out by switching and getting an error.
- File transcription puts the raw bytes in the request body, up to 100 MB.

### 2.2 TTS panel

| Control | Parameter | Range | Default |
|---|---|---|---|
| Text input | `text` | 1–2000 characters | — |
| Voice | `voice` | 103 (`zf_*` female / `zm_*` male / `af_*` English) | `zf_001` |
| Speed | `speed` | 0.5–2.0 | 1.0 |
| Format | `format` | wav / mp3 | wav |
| Sample rate | `sample_rate` | 24000 / 16000 / 22050 / 44100 / 48000 | 24000 |

- "Synthesize" calls `POST /v1/tts`, plays the returned audio automatically and shows duration, synthesis time, voice and format.
- The text box can be typed into, or filled automatically by an ASR result (see 2.5).
- The audio can be downloaded as `tts-<voice>-<time>.<format>`.
- `Ctrl + Enter` in the text box synthesizes directly.
- The voice dropdown is grouped into "Chinese female / Chinese male / English female"; the dice button picks a random voice.

### 2.3 Top status and log

- The two pills at the top probe `/health` every 20 seconds (click one to refresh immediately).
- ASR shows engine, model and sample rate; TTS shows model, device, voice count and whether it is loading.
- The "Activity log" at the bottom records the endpoint, status code, duration and response details of every call; it can be expanded, copied and cleared (in memory only).

### 2.4 Connection settings

"Settings" at the top right:

- ASR / TTS service addresses
- TTS API key (optional, stored in `data\config.json`, never echoed back by the API)
- Request timeout (default 300 seconds)
- "Save and test" writes the config immediately and probes both services, showing the result right in the dialog

### 2.5 ASR → TTS: speak recognized text right away

No more copy-paste: hear it on the left, say it on the right.

- **One-off**: after text is recognized, click the speaker button at the top-right of the result; the text is filled into the TTS input and synthesized and played immediately.
- **Automatic**: turn on "Speak automatically after recognition" below the result, and every successful "Start listening" or "Transcribe file" will be spoken automatically.
- The toggle is stored in browser `localStorage` (together with preferences such as voice and speed) and survives a refresh; it is off by default so that opening the page does not start talking.
- If the recognized text exceeds 2000 characters, only the first 2000 are spoken (the TTS limit) and the UI says so once.
- If TTS is not connected, or the model is still loading, the text is still filled into the input but not synthesized; once the service is ready, click "Synthesize" manually.
- No new endpoint was added: the front end puts the ASR `text` into the TTS input and goes through the existing `POST /api/tts`.

### 2.6 Chinese/English switching

The `中文 / EN` buttons at the top right switch the UI language with one click:

- All UI copy follows: panel titles, parameter names, buttons, hints, status pills, activity log labels, settings dialog, toasts.
- Longer English copy does not break the layout; on narrow screens buttons and hints wrap automatically.
- The choice is stored in the `localStorage` preferences (the `lang` field of `voiceHub.prefs.v1`) and survives a refresh; Chinese is the default.
- Switching also updates `<html lang>`, the page title and `<meta name="description">`, which helps screen readers and browser translation.
- **What is not translated**: data and errors returned by upstream services (e.g. the ASR engine `note`, the Hub's own 502 error text), and request details already recorded in the activity log — these are server originals and are kept as-is.

![English UI (screenshot uses mock test data)](docs/dashboard-en.png)

No third-party library was introduced and no endpoint was added: `public/i18n.js` holds the Chinese and English dictionaries and `t(key, vars)`, static copy is marked with attributes such as `data-i18n` / `data-i18n-title` / `data-i18n-placeholder`, and dynamic copy goes through `t()` in `app.js`.

---

## 3. Directory structure

```
hub\
  server.mjs                zero-dependency HTTP service: static pages + reverse proxy + config persistence
  public\
    index.html              dashboard structure
    styles.css              dark theme styles
    app.js                  all interaction logic
    i18n.js                 Chinese/English dictionaries + static copy replacement
    favicon.svg
  data\
    config.json             generated at runtime (gitignored)
  docs\
    dashboard.png           home page screenshot
    dashboard-active.png    screenshot after interaction
    dashboard-en.png        English UI screenshot
    dashboard-settings.png  settings dialog screenshot
    dashboard-mobile.png    narrow-screen layout screenshot
  test\
    mock-upstreams.mjs      fake ASR / fake TTS
    smoke.mjs               20 API integration assertions
    visual.mjs              Chrome / Edge headless UI tests + screenshots
  start.bat                 Windows start script (double-click)
  package.json
```

---

## 4. Configuration

### 4.1 Change it in the UI (recommended)

Settings are written to `hub\data\config.json` and take effect immediately; no restart needed.

```json
{
  "asrBase": "http://127.0.0.1:8765",
  "ttsBase": "http://127.0.0.1:8020",
  "ttsApiKey": "",
  "timeoutMs": 300000
}
```

> `ttsApiKey` is stored **in plain text**. If the TTS service does not set `TTS_API_KEYS`, leave it empty.
> Do not commit a `config.json` containing a key to git, and do not expose the Hub directly to the internet.

### 4.2 Environment variables

Environment variables take precedence over the config file; fields locked by an environment variable are shown as read-only in the UI.

| Variable | Default | Description |
|---|---|---|
| `HUB_HOST` | `127.0.0.1` | Listen address; use `0.0.0.0` for LAN access |
| `HUB_PORT` | `8790` | Dashboard port |
| `HUB_ASR_BASE` | `http://127.0.0.1:8765` | ASR service address |
| `HUB_TTS_BASE` | `http://127.0.0.1:8020` | TTS service address |
| `HUB_TTS_API_KEY` | empty | Fill in here if TTS has `TTS_API_KEYS` enabled |
| `HUB_TIMEOUT_MS` | `300000` | Timeout for upstream calls (milliseconds) |
| `HUB_CONFIG` | `data\config.json` | Config file path (for tests) |

cmd example:

```bat
set HUB_PORT=8791
set HUB_TTS_API_KEY=your-key
node server.mjs
```

PowerShell example:

```powershell
$env:HUB_PORT = "8791"
$env:HUB_TTS_API_KEY = "your-key"
node server.mjs
```

---

## 5. The Hub's own HTTP API

Besides the dashboard, the Hub also gathers both services into one same-origin API, handy for PowerShell or other Windows programs:

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/health` | Hub's own status |
| `GET` | `/api/status` | Probes ASR and TTS together (add `?force=1` to skip the 2.5 s cache) |
| `GET` / `POST` | `/api/config` | Read / save the config |
| `GET` | `/api/asr/engines` | Engine list |
| `POST` | `/api/asr/engine` | Hot-switch engine, body `{"name":"sensevoice"}` |
| `POST` | `/api/asr/listen` | Record a clip and recognize it; supports the 4 tuning parameters |
| `POST` | `/api/asr/transcribe` | Raw audio bytes in the body, returns `{text}` |
| `GET` | `/api/tts/voices` | Voice list |
| `POST` | `/api/tts` | Synthesize, returns audio binary |

PowerShell example:

```powershell
# record one sentence
$body = @{ max_seconds = 10; silence_ms = 800 } | ConvertTo-Json
(Invoke-RestMethod -Uri http://127.0.0.1:8790/api/asr/listen -Method Post -ContentType 'application/json; charset=utf-8' -Body $body).text

# synthesize a WAV
$body = @{ text = '你好，世界'; voice = 'zf_001'; speed = 1.0; format = 'wav' } | ConvertTo-Json
Invoke-WebRequest -Uri http://127.0.0.1:8790/api/tts -Method Post -ContentType 'application/json; charset=utf-8' -Body $body -OutFile hello.wav

# then turn that audio back into text
Invoke-WebRequest -Uri http://127.0.0.1:8790/api/asr/transcribe -Method Post -ContentType 'audio/wav' -InFile hello.wav
```

> On PowerShell 5.1, prefer `ConvertTo-Json` + `charset=utf-8` so Chinese strings are not sent in the local code page.
> The `curl.exe` bundled with Windows 10/11 works too — remember to escape JSON quotes in cmd.

The Hub passes upstream JSON errors and the TTS `X-Audio-*` response headers through unchanged; when an upstream is unreachable it returns
`502 {"error":{"code":"upstream_unreachable","message":"连不上 ASR 服务…"}}`,
and 504 on timeout.

---

## 6. Testing

```bat
cd /d "D:\你的路径\Project\hub"

:: API integration: fake ASR + fake TTS + real Hub, 20 assertions
node test\smoke.mjs

:: UI check: headless Chrome / Edge opens the page, clicks buttons, takes screenshots
npm run test:visual
```

- `test\smoke.mjs` needs no real models and does not touch either project's data; Node.js 18+ is enough.
- `test\visual.mjs` generates/overwrites `docs\dashboard*.png`; the screenshots use mock data.
  It connects to Chrome DevTools over Node's built-in WebSocket, so it needs **Node.js 22+**.
- The UI tests look for Chrome and Edge in their default install locations; if yours are elsewhere:

```bat
set CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
npm run test:visual
```

- The headless browser starts with `--no-sandbox`, which makes it easy to run in restricted environments; it also works directly on a normal Windows desktop.

---

## 7. FAQ

**The top always says "offline"?**

1. Make sure both services are really up:

   ```powershell
   Invoke-RestMethod http://127.0.0.1:8765/health
   Invoke-RestMethod http://127.0.0.1:8020/health
   ```

2. Open the Hub's "Settings" and check the addresses and ports
3. For cross-machine access, the target service must listen on `0.0.0.0`, and Windows Defender Firewall must allow the port

**The `start.bat` window flashes and disappears?**

Type `cmd` in the address bar of the `hub\` folder, press Enter, then run `start.bat` and you will see the error.
The usual cause is Node.js not being installed, or a Node version below 18.

**"Speak automatically after recognition" is on, but there is text and no sound?**

The audio was actually synthesized; the browser just blocked autoplay (most likely when nothing has been clicked on the page yet).
Click play on the player in the TTS panel once; afterwards the same page can usually autoplay.

**"Start listening" keeps returning `no_speech`?**

- Recording uses the microphone of the **machine running the ASR service**, not the browser's microphone
- Check the Windows microphone permission: Settings → Privacy & security → Microphone → Allow desktop apps to access your microphone
- Increase "Silence detection" or "Min speech", and check the default input device
- You can also verify the recognition path first with "Transcribe audio file"

**TTS returns 401?**

The TTS service has `TTS_API_KEYS` set. Put the same key into the Hub's "Settings", or set the
`HUB_TTS_API_KEY` environment variable.

**Synthesis is slow / times out?**

Kokoro runs at about 0.6× real time on CPU: 10 minutes of audio takes several minutes to synthesize. Increase "Request timeout",
or split long text into several parts. The Hub allows 300 seconds by default.

**Settings changed but nothing happened?**

If the corresponding field is locked by an environment variable (the UI shows `HUB_ASR_BASE` etc.), the environment variable wins.

**Port already in use?**

```bat
set HUB_PORT=8791
node server.mjs
```

**Want other computers on the LAN to open the dashboard?**

```bat
set HUB_HOST=0.0.0.0
node server.mjs
```

Windows Defender Firewall may prompt on the first start; check "Private networks" and allow access.

> ⚠️ The Hub itself **has no login or authentication**. Once set to `0.0.0.0`, anyone on the same LAN can use your ASR/TTS
> and open settings to change the addresses. Only do this on a trusted network; never map it directly to the internet.

**Paths with spaces or Chinese characters?**

`start.bat` uses `cd /d "%~dp0"` and quoting, so a path like `D:\我的项目\Voice Hub\hub` works directly.

---

## 8. Security and data

- By default it only listens on `127.0.0.1` and is not exposed externally.
- The browser talks only same-origin to the Hub, which forwards the calls; the TTS API key is never sent to the browser and is not
  echoed by `GET /api/config`.
- The Hub does not store audio: TTS audio stays in browser memory as a blob and is gone after a refresh;
  the activity log lives only in the current page's memory.
- Upload limits: audio 100 MB, JSON 1 MB.
- Keys in the config file are plain text. On Windows it is best to make sure only your account can read `hub\data`,
  and do not commit a `config.json` containing a key to git.

---

## 9. Independence

- Voice Hub lives in its own `hub\` directory; deleting it does not affect the two speech projects.
- It only calls over HTTP:
  - ASR: `/health`, `/engines`, `/engine`, `/listen`, `/transcribe`
  - TTS: `/health`, `/v1/voices`, `/v1/tts`
- It does not modify, copy or depend on the models, virtual environments or configs of the two projects.
- If you later switch to an ASR/TTS implementation with the same API, you only change the addresses in settings.
