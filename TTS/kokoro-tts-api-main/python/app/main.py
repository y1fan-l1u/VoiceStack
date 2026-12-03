"""FastAPI application: HTTP front door for Kokoro-82M-v1.1-zh.

Endpoints
---------
GET  /                  tiny browser demo page (handy for manual checks)
GET  /health            liveness / model readiness (never needs an API key)
GET  /v1/voices         available voices + defaults
POST /v1/tts            {text, voice?, speed?, format?, sample_rate?} -> audio
GET  /v1/tts            ?text=...&voice=... -> audio (convenient for <audio src>)
GET  /openapi.json      generated schema, /docs for Swagger UI
"""

from __future__ import annotations

import logging
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from .audio_utils import (
    AudioError,
    EncoderUnavailable,
    cleanup_temp_dir,
    duration_seconds,
    encode,
    find_ffmpeg,
)
from .config import settings
from .engine import TTSEngine, TTSError, TTSTextTooLong
from .schemas import ErrorResponse, HealthResponse, TTSRequest, VoicesResponse

VERSION = "1.0.0"
APP_DIR = Path(__file__).resolve().parent

logger = logging.getLogger("tts.api")


def _configure_logging() -> None:
    logging.basicConfig(
        level=getattr(logging, settings.log_level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )


_configure_logging()

engine = TTSEngine(settings)
ffmpeg_path = find_ffmpeg(settings.ffmpeg, settings.root)
started_at = time.time()


@asynccontextmanager
async def lifespan(app: FastAPI):
    cleanup_temp_dir(settings.temp_dir)
    logger.info("starting TTS API on %s:%d (ffmpeg=%s)", settings.host, settings.port, ffmpeg_path or "missing")
    try:
        engine.load()
    except Exception as exc:  # noqa: BLE001
        engine.load_error = f"{type(exc).__name__}: {exc}"
        logger.exception("model load failed; /health will report it")
    yield
    logger.info("shutting down TTS API")


app = FastAPI(
    title="Kokoro-82M-v1.1-zh TTS API",
    version=VERSION,
    description=(
        "Send text, get speech back. The model, voices and text chunking are fully "
        "encapsulated server-side; callers only need an HTTP client."
    ),
    lifespan=lifespan,
    responses={400: {"model": ErrorResponse}, 401: {"model": ErrorResponse}, 500: {"model": ErrorResponse}},
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_origins) or ["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=[
        "X-Request-Id",
        "X-Audio-Duration",
        "X-Audio-Sample-Rate",
        "X-Audio-Format",
        "X-Voice",
        "X-Synth-Seconds",
    ],
)


# --------------------------------------------------------------------- auth
def require_key(
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
    authorization: str | None = Header(default=None),
) -> None:
    if not settings.api_keys:
        return
    token = x_api_key
    if not token and authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
    if token not in settings.api_keys:
        raise HTTPException(
            status_code=401,
            detail={"code": "unauthorized", "message": "missing or invalid API key"},
        )


auth = Depends(require_key)


# ------------------------------------------------------------------- errors
@app.exception_handler(TTSError)
async def tts_error_handler(_request: Request, exc: TTSError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"error": {"code": exc.code, "message": str(exc)}},
    )


@app.exception_handler(AudioError)
async def audio_error_handler(_request: Request, exc: AudioError) -> JSONResponse:
    unavailable = isinstance(exc, EncoderUnavailable)
    return JSONResponse(
        status_code=501 if unavailable else 500,
        content={
            "error": {
                "code": "encoder_unavailable" if unavailable else "audio_error",
                "message": str(exc),
            }
        },
    )


@app.exception_handler(StarletteHTTPException)
async def http_error_handler(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
    """Keep every error in one shape: {"error": {"code", "message"}}."""
    detail = exc.detail
    if isinstance(detail, dict) and "code" in detail:
        code = str(detail["code"])
        message = str(detail.get("message") or exc.detail)
    elif exc.status_code == 401:
        code, message = "unauthorized", "missing or invalid API key"
    elif exc.status_code == 404:
        code, message = "not_found", "no such endpoint"
    elif exc.status_code == 405:
        code, message = "method_not_allowed", "method not allowed for this endpoint"
    else:
        code, message = "http_error", str(detail)
    return JSONResponse(status_code=exc.status_code, content={"error": {"code": code, "message": message}})


@app.exception_handler(RequestValidationError)
async def validation_error_handler(_request: Request, exc: RequestValidationError) -> JSONResponse:
    first = (exc.errors() or [{}])[0]
    location = ".".join(str(part) for part in first.get("loc", ()) if part != "body")
    message = first.get("msg", "invalid request")
    if location:
        message = f"{location}: {message}"
    return JSONResponse(
        status_code=422,
        content={"error": {"code": "invalid_request", "message": message}},
    )


# -------------------------------------------------------------------- meta
@app.get("/health", response_model=HealthResponse, tags=["meta"])
def health() -> HealthResponse:
    info = engine.info()
    status = "ok" if info["ready"] else ("error" if info["load_error"] else "loading")
    return HealthResponse(
        status=status,
        ready=bool(info["ready"]),
        model=info["model"],
        device=info["device"],
        sample_rate=int(info["sample_rate"]),
        voices=int(info["voices"]),
        default_voice=str(info["default_voice"]),
        load_seconds=info["load_seconds"],
        load_error=info["load_error"],
        uptime_seconds=round(time.time() - started_at, 1),
        requests=int(info["requests"]),
        audio_seconds=float(info["audio_seconds"]),
    )


@app.get("/v1/voices", response_model=VoicesResponse, tags=["tts"], dependencies=[auth])
def voices() -> VoicesResponse:
    items = engine.list_voices()
    return VoicesResponse(
        model=settings.repo_id,
        sample_rate=engine.sample_rate,
        default=settings.default_voice,
        count=len(items),
        voices=items,
    )


@app.get("/", response_class=HTMLResponse, include_in_schema=False)
def demo() -> HTMLResponse:
    page = APP_DIR / "static" / "demo.html"
    if page.is_file():
        return HTMLResponse(page.read_text(encoding="utf-8"))
    return HTMLResponse(
        "<h1>Kokoro TTS API</h1><p>POST /v1/tts with {\"text\": \"...\"} to get audio. "
        "See <a href='/docs'>/docs</a>.</p>"
    )


# --------------------------------------------------------------------- tts
def _synthesize(
    request: Request,
    *,
    text: str,
    voice: str | None,
    speed: float | None,
    fmt: str | None,
    sample_rate: int | None,
) -> Response:
    request_id = uuid.uuid4().hex[:12]
    started = time.perf_counter()
    audio, native_rate = engine.synthesize(text, voice=voice, speed=speed)

    payload, mime = encode(
        audio,
        native_rate,
        fmt or settings.default_format,
        target_sample_rate=sample_rate,
        ffmpeg=ffmpeg_path,
        bitrate=settings.mp3_bitrate,
        temp_dir=settings.temp_dir,
    )
    elapsed = time.perf_counter() - started
    seconds = duration_seconds(audio, native_rate)
    headers: dict[str, str] = {
        "X-Request-Id": request_id,
        "X-Audio-Duration": f"{seconds:.3f}",
        "X-Audio-Sample-Rate": str(sample_rate or native_rate),
        "X-Audio-Format": (fmt or settings.default_format),
        "X-Voice": voice or settings.default_voice,
        "X-Synth-Seconds": f"{elapsed:.2f}",
        "Content-Disposition": f'inline; filename="tts-{request_id}.{fmt or settings.default_format}"',
        "Cache-Control": "no-store",
    }
    logger.info(
        "tts %s voice=%s chars=%d audio=%.2fs synth=%.2fs",
        request_id,
        headers["X-Voice"],
        len(text),
        seconds,
        elapsed,
    )
    return Response(content=payload, media_type=mime, headers=headers)


@app.post(
    "/v1/tts",
    tags=["tts"],
    dependencies=[auth],
    response_class=Response,
    responses={
        200: {
            "content": {"audio/wav": {}, "audio/mpeg": {}},
            "description": "Synthesised audio for the requested text.",
        },
        400: {"model": ErrorResponse},
        401: {"model": ErrorResponse},
        500: {"model": ErrorResponse},
    },
    summary="Synthesise text into speech",
)
def tts_post(body: TTSRequest, request: Request) -> Response:
    return _synthesize(
        request,
        text=body.text,
        voice=body.voice,
        speed=body.speed,
        fmt=body.format,
        sample_rate=body.sample_rate,
    )


@app.get(
    "/v1/tts",
    tags=["tts"],
    dependencies=[auth],
    response_class=Response,
    responses={200: {"content": {"audio/wav": {}, "audio/mpeg": {}}}},
    summary="Synthesise text into speech (query string, for <audio src=...>)",
)
def tts_get(
    request: Request,
    text: str = Query(..., min_length=1, description="Text to speak (short texts only)."),
    voice: str | None = Query(None),
    speed: float | None = Query(None, ge=0.5, le=2.0),
    format: str | None = Query(None, pattern="^(wav|mp3)$"),
    sample_rate: int | None = Query(None, ge=8000, le=48000),
) -> Response:
    if len(text) > settings.max_chars:
        raise TTSTextTooLong(f"text is too long (max {settings.max_chars} characters)")
    return _synthesize(
        request, text=text, voice=voice, speed=speed, fmt=format, sample_rate=sample_rate
    )


def main() -> None:  # pragma: no cover - convenience entry point
    import uvicorn

    uvicorn.run(
        "app.main:app",
        host=settings.host,
        port=settings.port,
        log_level=settings.log_level,
        reload=False,
    )


if __name__ == "__main__":  # pragma: no cover
    main()
