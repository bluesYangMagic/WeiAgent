"""请求 ID 中间件。

为每个 HTTP 请求分配（或沿用调用方传入的）请求 ID，
写入 `request.state`、ContextVar（供日志使用）与响应头 `X-Request-Id`，
便于主进程把错误提示与侧车日志对应起来。
"""

from __future__ import annotations

from uuid import uuid4

from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.logging import request_id_var


class RequestIdMiddleware:
    """分配并传播请求 ID。"""

    def __init__(self, app: ASGIApp) -> None:
        """保存下游应用。"""
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """ASGI 入口：写入请求 ID 并确保请求结束后清理上下文。"""
        # 非 HTTP 请求（如 lifespan）不涉及日志上下文。
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        # 优先沿用调用方传入的 ID，便于跨进程串联同一次操作。
        request_id = Headers(scope=scope).get("x-request-id") or uuid4().hex[:16]
        state = scope.setdefault("state", {})
        state["request_id"] = request_id
        token = request_id_var.set(request_id)

        async def send_with_header(message: Message) -> None:
            """包装 send：在响应头阶段注入 X-Request-Id。"""
            # 在响应开始时补上请求 ID 头。
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["X-Request-Id"] = request_id
            await send(message)

        try:
            await self.app(scope, receive, send_with_header)
        finally:
            # 必须重置 ContextVar，避免请求间串味。
            request_id_var.reset(token)
