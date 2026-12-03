# ASR API — `ASR/ASR API` → http://127.0.0.1:8765

麦克风或音频文件 → 文本。纯 Python 标准库，无鉴权，无第三方依赖。

- 启动：`scripts/serve.ps1 asr`（推荐）或在该目录 `python stt_server.py --engine sensevoice`
- 换引擎不重启：`node scripts/voice.mjs use <name>`
- 图形界面（给人用）：该目录的 `打开模型切换.bat`

## 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/health` | `{status, engine, model, sample_rate}`；`engine` 是**运行时**引擎 |
| `GET` | `/engines` | `{active, engines:[{name,type,ready,missing,note,…}]}`；`active` 来自 `engines.json`，重启后的值 |
| `POST` | `/engine` | body `{"name":"sensevoice"}`，热切换；失败 400 并带回可用列表 |
| `POST` | `/listen` | 录麦克风直到说完，返回文本（阻塞） |
| `POST` | `/transcribe` | body 是音频原始字节，返回文本 |
| `GET` | `/listen` | 同 POST，默认参数（方便 curl） |

### `POST /transcribe`

body 直接放音频字节（`wav` / `mp3` / `flac`，任意采样率与声道数），不要包 JSON、不要 multipart。

```powershell
Invoke-WebRequest -Uri http://127.0.0.1:8765/transcribe -Method Post `
  -ContentType 'audio/wav' -InFile sample.wav -UseBasicParsing
# → {"text": "欢迎大家来体验达摩院推出的语音识别模型。"}
```

```js
const audio = await readFile('sample.wav');
const res = await fetch('http://127.0.0.1:8765/transcribe', {
  method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: audio,
});
const { text } = await res.json();
```

失败：空 body → `400 {"error":"空请求体…"}`；引擎报错 → `500 {"error":"…"}`。
（Hub 层还有 100 MB 上限，直连没有显式限制，但别传超大文件。）

### `POST /listen`

用 **ASR 服务所在那台机器**的麦克风（Windows `waveIn`），不是浏览器或 Agent 的麦克风。

| 参数 | 默认 | 说明 |
|---|---|---|
| `max_seconds` | 15 | 最长录音秒数，到点截断 |
| `silence_ms` | 800 | 连续静音多久判定"说完了" |
| `start_timeout` | 8 | 一直没人说话就放弃的秒数 |
| `min_speech_ms` | 200 | 有效语音最短时长，过滤咳嗽/噪声 |

```json
{"text":"今天天气不错","reason":"ok","speech_ms":1840,"record_ms":2650,"asr_ms":410}
```

`reason`：`ok` / `no_speech`（没听到人说话）/ `max_seconds`（到上限截断）/ `too_short`（太短）。
请求会一直挂到触发结束条件，客户端超时要给足：`max_seconds + start_timeout + 引擎时间`。
没有麦克风或被独占时返回 `500`（`waveIn 错误 4/32`）。

## 引擎（以 `engines.json` 为准，`voice.mjs engines` 看实时可用性）

| 引擎 | 类型 | 本机状态 | 速度 / 说明 |
|---|---|---|---|
| `sensevoice` | 本地 cmd | 可用 | 五秒音频约 0.3–0.9 s（≈13× 实时），中文 CER 7.99%，零显存 |
| `whisper-turbo` / `whisper-turbo-auto` | 本地 cmd | 可用 | 99 语种，但本机约 12–16 s/条（比实时慢）；`auto` 自动识别语种 |
| `doubao-stream` | 云端 WebSocket | 可用（Key 已配） | 豆包流式 2.0，约 2 s，中文鲁棒性好；**音频会上传、按小时计费** |
| `doubao-stream-realtime` | 云端 | 可用 | 同上，边说边出字 |
| `qwen3-asr` | http | 需先起 `llama-server :8080` | 多语言 + 时间戳，常驻约 1 GB |
| `sensevoice-f16` / `paraformer` / `whisper-turbo-f16` | 本地 | 缺模型文件 | `ready:false`，`missing` 里有文件名 |

要点：

- `engines.json` 里 `active` 目前是 `whisper-turbo-auto`。**`use` 只改运行时**，重启服务会回到文件里的值；要永久改就编辑 `engines.json` 的 `active`。
- 云端引擎要联网、要有效 Key；不要擅自把用户切到云引擎（花钱 + 上传音频）。
- 切到不可用引擎会被 400 拒绝，不会把服务搞挂。

## 例子

```powershell
# 一句话到文本
node scripts/voice.mjs asr sample.wav

# 指定引擎（先切再转写）
node scripts/voice.mjs asr sample.wav --engine sensevoice

# 麦克风
node scripts/voice.mjs listen --max-seconds 10 --silence-ms 1000

# 原始 HTTP
Invoke-RestMethod -Uri http://127.0.0.1:8765/engines -TimeoutSec 10
Invoke-RestMethod -Uri http://127.0.0.1:8765/engine -Method Post `
  -ContentType 'application/json' -Body '{"name":"sensevoice"}'
```

## 坑

- **`/transcribe` 需要 `stt_server.py` 旁边的 `.tmp` 可写。** 在受限 shell 里直接 `python stt_server.py` 会让 `/transcribe` **挂住**（不是报错）。用 `scripts/serve.ps1 asr`：它把脚本复制到可写目录再启动。
- 识别进程用完即退，空闲时约 25 MB 内存；但 `whisper` 每次都要重新加载 547 MB 模型，所以慢。
- `engines.json` 里 `doubao-stream` 的 `api_key` 是明文，不要复制到文档、日志或提交里。
- 中文乱码多半是编码问题：JSON 用 UTF-8 发送，PowerShell 5.1 里把 body 编成 UTF-8 字节。
