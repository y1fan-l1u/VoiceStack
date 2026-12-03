# TTS API — `TTS/kokoro-tts-api-main` → http://127.0.0.1:8020

文本 → 人声。Kokoro-82M-v1.1-zh，24 kHz，CPU 推理（RTF ≈ 0.6，比实时快）。
模型只在这个 Python 进程里加载；Node 网关（:8030）是可选的同款接口外壳。

- 启动：`scripts/serve.ps1 tts`，或在该目录双击 `start-api.bat`
- 浏览器调试台：<http://127.0.0.1:8020/>；Swagger：<http://127.0.0.1:8020/docs>
- 冷启动约 5–20 秒，之后 `/health` 里 `ready:true`

## 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| `POST` | `/v1/tts` | JSON 进，音频二进制出（主接口） |
| `GET` | `/v1/tts?text=…` | 同上，方便 `<audio src>` |
| `GET` | `/v1/voices` | 音色列表、默认音色、采样率 |
| `GET` | `/health` | `{status, ready, model, device, sample_rate, voices, default_voice, load_seconds, requests, audio_seconds}` |
| `GET` | `/docs` | Swagger UI |

### `POST /v1/tts`

```json
{"text":"要朗读的文字，支持中英文混排","voice":"zf_001","speed":1.0,"format":"wav","sample_rate":24000}
```

| 字段 | 必填 | 默认 | 范围 / 说明 |
|---|---|---|---|
| `text` | 是 | — | 1–2000 字；空文本 400，超长 400 `text_too_long` |
| `voice` | 否 | `zf_001` | 103 个：`zf_*` 女声 55、`zm_*` 男声 45、`af_maple`/`af_sol`/`bf_vale` 英文 3 |
| `speed` | 否 | 1.0 | 0.5–2.0，超出 422 |
| `format` | 否 | `wav` | `wav` 或 `mp3`；两者都**不需要 ffmpeg** |
| `sample_rate` | 否 | 24000 | 8000–48000，非 24 kHz 用 scipy 重采样 |

响应是音频字节，关键响应头：

```
Content-Type: audio/wav
X-Request-Id: 9f2c1a3b7d40
X-Audio-Duration: 3.600        # 音频时长（秒）
X-Audio-Sample-Rate: 24000
X-Audio-Format: wav
X-Voice: zf_001
X-Synth-Seconds: 2.44          # 服务端合成耗时
```

错误统一 `{"error":{"code":"…","message":"…"}}`：

| HTTP | code | 场景 |
|---|---|---|
| 400 | `empty_text` / `text_too_long` / `unknown_voice` | 参数内容问题 |
| 401 | `unauthorized` | 服务端设置了 `TTS_API_KEYS`，请求没带 `X-API-Key` 或 `Authorization: Bearer …` |
| 422 | `invalid_request` | 字段类型/范围错（如 `speed=5`） |
| 503 | `server_busy` | 单并发槽被占满（`TTS_QUEUE_TIMEOUT` 内没排到） |
| 500 | `audio_error` | 编码失败 |

## 调用

```powershell
# 存成文件（PowerShell 5.1 记得 UTF-8 字节 + -UseBasicParsing）
$body = '{"text":"你好，欢迎使用语音合成接口。","voice":"zf_001","format":"wav"}'
Invoke-WebRequest -Uri http://127.0.0.1:8020/v1/tts -Method Post `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) `
  -OutFile hello.wav -UseBasicParsing
```

```bash
curl -X POST http://127.0.0.1:8020/v1/tts \
  -H "Content-Type: application/json" \
  -d "{\"text\":\"你好\",\"voice\":\"zm_010\",\"format\":\"mp3\"}" \
  --output hello.mp3
```

```js
const res = await fetch('http://127.0.0.1:8020/v1/tts', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ text: '你好，世界' }),
});
await writeFile('hello.wav', Buffer.from(await res.arrayBuffer()));
```

CLI 最省事：

```powershell
node scripts/voice.mjs tts "你好，世界" --voice zf_001 --out hello.wav
node scripts/voice.mjs tts "这句话用男声朗读。" --voice zm_010 --format mp3
node scripts/voice.mjs say "直接朗读出来"        # 合成 wav 并播放
```

## 性能（本机 CPU 实测）

| 场景 | 结果 |
|---|---|
| 18 字 → 4.5 秒音频 | 约 0.5 s |
| 13 字 → 3.3 秒 MP3 | 约 0.4 s |
| 长段落（110 字） | 约 16 s（README 实测） |
| 相同请求第二次 | 缓存命中，< 1 ms |

## 坑

- **单并发**：默认 `TTS_MAX_CONCURRENCY=1`，同时只合成一条，其它请求排队（最长 120 s，超时 503）。批量合成请串行。
- **换音色第一次会下载**：每个音色约 0.5 MB，从 Hugging Face 拉取后缓存到 `models/hf`。`zf_001` 已缓存；断网或网络差时换新音色会卡很久，并占满那唯一的并发槽——卡住就重启服务。不确定就用 `zf_001`。
- **2000 字上限**，超了直接 400，不会自动截断（Hub 前端会截）。长文按句拆开分别合成再拼接。
- **模型加载完成前** `/health` 是 `ready:false`、`status:"loading"`，此时合成要等或 503。等 `ready` 再调用。
- 设了 `TTS_API_KEYS` 就必须带 Key；Hub 的 Key 存在 `hub/data/config.json`。
- 中文夹英文默认能读（espeak-ng 音素回退），不用特殊处理。
