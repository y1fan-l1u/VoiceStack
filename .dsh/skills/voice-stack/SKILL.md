---
name: voice-stack
description: 当任务需要本工作区的语音三件套时使用——本地 ASR（http://127.0.0.1:8765，音频或麦克风转文字）、Kokoro TTS（http://127.0.0.1:8020，文本转语音，103 个中英文音色）、Voice Hub（http://127.0.0.1:8790，dashboard 与 /api 代理）。覆盖：转写音频文件、朗读文本、ASR→TTS 串起来、切换 ASR 引擎、检查或启动这三个服务。Use for speech-to-text, transcription, text-to-speech, ASR/TTS pipeline, voice selection, or starting the local voice services.
---

# Voice Stack（ASR + TTS + Hub）

三个独立服务，合起来是一条完整语音链路：音频 → 文字 → 另一段语音。全部是 localhost 上的普通 HTTP，
默认无鉴权；不写数据库，不碰彼此的文件。

| 部分 | 目录（相对项目根） | 服务 | 默认地址 |
|---|---|---|---|
| ASR | `ASR/ASR API` | `stt_server.py` | http://127.0.0.1:8765 |
| TTS | `TTS/kokoro-tts-api-main` | `python/run.py` + `.venv` | http://127.0.0.1:8020 |
| Hub | `hub` | `server.mjs` | http://127.0.0.1:8790 |

项目根 = 本 skill 目录往上三层（`<skill>\..\..\..`）。下文 `S` 指本 skill 的目录。

## 先看状态

```powershell
node "$S\scripts\voice.mjs" status
```

- 三个都 online → 直接用下面的命令。
- 有 offline → 只启动缺的那个（见 `references/operations.md`）：`powershell -NoProfile -ExecutionPolicy Bypass -File "$S\scripts\serve.ps1" asr|tts|hub`，作为**长驻后台任务**跑。
- 现象奇怪 → `node "$S\scripts\voice.mjs" doctor`：一次给出在线状态、ASR 转写自检、TTS/Hub 细节和待办。

## 直接调用

把 `$S\scripts\voice.mjs` 当入口，stdout 给结果、stderr 给诊断，`--json` 出结构化结果；
退出码 `0` 成功、`1` 调用失败、`2` 服务不可用。

| 要做的事 | 命令 |
|---|---|
| 音频文件转文字 | `node "$S\scripts\voice.mjs" asr <文件> [--engine sensevoice]` |
| 麦克风转文字（阻塞到说完） | `node "$S\scripts\voice.mjs" listen [--max-seconds 15] [--silence-ms 800]` |
| 文本合成语音 | `node "$S\scripts\voice.mjs" tts "<文本>" [--voice zf_001] [--speed 1.0] [--format wav\|mp3] [--out 文件]` |
| 合成并播放 | `node "$S\scripts\voice.mjs" say "<文本>"` |
| 把一段音频“复读”出来 | `node "$S\scripts\voice.mjs" pipeline <文件> [--voice ...] [--out 文件]` |
| 看/换 ASR 引擎 | `node "$S\scripts\voice.mjs" engines` · `use sensevoice` |
| 看音色 | `node "$S\scripts\voice.mjs" voices [--filter zm_]` |

## 选哪条路

- **文件转写** → ASR `POST /transcribe`（`asr`）。body 是音频裸字节（wav/mp3/flac），不是 JSON、不是 multipart。
- **麦克风** → ASR `POST /listen`（`listen`）。录的是 **ASR 那台机器**的麦克风，不是浏览器也不是 Agent 的。
- **文字转语音** → TTS `POST /v1/tts`（`tts`）。单次最多 2000 字。
- **一个地址打通两边** → Hub 的 `/api/*`（`/api/status`、`/api/asr/transcribe`、`/api/tts`）。只有需要聚合状态或把 Key 留在服务端时才绕 Hub；单次调用直连更短、错误更清楚。
- **用哪个 ASR 引擎**：交互场景用 `sensevoice`（本地 CPU，约 0.3–0.9 s/条，音频不出本机）；多语种/翻译用 `whisper-turbo-auto`（本机 12–16 s/条）；要中文复杂场景鲁棒性才用 `doubao-stream`（云端、上传音频、按小时计费）。**不要**未经同意把用户切到云引擎。

## 容易踩的点

- **引擎默认可能不对。** 本机 `engines.json` 的 `active` 是 `whisper-turbo-auto`；交互前先 `use sensevoice`。`use` 只改运行时，重启会回到文件里的值。
- **2000 字上限**：超了直接 `400 text_too_long`，要自己拆句；`pipeline` 会自动截到 2000 字。
- **TTS 单并发**：同时只合成一条，排队最多 120 s，满了返回 `503 server_busy`。批量就串行；卡死就重启 TTS。
- **换音色首次要联网下载**（每个约 0.5 MB，缓存到 `models/hf`）。网络不好会长时间卡住并占满并发槽——没特别要求就用已缓存的 `zf_001`。
- **ASR 的 `.tmp` 必须可写**：`stt_server.py` 会在自己旁边写临时音频。受限 shell 里直接 `python stt_server.py` 会让 `/transcribe` **挂住**而不是报错；用 `serve.ps1 asr` 启动（它把脚本暂存到可写目录）。
- **没有麦克风**的机器上 `/listen` 会 500（`waveIn` 错误），改用 `asr <文件>`。
- **Hub 探活用 `/api/health`**，它没有 `/health`（会 404）。
- **PowerShell 5.1**：`Invoke-WebRequest` 要 `-UseBasicParsing`；中文 JSON 用 `[System.Text.Encoding]::UTF8.GetBytes(...)` 作 body；自己写含中文的 `.ps1` 要存成 UTF-8 with BOM。

## 参考

| 需要什么 | 文件 |
|---|---|
| ASR 全部接口、参数、引擎对比、坑 | `references/api-asr.md` |
| TTS 全部接口、音色、响应头、错误码、性能 | `references/api-tts.md` |
| Hub `/api/*` 契约、配置、何时该用它 | `references/api-hub.md` |
| 启动/停止、端口与环境变量、排查表 | `references/operations.md` |

## 边界

- 不改三个项目的代码或配置；`serve.ps1` 只把 `stt_server.py` 复制到 `.tmp\voice-stack\asr` 运行。
- `engines.json` 里的火山 Key、`hub/data/config.json` 里的 TTS Key 都是明文密钥，不要写进回复、日志或提交。
- 云端 ASR 会把音频上传第三方；敏感内容留在本地 `sensevoice`。
