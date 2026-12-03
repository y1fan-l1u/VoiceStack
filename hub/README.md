[中文](README.md) | [English](README.en.md)

# Voice Hub · 语音中控台（Windows）

> **只支持 Windows 10 / 11。** 启动脚本、界面、文档和测试都按 Windows 维护，
> 不提供其它系统的启动方式。

一个**独立于** `ASR API/` 和 `kokoro-tts-api-main/` 的小型 Web dashboard：

- 左边调 **ASR**（语音识别），右边调 **Kokoro TTS**（语音合成）
- 按钮、滑块、下拉框直接改参数，不用敲命令
- 服务状态、引擎热切换、音色试听、文件转写、活动日志都在一页里
- 识别出来的文字可以一键送给 TTS 朗读，也可以打开「识别后自动朗读」全自动
- 界面支持中英文切换（右上角 `中文 / EN`）
- **零第三方依赖**，只需要 Node.js 18+；不改两个项目里的任何一行代码

![Voice Hub 界面预览（截图为测试用 mock 数据）](docs/dashboard-active.png)

```
浏览器 dashboard
      │  同源 /api/*
      ▼
Voice Hub (:8790)  ── HTTP ──►  ASR API (:8765)
      │
      └────────── HTTP ──►  Kokoro TTS (:8020)
```

---

## 1. 快速开始

### 1.1 系统要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11 |
| Node.js | 18 或更新版本（推荐 22 / 24 LTS） |
| 浏览器 | Edge 或 Chrome |
| 两个语音服务 | ASR 默认 `127.0.0.1:8765`，TTS 默认 `127.0.0.1:8020` |

Node.js 安装包：<https://nodejs.org/>。装完后在 cmd 里执行 `node -v` 能看到版本号即可。

### 1.2 先启动两个语音服务

| 服务 | 默认地址 | 启动方式 |
|---|---|---|
| ASR API | `http://127.0.0.1:8765` | 在 `ASR API\` 里运行 `python stt_server.py` |
| Kokoro TTS | `http://127.0.0.1:8020` | 在 `kokoro-tts-api-main\` 里双击 `start-api.bat` |

两个服务的安装、模型下载见它们各自的 README。Voice Hub 只通过 HTTP 调它们，不会读写它们的目录。

### 1.3 启动 Hub

在资源管理器里进入 `hub\` 目录，**双击 `start.bat`**。

也可以在 cmd 里启动：

```bat
cd /d "D:\你的路径\Project\hub"
node server.mjs
```

看到下面这行就说明起来了：

```
Dashboard   http://127.0.0.1:8790
```

用 Edge 或 Chrome 打开 <http://127.0.0.1:8790>。

> 不需要 `npm install` —— Hub 只用 Node 内置模块。
> 如果双击后窗口一闪而过，请在 `hub\` 目录的地址栏输入 `cmd` 回车，再执行 `start.bat`，
> 这样能看到具体错误（通常是 Node 没装或版本太低）。

端口被占用时，在 cmd 里：

```bat
set HUB_PORT=8791
node server.mjs
```

PowerShell：

```powershell
$env:HUB_PORT = "8791"
node server.mjs
```

### 1.4 麦克风在哪里

`ASR API` 的 `/listen` 依赖 Windows 的 `waveIn` 麦克风接口，所以：

- **Hub 和 ASR 在同一台 Windows 电脑**：直接用「开始聆听」。
- **Hub 开在另一台电脑**：把设置里的 ASR 地址改成运行 ASR 那台电脑的 IP，并优先用
  「转写音频文件」；`/listen` 永远录的是 ASR 服务所在电脑的麦克风。

---

## 2. 界面上有什么

### 2.1 ASR 面板

| 控件 | 参数 | 范围 | 默认 |
|---|---|---|---|
| 引擎下拉框 + 切换 | `POST /engine {name}` | 读取 `/engines` | 配置里的 active |
| 最长录音 | `max_seconds` | 3 ~ 60 秒 | 15 |
| 静音判定 | `silence_ms` | 200 ~ 3000 ms | 800 |
| 最短语音 | `min_speech_ms` | 50 ~ 1000 ms | 200 |
| 等待开口 | `start_timeout` | 1 ~ 30 秒 | 8 |
| 开始聆听 | `POST /listen` | — | — |
| 选择文件 + 转写 | `POST /transcribe` | wav / mp3 / flac | — |

- 「开始聆听」调用 `POST /listen`，请求会一直挂到你说完或超时；界面上有计时和取消。
- 识别结果可以一键复制，下面会显示 `reason / speech_ms / record_ms / asr_ms`。
- 识别结果右上角的喇叭按钮会把文字直接送进右侧 TTS 并立刻合成、朗读（见 2.5）。
- 引擎下拉框会标出「使用中 / 不可用」；缺文件的引擎会置灰，避免切过去才报错。
- 文件转写会把原始字节放进请求体，最大 100 MB。

### 2.2 TTS 面板

| 控件 | 参数 | 范围 | 默认 |
|---|---|---|---|
| 文字输入 | `text` | 1 ~ 2000 字 | — |
| 音色 | `voice` | 103 个（`zf_*` 女声 / `zm_*` 男声 / `af_*` 英文） | `zf_001` |
| 语速 | `speed` | 0.5 ~ 2.0 | 1.0 |
| 格式 | `format` | wav / mp3 | wav |
| 采样率 | `sample_rate` | 24000 / 16000 / 22050 / 44100 / 48000 | 24000 |

- 「合成语音」调用 `POST /v1/tts`，拿回音频后自动播放，并显示时长、合成耗时、音色、格式。
- 输入框里的文字可以手输，也可以由 ASR 的识别结果自动填进来（见 2.5）。
- 可以把音频下载成 `tts-<音色>-<时间>.<格式>`。
- `Ctrl + Enter` 在文本框里可直接合成。
- 音色下拉框按「中文女声 / 中文男声 / 英文女声」分组；骰子按钮随机换一个音色。

### 2.3 顶部状态与日志

- 顶部两个胶囊每 20 秒探测一次 `/health`（点一下可立即刷新）。
- ASR 显示引擎、模型、采样率；TTS 显示模型、设备、音色数和是否在加载。
- 底部「活动日志」记录每次调用的接口、状态码、耗时和响应详情，可展开、复制、清空（只在内存里）。

### 2.4 连接设置

右上角「设置」：

- ASR / TTS 服务地址
- TTS API Key（可选，存在 `data\config.json`，接口不会回显）
- 请求超时（默认 300 秒）
- 「保存并测试」会立即写入配置并探测两个服务，结果直接显示在弹窗里

### 2.5 ASR → TTS：识别出来的话直接念出来

识别结果不用再复制粘贴，左边听到、右边马上念出来：

- **单次朗读**：识别出文字后，点结果右上角的喇叭按钮，文字会填进右侧 TTS 输入框并立刻合成、播放。
- **自动朗读**：打开结果下方的「识别后自动朗读」开关，之后每次「开始聆听」或「文件转写」成功，都会自动朗读识别到的文字。
- 开关状态保存在浏览器 `localStorage`（和音色、语速这些偏好放一起），刷新后保持；默认关闭，避免一打开页面就被念。
- 识别结果超过 2000 字时只朗读前 2000 字（TTS 的字数上限），界面会提示一次。
- TTS 没连上、或者模型还在加载时，文字照样会填进输入框，但不会合成；等服务就绪后手动点「合成语音」即可。
- 实现上没有新增接口：前端把 ASR 返回的 `text` 填进 TTS 输入框，再走原来的 `POST /api/tts`。

### 2.6 中英文切换

右上角有 `中文 / EN` 两个按钮，点一下就换界面语言：

- 全部界面文案都跟着切换：面板标题、参数名、按钮、提示、状态胶囊、活动日志标签、设置弹窗、Toast。
- 英文更长的文案不会撑破布局；窄屏下按钮和提示会自动换行。
- 选择存在 `localStorage` 的偏好里（`voiceHub.prefs.v1` 的 `lang` 字段），刷新后保持；默认中文。
- 切换时还会同步更新 `<html lang>`、页面标题和 `<meta name="description">`，方便读屏软件和浏览器翻译。
- **不翻译的内容**：上游服务返回的数据和报错（例如 ASR 的引擎 `note`、Hub 自己的 502 错误文本）、活动日志里已经记录下来的请求详情——这些是服务端原文，保持原样。

![英文界面（截图为测试用 mock 数据）](docs/dashboard-en.png)

实现上没有引入第三方库，也没有新增接口：`public/i18n.js` 里放中英文字典和 `t(key, vars)`，静态文案用 `data-i18n` / `data-i18n-title` / `data-i18n-placeholder` 等属性标记，动态文案在 `app.js` 里走 `t()`。

---

## 3. 目录结构

```
hub\
  server.mjs                零依赖 HTTP 服务：静态页 + 反向代理 + 配置持久化
  public\
    index.html              dashboard 结构
    styles.css              深色主题样式
    app.js                  所有交互逻辑
    i18n.js                 中英文字典 + 静态文案替换
    favicon.svg
  data\
    config.json             运行时生成（已 gitignore）
  docs\
    dashboard.png           首页截图
    dashboard-active.png    操作后截图
    dashboard-en.png        英文界面截图
    dashboard-settings.png  设置弹窗截图
    dashboard-mobile.png    窄屏布局截图
  test\
    mock-upstreams.mjs      假 ASR / 假 TTS
    smoke.mjs               20 项接口联调测试
    visual.mjs              Chrome / Edge 无头界面测试 + 截图
  start.bat                 Windows 启动脚本（双击）
  package.json
```

---

## 4. 配置

### 4.1 用界面改（推荐）

设置写入 `hub\data\config.json`，立即生效，不需要重启。

```json
{
  "asrBase": "http://127.0.0.1:8765",
  "ttsBase": "http://127.0.0.1:8020",
  "ttsApiKey": "",
  "timeoutMs": 300000
}
```

> `ttsApiKey` 是**明文保存**的。如果 TTS 服务没设置 `TTS_API_KEYS`，这里留空即可。
> 不要把带 Key 的 `config.json` 提交到 git，也不要把 Hub 直接暴露到公网。

### 4.2 环境变量

环境变量优先级高于配置文件；被环境变量锁定的字段在界面上会显示为不可改。

| 变量 | 默认 | 说明 |
|---|---|---|
| `HUB_HOST` | `127.0.0.1` | 监听地址；局域网访问改成 `0.0.0.0` |
| `HUB_PORT` | `8790` | Dashboard 端口 |
| `HUB_ASR_BASE` | `http://127.0.0.1:8765` | ASR 服务地址 |
| `HUB_TTS_BASE` | `http://127.0.0.1:8020` | TTS 服务地址 |
| `HUB_TTS_API_KEY` | 空 | 如果 TTS 开了 `TTS_API_KEYS`，填这里 |
| `HUB_TIMEOUT_MS` | `300000` | 调上游的超时（毫秒） |
| `HUB_CONFIG` | `data\config.json` | 配置文件路径（测试用） |

cmd 示例：

```bat
set HUB_PORT=8791
set HUB_TTS_API_KEY=your-key
node server.mjs
```

PowerShell 示例：

```powershell
$env:HUB_PORT = "8791"
$env:HUB_TTS_API_KEY = "your-key"
node server.mjs
```

---

## 5. Hub 自己的 HTTP API

除了 dashboard，Hub 也把两个服务收拢成一套同源接口，方便 PowerShell 或其它 Windows 程序调用：

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/health` | Hub 自身状态 |
| `GET` | `/api/status` | 同时探测 ASR 与 TTS（加 `?force=1` 跳过 2.5 秒缓存） |
| `GET` / `POST` | `/api/config` | 读取 / 保存配置 |
| `GET` | `/api/asr/engines` | 引擎列表 |
| `POST` | `/api/asr/engine` | 热切换引擎，body `{"name":"sensevoice"}` |
| `POST` | `/api/asr/listen` | 录一段并识别，支持 4 个调参项 |
| `POST` | `/api/asr/transcribe` | body 放原始音频字节，返回 `{text}` |
| `GET` | `/api/tts/voices` | 音色列表 |
| `POST` | `/api/tts` | 合成，返回音频二进制 |

PowerShell 示例：

```powershell
# 录一句话
$body = @{ max_seconds = 10; silence_ms = 800 } | ConvertTo-Json
(Invoke-RestMethod -Uri http://127.0.0.1:8790/api/asr/listen -Method Post -ContentType 'application/json; charset=utf-8' -Body $body).text

# 合成 WAV
$body = @{ text = '你好，世界'; voice = 'zf_001'; speed = 1.0; format = 'wav' } | ConvertTo-Json
Invoke-WebRequest -Uri http://127.0.0.1:8790/api/tts -Method Post -ContentType 'application/json; charset=utf-8' -Body $body -OutFile hello.wav

# 再把这段音频转回文字
Invoke-WebRequest -Uri http://127.0.0.1:8790/api/asr/transcribe -Method Post -ContentType 'audio/wav' -InFile hello.wav
```

> PowerShell 5.1 里建议用 `ConvertTo-Json` + `charset=utf-8`，避免中文字符串被按本地代码页发送。
> Windows 10/11 自带的 `curl.exe` 也可以，注意 cmd 里 JSON 的引号要转义。

Hub 会原样透传上游的 JSON 错误和 TTS 的 `X-Audio-*` 响应头；连不上上游时返回
`502 {"error":{"code":"upstream_unreachable","message":"连不上 ASR 服务…"}}`，
超时返回 504。

---

## 6. 测试

```bat
cd /d "D:\你的路径\Project\hub"

:: 接口联调：假 ASR + 假 TTS + 真 Hub，20 项断言
node test\smoke.mjs

:: 界面检查：无头 Chrome / Edge 打开页面、点按钮、截图
npm run test:visual
```

- `test\smoke.mjs` 不需要真实模型，也不会碰两个项目的数据，Node.js 18+ 即可运行。
- `test\visual.mjs` 会生成/覆盖 `docs\dashboard*.png`，截图里用的是 Mock 数据；
  它用 Node 内置的 WebSocket 连接 Chrome DevTools，需要 **Node.js 22+**。
- 界面测试会自动查找 Chrome 和 Edge 的默认安装位置；如果装在别处：

```bat
set CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
npm run test:visual
```

- 无头浏览器带 `--no-sandbox` 启动，方便在受限环境里运行；正常 Windows 桌面也可以直接用。

---

## 7. 常见问题

**顶部一直显示「离线」？**

1. 确认两个服务真的起来了：

   ```powershell
   Invoke-RestMethod http://127.0.0.1:8765/health
   Invoke-RestMethod http://127.0.0.1:8020/health
   ```

2. 打开 Hub 的「设置」，检查地址和端口
3. 跨机器访问时，目标服务要监听 `0.0.0.0`，并在 Windows Defender 防火墙里放行端口

**双击 `start.bat` 窗口一闪而过？**

在 `hub\` 目录的地址栏输入 `cmd` 回车，再执行 `start.bat`，就能看到错误。
常见原因是没装 Node.js，或者 Node 版本低于 18。

**打开了「识别后自动朗读」，只有文字没有声音？**

音频其实已经合成好了，只是浏览器拦截了自动播放（页面上还没有任何点击时最容易出现）。
点一下 TTS 面板里的播放器手动播放即可，之后同一个页面通常就能自动播放。

**点「开始聆听」一直 `no_speech`？**

- 录音用的是 **ASR 服务那台电脑**的麦克风，不是浏览器的麦克风
- 检查 Windows 麦克风权限：设置 → 隐私和安全性 → 麦克风 → 允许桌面应用访问麦克风
- 调大「静音判定」或「最短语音」，检查默认输入设备
- 也可以先用「转写音频文件」验证识别链路

**TTS 返回 401？**

TTS 服务设置了 `TTS_API_KEYS`。把同一个 Key 填进 Hub 的「设置」，或者设置
`HUB_TTS_API_KEY` 环境变量。

**合成很慢 / 超时？**

Kokoro 在 CPU 上约 0.6× 实时：10 分钟音频需要几分钟合成。把「请求超时」调大，
或者把长文本拆成几段。Hub 默认给 300 秒。

**改了设置没生效？**

如果对应字段被环境变量锁定（界面会提示 `HUB_ASR_BASE` 等），以环境变量为准。

**端口被占用？**

```bat
set HUB_PORT=8791
node server.mjs
```

**想让局域网其它电脑打开 dashboard？**

```bat
set HUB_HOST=0.0.0.0
node server.mjs
```

首次启动 Windows Defender 防火墙可能会弹窗，勾选「专用网络」并允许访问。

> ⚠️ Hub 本身**没有登录鉴权**。设成 `0.0.0.0` 后，同一局域网的人都能使用你的 ASR/TTS，
> 还能打开设置修改地址。只建议在可信网络里这么做；不要直接映射到公网。

**路径里有空格或中文？**

`start.bat` 使用 `cd /d "%~dp0"` 和引号处理，`D:\我的项目\Voice Hub\hub` 这种路径可以直接用。

---

## 8. 安全与数据

- 默认只监听 `127.0.0.1`，不对外暴露。
- 浏览器只和 Hub 同源通信，由 Hub 转发；TTS API Key 不会发到浏览器，也不会被
  `GET /api/config` 回显。
- Hub 不保存音频：TTS 音频以 blob 形式留在浏览器内存里，刷新页面就没了；
  活动日志只在当前页面内存中。
- 上传限制：音频 100 MB，JSON 1 MB。
- 配置文件里的 Key 是明文。在 Windows 上建议确认 `hub\data` 目录只有你的账户可读，
  不要把带 Key 的 `config.json` 提交到 git。

---

## 9. 独立性

- Voice Hub 在单独的 `hub\` 目录，删除它不会影响两个语音项目。
- 它只通过 HTTP 调用：
  - ASR：`/health`、`/engines`、`/engine`、`/listen`、`/transcribe`
  - TTS：`/health`、`/v1/voices`、`/v1/tts`
- 没有修改、复制或依赖两个项目里的模型、虚拟环境或配置。
- 如果你以后换了同接口的 ASR/TTS 实现，只需要在设置里改地址。
