[中文](README.md) | [English](README.en.md)

# Kokoro-82M-v1.1-zh 语音合成 API

把「文本 → 人声」封装成一个可被任何程序调用的 HTTP 接口。调用方只发一段文字，拿回一段音频；
模型加载、中文分词/注音、长句切分、采样率、音色选择全部封在服务内部，换模型时也只改服务端。

* 模型：`hexgrad/Kokoro-82M-v1.1-zh`（82M 参数，24 kHz，Apache-2.0，100 个中文音色 + 3 个英文音色）
* 推理：Python 3.10 + PyTorch（CPU 即可，RTF ≈ 0.6，比实时快）
* 对外接口：FastAPI（Python 服务，唯一真正加载模型的进程）
* Node.js：同款 HTTP 接口的网关（Node 程序可直接调，也可做鉴权/限流）+ 客户端 SDK + 命令行工具
* 客户端：Node SDK（`node/src/client.mjs`）、Python SDK（`python/tts_client.py`）

```
  你的程序 ──┬─ HTTP ─────────────► Python 服务 :8020  ──► Kokoro 模型（PyTorch）
             └─ HTTP ─► Node 网关 :8030 ─► Python 服务
```

---

## 1. 快速开始（Windows）

### 1.1 安装 Python 依赖

```bat
install.bat
```

它做的事（等价于手动执行下面几行，想自己控制就手动来）：

```bat
py -3.10 -m venv .venv
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install --index-url https://download.pytorch.org/whl/cpu torch
.venv\Scripts\python.exe -m pip install -r python\requirements.txt
```

> 有 NVIDIA 显卡且想用 GPU：把上面第二行的 `--index-url .../cpu` 去掉，改成
> `pip install torch`（默认 CUDA 版），再设置 `TTS_DEVICE=cuda`。本机 GTX 1060 3GB 用 CPU 已经比实时快，
> 先用 CPU 跑最省事。

### 1.2 启动服务

```bat
start-api.bat
```

等价于：

```bat
set HF_HOME=%cd%\models\hf
.venv\Scripts\python.exe python\run.py
```

第一次启动会下载模型（约 330 MB，缓存到 `models\hf`），之后 10 秒左右就能就绪。
看到下面这行即代表可以调用：

```
INFO:  Uvicorn running on http://127.0.0.1:8020
```

打开 <http://127.0.0.1:8020/> 有一个调试台，可以输入文字、选音色、直接播放。
接口文档（Swagger）：<http://127.0.0.1:8020/docs>

### 1.3 调用

```bash
# 最简：返回 WAV 二进制
curl -X POST http://127.0.0.1:8020/v1/tts \
  -H "Content-Type: application/json" \
  -d "{\"text\":\"你好，欢迎使用语音合成接口。\"}" \
  --output hello.wav

# 选音色、语速、MP3
curl -X POST http://127.0.0.1:8020/v1/tts \
  -H "Content-Type: application/json" \
  -d "{\"text\":\"这句话用男声朗读。\",\"voice\":\"zm_010\",\"speed\":1.1,\"format\":\"mp3\"}" \
  --output voice.mp3

# 直接给 <audio> 用
<audio src="http://127.0.0.1:8020/v1/tts?text=你好&amp;voice=zf_002" controls></audio>
```

Python（只用标准库）：

```python
from tts_client import TTSClient

tts = TTSClient("http://127.0.0.1:8020")
result = tts.synthesize("你好，世界", voice="zf_001", speed=1.0)
result.save("hello.wav")
print(result.duration, "秒", result.format)
```

Node.js：

```js
import { TTSClient } from './node/src/client.mjs';

const tts = new TTSClient({ baseUrl: 'http://127.0.0.1:8020' });
const { audio } = await tts.synthesize('你好，世界', { voice: 'zf_001' });
await writeFile('hello.wav', audio);
```

### 1.4（可选）Node 网关

```bat
cd node
npm install
npm start            :: http://127.0.0.1:8030 -> 转发到 :8020
```

网关提供同一套 `/v1/tts`、`/v1/voices`、`/health`，额外带 API Key 鉴权、每 IP 每分钟限流、
上游不可用时的清晰报错。适合 Node 项目直接依赖，或者后续在 Node 层加业务逻辑。

### 1.5 先听一下

`samples/` 里是用本服务实际生成的示例（模型原生 24 kHz）：

* [preview-zf_001.wav](samples/preview-zf_001.wav) — 女声 `zf_001`，中英混排
* [preview-zm_010.wav](samples/preview-zm_010.wav) — 男声 `zm_010`
* [preview-mixed.wav](samples/preview-mixed.wav) — 女声 `zf_002`，含 TTS / API / GPU 等英文词
* [preview.mp3](samples/preview.mp3) — MP3 输出示例

---

## 2. 接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/v1/tts` | 文本 → 音频（二进制）。**主要接口** |
| `GET` | `/v1/tts?text=...` | 同上，方便 `<audio src>`、图片/文档里嵌链接 |
| `GET` | `/v1/voices` | 音色列表、默认音色、采样率 |
| `GET` | `/health` | 是否就绪、设备、加载耗时、累计请求数 |
| `GET` | `/docs` | Swagger UI（Python 服务） |
| `GET` | `/` | 浏览器调试台 |

请求体（`POST /v1/tts`）：

```json
{
  "text": "要朗读的文字，支持中英文混排",
  "voice": "zf_001",
  "speed": 1.0,
  "format": "wav",
  "sample_rate": 24000
}
```

| 字段 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `text` | 是 | — | 1 ~ 2000 字（`TTS_MAX_CHARS`），空文本返回 400 |
| `voice` | 否 | `zf_001` | `zf_*` 女声 / `zm_*` 男声，共 103 个，见 `/v1/voices` |
| `speed` | 否 | `1.0` | 0.5 ~ 2.0 |
| `format` | 否 | `wav` | `wav` 或 `mp3`（MP3 由 libsndfile/lameenc 直接编码，不需要 ffmpeg） |
| `sample_rate` | 否 | `24000` | 8000 ~ 48000，非 24000 时用 scipy 重采样 |

响应：音频二进制（`audio/wav` 或 `audio/mpeg`），并带这些响应头：

```
Content-Type: audio/wav
X-Request-Id: 9f2c1a3b7d40          # 便于对日志
X-Audio-Duration: 3.600             # 音频时长（秒）
X-Audio-Sample-Rate: 24000
X-Audio-Format: wav
X-Voice: zf_001
X-Synth-Seconds: 2.44               # 服务端合成耗时
```

错误统一是 JSON：

```json
{"error": {"code": "empty_text", "message": "text contains nothing speakable"}}
```

完整契约（含错误码、示例、Node 网关差异）见 [docs/API.md](docs/API.md)。

---

## 3. 目录结构

```
python/
  run.py                 启动入口（uvicorn）
  requirements.txt
  tts_client.py          Python 客户端 SDK（标准库，无额外依赖）
  app/
    main.py              FastAPI 路由、鉴权、错误处理
    engine.py            ★ 模型封装：加载、分句合成、并发/缓存、音色
    text_utils.py        文本归一化 + 按句/按逗号切分
    audio_utils.py       WAV 编码、ffmpeg 转码/重采样、时长
    schemas.py           请求/响应模型
    voices.json          103 个音色目录（zf/zm/af/bf）
    static/demo.html     浏览器调试台
  tests/                 引擎冒烟测试、HTTP 集成测试
node/
  src/server.mjs         Express 网关（同款接口 + 鉴权 + 限流）
  src/client.mjs         ★ Node 客户端 SDK
  src/text.mjs  wav.mjs  文本切分 / WAV 编码
  cli/tts.mjs            命令行：node cli/tts.mjs "你好" -o out.wav
  tests/api.test.mjs     黑盒接口测试（npm test）
docs/API.md              接口契约
start-api.bat            启动 Python 服务
start-node.bat           启动 Node 网关
.env.example             全部可配置项
```

---

## 4. 配置

复制 `.env.example` 为 `.env` 即可生效（真实环境变量优先）。最常用的几个：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `TTS_HOST` / `TTS_PORT` | `127.0.0.1` / `8020` | 要让别的机器调用就改成 `0.0.0.0` |
| `TTS_DEFAULT_VOICE` | `zf_001` | 调用方不传 voice 时用它 |
| `TTS_DEVICE` | `auto` | `cpu` / `cuda` / `mps` |
| `TTS_MAX_CHARS` | `2000` | 单次请求字数上限 |
| `TTS_MAX_CHUNK_CHARS` | `120` | 单个合成片段长度，越长越省时间但容易「赶」 |
| `TTS_CHUNK_GAP_MS` | `200` | 片段之间的停顿 |
| `TTS_API_KEYS` | 空 | 逗号分隔；设置了就必须带 `X-API-Key` 或 `Authorization: Bearer ...` |
| `TTS_CACHE_SIZE` | `64` | 相同请求的内存缓存条数，重复请求直接秒回 |
| `HF_HOME` | `models/hf` | 模型缓存目录（建议放空间大的盘） |
| `TTS_FFMPEG` | 空 | ffmpeg.exe 路径；只出 WAV 可以不装 |
| `TTS_EN_FALLBACK` | `1` | 中英混排时英文单词是否朗读（走 espeak-ng，无需下载） |

---

## 5. 性能（本机实测：CPU，无显卡加速）

| 场景 | 字数 | 音频时长 | 合成耗时 | RTF |
| --- | --- | --- | --- | --- |
| 短句 | 14 | 3.60 s | 2.44 s | 0.68 |
| 中英混排 | 26 | 4.70 s | 2.86 s | 0.61 |
| 男声 | 23 | 5.38 s | 4.69 s | 0.87 |
| 长段落 | 110 | 28.20 s | 15.68 s | 0.56 |
| 缓存命中 | — | — | < 1 ms | — |

* 启动 ≈ 10–20 s（含模型加载 + 预热 + jieba 词典）。
* 单进程默认串行推理（`TTS_MAX_CONCURRENCY=1`）。要提并发，起多个端口或进程再挂个反向代理。
* 长文本会被自动切句，句间插入 200 ms 静音，长句自动降速（模型官方建议，避免「赶读」）。

---

## 6. 已验证的行为（本机实测）

接口测试（`node tests/api.test.mjs`，10 项）对 **Python 服务 :8020** 和 **Node 网关 :8030** 各跑一遍，全部通过：

| 用例 | 结果 |
| --- | --- |
| `/health` 就绪、`/v1/voices` 返回 103 个音色 | ✅ |
| `POST /v1/tts` 返回 RIFF/WAV + 时长等响应头 | ✅ |
| `format=mp3` 转码，返回 `audio/mpeg` | ✅ |
| `speed` 生效（1.5 比 0.8 短）、`voice` 生效 | ✅ |
| 相同请求第二次命中缓存（`X-Synth-Seconds` < 0.2s） | ✅ |
| `GET /v1/tts?text=...` 可用 | ✅ |
| 空文本 400 `empty_text`、超长 400 `text_too_long` | ✅ |
| `speed=5` → 422 `invalid_request`、未知音色 → 400 `unknown_voice` | ✅ |

另外单独验证过：

* `TTS_API_KEYS=secret123`：无 key / 错 key → 401，`X-API-Key` 或 `Authorization: Bearer` → 200；
* Node 网关限流（`NODE_TTS_RATE_LIMIT=3`）：第 4 次请求 → 429 + `Retry-After`；
* 中英混排音素：`TTS、API、GPU` 被转成英文音素（`tˌitˌiˈɛs` 等），不是被跳过；
* `sample_rate=16000` 输出 16 kHz WAV（scipy 重采样，正常）；
* 音频质量抽检：200–4000 Hz 能量占 74%–90%，包络起伏明显（是语音而非静音/噪声）。

---

## 7. 常见问题

**第一次调用很慢？** 首次启动要下载 330 MB 权重；下载完缓存在 `models/hf`，之后离线可用
（`HF_HUB_OFFLINE=1`）。

**只想要 WAV，能省掉 ffmpeg 吗？** 可以，而且默认就不需要 ffmpeg：WAV 直接由 libsndfile 编码，
MP3 也由 libsndfile（≥1.2，soundfile 自带）或 `lameenc` 编码，改采样率走 scipy 重采样。
ffmpeg 只是兜底（三方都不可用时的最后选择），不装不影响任何功能。

**中文里夹英文单词读不出来？** 默认 `TTS_EN_FALLBACK=1`，用 espeak-ng 生成英文音素，覆盖任意拉丁字母。
若机器上 espeak-ng 库不可用，会自动降级（英文词跳过）并在日志里提示，不影响中文。

**端口被占用？** `set TTS_PORT=8021` 再启动，或改 `.env`。

**想让局域网其它机器调用？** `set TTS_HOST=0.0.0.0`，并在防火墙放行端口；对外暴露时请设置 `TTS_API_KEYS`。

**如何换模型？** 只改 `python/app/engine.py`：`KModel` / `KPipeline` 的构造和 `synthesize()` 里的
分句逻辑是唯一与模型相关的部分，其它（HTTP、客户端、网关）都不动。

**为什么 Node 网关不自己跑模型？** 这个模型需要中文 G2P（jieba + 拼音转 IPA），Python 生态现成；
Node 侧只有英文音素工具，硬塞进来质量不可控。所以模型常驻 Python 进程，Node 只做对外接口和 SDK。
如果你确实要纯 Node 部署，`onnx-community/Kokoro-82M-v1.1-zh-ONNX` 是现成的 ONNX 权重，
但需要自己补一套 JS 的中文注音，届时只替换网关内部实现即可，对外接口不变。

---

## 8. 模型与许可

* 模型：<https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh>（Apache-2.0，作者 hexgrad；
  中文数据由 LongMaoData 提供）
* 推理库：[kokoro](https://github.com/hexgrad/kokoro)、[misaki](https://github.com/hexgrad/misaki)（PyPI）
* 本项目代码：可直接用于商业项目；分发或对外提供服务时请保留模型与原作者的署名与许可说明。
