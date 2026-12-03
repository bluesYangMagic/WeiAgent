"""视频抽帧与 ffmpeg 探测。

不支持原生视频的模型只能看图片：这里按每秒 1 帧抽取画面，
让模型获得时间序列的近似信息。所有外部调用同样只发生在侧车，
使用参数列表并设置超时。
"""

from __future__ import annotations

import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

from app.core.limits import MAX_VIDEO_FRAMES

# 抽帧进程的超时（秒）：长视频解码可能较慢，留出足够余量。
FFMPEG_TIMEOUT_SECONDS = 180


class VideoProcessingError(RuntimeError):
    """视频无法抽帧；由上传服务转换为预处理警告。"""


@dataclass(frozen=True)
class ExtractedFrame:
    """一帧抽取结果。"""

    # 帧图片所在路径（JPEG）。
    path: Path
    # 该帧在视频中的时间点（秒）。
    timestamp: float


def resolve_ffmpeg(configured: str | None) -> Path | None:
    """定位 ffmpeg：优先用户配置路径，其次 PATH；找不到返回 None。"""
    if configured:
        candidate = Path(configured).expanduser()
        if candidate.exists():
            return candidate
    found = shutil.which("ffmpeg")
    return Path(found) if found else None


def resolve_ffprobe(ffmpeg_path: Path) -> str | None:
    """定位 ffprobe：通常与 ffmpeg 同目录，否则回退到 PATH。"""
    sibling = ffmpeg_path.with_name("ffprobe" + ffmpeg_path.suffix)
    if sibling.exists():
        return str(sibling)
    return shutil.which("ffprobe")


def probe_duration(ffmpeg_path: Path, source: Path) -> float | None:
    """读取视频时长（秒）；ffprobe 缺失或输出无法解析时返回 None。"""
    ffprobe = resolve_ffprobe(ffmpeg_path)
    if not ffprobe:
        return None
    try:
        result = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(source),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    try:
        return float(result.stdout.strip())
    except ValueError:
        return None


def extract_frames(
    ffmpeg_path: Path,
    source: Path,
    out_dir: Path,
    limit: int = MAX_VIDEO_FRAMES,
) -> list[ExtractedFrame]:
    """按每秒 1 帧抽取视频画面，最多 `limit` 张。

    帧命名为 `frame_0001.jpg` 等；时间戳用序号近似（fps=1 时 1 帧≈1 秒）。
    抽帧失败或没有产出时抛出包含 ffmpeg 最后一行错误的异常。
    """
    out_dir.mkdir(parents=True, exist_ok=True)
    pattern = out_dir / "frame_%04d.jpg"
    command = [
        str(ffmpeg_path),
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        str(source),
        "-vf",
        # fps=1 每秒取一帧；宽度限制在 1280 内，高度按比例（-2 保证偶数）。
        r"fps=1,scale=min(1280\,iw):-2",
        "-frames:v",
        str(limit),
        "-q:v",
        "3",
        str(pattern),
    ]
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=FFMPEG_TIMEOUT_SECONDS,
            check=False,
        )
    except FileNotFoundError as exc:
        raise VideoProcessingError("ffmpeg 未安装，无法抽帧") from exc
    except subprocess.TimeoutExpired as exc:
        raise VideoProcessingError("视频抽帧超时，请改用更短的视频") from exc

    frames = sorted(out_dir.glob("frame_*.jpg"))
    if result.returncode != 0 or not frames:
        detail = (result.stderr or "").strip().splitlines()
        message = detail[-1] if detail else "未能从视频中提取画面"
        raise VideoProcessingError(f"视频抽帧失败：{message}")

    return [ExtractedFrame(path=path, timestamp=float(index)) for index, path in enumerate(frames)]


def self_check(configured: str | None) -> tuple[bool, str | None]:
    """检查 ffmpeg 是否可执行，供健康检查/设置页展示。

    返回 `(可用, 失败原因)`；可用时原因为 None。
    """
    ffmpeg = resolve_ffmpeg(configured)
    if ffmpeg is None:
        return False, "ffmpeg 未找到"
    try:
        result = subprocess.run(
            [str(ffmpeg), "-version"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return False, str(exc)
    if result.returncode != 0:
        return False, (result.stderr or "ffmpeg 无法执行").strip()
    return True, None
