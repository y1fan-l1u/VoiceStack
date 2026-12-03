[中文](README.md) | [English](README.en.md)

# 本地 STT 服务

麦克风进，文本出。给本机其他程序 / Agent 调用的语音识别模块。

**纯 CPU 推理，显存占用恒为 0** —— 不会跟你打游戏抢那张 GTX 1060 的 3GB 显存。

> **这份副本（`ASR API/`）已接入火山「豆包流式语音识别 2.0」**，默认引擎就是它。
> 见下方 [云端引擎：豆包流式语音识别 2.0](#云端引擎豆包流式语音识别-20)。
> 想切回纯本地：`python stt_server.py --engine sensevoice`，或在界面里点一行。

---

## 图形界面（推荐入口）

**双击 `打开模型切换.bat`** 就能打开：

```
┌─ 本地 STT ─────────────────────────────────────────┐
│  ● 服务运行中  127.0.0.1:8765      当前模型：sensevoice│
├────────────────────────────────────────────────────┤
│  引擎              类型   模型                 大小   状态      │
│  sensevoice        cmd   sensevoice-small…   242 MB ● 使用中   │
│  whisper-turbo     cmd   ggml-large-v3-t…    547 MB ○ 可用     │
│  whisper-turbo-auto cmd  ggml-large-v3-t…    547 MB ○ 可用     │
│  qwen3-asr         http  qwen3-asr                  ○ 服务未响应 │
│  …                                                           │
├────────────────────────────────────────────────────┤
│  中文最准，242MB，5.5 秒音频 0.35 秒识别完            │
│  [切换到此模型] [刷新]        [浏览器打开] [启动服务]  │
└────────────────────────────────────────────────────┘
```

**点一下 `切换到此模型` 就生效** ——
如果服务在跑，走热切换立刻生效；没跑就写进 `engines.json`，下次启动加载。
**双击某一行**也能切换。

界面还能直接 **启动 / 停止服务**，不用开命令行。

也可以在命令行打开：

```powershell
python stt_gui.py
```

> 零依赖：只用 Python 标准库的 tkinter，不需要 pip 装任何东西。

---

## 快速开始（命令行）

```powershell
cd "ASR\ASR API"
python stt_server.py
```

启动后监听 `http://127.0.0.1:8765`。

命令行自测（不说话则报 `no_speech`）：

```powershell
python stt_server.py --once
```

直接识别一个音频文件：

```powershell
python stt_server.py --file sample.wav
```

---

## 接口

### `GET /health` — 服务状态

```json
{"status":"ok","model":"sensevoice-small-q8.gguf","sample_rate":16000,"engine":"SenseVoice-Small (CPU)"}
```

### `POST /listen` — 录麦克风直到你说完，返回文本 ⭐ 主要接口

可选 JSON 参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `max_seconds` | 15 | 最长录音秒数 |
| `silence_ms` | 800 | 判定"说完了"的静音时长 |
| `start_timeout` | 8 | 等不到人说话的放弃秒数 |
| `min_speech_ms` | 200 | 有效语音的最短时长（过滤咳嗽等噪声） |

返回：

```json
{"text":"今天天气不错","reason":"ok","speech_ms":1840,"record_ms":2650,"asr_ms":410}
```

`reason` 取值：`ok`（正常）、`no_speech`（没听到人说话）、`max_seconds`（超时截断）、`too_short`（太短）。

### `POST /transcribe` — 识别一段音频（原始字节放在 body 里）

支持 wav / mp3 / flac，任意采样率和声道数。

```json
{"text":"..."}
```

---

## 怎么被其他程序调用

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

**给 Agent / MCP 用**：`/listen` 是阻塞式的，调用后一直等到你说完话才返回。
Agent 直接当成一个"听我说一句话"的工具就行。要包成 MCP tool 的话告诉我，加一个很薄的一层就够。

---

## 资源占用

| 状态 | CPU | 内存 | 显存 | 磁盘 |
|---|---|---|---|---|
| 服务空闲 | ~0% | ~25 MB | **0** | — |
| 你说话时 | 突发占用 | +~250 MB | **0** | — |
| 磁盘总计 | — | — | — | **~250 MB** |

实测（你的 i7-7700）：

- 5.5 秒音频 → **识别 0.35 秒**（约 16× 实时）
- 含模型加载的整次调用 → **约 1 秒**

### 不抢资源的三个措施

1. **纯 CPU** —— 引擎不带 GPU 后端，显存占用恒为 0
2. **引擎进程以 `BELOW_NORMAL_PRIORITY_CLASS` 启动** —— Windows 调度上游戏和语音永远优先，抢不过
3. **只在调用时计算** —— 没调用的时候服务只有 25MB 内存、0% CPU，不做任何后台轮询

识别进程是**用完就退出**的，所以也不需要什么"空闲卸载"逻辑，内存自动还给你。

---

## 文件说明

| 路径 | 说明 |
|---|---|
| `打开模型切换.bat` | **双击打开图形界面** |
| `stt_gui.py` | 图形界面本体（tkinter，零依赖） |
| `stt_server.py` | 服务本体，**零第三方依赖**（标准库 + ctypes） |
| `engines.json` | **引擎配置 —— 换模型改这里** |
| `runtime/` | FunASR 引擎（SenseVoice / Paraformer / VAD / Nano） |
| `tools/Release/whisper-cli.exe` | whisper.cpp BLAS 构建（CPU 加速，不占显存） |
| `models/sensevoice-small-q8.gguf` | SenseVoice-Small 量化模型，242 MB |
| `models/ggml-large-v3-turbo-q5_0.bin` | Whisper large-v3-turbo q5_0，547 MB |
| `models/fsmn-vad.gguf` | 语音活动检测，1.6 MB |
| `download-models.mjs` | 重新下载/更新 SenseVoice 模型 |
| `volc_stream.py` | **火山豆包流式 ASR 客户端**（标准库手写 WebSocket + v3 协议，也能单独命令行跑） |
| `test_http_engine.py` | http 引擎的自测（模拟服务端，不需要真模型） |
| `bench_whisper.py` | Whisper 速度基准测试 |
| `sample.wav` | 测试用中文音频 |

录音部分用 `ctypes` 直接调 Windows 的 `waveIn` API，所以**不需要 pip 安装任何东西**，也不挑 Python 环境。

---

## 换模型（可插拔引擎）

引擎全部定义在 **`engines.json`** 里，**换模型不用改代码**。

```powershell
python stt_server.py --list-engines      # 看有哪些引擎、哪些就绪、缺什么文件
```

三种换法，从上到下越来越省事：

**1. 换量化档**（同一个模型的 q8 / f16 / f32）
```powershell
python stt_server.py --model .\models\sensevoice-small-f16.gguf
```

**2. 换别的 FunASR 模型**（Paraformer / Fun-ASR-Nano）
编辑 `engines.json`，把 `"active"` 改成 `"paraformer"` / `"nano"`，重启即可。
（记得先下模型，`--list-engines` 会告诉你缺哪个文件。）

**3. 运行中热切换**（不用重启）
```powershell
curl -X POST http://127.0.0.1:8765/engine -d '{\"name\":\"paraformer\"}'
```
```powershell
(Invoke-RestMethod http://127.0.0.1:8765/engine -Method Post -Body '{"name":"paraformer"}')
```

### `GET /engines` — 列出所有引擎

```json
{"active":"sensevoice","engines":[
  {"name":"sensevoice","model":"sensevoice-small-q8.gguf","ready":true,"missing":[],"note":"..."},
  {"name":"paraformer","model":"paraformer-q8.gguf","ready":false,"missing":["paraformer-q8.gguf"]}
]}
```

### `POST /engine` — 热切换

切换失败会返回 400 并说明缺哪个文件，不会把服务搞挂。

### 三种引擎类型

| 类型 | 干什么 | 适合 |
|---|---|---|
| `cmd`（默认） | 每次调用起一个命令行程序 | 模型小、加载快的：SenseVoice、whisper.cpp |
| `http` | 调一个**常驻服务** | 模型大、不能反复加载的：Qwen3-ASR via llama-server |
| `volc-stream` | 走**火山豆包流式语音识别**云端接口（WebSocket + 私有协议） | 想要中文最强鲁棒性、又不想在本机跑模型的 |

#### `cmd` —— 接任意命令行 ASR

```json
"whisper-turbo": {
  "bin": "tools/whisper-cli.exe",
  "args": ["-m", "{model}", "-f", "{audio}", "-l", "zh", "-nt", "-t", "4"],
  "model": "models/ggml-large-v3-turbo.bin",
  "vad": ""
}
```

占位符：`{audio}` / `{model}` / `{vad}`，外加自定义 `vars`。
`{vad}` 留空会自动省略 `--vad` 这一对参数。

输出默认取 stdout 纯文本；格式特殊的用 `"format": "regex"` + `"pattern"` 抓，
或用 `"source": "stderr"` 换到 stderr 取。

#### `http` —— 接常驻服务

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

| 字段 | 说明 |
|---|---|
| `api` | `openai-chat`（JSON + base64 音频）、`openai-transcriptions`（multipart 传 file）、`raw`（原始字节） |
| `extract` | 从响应 JSON 里取值的点号路径 |
| `headers` | 额外请求头（鉴权用） |
| `extra_body` | 合并进请求体的额外字段 |

`--list-engines` 会**实际探测端口**告诉你后端起没起：

```
   qwen3-asr      qwen3-asr     缺文件: 服务未响应 http://127.0.0.1:8080/v1/chat/completions
```

---

### Whisper large-v3-turbo（已装好）

**装的是 q5_0 量化版（547MB）**，不是 f16 —— 你只剩 4.7GB 可用内存，f16 是 1.5GB。
`engines.json` 里已经有三个入口，都验证过：

| 引擎名 | 语种 | 说明 |
|---|---|---|
| `whisper-turbo` | 中文（`-l zh`） | 主力 |
| `whisper-turbo-auto` | 自动检测 | 说外语或中英混说时用 |
| `whisper-turbo-f16` | 中文 | 全精度 1549MB，需自行下载 |

```powershell
python stt_server.py --engine whisper-turbo-auto
```

#### ⚠️ 但它的速度是个硬伤

实测（你的 i7-7700，5.55 秒音频）：

| 引擎 | 耗时 | 实时倍率 |
|---|---|---|
| **SenseVoice q8** | **0.35 s** | **16×** |
| Whisper turbo（t8） | 11.95 s | **0.46×** |
| Whisper turbo（t4） | 16.32 s | 0.34× |

**Whisper 在这台机器上比实时还慢 —— 说一句话要等 12~16 秒。** 差 SenseVoice 约 40 倍。

原因是 Whisper 的固定架构：**它把任何音频都补齐到 30 秒再处理**，
所以你说 3 秒和说 30 秒的计算量几乎一样。短句场景下这是纯浪费。
2017 年的 i7-7700（4 核、无 AVX-512）也确实带不动 large 级模型。

**所以建议：**

| 场景 | 用哪个 |
|---|---|
| 按住说话、交互式输入 | `sensevoice`（0.35 秒） |
| 偶尔转写长音频 / 要外语能力 | `whisper-turbo`（等十几秒无所谓） |

切换：
```powershell
python stt_server.py --engine whisper-turbo
# 或热切换
(Invoke-RestMethod http://127.0.0.1:8765/engine -Method Post -Body '{"name":"whisper-turbo"}')
```

> 重新测速：`python bench_whisper.py`

### Qwen3-ASR

它是 `qwen3vl` 架构 + mmproj，走 llama.cpp 的多模态通道，
而且官方推荐常驻跑，所以要用 `http` 类型：

```powershell
llama-server -hf ggml-org/Qwen3-ASR-0.6B-GGUF --port 8080 --host 127.0.0.1 -t 4
```

模型两份：`Qwen3-ASR-0.6B-Q8_0.gguf`（767MB）+ `mmproj-...-Q8_0.gguf`（204MB）。
`-hf` 会自动把 mmproj 一起下。

> ⚠️ 顺序很重要：**先起 llama-server，再起本服务**。反过来的话
> `--list-engines` 会显示后端未响应，用 `POST /engine` 切过去也会被拒。

### 三者对比

| 方案 | 磁盘 | 中文 CER ↓ | 本机速度 | 常驻内存 |
|---|---|---|---|---|
| **SenseVoice q8** | **242 MB** | **7.99%** | **16× 实时** | 用完即释放 |
| Whisper turbo q5_0 | 547 MB | ~23% | **0.4× 实时** | 用完即释放 |
| Qwen3-ASR-0.6B | 971 MB | 未实测 | 未实测 | ~1GB 常驻 |

Qwen3-ASR 的优势是**多语言 + 语种识别 + 时间戳**，不是中文准确率。
Whisper turbo 的优势是多语言和翻译，中文是它的弱项（CER 是 SenseVoice 的 3 倍）。

---

## 云端引擎：豆包流式语音识别 2.0

这份副本新增了一个引擎类型 `volc-stream`，接的是火山引擎**豆包流式语音识别 2.0**
（`volc.seedasr.sauc.duration`，小时版）。默认引擎已经设成它。

```powershell
python stt_server.py --list-engines          # 看状态，doubao-stream 前面有 *
python stt_server.py --engine doubao-stream  # 指定用它启动
```

服务跑起来以后，`/listen` 和 `/transcribe` 走的都是火山云端，接口和返回格式**跟原来完全一样**，
调用方不用改一行代码。

### 实测（本机 → 火山，5.55 秒中文音频）

| 引擎 | 耗时 | 说明 |
|---|---|---|
| **doubao-stream**（`bigmodel_nostream`） | **≈2.0 s** | 云端往返，整段推完再出结果 |
| doubao-stream-realtime（`bigmodel_async`） | ≈2.5 s | 边说边出字，适合实时上屏 |
| bigmodel（双向流式旧链路） | ≈3.5 s | |
| sensevoice（本地 CPU） | 0.35 s | 不联网、不花钱、不上传音频 |

22.2 秒长音频实测 5.3 秒、4 句完整无截断。识别结果与本地 SenseVoice 一致：
`欢迎大家来体验达摩院推出的语音识别模型。`

> 云端比本地慢约 6 倍，换来的是更强的噪声/口音鲁棒性。
> 想要"零延迟 + 零成本 + 音频不出本机"就用 `sensevoice`；
> 想要中文复杂场景更稳就用 `doubao-stream`。两者随时热切换。

### 配置字段（`engines.json`）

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

| 字段 | 说明 |
|---|---|
| `endpoint` | `bigmodel_nostream`（整段推完再出结果，**默认**）/ `bigmodel_async`（边说边出字）/ `bigmodel`（旧链路） |
| `resource_id` | 2.0 小时版 `volc.seedasr.sauc.duration`；2.0 并发版 `volc.seedasr.sauc.concurrent`；1.0 把 `seedasr` 换成 `bigasr` |
| `api_key` | 豆包语音控制台签发的 Key。也可换成 `"api_key_env": "VOLC_API_KEY"` 从环境变量读，**不把密钥写进文件** |
| `chunk_ms` | 每包音频毫秒数，官方建议 100~200 |
| `pace_ms` | 包间隔，实测 0 最快且稳定 |
| `request` | 直接合并进官方 `request` 参数，可加 `context`（热词）、`enable_ddc`（顺滑）等 |

> ⚠️ **`api_key` 是明文存在 `engines.json` 里的。** 这个 Key 能直接花钱，
> 别把这份配置提交到 git、也别随手发人。泄露了就去控制台禁用/删除再签一个新的。
> 想避免落盘，改成 `"api_key_env": "VOLC_API_KEY"` 然后 `$env:VOLC_API_KEY="..."`。

### 鉴权说明

新版豆包语音控制台是**单个 API Key**，握手时填一个头就够，不用 AppID：

```
x-api-key: <API Key>
X-Api-Resource-Id: volc.seedasr.sauc.duration
```

老控制台的「APP ID + Access Token」两个头也支持，写进 `headers` 字段即可。
控制台开户地址：<https://console.volcengine.com/speech/new/setting/apikeys>

> 账户必须先**开通**「豆包流式语音识别模型 2.0」，否则握手会被拒。
> 协议细节见官方文档 <https://www.volcengine.com/docs/6561/1354869>。

### 单独测火山这条链路（不经过本服务）

```powershell
python volc_stream.py sample.wav --api-key <你的key> --verbose
```

`volc_stream.py` 是零第三方依赖的火山客户端：标准库手写的 WebSocket(RFC6455) +
火山 openspeech v3 二进制协议（4 字节头 / 大端长度 / gzip 负载），
不走 OpenAI 兼容层，也**不需要装 websockets、requests 之类的包**。

---

## 云端 API 选项（`http` 引擎已可直接接）

如果你想要"不占资源 + 中文最准"，云端 API 也是一条路。`engines.json` 里已经备好了模板
（默认 `disabled`，填上 Key 就能用）。

**价格（每小时音频，越低越便宜）**

| 服务 | 模型 | 价格/小时 | 国内直连 | 备注 |
|---|---|---|---|---|
| **Groq** | whisper-large-v3-turbo | **$0.04**（≈¥0.29） | ❌ 需代理 | 最便宜，最快（216×实时） |
| **云知声** | U2-ASR（万小时包） | **¥0.30** | ✅ | 国内最便宜的公开价 |
| Groq | whisper-large-v3 | $0.111（≈¥0.80） | ❌ 需代理 | 比 turbo 更准 |
| OpenAI | gpt-4o-mini-transcribe | $0.18（≈¥1.3） | ❌ | |
| 小米 MiMo | ASR | ¥0.5 | ✅ | |
| OpenAI | whisper-1 / gpt-4o-transcribe | $0.36（≈¥2.6） | ❌ | |
| 火山引擎 | **豆包流式语音识别 2.0** | **¥1.00**（小时版） | ✅ | **中文第一梯队 · 本副本已接入** |
| 腾讯云 | 录音文件识别 | 见控制台 | ✅ | 有免费额度 |
| 硅基流动 | SenseVoice | 有免费额度 | ✅ | 跑的就是本地方案同款模型 |

**免费额度**：腾讯云 5 小时/月 · Gladia 10 小时/月 · 硅基流动有免费模型 · Deepgram 新用户赠额

> ⚠️ **Groq 最小计费 10 秒**。按住说话三五秒的短句，会按 10 秒算 —— 实际单价要乘 2~3 倍。
> 但仍是最便宜的。

> ⚠️ 云端 API 意味着**你的语音会上传到第三方**。敏感内容别用。

### 接入方式

Groq / 硅基流动 / 任何 OpenAI 兼容服务，填上 Key 即可：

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

火山引擎豆包流式识别用的是**私有二进制协议**（不是 OpenAI 兼容），
已经单独实现成 `volc-stream` 引擎类型，见上文「云端引擎：豆包流式语音识别 2.0」。

---

## 常用参数

```powershell
python stt_server.py --port 9000          # 换端口
python stt_server.py --device 1           # 指定录音设备（默认 -1 = 系统默认麦克风）
python stt_server.py --verbose            # 打印 VAD 和 HTTP 日志
python stt_server.py --engine paraformer  # 指定引擎
python stt_server.py --config my.json     # 换配置文件
python stt_server.py --list-engines       # 列出所有引擎
```

---

## 开机自启（可选）

用任务计划程序，触发器选"登录时"：

```powershell
schtasks /create /tn "LocalSTT" /tr "pythonw.exe \"F:\dl\Project\DSH 1st test\ASR Lynas Local\stt_server.py\"" /sc onlogon
```

> 用 `pythonw.exe` 可以完全不弹黑框。

---

## 排查

| 现象 | 原因 / 处理 |
|---|---|
| `waveIn 错误 4` | 麦克风被别的程序独占，或未插好 |
| `waveIn 错误 32` | 设备不存在，检查 `--device` |
| 一直返回 `no_speech` | 阈值偏高，调大 `noise_mult`；或麦克风音量太小 |
| 半句话被截断 | 调大 `silence_ms`（如 1200） |
| 把环境噪声当说话 | 调大 `min_speech_ms` 或 `min_speech` 阈值 |

---

## 技术选型理由

选 SenseVoice-Small 而不是别的：

| 方案 | 体积 | 中文 CER ↓ | 显存 |
|---|---|---|---|
| **SenseVoice q8（本方案）** | **242 MB** | **7.99%** | **0** |
| Paraformer q8 | 237 MB | 9.78% | 0 |
| whisper.cpp small | 466 MB | 22.12% | 0 |
| whisper.cpp large-v3-turbo | 1.6 GB | 23.15% | 0 |

数据来源：[FunASR 官方发布说明](https://github.com/modelscope/FunASR/releases/tag/runtime-llamacpp-v0.2.6)、[SenseVoice CPU 基准](https://raw.githubusercontent.com/FunAudioLLM/SenseVoice/main/runtime/llama.cpp/BENCHMARKS.md)。
