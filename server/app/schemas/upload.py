"""上传附件与孤儿清理的线格式模型。"""

from __future__ import annotations

from pydantic import Field

from app.schemas.base import CamelModel


# 孤儿附件清理请求。
class PruneRequest(CamelModel):
    # 主进程数据库中仍被消息引用的附件 ID；其余上传文件会被删除。
    keep: list[str] = Field(default_factory=list)


# 上传成功后返回给主进程的附件元数据。
class UploadMeta(CamelModel):
    # 附件 ID（同时用于 weiagent-media:// 地址）。
    id: str
    # 原始文件名。
    name: str
    # MIME 类型。
    mime: str
    # 字节大小。
    size: int
    # 附件类型：image / document / video。
    kind: str
    # 图片/视频缩略图（data URL）；无法生成时为空。
    thumbnail_data_url: str | None = None
    # 预处理提示（如文档被截断、视频改为抽帧）。
    warning: str | None = None
    # 创建时间（ISO 8601 字符串）。
    created_at: str
