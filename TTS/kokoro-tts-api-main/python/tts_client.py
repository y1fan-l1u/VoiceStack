"""Client for the Kokoro TTS HTTP API (standard library only).

    from tts_client import TTSClient

    tts = TTSClient("http://127.0.0.1:8020")
    result = tts.synthesize("你好，世界", voice="zf_001")
    result.save("hello.wav")           # or: result.audio (bytes)
    print(result.duration, "seconds")

Works against the Python service and the Node gateway alike.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


class TTSError(RuntimeError):
    """Raised for transport errors and non-2xx responses."""

    def __init__(self, message: str, status: int = 0, code: str = "error", body: Any = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.body = body


@dataclass
class SpeechResult:
    audio: bytes
    mime: str
    format: str
    duration: float
    sample_rate: int
    voice: str
    request_id: str
    synth_seconds: float
    headers: dict[str, str] = field(default_factory=dict)

    def save(self, path: str | Path) -> Path:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(self.audio)
        return target


class TTSClient:
    def __init__(
        self,
        base_url: str = "http://127.0.0.1:8020",
        api_key: str | None = None,
        timeout: float = 180.0,
    ):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout

    # ------------------------------------------------------------------ http
    def _request(self, path: str, *, method: str = "GET", payload: dict | None = None) -> urllib.request.Request:
        headers = {"Accept": "*/*"}
        if payload is not None:
            headers["Content-Type"] = "application/json"
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        return urllib.request.Request(self.base_url + path, data=data, headers=headers, method=method)

    def _open(self, request: urllib.request.Request):
        try:
            return urllib.request.urlopen(request, timeout=self.timeout)
        except urllib.error.HTTPError as exc:  # 4xx/5xx
            raw = exc.read()
            message, code = f"HTTP {exc.code}", "http_error"
            try:
                body = json.loads(raw)
                detail = body.get("error") or body.get("detail") or {}
                if isinstance(detail, dict):
                    message = detail.get("message") or detail.get("msg") or message
                    code = detail.get("code") or code
                elif isinstance(detail, str):
                    message = detail
                elif isinstance(detail, list) and detail:
                    message = detail[0].get("msg", message)
            except (ValueError, AttributeError):
                message = raw.decode("utf-8", "replace")[:300] or message
            raise TTSError(message, status=exc.code, code=code) from exc
        except urllib.error.URLError as exc:
            raise TTSError(f"cannot reach {self.base_url}: {exc.reason}", code="network_error") from exc

    # ------------------------------------------------------------------- api
    def health(self) -> dict[str, Any]:
        with self._open(self._request("/health")) as response:
            return json.loads(response.read())

    def voices(self) -> dict[str, Any]:
        with self._open(self._request("/v1/voices")) as response:
            return json.loads(response.read())

    def synthesize(
        self,
        text: str,
        *,
        voice: str | None = None,
        speed: float | None = None,
        format: str | None = None,
        sample_rate: int | None = None,
    ) -> SpeechResult:
        if not isinstance(text, str) or not text.strip():
            raise TTSError("text must be a non-empty string", status=400, code="bad_request")
        payload: dict[str, Any] = {"text": text}
        if voice:
            payload["voice"] = voice
        if speed is not None:
            payload["speed"] = float(speed)
        if format:
            payload["format"] = format
        if sample_rate is not None:
            payload["sample_rate"] = int(sample_rate)

        started = time.perf_counter()
        with self._open(self._request("/v1/tts", method="POST", payload=payload)) as response:
            audio = response.read()
            headers = {key.lower(): value for key, value in response.headers.items()}
        _ = time.perf_counter() - started

        return SpeechResult(
            audio=audio,
            mime=headers.get("content-type", "audio/wav").split(";")[0],
            format=headers.get("x-audio-format", format or "wav"),
            duration=float(headers.get("x-audio-duration", 0) or 0),
            sample_rate=int(headers.get("x-audio-sample-rate", sample_rate or 24000)),
            voice=headers.get("x-voice", voice or ""),
            request_id=headers.get("x-request-id", ""),
            synth_seconds=float(headers.get("x-synth-seconds", 0) or 0),
            headers=headers,
        )

    def synthesize_to_file(self, text: str, path: str | Path, **kwargs: Any) -> Path:
        return self.synthesize(text, **kwargs).save(path)

    def speak(self, text: str, **kwargs: Any) -> bytes:
        """Shortcut: return just the audio bytes."""
        return self.synthesize(text, **kwargs).audio


if __name__ == "__main__":  # tiny demo: python tts_client.py "文本" out.wav
    import sys

    client = TTSClient()
    print(json.dumps(client.health(), ensure_ascii=False, indent=2))
    sample = sys.argv[1] if len(sys.argv) > 1 else "你好，欢迎使用语音合成接口。"
    target = sys.argv[2] if len(sys.argv) > 2 else "tts-demo.wav"
    result = client.synthesize(sample)
    result.save(target)
    print(f"{target}: {result.duration:.2f}s audio, {len(result.audio)} bytes, voice={result.voice}")
