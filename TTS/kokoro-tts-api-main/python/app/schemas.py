"""Request / response models for the TTS HTTP API."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, field_validator


class TTSRequest(BaseModel):
    """Body of ``POST /v1/tts``."""

    text: str = Field(..., description="Text to speak. Chinese, English or mixed.")
    voice: str | None = Field(
        None, description="Voice id from /v1/voices, e.g. zf_001 (default) or zm_010."
    )
    speed: float | None = Field(
        None, ge=0.5, le=2.0, description="Speaking rate multiplier, 1.0 = normal."
    )
    format: Literal["wav", "mp3"] | None = Field(
        None, description="Container for the response audio; defaults to TTS_DEFAULT_FORMAT."
    )
    sample_rate: int | None = Field(
        None, ge=8000, le=48000, description="Output sample rate; defaults to the native 24000."
    )

    @field_validator("text")
    @classmethod
    def _check_text(cls, value: str) -> str:
        # Content problems (empty / too long) are reported as 400 by the
        # endpoint so callers get a stable, documented error code.
        if value is None:
            raise ValueError("text is required")
        return value


class VoiceInfo(BaseModel):
    id: str
    gender: Literal["female", "male"]
    lang: str


class VoicesResponse(BaseModel):
    model: str
    sample_rate: int
    default: str
    count: int
    voices: list[VoiceInfo]


class HealthResponse(BaseModel):
    status: Literal["ok", "loading", "error"]
    ready: bool
    model: str
    device: str
    sample_rate: int
    voices: int
    default_voice: str
    load_seconds: float | None = None
    load_error: str | None = None
    uptime_seconds: float
    requests: int
    audio_seconds: float

class ErrorBody(BaseModel):
    code: str
    message: str


class ErrorResponse(BaseModel):
    error: ErrorBody
