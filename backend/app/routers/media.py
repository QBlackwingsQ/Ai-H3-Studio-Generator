"""
========================================
Media Router
========================================
Description:
    API สำหรับจัดการไฟล์ผลลัพธ์ใน outputs folder
    - serve วิดีโอ/thumbnail
    - ลบไฟล์
    - ดึงเฟรม / ส่งเฟรมเข้า ComfyUI
    - รวมคลิป
    - Frame interpolation (ffmpeg minterpolate)

Security:
    - จำกัด file_type ให้เป็น videos/thumbnails เท่านั้น
    - ใช้ Path(filename).name กัน path traversal
    - ตรวจว่า path ปลายทางอยู่ใต้ base directory จริง

Route ordering (สำคัญมาก):
    - route เฉพาะเจาะจงทั้งหมดต้องอยู่ "เหนือ" catch-all
    - catch-all GET /{file_type}/{filename} ต้องอยู่ "ท้ายไฟล์" เสมอ
      ไม่งั้นมันจะกลืน GET path อื่นทั้งหมด (เช่น /interpolate/status)
"""
from __future__ import annotations

import json as _rt_json
import os
import re as _rt_re
import shutil as _fx_shutil
import subprocess as _rt_sub
import threading as _rt_thread
import urllib.parse as _rt_up
import urllib.request as _rt_url
import uuid as _fx_uuid
from datetime import datetime as _fx_datetime
from pathlib import Path
from pathlib import Path as _MediaPath

from fastapi import APIRouter, HTTPException
from fastapi import File as _rtFile
from fastapi import HTTPException as _MediaHTTPException
from fastapi import Query as _MediaQuery
from fastapi import UploadFile as _rtUploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel as _FxBaseModel

from app.core import config
from app.core import config as _fx_config
from app.core import config as _media_config
from app.services import comfyui_client as _fx_comfy
from app.services import media_processor as _fx_media
from app.core.ffmpeg_utils import FFMPEG as _FFMPEG, FFPROBE as _FFPROBE

router = APIRouter()

print(f"[media] ใช้ ffmpeg: {_FFMPEG}")
print(f"[media] ใช้ ffprobe: {_FFPROBE}")

ALLOWED_MEDIA_TYPES = {
    "videos": config.OUTPUTS_DIR / "videos",
    "thumbnails": config.OUTPUTS_DIR / "thumbnails",
    "audio": config.OUTPUTS_DIR / "audio",
}


# ========================================
# Frame Interpolation (ffmpeg minterpolate)
# ========================================
# ต้องอยู่เหนือ catch-all เสมอ

class InterpolateRequest(_FxBaseModel):
    """path แบบ relative จาก OUTPUTS_DIR เช่น 'videos/xxx.mp4'"""
    path: str
    multiplier: int = 2
    model: str = ""
    encoder: str = "cpu"


@router.get("/interpolate/status", summary="ดูสถานะลื่นไหล (ffmpeg minterpolate)")
def interpolate_status() -> dict:
    from app.services import smooth_service
    return smooth_service.get_smooth_status()


@router.post("/interpolate", summary="เพิ่ม FPS ด้วย ffmpeg minterpolate")
def interpolate_video_endpoint(payload: InterpolateRequest) -> dict:
    """
    สร้างวิดีโอเวอร์ชันลื่นไหล (fps สูงขึ้น) จากคลิปเดิม

    ผลลัพธ์ถูกบันทึกเป็นไฟล์ใหม่ใน outputs/videos/
    ชื่อ: {เดิม}_smooth{multiplier}x.mp4
    """
    from app.services import smooth_service

    raw = str(payload.path or "").strip().replace("\\", "/").lstrip("/")
    if not raw:
        raise _MediaHTTPException(400, detail="path ห้ามว่าง")

    if ".." in raw.split("/"):
        raise _MediaHTTPException(400, detail="path ไม่ถูกต้อง (พบ ..)")

    target = config.OUTPUTS_DIR / raw

    try:
        target_resolved = target.resolve()
        outputs_resolved = config.OUTPUTS_DIR.resolve()
    except OSError:
        target_resolved = target.absolute()
        outputs_resolved = config.OUTPUTS_DIR.absolute()

    if not str(target_resolved).startswith(str(outputs_resolved)):
        raise _MediaHTTPException(400, detail="path อยู่นอก outputs directory")

    if not target_resolved.exists() or not target_resolved.is_file():
        raise _MediaHTTPException(404, detail=f"ไม่พบวิดีโอ: {raw}")

    # อ่าน fps จริงต้นทาง (รองรับคลิปที่เคย interpolate แล้ว)
    original_fps = smooth_service.probe_fps(target_resolved, default=24.0)

    out_name = f"{target_resolved.stem}_smooth{payload.multiplier}x.mp4"
    out_path = target_resolved.parent / out_name

    try:
        result = smooth_service.interpolate_video(
            input_video=target_resolved,
            output_video=out_path,
            multiplier=payload.multiplier,
            model=payload.model,
            original_fps=original_fps,
            encoder=payload.encoder,
            allow_ffmpeg_fallback=True,
        )
    except RuntimeError as exc:
        raise _MediaHTTPException(503, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise _MediaHTTPException(404, detail=str(exc)) from exc
    except ValueError as exc:
        raise _MediaHTTPException(400, detail=str(exc)) from exc

    # สร้าง thumbnail ให้ไฟล์ใหม่
    try:
        thumbs_dir = config.OUTPUTS_DIR / "thumbnails"
        thumbs_dir.mkdir(parents=True, exist_ok=True)
        thumb_path = thumbs_dir / f"{out_path.stem}.jpg"
        _fx_media.process_video_outputs(
            video_path=out_path,
            thumbnail_path=thumb_path,
        )
        result["thumbnail_path"] = f"thumbnails/{thumb_path.name}"
    except Exception as exc:
        print(f"[media] สร้าง thumbnail คลิป interpolate ไม่สำเร็จ: {exc}")
        result["thumbnail_path"] = None

    result["video_path"] = f"videos/{out_name}"
    return result


# ========================================
# DELETE /api/media/file (Gallery/History delete)
# ========================================

_MEDIA_ALLOWED_TOP_DIRS = {"videos", "thumbnails", "frames"}

_MEDIA_ALLOWED_EXTENSIONS = {
    ".mp4", ".webm", ".mov", ".mkv", ".avi",
    ".jpg", ".jpeg", ".png", ".webp",
}


@router.delete("/file", summary="ลบไฟล์มีเดียออกจาก outputs (ใช้โดย Gallery/History)")
def delete_media_file(
    path: str = _MediaQuery(
        ...,
        description="relative path เช่น videos/xxx.mp4 หรือ thumbnails/xxx.jpg",
    ),
) -> dict:
    raw = str(path or "").strip().replace("\\", "/").lstrip("/")

    if not raw:
        raise _MediaHTTPException(status_code=400, detail="path ห้ามว่าง")

    rel = _MediaPath(raw)

    if ".." in rel.parts:
        raise _MediaHTTPException(
            status_code=400,
            detail="path ไม่อนุญาตให้ย้อนโฟลเดอร์ (..)",
        )

    if not rel.parts or rel.parts[0] not in _MEDIA_ALLOWED_TOP_DIRS:
        raise _MediaHTTPException(
            status_code=400,
            detail="ลบได้เฉพาะไฟล์ใน videos/, thumbnails/ หรือ frames/ เท่านั้น",
        )

    if rel.suffix.lower() not in _MEDIA_ALLOWED_EXTENSIONS:
        raise _MediaHTTPException(
            status_code=400,
            detail=f"นามสกุลไฟล์ไม่รองรับการลบ: {rel.suffix}",
        )

    outputs_root = _media_config.OUTPUTS_DIR.resolve()
    target = (outputs_root / rel).resolve()

    if not target.is_relative_to(outputs_root):
        raise _MediaHTTPException(
            status_code=400,
            detail="path อยู่นอก outputs directory ไม่อนุญาตให้ลบ",
        )

    if not target.exists():
        return {"deleted": False, "path": raw, "reason": "file_not_found"}

    if not target.is_file():
        raise _MediaHTTPException(
            status_code=400,
            detail="path นี้ไม่ใช่ไฟล์",
        )

    try:
        target.unlink()
    except OSError as exc:
        raise _MediaHTTPException(
            status_code=500,
            detail=f"ลบไฟล์ไม่สำเร็จ: {exc}",
        ) from exc

    print(f"[media] deleted file: {target}")

    return {"deleted": True, "path": raw}


# ========================================
# POST /api/media/delete (ลบไฟล์สื่อจาก outputs/)
# ========================================

class DeleteFileRequest(_FxBaseModel):
    """path แบบ relative จาก OUTPUTS_DIR เช่น 'videos/xxx.mp4'"""
    path: str


@router.post("/delete", summary="ลบไฟล์สื่อจาก outputs/")
def delete_media_outputs(payload: DeleteFileRequest) -> dict:
    raw = str(payload.path or "").strip().replace("\\", "/").lstrip("/")
    if not raw:
        raise _MediaHTTPException(400, detail="path ห้ามว่าง")

    if ".." in raw.split("/"):
        raise _MediaHTTPException(400, detail="path ไม่ถูกต้อง (พบ ..)")

    target = config.OUTPUTS_DIR / raw

    try:
        target_resolved = target.resolve()
        outputs_resolved = config.OUTPUTS_DIR.resolve()
    except OSError:
        target_resolved = target.absolute()
        outputs_resolved = config.OUTPUTS_DIR.absolute()

    if not str(target_resolved).startswith(str(outputs_resolved)):
        raise _MediaHTTPException(400, detail="path อยู่นอก outputs directory")

    if not target_resolved.exists():
        return {"deleted": True, "path": raw, "note": "file not found"}

    if not target_resolved.is_file():
        raise _MediaHTTPException(400, detail="path ไม่ใช่ไฟล์")

    try:
        target_resolved.unlink()
        return {"deleted": True, "path": raw}
    except OSError as exc:
        raise _MediaHTTPException(500, detail=f"ลบไฟล์ไม่สำเร็จ: {exc}") from exc


# ========================================
# POST /api/media/extract-frame
# ========================================

class ExtractFramePayload(_FxBaseModel):
    path: str                      # เช่น "videos/xxxx.mp4"
    position: str = "last"         # "last" | "first"
    offset_from_end: int = 0       # ถอยหลังกัน motion blur
    upload_to_comfyui: bool = True # ส่งเข้า input พร้อมใช้เป็น first frame


@router.post("/extract-frame", summary="ดึงเฟรมแรก/สุดท้ายของวิดีโอ")
def extract_frame_endpoint(payload: ExtractFramePayload) -> dict:
    raw = str(payload.path or "").strip().replace("\\", "/").lstrip("/")
    rel = _MediaPath(raw)

    if not raw or ".." in rel.parts:
        raise _MediaHTTPException(400, detail="path ไม่ถูกต้อง")
    if not rel.parts or rel.parts[0] != "videos":
        raise _MediaHTTPException(400, detail="รองรับเฉพาะไฟล์ใน videos/ เท่านั้น")

    outputs_root = _media_config.OUTPUTS_DIR.resolve()
    video_file = (outputs_root / rel).resolve()

    if not video_file.is_relative_to(outputs_root) or not video_file.is_file():
        raise _MediaHTTPException(404, detail=f"ไม่พบไฟล์วิดีโอ: {raw}")

    position = (payload.position or "last").strip().lower()
    if position not in {"last", "first"}:
        raise _MediaHTTPException(400, detail="position ต้องเป็น last หรือ first")

    suffix = f"{position}" if payload.offset_from_end <= 0 else f"{position}_m{payload.offset_from_end}"
    frame_name = f"{video_file.stem}_{suffix}.jpg"
    frame_path = outputs_root / "frames" / frame_name

    result = _fx_media.extract_frame(
        video_path=video_file,
        destination=frame_path,
        position=position,
        offset_from_end=payload.offset_from_end,
    )

    if not result.get("created"):
        raise _MediaHTTPException(500, detail=result.get("error") or "ดึงเฟรมไม่สำเร็จ")

    response = {
        "status": "ok",
        "frame_path": f"frames/{frame_name}",
        "position": position,
        "offset_from_end": payload.offset_from_end,
        "stored_filename": None,
    }

    # ส่งเข้า ComfyUI input เพื่อให้ node LoadImage ใช้ต่อได้ทันที
    if payload.upload_to_comfyui:
        target_name = f"chain_{video_file.stem[:8]}_{suffix}_{_fx_uuid.uuid4().hex[:8]}.jpg"

        if _fx_config.COMFYUI_IS_REMOTE:
            try:
                data = frame_path.read_bytes()
                up = _fx_comfy.upload_image_bytes(target_name, data, "image/jpeg")
                name = up.get("name") or target_name
                sub = up.get("subfolder") or ""
                response["stored_filename"] = f"{sub}/{name}" if sub else name
            except _fx_comfy.ComfyUIError as exc:
                print(f"[media] ไม่สามารถอัปโหลดรูปเข้า ComfyUI remote: {exc}")
                response["stored_filename"] = None
                response["warning"] = (
                    "ComfyUI remote ไม่มี endpoint /upload/image — "
                    "รูปถูกบันทึกใน outputs/frames/ แต่ไม่ได้ส่งเข้า ComfyUI"
                )
        else:
            try:
                input_dir = _fx_config.COMFYUI_INPUT_DIR
                input_dir.mkdir(parents=True, exist_ok=True)
                _fx_shutil.copy2(frame_path, input_dir / target_name)
                response["stored_filename"] = target_name
            except OSError as exc:
                print(f"[media] ไม่สามารถ copy รูปเข้า ComfyUI input: {exc}")
                response["stored_filename"] = None
                response["warning"] = f"ไม่สามารถ copy รูปเข้า ComfyUI input: {exc}"

    return response


# ========================================
# POST /api/media/concat
# ========================================

class ConcatPayload(_FxBaseModel):
    paths: list[str]          # เรียงลำดับ เช่น ["videos/a.mp4", "videos/b.mp4"]
    title: str | None = None  # ชื่อคลิปผลลัพธ์ (ไม่บังคับ)


@router.post("/concat", summary="รวมหลายคลิปเป็นไฟล์เดียวด้วย ffmpeg")
def concat_videos_endpoint(payload: ConcatPayload) -> dict:
    if not payload.paths or len(payload.paths) < 2:
        raise _MediaHTTPException(400, detail="ต้องเลือกอย่างน้อย 2 คลิป")

    if len(payload.paths) > 20:
        raise _MediaHTTPException(400, detail="รวมได้สูงสุด 20 คลิปต่อครั้ง")

    outputs_root = _media_config.OUTPUTS_DIR.resolve()
    resolved: list = []

    for raw in payload.paths:
        clean = str(raw or "").strip().replace("\\", "/").lstrip("/")
        rel = _MediaPath(clean)

        if not clean or ".." in rel.parts or not rel.parts or rel.parts[0] != "videos":
            raise _MediaHTTPException(400, detail=f"path ไม่ถูกต้อง: {raw}")

        target = (outputs_root / rel).resolve()
        if not target.is_relative_to(outputs_root) or not target.is_file():
            raise _MediaHTTPException(404, detail=f"ไม่พบไฟล์วิดีโอ: {raw}")

        resolved.append(target)

    stamp = _fx_datetime.now().strftime("%Y%m%d-%H%M%S")
    name = f"merged_{stamp}_{_fx_uuid.uuid4().hex[:6]}.mp4"
    destination = outputs_root / "videos" / name

    result = _fx_media.concat_videos(resolved, destination)

    if not result.get("ok"):
        raise _MediaHTTPException(500, detail=result.get("error") or "รวมคลิปไม่สำเร็จ")

    thumbs_dir = outputs_root / "thumbnails"
    thumbs_dir.mkdir(parents=True, exist_ok=True)
    thumb_dest = thumbs_dir / f"{destination.stem}.jpg"

    meta: dict = {}
    try:
        meta = _fx_media.process_video_outputs(
            video_path=destination,
            thumbnail_path=thumb_dest,
        ) or {}
    except Exception as exc:
        print(f"[media] สร้าง thumbnail สำหรับคลิปรวมไม่สำเร็จ: {exc}")

    return {
        "status": "ok",
        "video_path": f"videos/{destination.name}",
        "thumbnail_path": f"thumbnails/{thumb_dest.name}" if thumb_dest.exists() else None,
        "duration": meta.get("duration"),
        "mode": result.get("mode"),
    }


# ========================================
# Frame management (list / batch delete / send to ComfyUI)
# ========================================

_FRAME_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}


def _parse_frame_name(stem: str) -> tuple[str, str, int]:
    """แยก (source_id, position, offset) จากชื่อไฟล์เฟรม"""
    if stem.endswith("_first"):
        return stem[: -len("_first")], "first", 0
    idx = stem.rfind("_last_m")
    if idx >= 0:
        try:
            offset = int(stem[idx + len("_last_m"):])
        except ValueError:
            offset = 0
        return stem[:idx], "last", offset
    if stem.endswith("_last"):
        return stem[: -len("_last")], "last", 0
    return stem, "last", 0


@router.post("/frames/list", summary="รายการเฟรมทั้งหมดใน outputs/frames")
def list_frames() -> dict:
    frames_dir = _media_config.OUTPUTS_DIR / "frames"
    items: list[dict] = []

    if frames_dir.exists() and frames_dir.is_dir():
        files = [
            f for f in frames_dir.iterdir()
            if f.is_file() and f.suffix.lower() in _FRAME_EXTENSIONS
        ]
        files.sort(key=lambda p: p.stat().st_mtime, reverse=True)

        for f in files:
            stat = f.stat()
            source_id, position, offset = _parse_frame_name(f.stem)
            items.append({
                "path": f"frames/{f.name}",
                "filename": f.name,
                "source_id": source_id,
                "position": position,
                "offset_from_end": offset,
                "size_bytes": stat.st_size,
                "size_kb": round(stat.st_size / 1024, 1),
                "modified_at": _fx_datetime.fromtimestamp(stat.st_mtime).isoformat(),
            })

    total = sum(i["size_bytes"] for i in items)
    return {
        "count": len(items),
        "total_size_mb": round(total / (1024 * 1024), 2),
        "frames": items,
    }


class DeleteFramesPayload(_FxBaseModel):
    paths: list[str]


@router.post("/frames/delete-batch", summary="ลบเฟรมหลายไฟล์พร้อมกัน")
def delete_frames_batch(payload: DeleteFramesPayload) -> dict:
    if not payload.paths:
        raise _MediaHTTPException(400, detail="ไม่มีรายการเฟรมที่ส่งมา")

    outputs_root = _media_config.OUTPUTS_DIR.resolve()
    deleted: list[str] = []
    failed: list[str] = []

    for raw in payload.paths:
        clean = str(raw or "").strip().replace("\\", "/").lstrip("/")
        rel = _MediaPath(clean)

        if not clean or ".." in rel.parts or not rel.parts or rel.parts[0] != "frames":
            failed.append(raw)
            continue

        target = (outputs_root / rel).resolve()
        if not target.is_relative_to(outputs_root) or not target.is_file():
            failed.append(raw)
            continue

        try:
            target.unlink()
            deleted.append(clean)
        except OSError:
            failed.append(raw)

    return {"deleted": deleted, "failed": failed, "count": len(deleted)}


class SendFramePayload(_FxBaseModel):
    path: str


@router.post("/frames/send-to-comfyui", summary="ส่งเฟรมเข้า ComfyUI input ซ้ำ")
def send_frame_to_comfyui(payload: SendFramePayload) -> dict:
    clean = str(payload.path or "").strip().replace("\\", "/").lstrip("/")
    rel = _MediaPath(clean)

    if not clean or ".." in rel.parts or not rel.parts or rel.parts[0] != "frames":
        raise _MediaHTTPException(400, detail="path ไม่ถูกต้อง (ต้องอยู่ใน frames/)")

    outputs_root = _media_config.OUTPUTS_DIR.resolve()
    target = (outputs_root / rel).resolve()

    if not target.is_relative_to(outputs_root) or not target.is_file():
        raise _MediaHTTPException(404, detail=f"ไม่พบไฟล์เฟรม: {clean}")

    data = target.read_bytes()
    target_name = f"chain_{target.stem}_{_fx_uuid.uuid4().hex[:8]}{target.suffix.lower()}"

    if _fx_config.COMFYUI_IS_REMOTE:
        try:
            up = _fx_comfy.upload_image_bytes(target_name, data, "image/jpeg")
            name = up.get("name") or target_name
            sub = up.get("subfolder") or ""
            return {"stored_filename": f"{sub}/{name}" if sub else name}
        except _fx_comfy.ComfyUIError as exc:
            return {"stored_filename": None, "warning": f"ส่งเข้า ComfyUI remote ไม่สำเร็จ: {exc}"}

    input_dir = _fx_config.COMFYUI_INPUT_DIR
    input_dir.mkdir(parents=True, exist_ok=True)
    _fx_shutil.copy2(target, input_dir / target_name)
    return {"stored_filename": target_name}


# ========================================
# Audio assets (เพลง/เสียงประกอบสำหรับหน้าตัดต่อ)
# ========================================

_RT_AUDIO_EXT = {".mp3", ".wav", ".flac", ".ogg", ".m4a", ".aac"}


@router.post("/upload-audio", summary="อัปโหลดเพลง/เสียงประกอบเข้า outputs/audio")
async def upload_audio(file: _rtUploadFile = _rtFile(...)) -> dict:
    original = file.filename or "audio"
    ext = Path(original).suffix.lower()
    if ext not in _RT_AUDIO_EXT:
        raise _MediaHTTPException(400, detail=f"นามสกุลเสียงไม่รองรับ: {ext}")

    audio_dir = _media_config.OUTPUTS_DIR / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)

    stem = Path(original).stem[:60] or "audio"
    name = f"{stem}_{_fx_uuid.uuid4().hex[:8]}{ext}"
    dest = audio_dir / name

    total = 0
    limit = _media_config.UPLOAD_MAX_FILE_SIZE_BYTES
    try:
        with dest.open("wb") as out:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    raise ValueError("ไฟล์ใหญ่เกินกำหนด")
                out.write(chunk)
    except ValueError as exc:
        dest.unlink(missing_ok=True)
        raise _MediaHTTPException(413, detail=str(exc)) from exc
    except OSError as exc:
        dest.unlink(missing_ok=True)
        raise _MediaHTTPException(500, detail=f"บันทึกไม่สำเร็จ: {exc}") from exc

    if total == 0:
        dest.unlink(missing_ok=True)
        raise _MediaHTTPException(400, detail="ไฟล์ว่างเปล่า")

    info = _rt_probe(dest)
    return {
        "status": "ok",
        "path": f"audio/{name}",
        "name": original,
        "duration": info["duration"],
        "size_bytes": total,
    }


@router.get("/audio/list", summary="รายการเพลง/เสียงประกอบทั้งหมด")
def list_audio() -> dict:
    audio_dir = _media_config.OUTPUTS_DIR / "audio"
    items: list[dict] = []
    if audio_dir.exists():
        files = [f for f in audio_dir.iterdir() if f.is_file() and f.suffix.lower() in _RT_AUDIO_EXT]
        files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        for f in files:
            st = f.stat()
            items.append({
                "path": f"audio/{f.name}",
                "name": f.stem,
                "duration": _rt_probe(f)["duration"],
                "size_bytes": st.st_size,
                "modified_at": _fx_datetime.fromtimestamp(st.st_mtime).isoformat(),
            })
    return {"count": len(items), "audio": items}

# ========================================
# Fonts (Google Fonts) + ASS builder
# ========================================

_FONTS_DIR = _media_config.FONTS_DIR
_FONTS_DIR.mkdir(parents=True, exist_ok=True)

_FONT_DEFAULTS = [
    "Noto Sans Thai", "Sarabun", "Kanit", "Prompt",
    "Roboto", "Open Sans", "Montserrat", "Oswald",
    "Bebas Neue", "Anton", "Playfair Display",
    "Pacifico", "Lobster", "Dancing Script", "Caveat",
]

_FONT_DL_LOCK = _rt_thread.Lock()
_FONT_DL_INFLIGHT: set[str] = set()


def _slug(name: str) -> str:
    return _rt_re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_").lower()


def _font_files_for(family: str) -> list[Path]:
    slug = _slug(family)
    return sorted(_FONTS_DIR.glob(f"{slug}-*.ttf")) + sorted(_FONTS_DIR.glob(f"{slug}-*.otf"))


def _queue_font_download(family: str) -> None:
    """
    ดาวนโ์หลด fonnต์จาก Google Fonts แบบ fallback

    เหตุตอ้ง fallback:
    - บาง family ไม่มี italic เช่น Noto Sans Thai
    - บาง family ไม่มี weight 700
    - การ encode ชื่อฟอนต์ตอ้งใช้ + สำหรับ space
    """
    with _FONT_DL_LOCK:
        if family in _FONT_DL_INFLIGHT or _font_files_for(family):
            return
        _FONT_DL_INFLIGHT.add(family)

    def _work():
        try:
            q = _rt_up.quote_plus(family)

            attempts = [
                # try full first
                f"https://fonts.googleapis.com/css2?family={q}:wght@400;700&ital@0;1&display=swap",
                # fallback: no italic
                f"https://fonts.googleapis.com/css2?family={q}:wght@400;700&display=swap",
                # fallback: only regular
                f"https://fonts.googleapis.com/css2?family={q}:wght@400&display=swap",
                # fallback: default family only
                f"https://fonts.googleapis.com/css2?family={q}&display=swap",
                # legacy fallback
                f"https://fonts.googleapis.com/css?family={q}:400,700&display=swap",
                f"https://fonts.googleapis.com/css?family={q}:400&display=swap",
            ]

            css = ""
            used_url = ""

            for url in attempts:
                try:
                    req = _rt_url.Request(url, headers={"User-Agent": "curl/8.0"})
                    with _rt_url.urlopen(req, timeout=30) as r:
                        css = r.read().decode("utf-8", "replace")
                    if "url(" in css:
                        used_url = url
                        break
                except _rt_url.HTTPError as exc:
                    print(f"[fonts] {family} attempt HTTP {exc.code}: {url}")
                except Exception as exc:
                    print(f"[fonts] {family} attempt error: {exc}")

            if not css:
                print(f"[fonts] {family} ทุก attempt ล้มเหลว")
                return

            urls = _rt_re.findall(
                r"url\((https://fonts\.gstatic\.com/[^)]+\.(?:ttf|otf))\)",
                css
            )

            if not urls:
                print(f"[fonts] {family} ไมพบ ttf/otf ใน CSS จาก {used_url}")
                return

            slug = _slug(family)

            for i, u in enumerate(dict.fromkeys(urls)):
                ext = ".otf" if u.endswith(".otf") else ".ttf"
                dest = _FONTS_DIR / f"{slug}-{i}{ext}"
                if dest.exists():
                    continue

                req2 = _rt_url.Request(u, headers={"User-Agent": "curl/8.0"})
                with _rt_url.urlopen(req2, timeout=60) as rr, dest.open("wb") as wf:
                    wf.write(rr.read())

            print(f"[fonts] โหลดสำเร็จ {family} ({len(urls)} ไฟล์) จาก {used_url}")

        except Exception as exc:
            print(f"[fonts] โหลด {family} ล้มเหลว: {exc}")
        finally:
            with _FONT_DL_LOCK:
                _FONT_DL_INFLIGHT.discard(family)

    _rt_thread.Thread(target=_work, daemon=True).start()


@router.get("/fonts", summary="รายชื่อฟอนต์ที่ cache ไว ้ +เริ่มโหลดชุดเริ่มต้น")
def fonts_list() -> dict:
    for fam in _FONT_DEFAULTS:
        _queue_font_download(fam)
    families = sorted({p.name.split("-")[0].replace("_", " ") for p in _FONTS_DIR.iterdir()
                       if p.is_file() and p.suffix.lower() in (".ttf", ".otf")})
    return {"families": families, "fonts_dir": str(_FONTS_DIR)}


@router.post("/fonts/ensure", summary="บังคับโหลดฟอนต์ family ใหม่")
def fonts_ensure(payload: dict) -> dict:
    fam = str((payload or {}).get("family") or "").strip()
    if not fam:
        raise _MediaHTTPException(400, detail="ต ้ องม ี family")
    _queue_font_download(fam)
    return {"queued": True, "family": fam, "ready": bool(_font_files_for(fam))}


# ---- ASS helpers ----

def _hex_to_ass(h: str, alpha: int = 0) -> str:
    """#RRGGBB → &HAABBGGRR (alpha 00=ท ึ บ, FF=โปล ่ง)"""
    h = (h or "#ffffff").lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    try:
        r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    except ValueError:
        r = g = b = 255
    return f"&H{alpha:02X}{b:02X}{g:02X}{r:02X}"


def _ass_time(s: float) -> str:
    s = max(0.0, float(s))
    h = int(s // 3600)
    m = int((s % 3600) // 60)
    sec = s % 60
    return f"{h}:{m:02d}:{sec:05.2f}"


def _ass_escape(text: str) -> str:
    t = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    t = t.replace("\\", "\\\\")   # กัน \ ถูกมองเป็น escape char ของ ASS
    t = t.replace("\n", "\\N")
    t = t.replace("{", "[").replace("}", "]")
    return t


def _clampf(v: float, a: float, b: float) -> float:
    return min(b, max(a, v))

def _ff_filter_path(p: Path | str) -> str:
    path = Path(p).resolve()
    backend_dir = config.BACKEND_DIR.resolve()
    
    try:
        rel = path.relative_to(backend_dir)
        s = str(rel).replace("\\", "/")
    except ValueError:
        try:
            rel = os.path.relpath(path, backend_dir)
            s = str(rel).replace("\\", "/")
        except (ValueError, TypeError):
            s = str(path).replace("\\", "/")
            s = s.replace(":", r"\:")   # fallback: ถ้าเป็น absolute path ต้อง escape colon
    
    # escape single quote (ถ้ามี)
    s = s.replace("'", r"'\''")
    
    # quote เผื่อ path มี space หรือ special chars
    return f"'{s}'"


def _build_ass(texts: list, W: int, H: int, total_dur: float) -> str:
    """สร้างเนื้อไฟล์ .ass จาก text overlays"""
    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        f"PlayResX: {W}",
        f"PlayResY: {H}",
        "ScaledBorderAndShadow: yes",
        "WrapStyle: 0",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, "
        "BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, "
        "BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    ]
    for i, tx in enumerate(texts):
        name = f"T{i}"
        size = max(8, int(round(float(tx.get("size") or 48))))
        size = int(round(size * (W / 1280.0)))
        primary = _hex_to_ass(tx.get("color", "#ffffff"), int(tx.get("alpha", 0) or 0))
        outline = _hex_to_ass(tx.get("outline_color", "#000000"), 0)
        back = _hex_to_ass(tx.get("shadow_color", "#000000"), 128)
        bold = -1 if tx.get("bold") else 0
        italic = -1 if tx.get("italic") else 0
        under = -1 if tx.get("underline") else 0
        ow = max(0, int(tx.get("outline_w", 2) or 0))
        sh = max(0, int(tx.get("shadow", 0) or 0))
        family = tx.get("font") or "Noto Sans Thai"
        lines.append(
            f"Style: {name},{family},{size},{primary},{primary},{outline},{back},"
            f"{bold},{italic},{under},0,100,100,0,0,1,{ow},{sh},5,10,10,10,1"
        )

    lines += ["", "[Events]",
              "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"]

    for i, tx in enumerate(texts):
        start = _clampf(float(tx.get("in") or 0), 0, total_dur)
        end = _clampf(float(tx.get("out") or total_dur), start + 0.05, total_dur)
        x = int(round(_clampf(float(tx.get("x") or 0.5), 0, 1) * W))
        y = int(round(_clampf(float(tx.get("y") or 0.5), 0, 1) * H))
        fi = int(max(0, float(tx.get("fade_in") or 0)) * 1000)
        fo = int(max(0, float(tx.get("fade_out") or 0)) * 1000)
        tag = f"{{\\pos({x},{y})"
        if fi or fo:
            tag += f"\\fad({fi},{fo})"
        tag += "}"
        text = _ass_escape(tx.get("text") or "")
        lines.append(
            f"Dialogue: 0,{_ass_time(start)},{_ass_time(end)},T{i},,0,0,0,,{tag}{text}"
        )
    return "\n".join(lines) + "\n"

# ========================================
# POST /api/media/upload-media
# import แบบ Premiere
# ========================================

_RT_VIDEO_EXT = {".mp4", ".webm", ".mov", ".mkv", ".avi"}
_RT_IMAGE_EXT = {".jpg", ".jpeg", ".png", ".webp"}
_RT_STILL_SECONDS = 3.0


async def _save_upload_to(f: _rtUploadFile, dest: Path, limit: int) -> int:
    """
    เขียน UploadFile ลง Path อย่างปลอดภัย + จำกัดขนาด
    ถ้าล้มเหลวจะลบไฟลล์ชั่วคราวให้อัตโนมัติ
    """
    total = 0
    try:
        with dest.open("wb") as out:
            while True:
                chunk = await f.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    raise ValueError("ไฟล์ใหญ่เกินกำหนด")
                out.write(chunk)
    except ValueError:
        dest.unlink(missing_ok=True)
        raise
    except OSError:
        dest.unlink(missing_ok=True)
        raise

    if total == 0:
        dest.unlink(missing_ok=True)
        raise ValueError("ไฟลล์วางเปล่า")

    return total


@router.post("/upload-media", summary="อัปโหลด Media ครบทุกชนิด (วิดีโอ/รูป/เสียง)")
async def upload_media(files: list[_rtUploadFile] = _rtFile(...)) -> dict:
    """
    อัปโหลดหลายไฟล์พร้อมกันแลวจัดกลุ่มตามชนิดอัตโนมัติ
    - วิดีโอ  -> outputs/videos/ + thumbnail + duration จริง
    - รูป     -> แปลงเป็น still clip 3 วิ (mp4) เข้า outputs/videos/
    - เสียง   -> outputs/audio/ + duration

    Returns:
        { imported: [...], skipped: [...], count: int }
    """
    if not files:
        raise _MediaHTTPException(400, detail="ไมมีไฟล์ที่ส่งมา")
    if len(files) > 10:
        raise _MediaHTTPException(400, detail="อัปโหลดได้สูงสุด 10 ไฟล์ต่อครั้ง")

    outputs_root = _media_config.OUTPUTS_DIR
    videos_dir = outputs_root / "videos"
    audio_dir = outputs_root / "audio"
    thumbs_dir = outputs_root / "thumbnails"
    videos_dir.mkdir(parents=True, exist_ok=True)
    audio_dir.mkdir(parents=True, exist_ok=True)
    thumbs_dir.mkdir(parents=True, exist_ok=True)

    imported: list[dict] = []
    skipped: list[dict] = []
    limit = _media_config.UPLOAD_MAX_FILE_SIZE_BYTES

    for f in files:
        original = f.filename or "media"
        ext = Path(original).suffix.lower()
        stem = Path(original).stem[:60] or "media"
        uid8 = _fx_uuid.uuid4().hex[:8]

        raw_path: Path | None = None
        dest: Path | None = None
        kind: str | None = None

        if ext in _RT_VIDEO_EXT:
            kind = "video"
            dest = videos_dir / f"{stem}_{uid8}{ext}"
        elif ext in _RT_IMAGE_EXT:
            kind = "image"
            raw_path = videos_dir / f"{stem}_{uid8}{ext}"
            dest = videos_dir / f"{stem}_{uid8}_still.mp4"
        elif ext in _RT_AUDIO_EXT:
            kind = "audio"
            dest = audio_dir / f"{stem}_{uid8}{ext}"
        else:
            skipped.append({"name": original, "reason": f"นามสกุลไม่รองรับ: {ext}"})
            continue

        try:
            await _save_upload_to(f, raw_path or dest, limit)
        except (ValueError, OSError) as exc:
            skipped.append({"name": original, "reason": str(exc)})
            continue

        try:
            if kind == "image":
                r = _rt_sub.run(
                    [
                        _FFMPEG, "-y", "-loglevel", "error",
                        "-loop", "1",
                        "-framerate", "30",
                        "-t", str(_RT_STILL_SECONDS),
                        "-i", str(raw_path),
                        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
                        "-c:v", "libx264",
                        "-pix_fmt", "yuv420p",
                        "-crf", "18",
                        str(dest),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
                if r.returncode != 0:
                    raise RuntimeError((r.stderr or r.stdout or "ffmpeg image->mp4 ลมเหลว")[-300:])

                thumb_path = thumbs_dir / f"{dest.stem}.jpg"
                try:
                    _rt_sub.run(
                        [
                            _FFMPEG, "-y", "-loglevel", "error",
                            "-i", str(raw_path),
                            "-frames:v", "1",
                            "-q:v", "3",
                            str(thumb_path),
                        ],
                        capture_output=True,
                        text=True,
                        timeout=30,
                    )
                except Exception as exc:
                    print(f"[media] thumbnail จากรูป import ไมสำเร็จ: {exc}")

                if not thumb_path.exists():
                    try:
                        _fx_media.process_video_outputs(
                            video_path=dest,
                            thumbnail_path=thumb_path,
                        )
                    except Exception as exc:
                        print(f"[media] fallback thumbnail still clip ไมสำเร็จ: {exc}")

                # ลบรูปชั่ วคราว
                if raw_path:
                    raw_path.unlink(missing_ok=True)

                duration = _RT_STILL_SECONDS
                thumbnail_rel = f"thumbnails/{thumb_path.name}" if thumb_path.exists() else None
                rel_path = f"videos/{dest.name}"

            elif kind == "video":
                thumb_path = thumbs_dir / f"{dest.stem}.jpg"
                meta: dict = {}
                try:
                    meta = _fx_media.process_video_outputs(
                        video_path=dest,
                        thumbnail_path=thumb_path,
                    ) or {}
                except Exception as exc:
                    print(f"[media] thumbnail วิดีโอ import ไมสำเร็จ: {exc}")

                duration = float(meta.get("duration") or 0) or _rt_probe(dest)["duration"] or None
                thumbnail_rel = f"thumbnails/{thumb_path.name}" if thumb_path.exists() else None
                rel_path = f"videos/{dest.name}"

            else:  # audio
                duration = _rt_probe(dest)["duration"] or None
                thumbnail_rel = None
                rel_path = f"audio/{dest.name}"

            imported.append({
                "type": kind,
                "path": rel_path,
                "name": stem,
                "duration": duration,
                "thumbnail_path": thumbnail_rel,
            })

        except Exception as exc:
            if raw_path:
                raw_path.unlink(missing_ok=True)
            if dest:
                dest.unlink(missing_ok=True)
            skipped.append({"name": original, "reason": str(exc)[:300]})

    return {"imported": imported, "skipped": skipped, "count": len(imported)}

@router.get("/encoder-status", summary="ตรวจว่า GPU NVENC ใช้ได้ไหม")
def encoder_status() -> dict:
    """
    ทดสอบ h264_nvenc โดยรัน ffmpeg สั้น ๆ 1 เฟรม
    คืน { gpu: bool, reason: str }
    """
    try:
        r = _rt_sub.run(
            [_FFMPEG, "-hide_banner", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=0.1",
             "-c:v", "h264_nvenc", "-f", "null", "-"],
            capture_output=True, text=True, timeout=20,
        )
        if r.returncode == 0:
            return {"gpu": True, "reason": "h264_nvenc พร้อมใช้"}
        err = (r.stderr or "").lower()
        if "not supported" in err or "unknown encoder" in err:
            return {"gpu": False, "reason": "ffmpeg build นี้ไม่มี h264_nvenc"}
        if "cuda" in err or "nvenc" in err or "driver" in err:
            return {"gpu": False, "reason": "ตรวจไม่พบ GPU NVIDIA / driver ไม่พร้อม"}
        return {"gpu": False, "reason": (r.stderr or "ไม่ทราบสาเหตุ")[-200:]}
    except _rt_sub.TimeoutExpired:
        return {"gpu": False, "reason": "ทดสอบ timeout"}
    except Exception as exc:
        return {"gpu": False, "reason": str(exc)[:200]}


# ========================================
# Render job registry (ยกเลิกงานเรนเดอร์ได้)
# ========================================

_RT_JOBS: dict[str, dict] = {}
_RT_LOCK = _rt_thread.Lock()


def _rt_set(job_id: str, **kw) -> None:
    with _RT_LOCK:
        job = _RT_JOBS.get(job_id)
        if job is not None:
            job.update(kw)


def _rt_get(job_id: str) -> dict | None:
    with _RT_LOCK:
        job = _RT_JOBS.get(job_id)
        return dict(job) if job is not None else None


@router.get("/render-timeline/{job_id}", summary="สถานะงานเรนเดอร์")
def render_timeline_status(job_id: str) -> dict:
    job = _rt_get(job_id)
    if job is None:
        raise _MediaHTTPException(404, detail="ไม่พบงานเรนเดอร์")
    return {"status": job["status"], "result": job["result"], "error": job["error"]}


@router.post("/render-timeline/{job_id}/cancel", summary="ยกเลิกงานเรนเดอร์")
def render_timeline_cancel(job_id: str) -> dict:
    job = _rt_get(job_id)
    if job is None:
        raise _MediaHTTPException(404, detail="ไม่พบงานเรนเดอร์")
    _rt_set(job_id, cancel=True)
    proc = job.get("proc")
    if proc is not None and proc.poll() is None:
        try:
            proc.kill()
        except OSError:
            pass
    try:
        from app.services import smooth_service
        smooth_service.kill_current()
    except Exception:
        pass
    return {"status": "cancelling", "job_id": job_id}


# ========================================
# CATCH-ALL — ต้องอยู่ท้ายไฟล์เสมอ
# ========================================
# ห้ามย้ายขึ้นด้านบนเด็ดขาด ไม่งั้นมันจะกลืน GET path อื่นทั้งหมด
# (เช่น /interpolate/status จะโดนมองเป็น file_type="interpolate")

@router.get("/{file_type}/{filename}", summary="เปิดดูไฟล์สื่อจาก outputs")
def get_media(file_type: str, filename: str) -> FileResponse:
    """
    Serve ไฟล์จาก outputs/videos หรือ outputs/thumbnails
    """
    if file_type not in ALLOWED_MEDIA_TYPES:
        raise HTTPException(
            status_code=400,
            detail="file_type ต้องเป็น videos, thumbnails หรือ audio เท่านั้น",
        )

    base_dir = ALLOWED_MEDIA_TYPES[file_type].resolve()
    safe_name = Path(filename).name
    target = (base_dir / safe_name).resolve()

    try:
        if not target.is_relative_to(base_dir):
            raise HTTPException(status_code=403, detail="เส้นทางไฟล์ไม่ปลอดภัย")
    except AttributeError:
        if base_dir not in target.parents and target != base_dir:
            raise HTTPException(status_code=403, detail="เส้นทางไฟล์ไม่ปลอดภัย")

    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="ไม่พบไฟล์สื่อ")

    return FileResponse(target)

# ========================================
# POST /api/media/render-timeline
# ตัดต่อตามไทม์ไลน์จากหน้าเว็บ (trim/speed/volume/fade + concat)
# ========================================


class RenderClip(_FxBaseModel):
    path: str
    start: float = 0
    end: float | None = None
    speed: float = 1
    volume: float = 1
    fade_in: float = 0
    fade_out: float = 0
    crop_x: float = 0
    crop_y: float = 0
    crop_w: float = 1
    crop_h: float = 1


class RenderAudio(_FxBaseModel):
    path: str
    start: float = 0
    trim_in: float = 0
    trim_out: float | None = None
    volume: float = 1
    fade_in: float = 0
    fade_out: float = 0


class RenderText(_FxBaseModel):
    text: str
    font: str = "Noto Sans Thai"
    size: float = 48
    color: str = "#ffffff"
    bold: bool = False
    italic: bool = False
    underline: bool = False
    outline_w: int = 2
    shadow: int = 0
    outline_color: str = "#000000"
    shadow_color: str = "#000000"
    alpha: int = 0
    x: float = 0.5
    y: float = 0.5
    in_: float = 0
    out: float | None = None
    fade_in: float = 0
    fade_out: float = 0

    model_config = {"populate_by_name": True}

    @classmethod
    def _norm(cls, data):
        if isinstance(data, dict) and "in" in data:
            data = dict(data)
            data["in_"] = data.pop("in")
        return data


class RenderOverlay(_FxBaseModel):
    path: str
    offset: float = 0
    start: float = 0
    end: float | None = None
    speed: float = 1
    volume: float = 1
    fade_in: float = 0
    fade_out: float = 0
    x: float = 0.5
    y: float = 0.5
    scale: float = 0.4


class RenderTimelinePayload(_FxBaseModel):
    clips: list[RenderClip]
    audio: list[RenderAudio] = []
    texts: list[dict] = []
    overlays: list[RenderOverlay] = []
    video_volume: float = 1
    fps: int = 30
    crf: int = 20
    encoder: str = "cpu"
    interpolate_multiplier: int = 1
    title: str | None = None


def _rt_probe(path: Path) -> dict:
    r = _rt_sub.run(
        [_FFPROBE, "-v", "error",
         "-show_entries", "format=duration:stream=codec_type,width,height",
         "-of", "json", str(path)],
        capture_output=True, text=True, timeout=60,
    )
    data = _rt_json.loads(r.stdout or "{}")
    streams = data.get("streams") or []
    v = next((s for s in streams if s.get("codec_type") == "video"), {})
    return {
        "duration": float((data.get("format") or {}).get("duration") or 0),
        "has_audio": any(s.get("codec_type") == "audio" for s in streams),
        "width": int(v.get("width") or 1280),
        "height": int(v.get("height") or 720),
    }


@router.post("/render-timeline", summary="เรนเดอร์ไทม์ไลน์ตัดต่อจากหน้าเว็บ")
def render_timeline(payload: RenderTimelinePayload) -> dict:
    if not payload.clips or len(payload.clips) > 20:
        raise _MediaHTTPException(400, detail="ต้องมี 1-20 คลิปต่อไทม์ไลน์")

    outputs_root = _media_config.OUTPUTS_DIR.resolve()
    sources: list[tuple[Path, dict, RenderClip]] = []

    for c in payload.clips:
        clean = str(c.path or "").strip().replace("\\", "/").lstrip("/")
        rel = _MediaPath(clean)
        if not clean or ".." in rel.parts or not rel.parts or rel.parts[0] != "videos":
            raise _MediaHTTPException(400, detail=f"path ไม่ถูกต้อง: {c.path}")
        target = (outputs_root / rel).resolve()
        if not target.is_relative_to(outputs_root) or not target.is_file():
            raise _MediaHTTPException(404, detail=f"ไม่พบไฟล์: {clean}")
        sources.append((target, _rt_probe(target), c))

    W = sources[0][1]["width"]
    H = sources[0][1]["height"]
    fps = max(12, min(60, int(payload.fps)))
    crf = max(14, min(30, int(payload.crf)))

    cmd: list[str] = [_FFMPEG, "-y", "-loglevel", "error"]
    filters: list[str] = []
    concat_labels: list[str] = []
    null_idx = 0
    timeline_duration = 0.0

    for i, (path, info, c) in enumerate(sources):
        cmd += ["-i", str(path)]
        dur_src = info["duration"] or 0
        # ปัด trim ให้ตรง frame boundary ของ export fps (กันกระตุกที่รอยต่อ)
        frame = 1.0 / fps
        start = max(0.0, round(float(c.start) / frame) * frame)
        end = float(c.end) if c.end is not None else dur_src
        end = min(end, dur_src) if dur_src else end
        end = round(end / frame) * frame
        if end - start < 0.05:
            raise _MediaHTTPException(400, detail=f"ช่วงตัดสั้นเกินไป: {c.path}")
        speed = max(0.5, min(2.0, float(c.speed)))
        seg = (end - start) / speed
        timeline_duration += seg
        fi = max(0.0, min(float(c.fade_in), seg / 2))
        fo = max(0.0, min(float(c.fade_out), seg / 2))
        vol = max(0.0, min(2.0, float(c.volume)))

        cx = max(0.0, min(0.95, float(c.crop_x)))
        cy = max(0.0, min(0.95, float(c.crop_y)))
        cw = max(0.05, min(1.0 - cx, float(c.crop_w)))
        ch = max(0.05, min(1.0 - cy, float(c.crop_h)))
        is_full = cx <= 0.001 and cy <= 0.001 and cw >= 0.999 and ch >= 0.999

        if is_full:
            scale_chain = (
                f"scale={W}:{H}:force_original_aspect_ratio=decrease,"
                f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2"
            )
        else:
            scale_chain = (
                f"crop=iw*{cw}:ih*{ch}:iw*{cx}:ih*{cy},"
                f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H}"
            )

        vparts = [
            f"[{i}:v]trim=start={start}:end={end}",
            f"setpts=(PTS-STARTPTS)/{speed}",
            f"fps={fps}:round=near",
            scale_chain,
            "setsar=1",
        ]
        if fi > 0.001:
            vparts.append(f"fade=t=in:st=0:d={fi}")
        if fo > 0.001:
            vparts.append(f"fade=t=out:st={max(0, seg - fo)}:d={fo}")
        filters.append(",".join(vparts) + f"[v{i}]")

        if info["has_audio"]:
            aparts = [
                f"[{i}:a]atrim=start={start}:end={end}",
                "asetpts=PTS-STARTPTS",
                f"atempo={speed}",
                f"volume={vol}",
            ]
            if fi > 0.001:
                aparts.append(f"afade=t=in:st=0:d={fi}")
            if fo > 0.001:
                aparts.append(f"afade=t=out:st={max(0, seg - fo)}:d={fo}")
            aparts.append("aresample=48000")
            filters.append(",".join(aparts) + f"[a{i}]")
        else:
            cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
            ai = len(sources) + null_idx
            null_idx += 1
            nparts = [
                f"[{ai}:a]atrim=0:{seg}",
                "asetpts=PTS-STARTPTS",
                f"volume={vol}",
            ]
            if fi > 0.001:
                nparts.append(f"afade=t=in:st=0:d={fi}")
            if fo > 0.001:
                nparts.append(f"afade=t=out:st={max(0, seg - fo)}:d={fo}")
            filters.append(",".join(nparts) + f"[a{i}]")

        concat_labels.append(f"[v{i}][a{i}]")

    n = len(sources)
    filters.append("".join(concat_labels) + f"concat=n={n}:v=1:a=1[vout][aout]")

    stamp = _fx_datetime.now().strftime("%Y%m%d-%H%M%S")
    name = f"edit_{stamp}_{_fx_uuid.uuid4().hex[:6]}.mp4"
    destination = outputs_root / "videos" / name

    # ---- Overlay tracks (แทรกวิดีโอ/รูปซ้อนทับ) ----
    video_map = "[vout]"
    overlay_audio_labels: list[str] = []
    overlay_input_count = 0
    for k, ov in enumerate(payload.overlays):
        clean = str(ov.path or "").strip().replace("\\", "/").lstrip("/")
        rel = _MediaPath(clean)
        if not clean or ".." in rel.parts or not rel.parts or rel.parts[0] != "videos":
            raise _MediaHTTPException(400, detail=f"path overlay ไม่ถูกต้อง: {ov.path}")
        target = (outputs_root / rel).resolve()
        if not target.is_relative_to(outputs_root) or not target.is_file():
            raise _MediaHTTPException(404, detail=f"ไม่พบไฟล์ overlay: {clean}")
        info = _rt_probe(target)
        cmd += ["-i", str(target)]
        oi = len(sources) + null_idx + overlay_input_count
        overlay_input_count += 1

        dur_src = info["duration"] or 0
        frame = 1.0 / fps
        o_start = max(0.0, round(float(ov.start) / frame) * frame)
        o_end = float(ov.end) if ov.end is not None else dur_src
        o_end = min(o_end, dur_src) if dur_src else o_end
        o_end = round(o_end / frame) * frame
        if o_end - o_start < 0.05:
            raise _MediaHTTPException(400, detail=f"ช่วง overlay สั้นเกินไป: {ov.path}")
        o_speed = max(0.5, min(2.0, float(ov.speed)))
        o_seg = (o_end - o_start) / o_speed
        o_off = max(0.0, float(ov.offset))
        o_fi = max(0.0, min(float(ov.fade_in), o_seg / 2))
        o_fo = max(0.0, min(float(ov.fade_out), o_seg / 2))
        o_vol = max(0.0, min(2.0, float(ov.volume)))
        o_scale = max(0.05, min(1.5, float(ov.scale)))
        o_x = max(0.0, min(1.0, float(ov.x)))
        o_y = max(0.0, min(1.0, float(ov.y)))
        scale_w = max(2, int(round(W * o_scale / 2)) * 2)

        ov_parts = [
            f"[{oi}:v]trim=start={o_start}:end={o_end}",
            f"setpts=(PTS-STARTPTS)/{o_speed}",
            f"fps={fps}:round=near",
            f"scale={scale_w}:-2",
            "setsar=1",
            "format=yuva420p",
        ]
        if o_fi > 0.001:
            ov_parts.append(f"fade=t=in:st=0:d={o_fi}:alpha=1")
        if o_fo > 0.001:
            ov_parts.append(f"fade=t=out:st={max(0, o_seg - o_fo)}:d={o_fo}:alpha=1")
        filters.append(",".join(ov_parts) + f"[ov{k}]")
        filters.append(
            f"{video_map}[ov{k}]overlay=x={o_x}*main_w-overlay_w/2:y={o_y}*main_h-overlay_h/2:"
            f"enable='between(t,{o_off},{o_off + o_seg})'[vx{k}]"
        )
        video_map = f"[vx{k}]"

        if info["has_audio"]:
            oa_parts = [
                f"[{oi}:a]atrim=start={o_start}:end={o_end}",
                "asetpts=PTS-STARTPTS",
                f"atempo={o_speed}",
                f"volume={o_vol}",
            ]
            if o_fi > 0.001:
                oa_parts.append(f"afade=t=in:st=0:d={o_fi}")
            if o_fo > 0.001:
                oa_parts.append(f"afade=t=out:st={max(0, o_seg - o_fo)}:d={o_fo}")
            oa_parts.append(f"adelay={int(o_off * 1000)}:all=1")
            oa_parts.append("aresample=48000")
            filters.append(",".join(oa_parts) + f"[oa{k}]")
            overlay_audio_labels.append(f"[oa{k}]")

    # ---- Text overlays ผ่าน ASS ----
    ass_tmp: Path | None = None
    if payload.texts:
        norm_texts = []
        for t in payload.texts:
            d = RenderText._norm(t)
            try:
                rt = RenderText(**d)
            except Exception:
                continue
            norm_texts.append({
                "text": rt.text, "font": rt.font, "size": rt.size, "color": rt.color,
                "bold": rt.bold, "italic": rt.italic, "underline": rt.underline,
                "outline_w": rt.outline_w, "shadow": rt.shadow,
                "outline_color": rt.outline_color, "shadow_color": rt.shadow_color,
                "alpha": rt.alpha, "x": rt.x, "y": rt.y,
                "in": rt.in_, "out": rt.out, "fade_in": rt.fade_in, "fade_out": rt.fade_out,
            })
        if norm_texts:
            total_dur = timeline_duration
            ass_content = _build_ass(norm_texts, W, H, total_dur)
            destination.parent.mkdir(parents=True, exist_ok=True)
            ass_tmp = destination.with_suffix(".ass")
            ass_tmp.write_text(ass_content, encoding="utf-8")

            has_fonts = any(_FONTS_DIR.glob("*.ttf")) or any(_FONTS_DIR.glob("*.otf"))
            ass_opt = f"ass={_ff_filter_path(ass_tmp)}"
            if has_fonts:
                ass_opt += f":fontsdir={_ff_filter_path(_FONTS_DIR)}"
            filters.append(f"{video_map}{ass_opt}[vfin]")   # ← ใช้ video_map
            video_map = "[vfin]"                            # ← เพิ่มบรรทัดนี้!

    vv = max(0.0, min(2.0, float(payload.video_volume)))
    filters.append(f"[aout]volume={vv}[va]")

    mix_labels = ["[va]"] + overlay_audio_labels
    audio_idx = len(sources) + null_idx + overlay_input_count
    for j, a in enumerate(payload.audio):
        clean = str(a.path or "").strip().replace("\\", "/").lstrip("/")
        rel = _MediaPath(clean)
        if not clean or ".." in rel.parts or not rel.parts or rel.parts[0] != "audio":
            raise _MediaHTTPException(400, detail=f"path เสียงไม่ถูกต้อง: {a.path}")
        target = (outputs_root / rel).resolve()
        if not target.is_relative_to(outputs_root) or not target.is_file():
            raise _MediaHTTPException(404, detail=f"ไม่พบไฟล์เสียง: {clean}")
        info = _rt_probe(target)
        cmd += ["-i", str(target)]
        dur = info["duration"] or 0
        ti = max(0.0, float(a.trim_in))
        to = float(a.trim_out) if a.trim_out is not None else dur
        to = min(to, dur) if dur else to
        seg = max(0.05, to - ti)
        fi = max(0.0, min(float(a.fade_in), seg / 2))
        fo = max(0.0, min(float(a.fade_out), seg / 2))
        vol = max(0.0, min(2.0, float(a.volume)))
        delay_ms = int(max(0.0, float(a.start)) * 1000)
        mparts = [
            f"[{audio_idx}:a]atrim=start={ti}:end={to}",
            "asetpts=PTS-STARTPTS",
            f"volume={vol}",
        ]
        if fi > 0.001:
            mparts.append(f"afade=t=in:st=0:d={fi}")
        if fo > 0.001:
            mparts.append(f"afade=t=out:st={max(0, seg - fo)}:d={fo}")
        mparts.append(f"adelay={delay_ms}:all=1")
        mparts.append("aresample=48000")
        filters.append(",".join(mparts) + f"[m{j}]")
        mix_labels.append(f"[m{j}]")
        audio_idx += 1

    if len(mix_labels) > 1:
        filters.append(
            "".join(mix_labels) + f"amix=inputs={len(mix_labels)}:duration=first:normalize=0[amix]"
        )
        audio_map = "[amix]"
    else:
        audio_map = "[va]"

    enc = (payload.encoder or "cpu").strip().lower()
    if enc == "gpu":
        v_codec = ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", str(max(18, min(35, crf))), "-pix_fmt", "nv12"]
    else:
        v_codec = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", str(crf)]

    cmd += [
        "-filter_complex", ";".join(filters),
        "-map", video_map, "-map", audio_map,
        "-r", str(fps),
        *v_codec,
        "-c:a", "aac", "-b:a", "192k",
        str(destination),
    ]

    job_id = _fx_uuid.uuid4().hex[:12]
    with _RT_LOCK:
        _RT_JOBS[job_id] = {
            "status": "running", "proc": None, "cancel": False,
            "result": None, "error": None,
        }

    def _cleanup(p: Path) -> None:
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass

    def _cleanup_ass() -> None:
        if ass_tmp is not None:
            _cleanup(ass_tmp)

    def _worker() -> None:
        dest = destination
        fname = name
        interpolated = False
        smooth_engine: str | None = None
        smooth_warning: str | None = None
        try:
            # รัน ffmpeg จาก backend/ directory เพื่อให้ relative path ทำงาน
            proc = _rt_sub.Popen(
                cmd,
                stdout=_rt_sub.DEVNULL,
                stderr=_rt_sub.PIPE,
                cwd=config.BACKEND_DIR
            )
            _rt_set(job_id, proc=proc)
            try:
                _, err_b = proc.communicate(timeout=1800)
            except _rt_sub.TimeoutExpired:
                proc.kill()
                proc.communicate()
                _cleanup(dest)
                _cleanup_ass()
                _rt_set(job_id, status="error", error="เรนเดอร์นานเกิน 30 นาที", proc=None)
                return

            if (_rt_get(job_id) or {}).get("cancel"):
                _cleanup(dest)
                _cleanup_ass()
                _rt_set(job_id, status="cancelled", proc=None)
                return

            if proc.returncode != 0:
                err = (err_b or b"").decode("utf-8", errors="replace")
                print(f"[media] ffmpeg rc={proc.returncode} stderrท้าย:\n{err[-800:]}")
                _cleanup(dest)
                _cleanup_ass()
                _rt_set(job_id, status="error", error=f"ffmpeg ล้มเหลว: {err[-600:]}", proc=None)
                return

            _cleanup_ass()

            if payload.interpolate_multiplier and payload.interpolate_multiplier > 1:
                if (_rt_get(job_id) or {}).get("cancel"):
                    _cleanup(dest)
                    _rt_set(job_id, status="cancelled", proc=None)
                    return
                try:
                    from app.services import smooth_service
                    final_path = dest.parent / f"{dest.stem}_smooth{payload.interpolate_multiplier}x.mp4"
                    interp = smooth_service.interpolate_video(
                        input_video=dest,
                        output_video=final_path,
                        multiplier=int(payload.interpolate_multiplier),
                        model=smooth_service.DEFAULT_MODEL,
                        original_fps=float(fps),
                        encoder=payload.encoder,
                        allow_ffmpeg_fallback=True,
                    )
                    if (_rt_get(job_id) or {}).get("cancel"):
                        _cleanup(dest)
                        _cleanup(final_path)
                        _rt_set(job_id, status="cancelled", proc=None)
                        return
                    _cleanup(dest)
                    dest = final_path
                    fname = dest.name
                    interpolated = True
                    smooth_engine = interp.get("engine")
                except Exception as exc:
                    if (_rt_get(job_id) or {}).get("cancel"):
                        _cleanup(dest)
                        _rt_set(job_id, status="cancelled", proc=None)
                        return
                    smooth_warning = f"ทำลื่นไหลไม่สำเร็จ: {exc}"
                    print(f"[media] interpolate หลังรวมคลิปผิดพลาด: {exc}")

            if (_rt_get(job_id) or {}).get("cancel"):
                _cleanup(dest)
                _rt_set(job_id, status="cancelled", proc=None)
                return

            thumbs_dir = outputs_root / "thumbnails"
            thumbs_dir.mkdir(parents=True, exist_ok=True)
            thumb_dest = thumbs_dir / f"{dest.stem}.jpg"
            duration = None
            try:
                meta = _fx_media.process_video_outputs(video_path=dest, thumbnail_path=thumb_dest) or {}
                duration = meta.get("duration")
            except Exception as exc:
                print(f"[media] thumbnail คลิปตัดต่อไม่สำเร็จ: {exc}")


            _rt_set(
                job_id,
                status="done",
                proc=None,
                result={
                    "status": "ok",
                    "video_path": f"videos/{fname}",
                    "thumbnail_path": f"thumbnails/{thumb_dest.name}" if thumb_dest.exists() else None,
                    "duration": duration,
                    "interpolated": interpolated,
                    "smooth_engine": smooth_engine,
                    "warning": smooth_warning,
                },
            )
        except Exception as exc:
            _cleanup(dest)
            _cleanup_ass()
            _rt_set(job_id, status="error", error=str(exc)[:400], proc=None)

    _rt_thread.Thread(target=_worker, daemon=True).start()
    return {"status": "started", "job_id": job_id}
