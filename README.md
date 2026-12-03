[中文](README.md) | [English](README.en.md)

# Voice Stack — 本地 ASR + Kokoro TTS + Voice Hub

Windows 上的本地语音三件套：**语音识别（ASR）→ 文字 → 语音合成（TTS）**，外加一个把两者串起来的网页中控台。
三个服务都只监听 `127.0.0.1`，数据和音频不出本机。

```
浏览器 / 你的程序
        │
        ├── HTTP ──► Voice Hub     :8790   （dashboard + /api 代理）
        │                 │
        │                 ├── HTTP ──► ASR API      :8765   （音频 → 文字）
        │                 └── HTTP ──► Kokoro TTS   :8020   （文字 → 音频）
        │
        └── 也可以直接调用 ASR / TTS 的 HTTP 接口
```

## 目录

| 路径 | 内容 | 运行环境 |
|---|---|---|
| `ASR/ASR API/` | 本地 STT 服务，`stt_server.py`，可插拔引擎（SenseVoice / whisper.cpp / 火山豆包） | Python 3.10+，零第三方依赖 |
| `TTS/kokoro-tts-api-main/` | Kokoro-82M-v1.1-zh 语音合成 API（FastAPI + PyTorch），含 Node 网关 | Python 3.10+、Node.js 18+ |
| `hub/` | Voice Hub：网页 dashboard，代理两个后端的接口 | Node.js 18+，零依赖 |
| `.dsh/skills/voice-stack/` | 可选的 DSH 技能：状态检查、转写、朗读、引擎切换和排错参考 | DeepSeek Harness |

各子项目都有独立的中英文 README，接口、参数和排错细节以子项目文档为准。

## 可选：DSH 技能

`.dsh/skills/voice-stack/` 是一个 DeepSeek Harness 技能，把三个服务封装成可直接调用的命令：状态检查、音频文件转写、麦克风听写、TTS 朗读、ASR→TTS 串联、引擎切换和排错；`references/` 下附带 ASR、TTS、Hub 的接口说明。

使用 DSH 时会从工作区自动发现这个技能；不用 DSH 也完全不影响三个服务的运行。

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
