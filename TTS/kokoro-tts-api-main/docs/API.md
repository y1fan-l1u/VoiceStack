# 接口契约（HTTP API v1）

同一份契约由两个服务实现：

| 服务 | 默认地址 | 说明 |
| --- | --- | --- |
| Python 服务（`python/run.py`） | `http://127.0.0.1:8020` | 真正加载 Kokoro-82M-v1.1-zh 的进程，参考实现 |
| Node 网关（`node/src/server.mjs`） | `http://127.0.0.1:8030` | 同款接口，转发到 Python 服务；额外支持限流 |

两者对调用方完全等价，只把 `baseUrl` 换掉即可。鉴权、错误码、响应头一致。

---

## 通用约定

* 请求体：`application/json; charset=utf-8`
* 响应体：音频二进制（成功）或 JSON 错误（失败）
* 文本一律 UTF-8
* 每个响应都带 `X-Request-Id`，排障时把它的值贴进日志里查

---

## 1. `POST /v1/tts`

把一段文本合成为音频。

### 请求

```http
POST /v1/tts HTTP/1.1
Host: 127.0.0.1:8020
Content-Type: application/json
X-API-Key: <仅当服务端设置了 TTS_API_KEYS>

{
  "text": "你好，欢迎使用语音合成接口。",
  "voice": "zf_001",
  "speed": 1.0,
  "format": "wav",
  "sample_rate": 24000
}
```

| 字段 | 类型 | 必填 | 默认 | 约束 |
| --- | --- | --- | --- | --- |
| `text` | string | 是 | — | 归一化后 1 ~ `TTS_MAX_CHARS`（默认 2000）字 |
| `voice` | string | 否 | `TTS_DEFAULT_VOICE`（`zf_001`） | 必须在 `/v1/voices` 里（`zf_*` / `zm_*` / `af_maple` / `af_sol` / `bf_vale`） |
| `speed` | number | 否 | `1.0` | 0.5 ~ 2.0 |
| `format` | string | 否 | `wav` | `wav` 或 `mp3` |
| `sample_rate` | integer | 否 | `24000` | 8000 ~ 48000 |

未知字段会被忽略（便于调用方带自己的元数据）。

### 成功响应 `200`

```
HTTP/1.1 200 OK
Content-Type: audio/wav
Content-Length: 172844
Content-Disposition: inline; filename="tts-9f2c1a3b7d40.wav"
Cache-Control: no-store
X-Request-Id: 9f2c1a3b7d40
X-Audio-Duration: 3.600
X-Audio-Sample-Rate: 24000
X-Audio-Format: wav
X-Voice: zf_001
X-Synth-Seconds: 2.44

<RIFF ... 16-bit PCM mono WAV>
```

| 响应头 | 含义 |
| --- | --- |
| `X-Request-Id` | 本次请求 id，服务端日志同值 |
| `X-Audio-Duration` | 音频时长（秒，保留 3 位） |
| `X-Audio-Sample-Rate` | 实际输出采样率 |
| `X-Audio-Format` | `wav` / `mp3` |
| `X-Voice` | 实际使用的音色 |
| `X-Synth-Seconds` | 服务端合成耗时（秒）；缓存命中时接近 0 |
| `Cache-Control` | 固定 `no-store`（结果可等，但每次都是新请求） |

### 失败响应

```json
{
  "error": {
    "code": "empty_text",
    "message": "text contains nothing speakable"
  }
}
```

| 状态码 | `code` | 触发条件 |
| --- | --- | --- |
| 400 | `empty_text` | 文本为空，或只有标点/空白/表情（没有可朗读内容） |
| 400 | `unknown_voice` | `voice` 不在音色表里 |
| 400 | `text_too_long` | 超过 `TTS_MAX_CHARS`（`GET` 版本同样） |
| 401 | `unauthorized` | 服务端启用了 API Key，但请求未带或带错 |
| 422 | `invalid_request` | 字段类型/范围不合法（FastAPI 校验，如 `speed=5`） |
| 500 | `engine_error` | 合成过程异常，`message` 含原因 |
| 501 | `encoder_unavailable` | 本机没有任何 MP3 编码器（libsndfile < 1.2 / lameenc / ffmpeg 都不可用） |
| 503 | `busy` | 模型还在加载，或排队超时（`TTS_QUEUE_TIMEOUT`） |
| 503 | `engine_unavailable` | 仅 Node 网关：连不上 Python 服务 |

### 示例

```bash
# 最简
curl -X POST http://127.0.0.1:8020/v1/tts \
  -H "Content-Type: application/json" \
  -d '{"text":"你好，世界"}' --output hello.wav

# 看响应头
curl -D - -o out.wav -X POST http://127.0.0.1:8020/v1/tts \
  -H "Content-Type: application/json" \
  -d '{"text":"查看响应头","voice":"zm_010","speed":1.2}' | head -20
```

```python
import requests

r = requests.post(
    "http://127.0.0.1:8020/v1/tts",
    json={"text": "你好，世界", "voice": "zf_001"},
    timeout=120,
)
r.raise_for_status()
open("hello.wav", "wb").write(r.content)
print(r.headers["X-Audio-Duration"])
```

```js
const response = await fetch('http://127.0.0.1:8020/v1/tts', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ text: '你好，世界', voice: 'zf_001' }),
});
if (!response.ok) throw new Error(JSON.stringify(await response.json()));
const audio = Buffer.from(await response.arrayBuffer());
```

---

## 2. `GET /v1/tts`

与 `POST /v1/tts` 等价，参数走查询串。适合 `<audio src>`、文档里嵌链接、iframe 等不能发 POST 的场景。
超过 `TTS_MAX_CHARS` 的长文本请用 `POST`。

```
GET /v1/tts?text=%E4%BD%A0%E5%A5%BD&voice=zf_002&speed=1.0&format=wav&sample_rate=24000
```

参数含义与请求体一致（`sample_rate` 用下划线）。

---

## 3. `GET /v1/voices`

```json
{
  "model": "hexgrad/Kokoro-82M-v1.1-zh",
  "sample_rate": 24000,
  "default": "zf_001",
  "count": 103,
  "voices": [
    { "id": "zf_001", "gender": "female", "lang": "zh" },
    { "id": "zm_010", "gender": "male", "lang": "zh" },
    { "id": "af_maple", "gender": "female", "lang": "en" }
  ]
}
```

音色命名：`zf_***` 中文女声，`zm_***` 中文男声（模型共 100 个中文音色），
`af_maple` / `af_sol` / `bf_vale` 是随模型发布的 3 个英文音色。

---

## 4. `GET /health`

不需要鉴权，用于探活/监控。

```json
{
  "status": "ok",
  "ready": true,
  "model": "hexgrad/Kokoro-82M-v1.1-zh",
  "device": "cpu",
  "sample_rate": 24000,
  "voices": 103,
  "default_voice": "zf_001",
  "load_seconds": 9.27,
  "load_error": null,
  "uptime_seconds": 34.4,
  "requests": 7,
  "audio_seconds": 52.8
}
```

`status`：`ok` | `loading`（模型在加载，此时 `/v1/tts` 返回 503） | `error`（`load_error` 里有原因）。

Node 网关的 `/health` 额外嵌套了上游信息：

```json
{
  "status": "ok",
  "service": "node-gateway",
  "version": "1.0.0",
  "uptime_seconds": 12,
  "engine": { "url": "http://127.0.0.1:8020", "reachable": true, "status": 200, "body": { "...": "..." } }
}
```

---

## 5. 鉴权

服务端设置 `TTS_API_KEYS=a,b` 后，除 `/health` 外都需要密钥，二选一：

```
X-API-Key: a
Authorization: Bearer a
```

错误：`401 {"error":{"code":"unauthorized","message":"missing or invalid API key"}}`

Node 网关另外有按 IP 的固定窗口限流（`NODE_TTS_RATE_LIMIT`，默认 120 次/分钟），
超限返回 `429 {"error":{"code":"rate_limited",...}}` 并带 `Retry-After: 60`。

---

## 6. 调用建议

* **超时**：按文本长度给足。经验值：`timeout >= 音频时长 × 2`，首次请求再 +10 s。
* **重试**：`503` 可退避重试（1s/2s/4s）；`400/401/501` 不要重试。
* **长文本**：一次最多 2000 字；更长的内容请自行分段（每段带完整标点），逐段请求再拼接。
* **同一句话重复播报**：服务端有 64 条内容缓存（文本 + 音色 + 语速相同才命中），会更快。
* **并发**：默认一个进程串行推理。需要并行时启动多个进程（不同端口）再用 nginx/网关分发。
