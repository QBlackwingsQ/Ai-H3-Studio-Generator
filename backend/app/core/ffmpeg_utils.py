# backend/app/core/ffmpeg_utils.py
from __future__ import annotations

import os
from pathlib import Path

from app.core import config


def resolve_ffmpeg() -> str:
    explicit = str(getattr(config, "FFMPEG_PATH", "") or "").strip()
    if explicit and Path(explicit).is_file():
        return explicit

    for cand in getattr(config, "FFMPEG_SEARCH_PATHS", []):
        if cand and Path(cand).is_file():
            return cand

    return "ffmpeg"


def resolve_ffprobe() -> str:
    ff = resolve_ffmpeg()
    if ff == "ffmpeg":
        return "ffprobe"

    p = Path(ff)
    probe = p.with_name("ffprobe.exe" if os.name == "nt" else "ffprobe")
    if probe.is_file():
        return str(probe)

    return "ffprobe"


FFMPEG = resolve_ffmpeg()
FFPROBE = resolve_ffprobe()