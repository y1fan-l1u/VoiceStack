# Voice Hub — `hub` → http://127.0.0.1:8790

零依赖 Node 服务：人用的 dashboard + 机器用的同源 `/api/*` 代理。
它不改两个语音项目，只通过 HTTP 调它们。

```
浏览器 dashboard  ──/api/*──►  Hub :8790  ──►  ASR :8765
                                     └─────►  TTS :8020
```

- 启动：`scripts/serve.ps1 hub`（或在该目录双击 `start.bat`）
- 界面：<http://127.0.0.1:8790>（中/英切换、ASR→TTS 一键朗读、活动日志）
- 首次不需要 `npm install`

## 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/health` | Hub 自身：`{status,name,version,uptime_seconds,node,upstreams}` |
| `GET` | `/api/status[?force=1]` | 同时探测两个上游，聚合健康、引擎、音色、配置（默认缓存 2.5 s） |
| `GET`/`POST` | `/api/config` | 读 / 写 `hub/data/config.json`（不回显 TTS Key） |
| `GET` | `/api/asr/engines` | 透传 ASR 引擎列表 |
| `POST` | `/api/asr/engine` | body `{"name":"sensevoice"}`，热切换 |
| `POST` | `/api/asr/listen` | body 同 ASR `/listen` 的 4 个参数 |
| `POST` | `/api/asr/transcribe` | body 放音频原始字节（上限 100 MB） |
| `GET` | `/api/tts/voices` | 透传音色列表 |
| `POST` | `/api/tts` | body `{text,voice,speed,format,sample_rate}`，返回音频字节 |

`/api/status` 的返回结构（截取）：

```json
{
  "asr": {"online":true,"ready":true,"base":"http://127.0.0.1:8765","latencyMs":987,
          "health":{...},"engines":{"active":"sensevoice","engines":[...]},"error":null},
  "tts": {"online":true,"ready":true,"loading":false,"base":"http://127.0.0.1:8020",
          "health":{...},"voices":{"default":"zf_001","count":103,"voices":[...]}},
  "config": {"asrBase":"http://127.0.0.1:8765","ttsBase":"http://127.0.0.1:8020",
             "timeoutMs":180000,"hasTtsKey":false,"locked":[]},
  "hub": {"name":"voice-hub","version":"1.2.0","uptimeSeconds":400,"node":"v26.13.1"}
}
```

错误：连不上上游 → `502 {"error":{"code":"upstream_unreachable","message":"连不上 ASR 服务…"}}`；
上游超时 → `504`；JSON body > 1 MB → 413。

## 配置

`hub/data/config.json`（用界面「设置」改，立即生效，不用重启）：

```json
{
  "asrBase": "http://127.0.0.1:8765",
  "ttsBase": "http://127.0.0.1:8020",
  "ttsApiKey": "",
  "timeoutMs": 180000
}
```

环境变量优先级更高，且会锁定对应字段（界面显示不可改）：
`HUB_HOST`、`HUB_PORT`（默认 8790）、`HUB_ASR_BASE`、`HUB_TTS_BASE`、`HUB_TTS_API_KEY`、`HUB_TIMEOUT_MS`、`HUB_CONFIG`。

## 什么时候用 Hub，什么时候直连

- 想**一个 base URL**、或者要一次拿到两个上游的聚合状态 → 用 Hub `/api/status`。
- 想让 TTS Key 留在服务端、浏览器/脚本都不接触 → 用 Hub `/api/tts`。
- 只做一次转写或合成 → 直连 :8765 / :8020 更短，少一层超时与错误包装。
- 注意 Hub 的 `timeoutMs` 是它调上游的超时（默认/本机 180000），客户端自己还要留出更长的超时。

## 调用

```powershell
Invoke-RestMethod http://127.0.0.1:8790/api/status -TimeoutSec 20

# 经 Hub 转写
Invoke-WebRequest -Uri http://127.0.0.1:8790/api/asr/transcribe -Method Post `
  -ContentType 'audio/wav' -InFile sample.wav -UseBasicParsing

# 经 Hub 合成
$body = '{"text":"你好，Hub 测试。","voice":"zf_001"}'
Invoke-WebRequest -Uri http://127.0.0.1:8790/api/tts -Method Post `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) `
  -OutFile hub.wav -UseBasicParsing
```

## 坑

- **Hub 没有 `/health`**，只有 `/api/health`；探活用错路径会得到 404。
- Hub 本身**没有登录鉴权**。默认只监听 `127.0.0.1`，别直接暴露到公网。
- Hub 不存音频、不存日志，刷新页面就没了。
- 改了设置不生效，先看 `locked` 字段：被环境变量锁定的字段以环境变量为准。
- 端口占用就 `HUB_PORT=8791` 换一个，别同时起两个 Hub。
