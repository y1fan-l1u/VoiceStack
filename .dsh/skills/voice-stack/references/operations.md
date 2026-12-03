# 运行与排查

## 三个服务

| 服务 | 目录 | 入口 | 端口 | 特点 |
|---|---|---|---|---|
| ASR | `ASR/ASR API` | `stt_server.py` | 8765 | Python 标准库；识别时临时起引擎进程 |
| TTS | `TTS/kokoro-tts-api-main` | `python/run.py`（需 `.venv`） | 8020 | 模型常驻，冷启动 5–20 s |
| Hub | `hub` | `server.mjs` | 8790 | 零依赖 Node；dashboard + 代理 |

可选：TTS 的 Node 网关 `TTS/kokoro-tts-api-main/node`（`npm install && npm start`，端口 8030，带鉴权/限流）。

## 先查状态

```powershell
node scripts/voice.mjs status      # 三个都探一遍，离线时退出码 2
node scripts/voice.mjs doctor      # 在线状态 + ASR 转写自检 + TTS/Hub 细节 + 待办清单
```

## 启动

**必须作为长驻进程启动**：每个服务都是一直跑着的前台程序。DSH 里把它作为后台任务运行，
命令一结束进程就会被回收，所以不要用「跑完就退出」的方式启动。

```powershell
# ASR（serve.ps1 会把它暂存到可写目录，避免受限 shell 下 .tmp 不可写）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\serve.ps1 asr

# TTS
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\serve.ps1 tts

# Hub
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\serve.ps1 hub
```

> 本机没有 PowerShell 7（`pwsh`），用系统自带的 `powershell.exe`。DSH 的执行工具本身也是 Windows PowerShell 5.1。

等就绪：

```powershell
Invoke-RestMethod http://127.0.0.1:8765/health -TimeoutSec 5   # status=ok
Invoke-RestMethod http://127.0.0.1:8020/health -TimeoutSec 5   # ready=true
Invoke-RestMethod http://127.0.0.1:8790/api/health -TimeoutSec 5
```

TTS 冷启动慢，`ready:false` 时再等几秒；模型加载失败时 `/health` 的 `load_error` 有原因。

给用户手动开的话：`hub\start.bat`、`kokoro-tts-api-main\start-api.bat`、`ASR API\打开模型切换.bat`（图形界面里能启停服务）。

## 停止 / 重启

```powershell
# DSH 里：停掉对应的后台任务即可（进程树会被一起结束）
# 手动：按端口找 PID 再结束
Get-NetTCPConnection -LocalPort 8020 -State Listen | Select-Object OwningProcess
Stop-Process -Id <pid> -Force
```

TTS 卡在 `503 server_busy` 或某次合成长时间不返回（多为换新音色时下载被卡住）→ **重启 TTS** 即可释放那唯一的并发槽。

## 端口与地址

| 变量 | 默认 | 作用 |
|---|---|---|
| `TTS_HOST` / `TTS_PORT` | `127.0.0.1` / `8020` | TTS 监听地址 |
| `HUB_HOST` / `HUB_PORT` | `127.0.0.1` / `8790` | Hub 监听地址 |
| `HUB_ASR_BASE` / `HUB_TTS_BASE` | `http://127.0.0.1:8765` / `:8020` | Hub 调上游的地址 |
| `HUB_TTS_API_KEY` | 空 | TTS 设了 `TTS_API_KEYS` 时填这里 |
| `HUB_TIMEOUT_MS` | `300000`（本机配置 180000） | Hub 调上游超时 |
| `TTS_DEVICE` | `auto` | `cpu` / `cuda` |
| `TTS_MAX_CHARS` | 2000 | 单次合成字数上限 |
| `TTS_API_KEYS` | 空 | 逗号分隔；设了就必须带 Key |
| `HF_HOME` | `TTS/…/models/hf` | 模型缓存目录 |
| `VOLC_API_KEY` | — | 想避免 `engines.json` 落盘密钥时用 `api_key_env` |

ASR 端口用 `serve.ps1 asr -Port 9000` 或 `python stt_server.py --port 9000` 改。

## 客户端注意（Windows PowerShell 5.1 尤其）

- 探活 Hub 用 `/api/health`，不是 `/health`（会 404）。
- `Invoke-WebRequest` 开头必须加 `-UseBasicParsing`，否则在非交互环境会因 IE 引擎报错。
- 发中文 JSON：用 `[System.Text.Encoding]::UTF8.GetBytes($json)` 作为 `-Body`，并写 `charset=utf-8`。
- 传文件用 `-InFile`（ASR `/transcribe` 要的是裸字节，不是 multipart）。
- 自己写的 `.ps1` 里含中文时，保存成 **UTF-8 with BOM**，否则 PowerShell 5.1 按 ANSI 读会解析失败。

## 排查表

| 现象 | 原因 / 处理 |
|---|---|
| `status` 显示 offline | 服务没起；或端口被占用换端口；或地址被 `HUB_ASR_BASE` 之类环境变量改过 |
| `连不上 … ECONNREFUSED` | 目标端口没人监听：先启动对应服务 |
| ASR `/transcribe` 一直不返回（不是 500） | `stt_server.py` 旁 `.tmp` 不可写（受限 shell）。用 `scripts/serve.ps1 asr` 启动 |
| ASR 500 `waveIn 错误 4` | 麦克风被别的程序独占；`32` = 设备不存在，检查 `--device` |
| `listen` 一直 `no_speech` | 阈值太严：调大 `--silence-ms`/`--max-seconds`；确认麦克风在 ASR 那台机器上 |
| ASR 很慢 | 引擎是 whisper（12–16 s/条）→ `voice.mjs use sensevoice` |
| `400 unknown_voice` | 音色 id 不存在，`voice.mjs voices` 查 |
| `400 text_too_long` | 超过 `TTS_MAX_CHARS`（2000）→ 拆句 |
| `401 unauthorized` | TTS 设了 `TTS_API_KEYS`，带上 `X-API-Key` 或配 `HUB_TTS_API_KEY` |
| `503 server_busy` | TTS 单并发被占满：串行调用；卡死就重启 TTS |
| TTS 合成很慢 / 超时 | CPU 约 0.6× 实时；长文拆段，客户端超时设 300 s |
| 换新音色后卡住 | 首次要下载约 0.5 MB 音色；断网会一直等 → 用已缓存的 `zf_001` 或重启 TTS |
| Hub `502 upstream_unreachable` | 上游没起，或 `hub/data/config.json` 里的地址不对 |
| Hub `504` | 上游太慢：调大 `HUB_TIMEOUT_MS` 或缩短文本 |
| Hub 端口占用 | `HUB_PORT=8791` 后重启 Hub |
| 中文乱码 | JSON 用 UTF-8；PowerShell body 编成 UTF-8 字节 |

## 数据与安全

- 三个服务默认只监听 `127.0.0.1`，不对外。
- Hub 不存音频；TTS 音频只在响应里；活动日志只在页面内存。
- `hub/data/config.json` 里的 TTS Key 和 `engines.json` 里的火山 Key 都是**明文**，别提交、别外发。
- 云端 ASR 意味着音频会上传第三方；敏感内容用本地 `sensevoice`。
