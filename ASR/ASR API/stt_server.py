#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地 STT 服务 —— 麦克风进，文本出。

设计目标
--------
* 零第三方依赖：只用 Python 标准库 + ctypes 直接调 Windows waveIn API
* 纯 CPU 推理：显存占用恒为 0，不碰打游戏用的独显
* 随时调用：常驻一个极轻的 HTTP 服务，被调用时才录音 + 识别
* 引擎进程以 BELOW_NORMAL 优先级启动，游戏永远优先抢占

接口
----
  GET  /health          服务状态
  POST /listen          录麦克风直到你停止说话，返回识别文本
  GET  /listen          同上（默认参数，方便 curl / Invoke-WebRequest）
  POST /transcribe      提交一段音频（原始 body），返回识别文本

/listen 可选 JSON 参数：
  max_seconds    最长录音秒数，默认 15
  silence_ms     判定"说完了"的静音时长，默认 800
  start_timeout  等不到人说话的放弃秒数，默认 8
  min_speech_ms  判定为有效语音的最短时长，默认 200

用法
----
  python stt_server.py --port 8765
  python stt_server.py --once            # 命令行测一次，不起服务
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import json
import os
import re
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import wave
from ctypes import wintypes as wt
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# --------------------------------------------------------------------------
# Win32 waveIn 绑定（ctypes，零依赖）
# --------------------------------------------------------------------------

winmm = ctypes.WinDLL("winmm")

WAVE_MAPPER = 0xFFFFFFFF
WAVE_FORMAT_PCM = 1
CALLBACK_NULL = 0x00000000
WHDR_DONE = 0x00000001

MMSYSERR_NOERROR = 0

# 进程优先级：低于普通，让游戏/语音优先
BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
CREATE_NO_WINDOW = 0x08000000

MMSYSERR_TEXT = {
    2: "设备 ID 越界",
    4: "设备已被占用或被禁用",
    5: "不支持的音频格式",
    6: "内存不足",
    8: "格式不支持（请检查采样率/声道数）",
    11: "驱动错误",
    32: "设备不存在或已被拔出",
    33: "不支持的音频格式",
}


class WAVEFORMATEX(ctypes.Structure):
    _pack_ = 1
    _fields_ = [
        ("wFormatTag", wt.WORD),
        ("nChannels", wt.WORD),
        ("nSamplesPerSec", wt.DWORD),
        ("nAvgBytesPerSec", wt.DWORD),
        ("nBlockAlign", wt.WORD),
        ("wBitsPerSample", wt.WORD),
        ("cbSize", wt.WORD),
    ]


class WAVEHDR(ctypes.Structure):
    _fields_ = [
        ("lpData", ctypes.c_void_p),
        ("dwBufferLength", wt.DWORD),
        ("dwBytesRecorded", wt.DWORD),
        ("dwUser", ctypes.c_void_p),
        ("dwFlags", wt.DWORD),
        ("dwLoops", wt.DWORD),
        ("lpNext", ctypes.c_void_p),
        ("reserved", ctypes.c_void_p),
    ]


_HWI = ctypes.c_void_p
winmm.waveInOpen.argtypes = [_HWI, wt.UINT, ctypes.POINTER(WAVEFORMATEX),
                             ctypes.c_void_p, ctypes.c_void_p, wt.DWORD]
winmm.waveInOpen.restype = wt.UINT
for _fn, _argt in [
    ("waveInPrepareHeader", [_HWI, ctypes.POINTER(WAVEHDR), wt.UINT]),
    ("waveInUnprepareHeader", [_HWI, ctypes.POINTER(WAVEHDR), wt.UINT]),
    ("waveInAddBuffer", [_HWI, ctypes.POINTER(WAVEHDR), wt.UINT]),
    ("waveInStart", [_HWI]),
    ("waveInStop", [_HWI]),
    ("waveInReset", [_HWI]),
    ("waveInClose", [_HWI]),
]:
    _f = getattr(winmm, _fn)
    _f.argtypes = _argt
    _f.restype = wt.UINT


def _mm_err(rc: int) -> str:
    return f"waveIn 错误 {rc}: {MMSYSERR_TEXT.get(rc, '未知错误')}"


class MicRecorder:
    """用 Windows waveIn 从麦克风持续采集 16-bit PCM。"""

    def __init__(self, device_id: int = WAVE_MAPPER, sample_rate: int = 16000,
                 channels: int = 1, bits: int = 16,
                 chunk_ms: int = 100, nbuf: int = 4):
        self.device_id = device_id
        self.sample_rate = sample_rate
        self.channels = channels
        self.bits = bits
        self.block_align = channels * bits // 8
        self.chunk_bytes = int(sample_rate * chunk_ms / 1000) * self.block_align
        self.nbuf = nbuf
        self.hwi = _HWI()
        self._bufs: list[tuple[ctypes.Array, WAVEHDR]] = []
        self._open = False
        self._lock = threading.Lock()

    def open(self) -> None:
        fmt = WAVEFORMATEX(
            WAVE_FORMAT_PCM, self.channels, self.sample_rate,
            self.sample_rate * self.block_align, self.block_align, self.bits, 0,
        )
        rc = winmm.waveInOpen(ctypes.byref(self.hwi), self.device_id,
                              ctypes.byref(fmt), None, None, CALLBACK_NULL)
        if rc != MMSYSERR_NOERROR:
            raise RuntimeError(_mm_err(rc))

        for _ in range(self.nbuf):
            data = ctypes.create_string_buffer(self.chunk_bytes)
            hdr = WAVEHDR()
            hdr.lpData = ctypes.cast(data, ctypes.c_void_p)
            hdr.dwBufferLength = self.chunk_bytes
            if winmm.waveInPrepareHeader(self.hwi, ctypes.byref(hdr),
                                         ctypes.sizeof(hdr)) != MMSYSERR_NOERROR:
                self.close()
                raise RuntimeError("waveInPrepareHeader 失败")
            if winmm.waveInAddBuffer(self.hwi, ctypes.byref(hdr),
                                     ctypes.sizeof(hdr)) != MMSYSERR_NOERROR:
                self.close()
                raise RuntimeError("waveInAddBuffer 失败")
            self._bufs.append((data, hdr))

        if winmm.waveInStart(self.hwi) != MMSYSERR_NOERROR:
            self.close()
            raise RuntimeError("waveInStart 失败")
        self._open = True

    def read_chunk(self, timeout: float = 1.0) -> bytes | None:
        """取一块已录满的数据；超时返回 None。"""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for data, hdr in self._bufs:
                if hdr.dwFlags & WHDR_DONE:
                    n = int(hdr.dwBytesRecorded)
                    chunk = data.raw[:n]
                    hdr.dwFlags &= ~WHDR_DONE
                    hdr.dwBytesRecorded = 0
                    winmm.waveInAddBuffer(self.hwi, ctypes.byref(hdr),
                                          ctypes.sizeof(hdr))
                    return chunk
            time.sleep(0.005)
        return None

    def close(self) -> None:
        if self.hwi:
            try:
                winmm.waveInReset(self.hwi)
            except Exception:
                pass
            for _data, hdr in self._bufs:
                try:
                    winmm.waveInUnprepareHeader(self.hwi, ctypes.byref(hdr),
                                                ctypes.sizeof(hdr))
                except Exception:
                    pass
            try:
                winmm.waveInClose(self.hwi)
            except Exception:
                pass
        self._bufs.clear()
        self._open = False

    def __enter__(self):
        self.open()
        return self

    def __exit__(self, *exc):
        self.close()


# --------------------------------------------------------------------------
# 简易能量端点检测
# --------------------------------------------------------------------------

def _rms(pcm: bytes) -> float:
    if len(pcm) < 2:
        return 0.0
    n = len(pcm) // 2
    # 用 array 解析比 struct 快很多
    import array
    a = array.array("h")
    a.frombytes(pcm[: n * 2])
    if sys.byteorder == "big":
        a.byteswap()
    if not a:
        return 0.0
    return (sum(float(x) * x for x in a) / len(a)) ** 0.5


class Endpointer:
    """
    采集 + 判断说话开始/结束。

    噪声底在开头一小段静音里自适应估计，阈值 = max(噪声底*倍数, 绝对下限)。
    """

    def __init__(self, silence_ms: int = 800, min_speech_ms: int = 200,
                 max_seconds: float = 15.0, start_timeout: float = 8.0,
                 noise_mult: float = 4.0, floor_abs: float = 120.0,
                 frame_ms: int = 20):
        self.silence_ms = silence_ms
        self.min_speech_ms = min_speech_ms
        self.max_seconds = max_seconds
        self.start_timeout = start_timeout
        self.noise_mult = noise_mult
        self.floor_abs = floor_abs
        self.frame_ms = frame_ms
        self.noise_floor: float | None = None

    def threshold(self) -> float:
        nf = self.noise_floor if self.noise_floor is not None else 0.0
        return max(nf * self.noise_mult, self.floor_abs)


def record_utterance(sample_rate: int = 16000, device_id: int = WAVE_MAPPER,
                     silence_ms: int = 800, min_speech_ms: int = 200,
                     max_seconds: float = 15.0, start_timeout: float = 8.0,
                     verbose: bool = False) -> tuple[bytes, dict]:
    """录一段语音，返回 (16-bit PCM bytes, 统计信息)。"""
    ep = Endpointer(silence_ms=silence_ms, min_speech_ms=min_speech_ms,
                    max_seconds=max_seconds, start_timeout=start_timeout)

    collected: list[bytes] = []
    tail: list[bytes] = []          # 已消费的帧，用于语音前的回溯
    speech_started = False
    speech_bytes = 0
    silence_run_ms = 0.0
    t0 = time.monotonic()
    total_ms = 0.0

    with MicRecorder(device_id=device_id, sample_rate=sample_rate) as mic:
        while True:
            chunk = mic.read_chunk(timeout=1.0)
            if chunk is None:
                if time.monotonic() - t0 > max_seconds + 2:
                    break
                continue

            for i in range(0, len(chunk), 320 * 2):     # 20ms @16k
                frame = chunk[i: i + 320 * 2]
                if len(frame) < 2:
                    continue
                total_ms += ep.frame_ms
                level = _rms(frame)

                if not speech_started:
                    # 前 300ms 用来估噪声底
                    if ep.noise_floor is None and total_ms <= 300:
                        ep.noise_floor = level
                    elif ep.noise_floor is not None:
                        ep.noise_floor = min(ep.noise_floor, level)

                    tail.append(frame)
                    if len(tail) > 25:
                        tail.pop(0)

                    if total_ms > 300 and level > ep.threshold():
                        speech_started = True
                        collected.extend(tail)      # 回溯带上刚说出口的
                        speech_bytes = len(collected)
                        tail.clear()
                        if verbose:
                            print(f"[vad] 检测到语音 @ {total_ms:.0f}ms "
                                  f"level={level:.0f} thr={ep.threshold():.0f}",
                                  file=sys.stderr)
                    elif total_ms > start_timeout * 1000:
                        # 一直没人说话
                        return b"", {"reason": "no_speech", "total_ms": total_ms}
                else:
                    collected.append(frame)
                    if level > ep.threshold():
                        speech_bytes += len(frame)
                        silence_run_ms = 0.0
                    else:
                        silence_run_ms += ep.frame_ms

                    if silence_run_ms >= silence_ms:
                        speech_ms = speech_bytes / (sample_rate * 2) * 1000
                        if speech_ms >= min_speech_ms:
                            if verbose:
                                print(f"[vad] 说完了 @ {total_ms:.0f}ms "
                                      f"语音={speech_ms:.0f}ms", file=sys.stderr)
                            pcm = b"".join(collected)
                            return pcm, {"reason": "ok",
                                         "total_ms": total_ms,
                                         "speech_ms": speech_ms}
                        # 太短，当噪声，重置
                        speech_started = False
                        collected.clear()
                        tail.clear()
                        speech_bytes = 0
                        silence_run_ms = 0.0

            if total_ms >= max_seconds * 1000:
                pcm = b"".join(collected)
                speech_ms = speech_bytes / (sample_rate * 2) * 1000
                if speech_ms >= min_speech_ms:
                    return pcm, {"reason": "max_seconds",
                                 "total_ms": total_ms, "speech_ms": speech_ms}
                return b"", {"reason": "too_short", "total_ms": total_ms}


# --------------------------------------------------------------------------
# 识别引擎（可插拔）
#
# 一个「引擎」= 一个命令行程序 + 一套参数模板 + 一种输出解析方式。
# 全部定义在 engines.json 里，换模型只要改配置，不用动代码。
# --------------------------------------------------------------------------

def _resolve(p: str, base: str) -> str:
    """相对路径按 base 目录解析。"""
    if not p:
        return p
    return p if os.path.isabs(p) else os.path.normpath(os.path.join(base, p))


class EngineSpec:
    """
    一个引擎的完整描述。

    args 里可用三个占位符：
      {audio}  当前音频文件路径
      {model}  模型路径（对应本 spec 的 model 字段）
      {vad}    VAD 模型路径（对应 vad 字段；留空则自动省略该开关）
    """

    def __init__(self, name: str, spec: dict, base_dir: str):
        self.name = name
        self.base_dir = base_dir
        self.note = spec.get("note", "")
        self.disabled = bool(spec.get("disabled", False))
        self.timeout = float(spec.get("timeout", 120.0))

        # 引擎类型：
        #   cmd         —— 每次调用起一个命令行程序（适合模型小、启动快的，如 SenseVoice / whisper.cpp）
        #   http        —— 调用一个常驻服务（适合模型大、不能反复加载的，如 Qwen3-ASR via llama-server）
        #   volc-stream —— 火山「豆包流式语音识别」：WebSocket + 私有二进制协议，实现见 volc_stream.py
        self.type = spec.get("type", "cmd")

        if self.type == "volc-stream":
            self.endpoint = (spec.get("endpoint")
                             or "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream")
            self.resource_id = (spec.get("resource_id")
                                or "volc.seedasr.sauc.duration")
            # 新版豆包语音控制台签发的单个 API Key；也可用 api_key_env 从环境变量读
            self.api_key = (spec.get("api_key")
                            or os.environ.get(spec.get("api_key_env", ""), ""))
            self.model = spec.get("model", "bigmodel")
            self.request = dict(spec.get("request") or {})
            self.chunk_ms = int(spec.get("chunk_ms", 200))
            self.pace_ms = float(spec.get("pace_ms", 0.0))
            self.headers = dict(spec.get("headers") or {})
            # 其余字段给默认值，避免别处按 None 用
            self.url, self.api, self.prompt, self.extract = self.endpoint, "", "", ""
            self.binary = ""
            self.args, self.vars, self.extra = [], {}, []
            self.vad = ""
            self.fmt, self.pattern, self.source = "text", None, "stdout"
            return

        if self.type == "http":
            self.url = spec.get("url", "")
            # openai-transcriptions = multipart 传 file；openai-chat = JSON + base64 音频；raw = 原始字节
            self.api = spec.get("api", "openai-transcriptions")
            self.model = spec.get("model", "")          # http 下是模型名，不是路径
            self.prompt = spec.get("prompt", "")
            self.extract = spec.get("extract", "")      # 取值路径，如 choices.0.message.content
            self.headers = dict(spec.get("headers") or {})
            self.extra_body = dict(spec.get("extra_body") or {})
            self.binary = ""
            self.args, self.vars, self.extra = [], {}, []
            self.vad = ""
            self.fmt, self.pattern, self.source = "text", None, "stdout"
            return

        self.binary = _resolve(spec.get("bin", ""), base_dir)
        self.args = list(spec.get("args", []))
        self.model = _resolve(spec.get("model", ""), base_dir)
        self.vad = _resolve(spec.get("vad", ""), base_dir)
        # 自定义占位符：{"enc": "models/xxx.gguf"} → args 里可用 {enc}
        self.vars = {k: (_resolve(v, base_dir) if isinstance(v, str) else v)
                     for k, v in (spec.get("vars") or {}).items()}
        self.extra = list(spec.get("extra_args", []))
        self.fmt = spec.get("format", "text")           # text | regex
        self.pattern = spec.get("pattern")
        self.source = spec.get("source", "stdout")      # stdout | stderr

    # ---- HTTP 引擎：探活 ----
    def _http_alive(self, timeout: float = 0.5) -> bool:
        try:
            u = urllib.parse.urlparse(self.url)
            host = u.hostname or "127.0.0.1"
            port = u.port or (443 if u.scheme == "https" else 80)
            with socket.create_connection((host, port), timeout=timeout):
                return True
        except OSError:
            return False

    def command(self, audio_path: str) -> list:
        sub = {"{audio}": audio_path, "{model}": self.model, "{vad}": self.vad}
        for k, v in self.vars.items():
            sub["{" + k + "}"] = str(v)
        toks = []
        for a in self.args:
            t = a
            for k, v in sub.items():
                t = t.replace(k, v)
            # 值解析成空字符串 → 连同它前面的开关一起丢掉
            if t == "" and toks and toks[-1].startswith("-"):
                toks.pop()
                continue
            toks.append(t)
        return [self.binary] + toks + self.extra

    def parse(self, stdout: bytes, stderr: bytes) -> str:
        raw = stdout if self.source == "stdout" else stderr
        text = raw.decode("utf-8", "replace")
        if self.fmt == "regex" and self.pattern:
            parts = []
            for h in re.findall(self.pattern, text, re.M):
                parts.append(h if isinstance(h, str)
                             else next((g for g in h if g), ""))
            return "".join(parts).strip()
        return text.strip()

    def missing(self) -> list:
        """返回缺失的文件列表（用于提前报错 / 判断引擎是否可用）。"""
        if self.type == "volc-stream":
            # 云端引擎没有本地文件，只检查配置
            if not self.api_key or self.api_key.startswith("填"):
                return ["未配置 api_key（豆包语音控制台签发）"]
            return []
        if self.type == "http":
            return [] if self._http_alive() else [f"服务未响应 {self.url}"]
        miss = []
        if not self.binary or not os.path.exists(self.binary):
            miss.append(self.binary or "(未配置 bin)")
        candidates = [self.model, self.vad]
        candidates += [v for v in self.vars.values() if isinstance(v, str)]
        for p in candidates:
            if p and not os.path.exists(p):
                miss.append(p)
        return miss

    def summary(self) -> dict:
        miss = self.missing()
        if self.type == "volc-stream":
            return {
                "name": self.name,
                "type": "volc-stream",
                "backend": self.endpoint,
                "model": self.model,
                "resource_id": self.resource_id,
                "note": self.note,
                "ready": (not self.disabled) and (not miss),
                "missing": miss,
            }
        if self.type == "http":
            return {
                "name": self.name,
                "type": "http",
                "backend": self.url,
                "model": self.model,
                "note": self.note,
                "ready": (not self.disabled) and (not miss),
                "missing": miss,
            }
        return {
            "name": self.name,
            "type": "cmd",
            "bin": os.path.basename(self.binary),
            "model": os.path.basename(self.model) if self.model else "",
            "note": self.note,
            "ready": (not self.disabled) and (not miss),
            "missing": [os.path.basename(m) for m in miss],
        }


DEFAULT_ENGINES = {
    "active": "sensevoice",
    "engines": {
        "sensevoice": {
            "bin": "runtime/llama-funasr-sensevoice.exe",
            "args": ["-m", "{model}", "-a", "{audio}", "--vad", "{vad}"],
            "model": "models/sensevoice-small-q8.gguf",
            "vad": "models/fsmn-vad.gguf",
            "note": "SenseVoice-Small q8 · 242MB · 中文最准",
        },
    },
}


class EngineRegistry:
    """从 engines.json 加载所有可用引擎。"""

    def __init__(self, config_path: str):
        self.config_path = config_path
        if os.path.exists(config_path):
            with open(config_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            base = os.path.dirname(os.path.abspath(config_path))
        else:
            cfg = DEFAULT_ENGINES
            base = os.path.dirname(os.path.abspath(__file__))
        self.engines = {n: EngineSpec(n, s, base)
                        for n, s in cfg.get("engines", {}).items()}
        self.active = cfg.get("active") or next(iter(self.engines), "")

    def get(self, name: str) -> EngineSpec:
        if name not in self.engines:
            raise KeyError(f"没有名为 {name!r} 的引擎，可用：{list(self.engines)}")
        return self.engines[name]

    def listing(self) -> list:
        return [e.summary() for e in self.engines.values()]


class Transcriber:
    """按 EngineSpec 跑识别，自动分派 cmd / http 两种引擎。"""

    def __init__(self, spec: EngineSpec):
        self.spec = spec
        self._lock = threading.Lock()   # 一次跑一个，避免互相抢资源

    @property
    def name(self) -> str:
        return self.spec.name

    def check(self) -> None:
        miss = self.spec.missing()
        if miss:
            if self.spec.type == "http":
                raise RuntimeError(
                    f"引擎 {self.spec.name} 的后端服务没起来：{miss[0]}\n"
                    f"  请先把服务跑起来（见 engines.json 里的 note），"
                    f"或换用 --engine <其它引擎>。")
            if self.spec.type == "volc-stream":
                raise RuntimeError(
                    f"引擎 {self.spec.name} 配置不完整：{miss[0]}\n"
                    f"  请去 https://console.volcengine.com/speech/new/setting/apikeys\n"
                    f"  签发 API Key，填进 engines.json 的 api_key 字段。")
            raise RuntimeError(
                f"引擎 {self.spec.name} 缺少文件：{', '.join(miss)}\n"
                f"  请检查 engines.json，或先下载对应模型。")

    def transcribe_pcm(self, pcm: bytes, sample_rate: int = 16000) -> str:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False,
                                         dir=TMP_DIR) as f:
            wav_path = f.name
        try:
            with wave.open(wav_path, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(sample_rate)
                w.writeframes(pcm)
            return self.transcribe_file(wav_path)
        finally:
            try:
                os.unlink(wav_path)
            except OSError:
                pass

    def transcribe_file(self, path: str) -> str:
        with self._lock:
            if self.spec.type == "volc-stream":
                return self._run_volc(path)
            if self.spec.type == "http":
                return self._run_http(path)
            return self._run_cmd(path)

    # ---- 命令行引擎 ----
    def _run_cmd(self, path: str) -> str:
        cmd = self.spec.command(path)
        p = subprocess.run(
            cmd, capture_output=True, timeout=self.spec.timeout,
            creationflags=BELOW_NORMAL_PRIORITY_CLASS | CREATE_NO_WINDOW,
        )
        if p.returncode != 0:
            tail = p.stderr.decode("utf-8", "replace").strip().splitlines()
            raise RuntimeError("识别失败: " + (tail[-1] if tail else str(p.returncode)))
        return self.spec.parse(p.stdout, p.stderr)

    # ---- HTTP 引擎 ----
    def _run_http(self, path: str) -> str:
        with open(path, "rb") as f:
            audio = f.read()
        api = self.spec.api

        if api == "openai-transcriptions":
            body, ctype = _multipart(
                {"model": self.spec.model or "whisper-1"},
                "file", os.path.basename(path), audio)
            raw = _http_post(self.spec.url, body, ctype,
                             self.spec.headers, self.spec.timeout)
            return _extract(raw, self.spec.extract or "text")

        if api == "openai-chat":
            b64 = base64.b64encode(audio).decode("ascii")
            payload = {
                "model": self.spec.model,
                "messages": [{
                    "role": "user",
                    "content": [
                        {"type": "input_audio",
                         "input_audio": {"data": b64, "format": "wav"}},
                        {"type": "text",
                         "text": self.spec.prompt or "请把这段音频转成文字。"},
                    ],
                }],
                "temperature": 0,
            }
            payload.update(self.spec.extra_body)
            body = json.dumps(payload).encode("utf-8")
            raw = _http_post(self.spec.url, body, "application/json",
                             self.spec.headers, self.spec.timeout)
            return _extract(raw, self.spec.extract or "choices.0.message.content")

        if api == "raw":
            raw = _http_post(self.spec.url, audio, "application/octet-stream",
                             self.spec.headers, self.spec.timeout)
            return _extract(raw, self.spec.extract or "text")

        raise RuntimeError(f"未知的 http api 类型: {api}")

    # ---- 火山豆包流式语音识别 ----
    def _run_volc(self, path: str) -> str:
        """走 volc_stream.py：WebSocket 推 PCM，收最终文本。"""
        import volc_stream
        return volc_stream.transcribe_wav(
            path,
            api_key=self.spec.api_key,
            endpoint=self.spec.endpoint,
            resource_id=self.spec.resource_id,
            extra_headers=self.spec.headers,
            request=self.spec.request,
            chunk_ms=self.spec.chunk_ms,
            pace_ms=self.spec.pace_ms,
            timeout=self.spec.timeout,
        )


def _multipart(fields: dict, file_field: str, filename: str,
               file_bytes: bytes) -> tuple:
    """构造 multipart/form-data 请求体。"""
    boundary = "----stt" + uuid.uuid4().hex
    out = bytearray()
    for k, v in fields.items():
        out += (f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n').encode("utf-8")
    out += (f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{file_field}"; '
            f'filename="{filename}"\r\n'
            f"Content-Type: audio/wav\r\n\r\n").encode("utf-8")
    out += file_bytes
    out += f"\r\n--{boundary}--\r\n".encode("utf-8")
    return bytes(out), f"multipart/form-data; boundary={boundary}"


def _http_post(url: str, body: bytes, ctype: str,
               headers: dict, timeout: float) -> bytes:
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Content-Type", ctype)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        raise RuntimeError(f"后端返回 HTTP {e.code}: {detail}") from None
    except urllib.error.URLError as e:
        raise RuntimeError(f"连不上后端 {url}: {e.reason}") from None


def _extract(raw: bytes, path: str) -> str:
    """按点号路径从 JSON 里取值；取不到就把原文当纯文本。"""
    text = raw.decode("utf-8", "replace").strip()
    if not path:
        return text
    try:
        cur = json.loads(text)
        for part in path.split("."):
            cur = cur[int(part)] if isinstance(cur, list) else cur[part]
        return str(cur).strip()
    except Exception:
        return text


# --------------------------------------------------------------------------
# HTTP 服务
# --------------------------------------------------------------------------

CFG: dict = {}
TMP_DIR = tempfile.gettempdir()


class Handler(BaseHTTPRequestHandler):
    server_version = "LocalSTT/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        if CFG.get("verbose"):
            sys.stderr.write("[http] " + (fmt % args) + "\n")

    # -- 工具 --
    def _send(self, code: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> bytes:
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def _opts(self, raw: bytes) -> dict:
        o = {"max_seconds": 15.0, "silence_ms": 800,
             "min_speech_ms": 200, "start_timeout": 8.0}
        if raw:
            try:
                o.update(json.loads(raw.decode("utf-8")))
            except Exception:
                pass
        return o

    # -- 路由 --
    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/health":
            self._send(200, {"status": "ok",
                             "engine": TRANSCRIBER.name,
                             "model": TRANSCRIBER.spec.summary()["model"],
                             "sample_rate": CFG["sample_rate"]})
        elif path == "/engines":
            self._send(200, {"active": REGISTRY.active,
                             "engines": REGISTRY.listing()})
        elif path == "/listen":
            self._listen({})
        else:
            self._send(404, {"error": "not found",
                             "endpoints": ["/health", "/engines", "/listen",
                                           "/transcribe", "/engine"]})

    def do_POST(self):
        path = self.path.split("?")[0]
        raw = self._read_body()
        if path == "/listen":
            self._listen(self._opts(raw))
        elif path == "/transcribe":
            self._transcribe(raw)
        elif path == "/engine":
            try:
                o = json.loads(raw.decode("utf-8")) if raw else {}
                info = set_engine(o.get("name", ""))
                self._send(200, {"ok": True, "active": info["name"], "engine": info})
            except Exception as e:
                self._send(400, {"error": f"{type(e).__name__}: {e}",
                                 "active": REGISTRY.active,
                                 "engines": REGISTRY.listing()})
        else:
            self._send(404, {"error": "not found"})

    def _listen(self, o: dict):
        try:
            t0 = time.monotonic()
            pcm, info = record_utterance(
                sample_rate=CFG["sample_rate"], device_id=CFG["device"],
                silence_ms=int(o.get("silence_ms", 800)),
                min_speech_ms=int(o.get("min_speech_ms", 200)),
                max_seconds=float(o.get("max_seconds", 15.0)),
                start_timeout=float(o.get("start_timeout", 8.0)),
                verbose=CFG.get("verbose", False),
            )
            rec_ms = (time.monotonic() - t0) * 1000
            if not pcm:
                self._send(200, {"text": "", "reason": info.get("reason", "no_speech"),
                                 "record_ms": round(rec_ms)})
                return
            t1 = time.monotonic()
            text = TRANSCRIBER.transcribe_pcm(pcm, CFG["sample_rate"])
            self._send(200, {
                "text": text,
                "reason": info.get("reason"),
                "speech_ms": round(info.get("speech_ms", 0)),
                "record_ms": round(rec_ms),
                "asr_ms": round((time.monotonic() - t1) * 1000),
            })
        except Exception as e:
            self._send(500, {"error": f"{type(e).__name__}: {e}"})

    def _transcribe(self, raw: bytes):
        if not raw:
            self._send(400, {"error": "空请求体，请把音频字节放在 body 里"})
            return
        try:
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False,
                                             dir=TMP_DIR) as f:
                f.write(raw)
                p = f.name
            try:
                text = TRANSCRIBER.transcribe_file(p)
            finally:
                try:
                    os.unlink(p)
                except OSError:
                    pass
            self._send(200, {"text": text})
        except Exception as e:
            self._send(500, {"error": f"{type(e).__name__}: {e}"})


TRANSCRIBER: Transcriber = None      # type: ignore
REGISTRY: EngineRegistry = None      # type: ignore
_ENGINE_LOCK = threading.Lock()


def set_engine(name: str) -> dict:
    """运行时切换引擎 —— 不用重启服务，下一个请求就生效。"""
    global TRANSCRIBER
    spec = REGISTRY.get(name)        # 名字不存在 → KeyError
    tr = Transcriber(spec)
    tr.check()                       # 文件缺失 → RuntimeError
    with _ENGINE_LOCK:
        REGISTRY.active = name
        TRANSCRIBER = tr
    return spec.summary()


# --------------------------------------------------------------------------
# 入口
# --------------------------------------------------------------------------

def build_parser():
    here = os.path.dirname(os.path.abspath(__file__))
    p = argparse.ArgumentParser(description="本地 STT 服务（麦克风 → 文本）")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--config", default=os.path.join(here, "engines.json"),
                   help="引擎配置文件（默认 ./engines.json）")
    p.add_argument("--engine", help="选哪个引擎（默认用配置里的 active）")
    p.add_argument("--list-engines", action="store_true", help="列出所有引擎后退出")
    # 以下三个是可选的临时覆盖，优先级高于 engines.json
    p.add_argument("--bin", help="覆盖引擎可执行文件")
    p.add_argument("--model", help="覆盖模型文件")
    p.add_argument("--vad", help="覆盖 VAD 模型（传空字符串 = 关闭 VAD）")
    p.add_argument("--device", type=int, default=WAVE_MAPPER,
                   help="录音设备 ID（默认 -1 = 系统默认麦克风）")
    p.add_argument("--sample-rate", type=int, default=16000)
    p.add_argument("--verbose", action="store_true")
    p.add_argument("--once", action="store_true", help="只录一次并打印结果，不起服务")
    p.add_argument("--file", help="不上麦克风，直接识别这个音频文件")
    return p


def _fix_console_encoding():
    """让控制台能正确显示中文。"""
    try:
        k32 = ctypes.WinDLL("kernel32")
        k32.SetConsoleOutputCP(65001)
        k32.SetConsoleCP(65001)
    except Exception:
        pass
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def main(argv=None):
    global TRANSCRIBER, REGISTRY, TMP_DIR
    _fix_console_encoding()
    args = build_parser().parse_args(argv)

    # 临时目录放在脚本旁边，避免系统 temp 被限制
    TMP_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".tmp")
    os.makedirs(TMP_DIR, exist_ok=True)

    REGISTRY = EngineRegistry(args.config)
    try:
        spec = REGISTRY.get(args.engine or REGISTRY.active)
    except KeyError as e:
        print(f"错误: {e.args[0]}", file=sys.stderr)
        print(f"      配置文件: {args.config}", file=sys.stderr)
        print(f"      用 --list-engines 查看所有引擎", file=sys.stderr)
        return 2

    # 命令行覆盖（优先级最高）
    if args.bin:
        spec.binary = _resolve(args.bin, os.getcwd())
    if args.model:
        spec.model = _resolve(args.model, os.getcwd())
    if args.vad is not None:
        spec.vad = _resolve(args.vad, os.getcwd()) if args.vad else ""

    if args.list_engines:
        print(f"配置文件: {args.config}\n")
        for e in REGISTRY.listing():
            mark = "*" if e["name"] == REGISTRY.active else " "
            state = "就绪" if e["ready"] else "未就绪: " + ", ".join(e["missing"])
            print(f" {mark} {e['name']:<14} {e['model']:<32} {state}")
            if e["note"]:
                print(f"     {e['note']}")
        print("\n用法: python stt_server.py --engine <名称>")
        return 0

    TRANSCRIBER = Transcriber(spec)
    try:
        TRANSCRIBER.check()
    except RuntimeError as e:
        if spec.type == "http":
            # 后端服务可能待会儿才起，先警告不拦
            print(f"警告: {e}", file=sys.stderr)
        else:
            print(f"错误: {e}", file=sys.stderr)
            return 2

    CFG.update(vars(args))

    if args.file:
        try:
            print(TRANSCRIBER.transcribe_file(args.file))
        except Exception as e:
            print(f"错误: {e}", file=sys.stderr)
            return 1
        return 0

    if args.once:
        print("请说话……", file=sys.stderr)
        t0 = time.monotonic()
        pcm, info = record_utterance(sample_rate=args.sample_rate,
                                     device_id=args.device, verbose=True)
        if not pcm:
            print(f"未检测到语音 ({info.get('reason')})", file=sys.stderr)
            return 1
        rec = (time.monotonic() - t0) * 1000
        t1 = time.monotonic()
        try:
            print(TRANSCRIBER.transcribe_pcm(pcm, args.sample_rate))
        except Exception as e:
            print(f"错误: {e}", file=sys.stderr)
            return 1
        print(f"[录音 {rec:.0f}ms | 识别 {(time.monotonic()-t1)*1000:.0f}ms]",
              file=sys.stderr)
        return 0

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"STT 服务已就绪  http://{args.host}:{args.port}", file=sys.stderr)
    if spec.type == "cmd":
        where = os.path.basename(spec.binary)
    elif spec.type == "volc-stream":
        where = f"{spec.endpoint} · {spec.resource_id}"
    else:
        where = spec.url
    print(f"  引擎 : {TRANSCRIBER.name}  ({where})", file=sys.stderr)
    if spec.type != "volc-stream":
        print(f"  模型 : {os.path.basename(spec.model)}", file=sys.stderr)
    print(f"  接口 : GET /health | GET /engines | POST /listen | "
          f"POST /transcribe | POST /engine", file=sys.stderr)
    print(f"  换模型: python stt_server.py --list-engines", file=sys.stderr)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止", file=sys.stderr)
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
