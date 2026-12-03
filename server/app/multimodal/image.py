"""图片归一化：把任意上传图片转为模型友好的 JPEG 并生成缩略图。

归一化同时解决三类问题：EXIF 旋转（手机照片）、透明通道（JPEG 不支持）、
超大尺寸（超出模型或内存承受范围）。
"""

from __future__ import annotations

import base64
import io
from pathlib import Path

from PIL import Image, ImageOps, UnidentifiedImageError

from app.core.limits import MAX_IMAGE_DIMENSION, MAX_THUMBNAIL_DIMENSION


class ImageProcessingError(RuntimeError):
    """图片无法解码或处理失败；由上传服务转换为 400 响应。"""


def _thumbnail_data_url(image: Image.Image) -> str:
    """生成内联 JPEG 缩略图（data URL），供界面直接展示。

    复制一份再缩放，避免修改调用方传入的图像对象。
    """
    thumb = image.copy()
    thumb.thumbnail((MAX_THUMBNAIL_DIMENSION, MAX_THUMBNAIL_DIMENSION), Image.LANCZOS)
    buffer = io.BytesIO()
    thumb.save(buffer, format="JPEG", quality=82, optimize=True)
    encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
    return f"data:image/jpeg;base64,{encoded}"


def normalize_image(source: Path, out_dir: Path) -> tuple[Path, str]:
    """把任意上传图片转为 JPEG，返回 `(输出路径, 缩略图 data URL)`。

    处理顺序：动图取首帧 → 按 EXIF 纠正方向 → 透明通道铺白底 →
    等比缩放到上限内 → 以 JPEG 保存。
    """
    try:
        with Image.open(source) as opened:
            # 动图（如 GIF）只取第一帧。
            if getattr(opened, "is_animated", False):
                opened.seek(0)
            image = ImageOps.exif_transpose(opened)
            image.load()
            # 非 RGB/L 模式需要转换：带透明度的铺白底，其余直接转 RGB。
            if image.mode not in ("RGB", "L"):
                background = Image.new("RGB", image.size, (255, 255, 255))
                if image.mode in ("RGBA", "LA", "P"):
                    rgba = image.convert("RGBA")
                    background.paste(rgba, mask=rgba.split()[-1])
                else:
                    background.paste(image.convert("RGB"))
                image = background
            elif image.mode == "L":
                image = image.convert("RGB")

            # thumbnail 只缩小不放大，保持长边不超过上限。
            image.thumbnail((MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION), Image.LANCZOS)
            out_dir.mkdir(parents=True, exist_ok=True)
            destination = out_dir / "normalized.jpg"
            image.save(destination, format="JPEG", quality=88, optimize=True)
            return destination, _thumbnail_data_url(image)
    except UnidentifiedImageError as exc:
        raise ImageProcessingError("无法识别该图片格式") from exc
    except Image.DecompressionBombError as exc:
        # Pillow 对超大像素数的保护，防止解压炸弹耗尽内存。
        raise ImageProcessingError("图片尺寸过大，无法处理") from exc
    except OSError as exc:
        raise ImageProcessingError(f"图片处理失败：{exc}") from exc
