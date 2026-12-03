"""多模态输入的统一预算与上限。

这些数值同时影响附件接收、预处理与发送给模型的载荷大小，
修改时需要与 `src/shared/constants/limits.ts` 及侧车测试保持一致。
"""

from __future__ import annotations

# 单个图片文件上限：20 MB。
MAX_IMAGE_BYTES = 20 * 1024 * 1024
# 单个文档文件上限：50 MB。
MAX_DOCUMENT_BYTES = 50 * 1024 * 1024
# 单个视频文件上限：500 MB。
MAX_VIDEO_BYTES = 500 * 1024 * 1024
# 文档抽取后送入模型的最大字符数，超出部分截断以控制 token 预算。
MAX_DOCUMENT_CHARS = 120_000
# 视频抽帧的最大帧数（越多越消耗视觉 token）。
MAX_VIDEO_FRAMES = 60
# 内联发送视频时的硬上限；超过后走“抽帧”而不是原生视频输入。
MAX_INLINE_VIDEO_BYTES = 18 * 1024 * 1024
# 图片预处理后的最长边。
MAX_IMAGE_DIMENSION = 2048
# 缩略图最长边（仅用于界面预览）。
MAX_THUMBNAIL_DIMENSION = 320

# 附件类型到字节上限的映射，供上传接口统一校验。
LIMIT_BY_KIND = {
    "image": MAX_IMAGE_BYTES,
    "document": MAX_DOCUMENT_BYTES,
    "video": MAX_VIDEO_BYTES,
}
