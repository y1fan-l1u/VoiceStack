# Node.js：同款 TTS 接口 + 客户端 SDK

这个目录给 Node 项目两种用法：

1. **直接调 SDK**（最常见）：`src/client.mjs`，指哪打哪，不需要本目录起服务。
2. **起一个 Node 网关**（`src/server.mjs`）：对外提供与 Python 服务完全相同的
   `/v1/tts`、`/v1/voices`、`/health`，转发给 Python 服务，附带 API Key 与限流。
   模型始终只有一份、跑在 Python 进程里（原因见根目录 README 的 FAQ）。

```bash
npm install          # 装 express（kokoro-js 仅保留作本地实验，服务本身不依赖它）
npm start            # 网关 :8030 -> TTS_ENGINE_URL (:8020)
npm test             # 黑盒接口测试，需先启动服务：TTS_BASE_URL=http://127.0.0.1:8020
```

> 如果所在环境禁止 `node --test` 派生子进程，直接跑文件即可：
> `node tests/api.test.mjs`（同样是黑盒测试，输出一样）。

## SDK 用法

```js
import { TTSClient } from './node/src/client.mjs';

const tts = new TTSClient({
  baseUrl: process.env.TTS_BASE_URL || 'http://127.0.0.1:8020',
  apiKey: process.env.TTS_API_KEY || null,   // 服务端没开鉴权就留空
  timeoutMs: 180000,
});

// 只要 Bytes
const { audio, duration, sampleRate } = await tts.synthesize('你好，世界', {
  voice: 'zf_001',
  speed: 1.0,
  format: 'wav',
});

// 直接落盘
await tts.synthesizeToFile('你好，世界', 'hello.wav', { format: 'wav' });

// 元信息
console.log(await tts.health());
console.log((await tts.voices()).voices.slice(0, 5));
```

错误统一抛 `TTSApiError`（`status` / `code` / `message` / `body`），网络不通、超时、上游 4xx 都能区分：

```js
import { TTSApiError } from './node/src/client.mjs';

try {
  await tts.synthesize('你好');
} catch (error) {
  if (error instanceof TTSApiError) {
    console.error(error.code, error.status, error.message); // e.g. busy 503 "model is still loading"
  }
}
```

## 命令行

```bash
node cli/tts.mjs "你好，世界" -o hello.wav
node cli/tts.mjs "男声、慢一点" -o male.mp3 --voice zm_010 --speed 0.9 --format mp3
node cli/tts.mjs --text-file article.txt -o article.wav
node cli/tts.mjs --voices
node cli/tts.mjs --health
```

## 网关环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NODE_TTS_HOST` / `NODE_TTS_PORT` | `127.0.0.1` / `8030` | 网关监听地址 |
| `TTS_ENGINE_URL` | `http://127.0.0.1:8020` | Python 服务地址 |
| `TTS_API_KEYS` | 空 | 与 Python 服务同一个变量；设置后网关也要求 `X-API-Key` |
| `NODE_TTS_RATE_LIMIT` | `120` | 每 IP 每分钟请求数，0 关闭 |
| `NODE_TTS_TIMEOUT_MS` | `180000` | 转发超时 |
