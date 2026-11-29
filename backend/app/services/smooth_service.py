"""
========================================
Smooth Service — Frame Interpolation (ffmpeg minterpolate)
========================================
Description:
    เพิ่ม FPS ของวิดีโอด้วยการแทรกเฟรมกลาง ด้วย ffmpeg minterpolate

    แทนที่ rife_service เดิม (ตัด ncnn / Vulkan / binary ทิ้งทั้งหมด)
    เพราะ rife-ncnn-vulkan build เก่า (2022) รันบน RTX 40 series ไม่เสถียร
    และ ffmpeg เป็น dependency ที่แอปนี้มีอยู่แล้วทุกเส้นทาง

Flow:
    ffmpeg อ่านวิดีโอต้นทาง → minterpolate แทรกเฟรม → encode ออก MP4 (fps ใหม่)
    (ขั้นตอน minterpolate รันบน CPU เสมอ แต่ขั้นตอน encode ใช้ GPU/NVENC ได้
     ถ้าคุณเลือก encoder = "gpu" → ได้ประโยชน์จาก RTX 4070 SUPER ในขั้น encode)

Cancel support:
    _run เก็บ handle ของ subprocess ไว้ที่ _CURRENT_PROC
    ทำให้ media.py เรียก kill_current() เพื่อหยุดงานกลางคันได้

Note:
    minterpolate mi_mode=mci ให้คุณภาพดีที่สุด (motion-compensated + interpolation)
    แต่ช้ากว่า blend — ค่านี้เป็นค่าที่เทสแล้ว "ลื่นไหลจริง" จึงใช้เป็น default
"""
from __future__ import annotations

import json as _s_json
import subprocess as _s_sub
import threading as _s_thread
from pathlib import Path
from typing import Any
from app.core.ffmpeg_utils import FFMPEG, FFPROBE

# ========================================
# Constants (คงชื่อไว้เพื่อ compatibility กับ call เดิมใน media.py)
# ========================================
# minterpolate ไม่มี "model" เหมือน RIFE → ว่างไว้เพื่อให้ rife_service.DEFAULT_MODEL เดิมไม่พัง
DEFAULT_MODEL = ""

# params minterpolate ที่เทสแล้วลื่นไหลจริง (ย้ายมาจาก fallback ใน rife_service เดิม)
_MINTERPOLATE_VF = "minterpolate=fps={fps}:mi_mode=mci:mc_mode=aobmc:vsbmc=1"

# ========================================
# Current process handle (สำหรับ cancel)
# ========================================
_CURRENT_PROC = None
_PROC_LOCK = _s_thread.Lock()


def kill_current() -> None:
    """ฆ่า subprocess ของ ffmpeg minterpolate ที่กำลังรันอยู่ (ใช้ตอน cancel export)"""
    with _PROC_LOCK:
        proc = _CURRENT_PROC
    if proc is not None and proc.poll() is None:
        try:
            proc.kill()
        except OSError:
            pass


def get_smooth_status() -> dict[str, Any]:
    """คืนสถานะ smooth สำหรับแสดงใน UI (ffmpeg minterpolate พร้อมใช้เสมอ)"""
    return {
        "available": True,
        "engine": "ffmpeg",
        "note": "minterpolate (CPU) — ไม่พึ่ง ncnn/Vulkan แล้ว",
    }


def _run(cmd: list[str], step_name: str):
    """รัน subprocess พิมพ์ log เสมอ และ raise ถ้าล้มเหลว (kill ได้ผ่าน kill_current)"""
    global _CURRENT_PROC
    proc = _s_sub.Popen(cmd, stdout=_s_sub.PIPE, stderr=_s_sub.PIPE, text=True)
    with _PROC_LOCK:
        _CURRENT_PROC = proc
    try:
        out_raw, err_raw = proc.communicate()
    finally:
        with _PROC_LOCK:
            _CURRENT_PROC = None

    out = (out_raw or "").strip()
    err = (err_raw or "").strip()

    if out:
        print(f"[smooth] {step_name} stdout:\n{out}")
    if err:
        print(f"[smooth] {step_name} stderr:\n{err}")

    if proc.returncode != 0:
        raise RuntimeError(f"{step_name} ล้มเหลว (code {proc.returncode}): {err or out}")

    return _s_sub.CompletedProcess(cmd, proc.returncode, out, err)


def _video_codec_args(encoder: str, quality: int = 18) -> list[str]:
    """
    เลือก codec สำหรับบันทึกวิดีโอผลลัพธ์
    cpu = libx264 คุณภาพสูงแต่ช้า
    gpu = h264_nvenc เร็วมาก (ต้องมีการ์ดจอ NVIDIA + ffmpeg build ที่รองรับ nvenc)

    หมายเหตุ: minterpolate (filter) รันบน CPU เสมอ
    แต่ขั้น encode ใช้ GPU ได้ → เลือก gpu แล้วเร็วขึ้นเยอะแม้ interpolation เป็น CPU
    """
    enc = (encoder or "cpu").strip().lower()
    q = max(14, min(35, int(quality)))

    if enc == "gpu":
        return [
            "-c:v", "h264_nvenc",
            "-preset", "p5",
            "-rc", "vbr",
            "-cq", str(max(18, q)),
            "-pix_fmt", "nv12",
        ]

    return [
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-crf", str(q),
    ]


def interpolate_video(
    input_video: Path,
    output_video: Path,
    multiplier: int = 2,
    model: str = DEFAULT_MODEL,          # รับไว้เพื่อ compatibility (minterpolate ไม่ใช้)
    original_fps: float = 24.0,
    encoder: str = "cpu",
    allow_ffmpeg_fallback: bool = True,  # รับไว้เพื่อ compatibility (ตอนนี้ ffmpeg คือ path หลัก)
) -> dict[str, Any]:
    """
    Interpolate frames ด้วย ffmpeg minterpolate (optical-flow แบบ block-match + blend)

    Args:
        input_video: path วิดีโอต้นทาง (MP4)
        output_video: path วิดีโอผลลัพธ์
        multiplier: ตัวคูณ FPS (2 = 24→48fps, 3 = 24→72fps, 4 = 24→96fps)
        model: (ถูก ignore — คงไว้เพื่อให้ call เดิมไม่พัง)
        original_fps: fps ต้นทาง (ใช้คำนวณ fps ผลลัพธ์)
        encoder: "cpu" หรือ "gpu" ( gpu = ขั้น encode ใช้ NVENC, minterpolate ยังเป็น CPU)
        allow_ffmpeg_fallback: (ถูก ignore — ตอนนี้ ffmpeg คือ path หลักอยู่แล้ว)

    Returns:
        dict: status, output_path, fps_before, fps_after, frame_count,
              multiplier, model, engine, fallback_reason
    """
    if multiplier < 2 or multiplier > 4:
        raise ValueError("multiplier ต้องอยู่ระหว่าง 2-4")

    if not input_video.exists():
        raise FileNotFoundError(f"ไม่พบวิดีโอต้นทาง: {input_video}")

    output_video.parent.mkdir(parents=True, exist_ok=True)

    new_fps = round(original_fps * multiplier, 3)
    codec_args = _video_codec_args(encoder, quality=18)

    print(f"[smooth] minterpolate {original_fps}→{new_fps}fps (multiplier x{multiplier}, encoder={encoder})")

    # audio: ปล่อยให้ ffmpeg map อัตโนมัติจาก input (เหมือน fallback เดิมที่เทสแล้วชอบ)
    # ถ้า input ไม่มี audio stream → ffmpeg จะ output เฉพาะ video (ไม่ error)
    _run(
        [
            FFMPEG, "-y", "-loglevel", "error",
            "-i", str(input_video),
            "-vf", _MINTERPOLATE_VF.format(fps=new_fps),
            *codec_args,
            str(output_video),
        ],
        "ffmpeg minterpolate",
    )

    return {
        "status": "ok",
        "output_path": str(output_video),
        "fps_before": original_fps,
        "fps_after": new_fps,
        "frame_count": None,
        "multiplier": multiplier,
        "model": "",
        "engine": "ffmpeg",
        "fallback_reason": None,
    }


def probe_fps(video: Path, default: float = 24.0) -> float:
    """อ่าน fps จริงของวิดีโอด้วย ffprobe (fallback เป็น default)"""
    try:
        result = _s_sub.run(
            [
                FFPROBE, "-v", "error",
                "-select_streams", "v:0",
                "-show_entries", "stream=r_frame_rate",
                "-of", "json",
                str(video),
            ],
            capture_output=True,
            text=True,
        )
        data = _s_json.loads(result.stdout or "{}")
        rate = (data.get("streams") or [{}])[0].get("r_frame_rate", "")
        num, _, den = rate.partition("/")
        fps = float(num) / float(den) if den and float(den) else float(num or 0)
        return fps if fps > 0 else default
    except Exception:
        return default