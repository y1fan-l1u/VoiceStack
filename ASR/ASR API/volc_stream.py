#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
火山引擎「豆包流式语音识别 2.0」客户端 —— 零第三方依赖。

只用标准库（socket / ssl / gzip / struct / wave）实现了：
  * RFC6455 WebSocket 客户端（含 TLS、掩码、分片、ping/pong）
  * 火山 openspeech v3 二进制协议（4 字节头 + 大端长度 + gzip 负载）

端点（官方文档 6561/1354869）：
  双向流式（旧链路）  wss://openspeech.bytedance.com/api/v3/sauc/bigmodel
  双向流式优化版      wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async
  流式输入（更准）    wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream  ← 默认

  三个端点都属「流式语音识别」同一个服务，只是交互方式不同。
  本模块的用法是「整段音频推完再要结果」，实测 bigmodel_nostream 又快又稳
  （5.5 秒音频 ≈ 2.0 秒出结果，22 秒长音频不截断），所以默认用它；
  想要边说边出字就换成 bigmodel_async。

鉴权（新版豆包语音控制台，单个 API Key）：
  x-api-key: <API Key>
  X-Api-Resource-Id: volc.seedasr.sauc.duration     # 豆包流式语音识别 2.0 · 小时版
                     volc.seedasr.sauc.concurrent   # 2.0 · 并发版
  （1.0 版把 seedasr 换成 bigasr；旧版控制台改用
    X-Api-App-Key + X-Api-Access-Key 两个头，本模块也支持，见 extra_headers）

命令行自测：
    python volc_stream.py sample.wav --api-key <key>
    python volc_stream.py sample.wav --api-key <key> --verbose
"""

from __future__ import annotations

import argparse
import base64
import gzip
import json
import os
import socket
import ssl
import struct
import sys
import threading
import time
import uuid
import wave
from urllib.parse import urlparse

# --------------------------------------------------------------------------
# 协议常量
# --------------------------------------------------------------------------

PROTOCOL_VERSION = 0b0001
HEADER_SIZE = 0b0001                 # 4 字节头

FULL_CLIENT_REQUEST = 0b0001
AUDIO_ONLY_REQUEST = 0b0010
FULL_SERVER_RESPONSE = 0b1001
SERVER_ACK = 0b1011
SERVER_ERROR = 0b1111

NO_SEQUENCE = 0b0000                 # 头后 4 字节不是 sequence
POS_SEQUENCE = 0b0001                # 头后 4 字节是正 sequence
LAST_NO_SEQUENCE = 0b0010            # 仅表示：这是最后一包（负包），无 sequence
LAST_WITH_SEQUENCE = 0b0011          # 头后 4 字节是负 sequence（最后一包）

NO_SERIALIZATION = 0b0000
SERIALIZATION_JSON = 0b0001

NO_COMPRESSION = 0b0000
COMPRESSION_GZIP = 0b0001

DEFAULT_ENDPOINT = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream"
DEFAULT_RESOURCE_ID = "volc.seedasr.sauc.duration"

#: 常见错误码（官方 6561/1354869）
ERROR_HINTS = {
    20000000: "成功",
    45000001: "请求参数无效（缺字段 / 值非法 / 重复请求）",
    45000002: "空音频",
    45000081: "等包超时（音频发送太慢）",
    45000151: "音频格式不正确",
    55000031: "服务器繁忙，稍后重试",
}


class VolcError(RuntimeError):
    """服务端返回的错误帧 / 协议错误。"""

    def __init__(self, code: int, message: str = ""):
        self.code = code
        self.message = message
        hint = ERROR_HINTS.get(code, "")
        text = f"火山 ASR 错误 {code}"
        if hint:
            text += f"（{hint}）"
        if message:
            text += f": {message}"
        super().__init__(text)


# --------------------------------------------------------------------------
# WebSocket 客户端（RFC6455 最小实现）
# --------------------------------------------------------------------------

class WebSocketClient:
    """够用就好的 WebSocket 客户端：二进制收发 + 心跳 + 分片重组。"""

    def __init__(self, url: str, headers: dict | None = None,
                 timeout: float = 20.0):
        u = urlparse(url)
        if u.scheme not in ("ws", "wss"):
            raise ValueError(f"不支持的 WebSocket 地址: {url}")
        self.url = url
        self.host = u.hostname or ""
        self.port = u.port or (443 if u.scheme == "wss" else 80)
        self.path = u.path or "/"
        if u.query:
            self.path += "?" + u.query
        self.secure = (u.scheme == "wss")
        self.timeout = timeout
        self.headers = dict(headers or {})
        self.response_headers: dict = {}
        self.sock: socket.socket | None = None
        self._buf = b""

    # -- 建连 --
    def connect(self) -> dict:
        raw = socket.create_connection((self.host, self.port),
                                       timeout=self.timeout)
        raw.settimeout(self.timeout)
        if self.secure:
            ctx = ssl.create_default_context()
            raw = ctx.wrap_socket(raw, server_hostname=self.host)
        self.sock = raw

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        lines = [
            f"GET {self.path} HTTP/1.1",
            f"Host: {self.host}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {key}",
            "Sec-WebSocket-Version: 13",
        ]
        for k, v in self.headers.items():
            lines.append(f"{k}: {v}")
        self._sendall(("\r\n".join(lines) + "\r\n\r\n").encode("utf-8"))

        while b"\r\n\r\n" not in self._buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("WebSocket 握手失败：连接被服务端关闭")
            self._buf += chunk
        head, self._buf = self._buf.split(b"\r\n\r\n", 1)
        text = head.decode("utf-8", "replace")
        status = text.split("\r\n", 1)[0]
        for ln in text.split("\r\n")[1:]:
            if ":" in ln:
                k, v = ln.split(":", 1)
                self.response_headers[k.strip().lower()] = v.strip()
        if " 101" not in status:
            logid = self.response_headers.get("x-tt-logid", "")
            extra = f"（logid {logid}）" if logid else ""
            raise RuntimeError(f"WebSocket 握手被拒绝：{status}{extra}")
        return self.response_headers

    # -- 收发 --
    def _sendall(self, data: bytes) -> None:
        if self.sock is None:
            raise RuntimeError("WebSocket 未连接")
        self.sock.sendall(data)

    def send_binary(self, payload: bytes) -> None:
        n = len(payload)
        frame = bytearray([0x82])                       # FIN + binary
        if n < 126:
            frame.append(0x80 | n)                      # 客户端必须掩码
        elif n < (1 << 16):
            frame.append(0x80 | 126)
            frame += struct.pack("!H", n)
        else:
            frame.append(0x80 | 127)
            frame += struct.pack("!Q", n)
        mask = os.urandom(4)
        frame += mask
        frame += bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self._sendall(bytes(frame))

    def _send_control(self, opcode: int, payload: bytes = b"") -> None:
        mask = os.urandom(4)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self._sendall(bytes([0x80 | opcode, 0x80 | len(payload)]) + mask + masked)

    def _read_exact(self, n: int) -> bytes | None:
        while len(self._buf) < n:
            try:
                chunk = self.sock.recv(max(4096, n - len(self._buf)))
            except (socket.timeout, ssl.SSLWantReadError):
                raise TimeoutError("等待服务端响应超时")
            if not chunk:
                return None
            self._buf += chunk
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    def recv_message(self) -> bytes | None:
        """读一条完整的二进制消息；连接关闭返回 None。"""
        data = bytearray()
        while True:
            head = self._read_exact(2)
            if head is None:
                return None
            b0, b1 = head[0], head[1]
            fin = b0 >> 7
            opcode = b0 & 0x0F
            masked = b1 >> 7
            length = b1 & 0x7F
            if length == 126:
                ext = self._read_exact(2)
                if ext is None:
                    return None
                length = struct.unpack("!H", ext)[0]
            elif length == 127:
                ext = self._read_exact(8)
                if ext is None:
                    return None
                length = struct.unpack("!Q", ext)[0]

            mask = self._read_exact(4) if masked else b""
            if masked and mask is None:
                return None
            payload = self._read_exact(length) if length else b""
            if payload is None:
                return None
            if masked:
                payload = bytes(c ^ mask[i & 3] for i, c in enumerate(payload))

            if opcode == 0x8:                            # close
                try:
                    self._send_control(0x8, payload[:2])
                except OSError:
                    pass
                return None
            if opcode == 0x9:                            # ping → pong
                self._send_control(0xA, payload)
                continue
            if opcode == 0xA:                            # pong
                continue

            data += payload
            if fin:
                return bytes(data)

    def close(self) -> None:
        if self.sock is not None:
            try:
                self.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                self.sock.close()
            except OSError:
                pass
            self.sock = None


# --------------------------------------------------------------------------
# 火山 v3 二进制协议
# --------------------------------------------------------------------------

def _header(msg_type: int, flags: int, serialization: int,
            compression: int) -> bytes:
    return bytes([
        (PROTOCOL_VERSION << 4) | HEADER_SIZE,
        (msg_type << 4) | flags,
        (serialization << 4) | compression,
        0x00,
    ])


def pack_message(payload: bytes, msg_type: int = AUDIO_ONLY_REQUEST,
                 flags: int = NO_SEQUENCE,
                 serialization: int = NO_SERIALIZATION,
                 compression: int = COMPRESSION_GZIP) -> bytes:
    """按火山 v3 协议封一帧：头 + 大端负载长度 + 负载。"""
    body = gzip.compress(payload) if compression == COMPRESSION_GZIP else payload
    return (_header(msg_type, flags, serialization, compression)
            + struct.pack("!I", len(body)) + body)


def parse_message(msg: bytes) -> tuple:
    """拆一帧，返回 (msg_type, flags, sequence, payload)。"""
    if len(msg) < 4:
        raise RuntimeError(f"响应帧太短：{msg!r}")
    _b0, b1, b2, _b3 = msg[0], msg[1], msg[2], msg[3]
    msg_type = b1 >> 4
    flags = b1 & 0x0F
    compression = b2 & 0x0F

    pos = 4
    seq = None
    if flags in (POS_SEQUENCE, LAST_WITH_SEQUENCE):
        seq = struct.unpack("!i", msg[pos:pos + 4])[0]
        pos += 4

    if msg_type == SERVER_ERROR:
        code = struct.unpack("!I", msg[pos:pos + 4])[0]
        size = struct.unpack("!I", msg[pos + 4:pos + 8])[0]
        detail = msg[pos + 8:pos + 8 + size].decode("utf-8", "replace")
        raise VolcError(code, detail)

    size = struct.unpack("!I", msg[pos:pos + 4])[0]
    payload = msg[pos + 4:pos + 4 + size]
    if compression == COMPRESSION_GZIP and payload:
        payload = gzip.decompress(payload)
    return msg_type, flags, seq, payload


# --------------------------------------------------------------------------
# 对外的识别入口
# --------------------------------------------------------------------------

def transcribe_pcm(pcm: bytes, sample_rate: int = 16000,
                   api_key: str = "",
                   endpoint: str = DEFAULT_ENDPOINT,
                   resource_id: str = DEFAULT_RESOURCE_ID,
                   extra_headers: dict | None = None,
                   request: dict | None = None,
                   uid: str = "local-stt",
                   chunk_ms: int = 200,
                   pace_ms: float = 0.0,
                   timeout: float = 20.0,
                   verbose: bool = False) -> str:
    """
    把一段 16-bit 单声道 PCM 推给豆包流式语音识别，返回最终文本。

    request 会与默认参数合并，可覆盖 enable_itn / enable_punc / enable_nonstream /
    end_window_size / context（热词）等官方字段。
    """
    if not pcm:
        raise ValueError("空音频")
    if not api_key:
        raise ValueError("没有配置 api_key")

    headers = {
        "x-api-key": api_key,
        "X-Api-Resource-Id": resource_id,
        "X-Api-Connect-Id": str(uuid.uuid4()),
    }
    for k, v in (extra_headers or {}).items():
        headers[k] = v

    body = {
        "user": {"uid": uid},
        "audio": {"format": "pcm", "rate": sample_rate, "bits": 16, "channel": 1},
        "request": {
            "model_name": "bigmodel",
            "enable_itn": True,      # 数字/日期规范化："一九七零" → "1970"
            "enable_punc": True,     # 自动标点
            "result_type": "full",   # 每次返回全量文本
        },
    }
    body["request"].update(request or {})

    ws = WebSocketClient(endpoint, headers, timeout=timeout)
    logid = ""
    try:
        ws.connect()
        logid = ws.response_headers.get("x-tt-logid", "")
        if verbose:
            print(f"[volc] 已连接 {endpoint} logid={logid}", file=sys.stderr)

        ws.send_binary(pack_message(
            json.dumps(body, ensure_ascii=False).encode("utf-8"),
            msg_type=FULL_CLIENT_REQUEST, flags=NO_SEQUENCE,
            serialization=SERIALIZATION_JSON,
            compression=COMPRESSION_GZIP))

        chunk_bytes = max(2, int(sample_rate * chunk_ms / 1000) * 2)
        packets = [pcm[i:i + chunk_bytes]
                   for i in range(0, len(pcm), chunk_bytes)]

        send_error: list[BaseException] = []

        def _sender():
            try:
                for i, pkt in enumerate(packets):
                    last = (i == len(packets) - 1)
                    ws.send_binary(pack_message(
                        pkt,
                        msg_type=AUDIO_ONLY_REQUEST,
                        flags=LAST_NO_SEQUENCE if last else NO_SEQUENCE,
                        serialization=NO_SERIALIZATION,
                        compression=COMPRESSION_GZIP))
                    if not last and pace_ms:
                        time.sleep(pace_ms / 1000.0)   # 轻微节流，别把服务端冲爆
            except BaseException as e:       # noqa: BLE001 - 透传给主线程
                send_error.append(e)

        sender = threading.Thread(target=_sender, daemon=True)
        sender.start()

        text = ""
        got_final = False
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                # 只在帧边界上调整超时；超时后 deadline 决定是否继续等
                ws.sock.settimeout(min(remaining, 5.0))
                msg = ws.recv_message()
            except TimeoutError:
                continue
            if msg is None:
                break
            msg_type, flags, seq, payload = parse_message(msg)
            if verbose:
                head = payload[:160].decode("utf-8", "replace")
                print(f"[volc] ← type={msg_type:#06b} flags={flags:#06b} "
                      f"seq={seq} {head}", file=sys.stderr)
            if msg_type == SERVER_ACK:
                continue
            if payload:
                try:
                    obj = json.loads(payload.decode("utf-8", "replace"))
                except json.JSONDecodeError:
                    continue
                piece = (obj.get("result") or {}).get("text")
                if piece:
                    text = piece
            if flags in (LAST_WITH_SEQUENCE, LAST_NO_SEQUENCE):
                got_final = True
                break

        sender.join(timeout=1.0)
        if send_error:
            raise send_error[0]
        if verbose:
            print(f"[volc] 结束 got_final={got_final} 文本={text!r}", file=sys.stderr)
        if not text and not got_final:
            raise RuntimeError("豆包 ASR 没有返回任何结果（可能超时或音频为空）")
        return text
    finally:
        ws.close()


def transcribe_wav(path: str, **kw) -> str:
    """识别一个 wav 文件（自动转成 16k/单声道/16bit PCM）。"""
    with wave.open(path, "rb") as w:
        channels = w.getnchannels()
        width = w.getsampwidth()
        rate = w.getframerate()
        frames = w.readframes(w.getnframes())

    if width != 2:
        raise RuntimeError(f"只支持 16-bit PCM wav，当前 {width * 8}-bit")
    if channels > 1:
        import array
        a = array.array("h")
        a.frombytes(frames)
        mono = array.array("h", a[0::channels])
        frames = mono.tobytes()
    if rate != 16000:
        raise RuntimeError(f"只支持 16kHz（豆包 v3 仅支持 16000），当前 {rate}Hz")

    return transcribe_pcm(frames, sample_rate=16000, **kw)


# --------------------------------------------------------------------------
# 命令行自测
# --------------------------------------------------------------------------

def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="豆包流式语音识别 2.0 命令行自测")
    p.add_argument("audio", help="16kHz 单声道 wav 文件")
    p.add_argument("--api-key", default=os.environ.get("VOLC_API_KEY", ""),
                   help="豆包语音控制台的 API Key（默认读环境变量 VOLC_API_KEY）")
    p.add_argument("--endpoint", default=DEFAULT_ENDPOINT)
    p.add_argument("--resource-id", default=DEFAULT_RESOURCE_ID,
                   help="2.0 小时版 volc.seedasr.sauc.duration / 并发版 ...concurrent")
    p.add_argument("--chunk-ms", type=int, default=200)
    p.add_argument("--timeout", type=float, default=20.0)
    p.add_argument("--verbose", action="store_true")
    a = p.parse_args(argv)

    if not a.api_key:
        print("缺少 API Key：用 --api-key 或设置环境变量 VOLC_API_KEY",
              file=sys.stderr)
        return 2
    try:
        text = transcribe_wav(a.audio, api_key=a.api_key, endpoint=a.endpoint,
                              resource_id=a.resource_id, chunk_ms=a.chunk_ms,
                              timeout=a.timeout, verbose=a.verbose)
    except Exception as e:
        print(f"错误: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
