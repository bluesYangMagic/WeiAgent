"""聊天补全路由（SSE 流式）。

上游供应商的流式响应在 `ChatService` 中被归一化为 `UnifiedStreamEvent`，
这里只负责编码为 SSE 帧并处理终止路径：
- 客户端取消：直接重新抛出，让框架清理连接；
- 供应商错误：发送 `error` + `done`，保证前端总能收到终态；
- 未预期异常：记录日志，发送通用错误 + `done`，不泄漏内部细节。
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse

from app.api.deps import get_chat_service, get_proxy
from app.core.errors import ProviderError
from app.schemas.chat import ChatRequest
from app.schemas.stream import DoneEvent, ErrorEvent, UnifiedStreamEvent
from app.services.chat_service import ChatService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/chat", tags=["chat"])


def sse_frame(event: UnifiedStreamEvent) -> bytes:
    """把一个统一事件编码为 SSE 数据帧（`data: <json>\\n\\n`）。"""
    return f"data: {event.wire_json()}\n\n".encode("utf-8")


async def event_stream(
    payload: ChatRequest, service: ChatService, proxy: str | None
) -> AsyncIterator[bytes]:
    """把服务层事件流转换为 SSE 字节流，并保证以 `done` 收尾。"""
    try:
        async for event in service.stream(payload, proxy):
            yield sse_frame(event)
    except asyncio.CancelledError:
        # 客户端断开或主进程主动取消：不要吞掉取消信号。
        logger.info("chat stream cancelled by client")
        raise
    except ProviderError as exc:
        yield sse_frame(
            ErrorEvent(code=exc.code, message=exc.message, retryable=exc.retryable)
        )
        yield sse_frame(DoneEvent())
    except Exception:
        logger.exception("chat stream failed")
        yield sse_frame(
            ErrorEvent(
                code="internal_error",
                message="本地服务处理失败，请稍后重试",
                retryable=True,
            )
        )
        yield sse_frame(DoneEvent())


# POST /v1/chat/completions：返回 text/event-stream 流式响应。
@router.post("/completions")
async def completions(
    payload: ChatRequest,
    request: Request,
    proxy: str | None = Depends(get_proxy),
    service: ChatService = Depends(get_chat_service),
) -> StreamingResponse:
    return StreamingResponse(
        event_stream(payload, service, proxy),
        media_type="text/event-stream",
        headers={
            # 禁止任何中间层缓存或缓冲，确保增量实时到达。
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
