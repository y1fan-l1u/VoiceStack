"""Text normalisation and chunking for Kokoro-82M-v1.1-zh.

Kokoro is a 82M-parameter model with a fairly short attention span: quality
drops quickly once a single segment is much longer than ~100 tokens (roughly
100-150 Chinese characters).  The API therefore splits incoming text into
sentence-sized chunks, synthesises them one by one and concatenates the audio.
"""

from __future__ import annotations

import re
import unicodedata

# Sentence terminators: Chinese and Latin.
_SENTENCE_END = "。！？!?…"
_SENTENCE_END_KEEP = "。！？!?…；;"
_CLAUSE_END = "，,、：:—–"
_CLOSERS = "”’」』）)】》\"'"

_CTRL_RE = re.compile(r"[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]")
_SPACE_RE = re.compile(r"[ \t\u00a0\u3000]+")
_SPEAKABLE_RE = re.compile(r"[0-9A-Za-z\u4e00-\u9fff\uff21-\uff5a\uff10-\uff19]")


def normalize(text: str) -> str:
    """Make text safe and predictable for the phonemiser."""
    text = unicodedata.normalize("NFKC", text or "")
    text = _CTRL_RE.sub(" ", text)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = text.replace("\u2028", "\n").replace("\u2029", "\n")
    # Collapse runs of blank lines but keep single newlines as soft breaks.
    text = re.sub(r"\n{2,}", "\n", text)
    text = _SPACE_RE.sub(" ", text)
    return text.strip()


def is_speakable(text: str) -> bool:
    return bool(_SPEAKABLE_RE.search(text or ""))


def _hard_split(chunk: str, limit: int) -> list[str]:
    """Last-resort split of a single over-long clause."""
    out: list[str] = []
    while len(chunk) > limit:
        cut = chunk.rfind(" ", 0, limit)
        if cut <= limit // 2:
            cut = limit
        out.append(chunk[:cut].strip())
        chunk = chunk[cut:].strip()
    if chunk:
        out.append(chunk)
    return out


def _split_by(text: str, separators: str, limit: int) -> list[str]:
    """Split text after any separator, then enforce ``limit``."""
    out: list[str] = []
    buf = ""
    for char in text:
        buf += char
        if char in separators and len(buf.strip()) > 0:
            out.append(buf.strip())
            buf = ""
    if buf.strip():
        out.append(buf.strip())

    result: list[str] = []
    for piece in out:
        if len(piece) <= limit:
            result.append(piece)
        else:
            result.extend(_hard_split(piece, limit))
    return [p for p in result if is_speakable(p)]


def chunk_text(text: str, limit: int = 120) -> list[str]:
    """Split ``text`` into speakable chunks of at most ``limit`` characters."""
    text = normalize(text)
    if not text:
        return []

    # 1) paragraphs / explicit line breaks
    pieces: list[str] = []
    for paragraph in text.split("\n"):
        paragraph = paragraph.strip()
        if not paragraph:
            continue
        # 2) sentences, keeping their punctuation
        for sentence in _split_by(paragraph, _SENTENCE_END_KEEP, limit * 4):
            if len(sentence) <= limit:
                if is_speakable(sentence):
                    pieces.append(sentence)
            else:
                # 3) clauses
                pieces.extend(_split_by(sentence, _CLAUSE_END, limit))

    # 4) merge neighbours that fit together (fewer, more natural segments)
    merged: list[str] = []
    for piece in pieces:
        if merged and len(merged[-1]) + len(piece) <= limit:
            merged[-1] = merged[-1] + piece
        else:
            merged.append(piece)

    cleaned: list[str] = []
    for piece in merged:
        piece = piece.strip()
        # A chunk made only of punctuation carries no speech.
        if piece and is_speakable(piece):
            cleaned.append(piece)
    return cleaned


def estimate_duration(text: str, speed: float = 1.0) -> float:
    """Rough duration estimate (seconds) used for the not-yet-synthesised path."""
    chars = sum(1 for c in normalize(text) if is_speakable(c))
    # ~4.2 Chinese characters per second at speed 1.0 for this voice set.
    return round(chars / (4.2 * max(speed, 0.1)), 2)
