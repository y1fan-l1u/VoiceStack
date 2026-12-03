[中文](README.md) | [English](README.en.md)

# Voice Stack — 本地语音 DSH 技能

一个给 **DeepSeek Harness（DSH）** 用的本地语音技能：把「音频 → 文字 → 语音」整条链路封装成可以直接调用的命令。
技能背后是三个本机服务（ASR、Kokoro TTS、Voice Hub），全部只监听 `127.0.0.1`，音频和文字不出本机。

```
DSH 技能 / 浏览器 / 你的程序
        │
        ├── HTTP ──► Voice Hub     :8790   （dashboard + /api 代理）
        │                 │
        │                 ├── HTTP ──► ASR API      :8765   （音频 → 文字）
        │                 └── HTTP ──► Kokoro TTS   :8020   （文字 → 音频）
        │
        └── 也可以直接调用 ASR / TTS 的 HTTP 接口
```

## 这个技能能做什么

- 检查 ASR / TTS / Hub 是否在线，缺哪个服务
- 把音频文件转成文字
- 用麦克风听写，说完自动返回文字
- 把文本合成语音，或直接播放出来
- 把一段音频「复述」成另一段语音（ASR → TTS）
- 切换 ASR 引擎、查看可用音色
- 服务异常时给出诊断和排错线索

调用细节、参数和返回格式见 `.dsh/skills/voice-stack/SKILL.md`。

## 技能结构

| 路径 | 作用 |
|---|---|
| `.dsh/skills/voice-stack/SKILL.md` | 技能入口：frontmatter、能力说明、调用规则 |
| `.dsh/skills/voice-stack/references/` | ASR / TTS / Hub 的接口与运维参考 |
| `.dsh/skills/voice-stack/scripts/voice.mjs` | 统一 CLI：`status` / `asr` / `listen` / `tts` / `say` / `pipeline` / `engines` / `voices` |
| `.dsh/skills/voice-stack/scripts/serve.ps1` | 启动/停止三个本地服务 |

## 作为 skill 使用

在 DSH 中打开这个仓库的根目录作为工作区，DSH 会自动发现 `.dsh/skills/voice-stack/`，技能列表里显示为 `voice-stack`。

要在别的工作区使用，把整个 `voice-stack/` 目录复制到目标工作区的 `.dsh/skills/` 下即可（没有 `skills` 目录就新建）。目标机器上仍需有这三个服务在默认端口运行；也可以把本仓库一起放到目标工作区。

技能本身不加载模型，只通过 HTTP 调用下面三个本地服务；第一次使用前先按「快速开始」把服务启动起来。

## 背后的三个服务

| 路径 | 内容 | 运行环境 |
|---|---|---|
| `ASR/ASR API/` | 本地 STT 服务，`stt_server.py`，可插拔引擎（SenseVoice / whisper.cpp / 火山豆包） | Python 3.10+，零第三方依赖 |
| `TTS/kokoro-tts-api-main/` | Kokoro-82M-v1.1-zh 语音合成 API（FastAPI + PyTorch），含 Node 网关 | Python 3.10+、Node.js 18+ |
| `hub/` | Voice Hub：网页 dashboard，代理两个后端的接口 | Node.js 18+，零依赖 |

三个服务也可以脱离技能单独使用；技能用法以 `SKILL.md` 为准，三个服务的接口细节以各自 README 为准。

## 环境要求

- Windows 10 / 11
- Python 3.10 或更新版本（`py` 启动器可用）
- Node.js 18 或更新版本
- 磁盘：代码约 80 MB；模型权重另需约 1.2 GB（默认不随仓库分发）

## 快速开始

三个服务互相独立，可以只启动需要的。

### 1. ASR（音频 → 文字）

```powershell
cd "ASR\ASR API"

# 首次使用：生成自己的引擎配置（仓库不含带密钥的 engines.json）
copy engines.example.json engines.json

# 下载 SenseVoice 模型 + VAD（约 244 MB，失败会自动换镜像）
node download-models.mjs

# 启动服务（默认端口 8765）
python stt_server.py --engine sensevoice
```

测一下：

```powershell
curl.exe -X POST http://127.0.0.1:8765/transcribe --data-binary "@sample.wav"
```

图形界面：双击 `打开模型切换.bat`，或 `python stt_gui.py`。

> 云端引擎 `doubao-stream` 需要火山引擎的 API Key。
> 在 `engines.json` 里填 `api_key`，或者设置环境变量 `VOLC_API_KEY` 后使用 `api_key_env`。
> **不要把 Key 提交到仓库。** 详见 `ASR/ASR API/README.md`。

### 2. TTS（文字 → 语音）

```powershell
cd "TTS\kokoro-tts-api-main"

# 一次性安装：创建 .venv，装 CPU 版 PyTorch 和依赖
install.bat

# 启动服务（默认端口 8020）
start-api.bat
```

第一次启动会自动下载 Kokoro 模型（约 330 MB，缓存到 `models\hf`）。
启动后打开 <http://127.0.0.1:8020/> 是调试台，<http://127.0.0.1:8020/docs> 是接口文档。

```powershell
curl.exe -X POST http://127.0.0.1:8020/v1/tts `
  -H "Content-Type: application/json" `
  -d '{"text":"你好，欢迎使用语音合成接口。","voice":"zf_001"}' `
  --output hello.wav
```

### 3. Voice Hub（中控台）

```powershell
cd hub
start.bat
```

浏览器打开 <http://127.0.0.1:8790>。Hub 只做代理，ASR / TTS 没启动时页面会显示离线状态。

## 端口

| 服务 | 默认地址 | 修改方式 |
|---|---|---|
| ASR API | http://127.0.0.1:8765 | `--port` 参数 / `stt_server.py` 配置 |
| Kokoro TTS | http://127.0.0.1:8020 | `TTS_PORT` 环境变量 |
| TTS Node 网关 | http://127.0.0.1:8030 | `NODE_TTS_PORT` 环境变量 |
| Voice Hub | http://127.0.0.1:8790 | `HUB_PORT` 环境变量 |

## 来源与许可

- Kokoro-82M-v1.1-zh 模型：<https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh>（Apache-2.0）
- whisper.cpp：<https://github.com/ggml-org/whisper.cpp>（MIT）
- FunASR / SenseVoice：<https://github.com/modelscope/FunASR>

仓库内各第三方组件和模型分别遵循其原始许可证；对外分发前请保留对应版权与许可声明。
