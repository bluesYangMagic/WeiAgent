"""视觉比对的线格式模型。"""

from __future__ import annotations

from app.schemas.base import CamelModel


# 双图比对结果。
class VisionCompareResult(CamelModel):
    # 视觉模型返回的差异说明。
    text: str
