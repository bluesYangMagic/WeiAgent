"""健康检查路由。

主进程在启动侧车后轮询该端点；它同时报告 ffmpeg 可用性，
以及本次进程是否要求 Bearer Token。
"""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Request

from app.core.config import get_settings

router = APIRouter(tags=["health"])


# GET /health：无需鉴权，用于启动探测与状态展示。
# 返回侧车状态、版本、当前时间与 ffmpeg 检测结果。
@router.get("/health")
async def health(request: Request) -> dict[str, object]:
    settings = get_settings()
    # ffmpeg 自检结果在 lifespan 启动时写入 app.state。
    available, error = getattr(request.app.state, "ffmpeg_status", (False, "未检测"))
    return {
        "status": "ok",
        "version": settings.version,
        "time": datetime.now(UTC).isoformat(),
        "ffmpeg": {"available": available, "error": error},
        "tokenRequired": bool(settings.token),
    }
