"""Bearer Token 鉴权中间件。

侧车只监听回环地址，但仍要求每个请求携带主进程在启动时注入的
一次性 Token，防止本机其他进程直接调用。
- `/health` 免鉴权，便于主进程做启动探测；
- Token 为空时视为开发模式并放行（生产启动总会注入 Token）；
- 比较使用 `hmac.compare_digest`，避免时序侧信道。
"""

from __future__ import annotations

import hmac
import logging

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

logger = logging.getLogger(__name__)

# 唯一免鉴权的路径（健康检查）。
EXEMPT_PATHS = {"/health"}


class BearerAuthMiddleware:
    """要求每次启动注入的 Bearer Token 与请求头一致。"""

    def __init__(self, app: ASGIApp, token: str) -> None:
        """保存下游应用与本次启动的 Token；空 Token 表示开发模式。"""
        self.app = app
        self.token = token
        if not token:
            logger.warning("sidecar started without a bearer token (development mode)")

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """ASGI 入口：校验 Authorization 头，失败返回 401。"""
        # 非 HTTP 协议（如 lifespan）直接放行。
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        if scope.get("path") in EXEMPT_PATHS or not self.token:
            await self.app(scope, receive, send)
            return

        header = Headers(scope=scope).get("authorization", "")
        scheme, _, credential = header.partition(" ")
        # 方案名大小写不敏感，凭据部分做常量时间比较。
        if scheme.lower() != "bearer" or not hmac.compare_digest(
            credential.strip(), self.token
        ):
            response = JSONResponse(
                {"error": {"code": "unauthorized", "message": "未授权的本地服务请求"}},
                status_code=401,
            )
            await response(scope, receive, send)
            return

        await self.app(scope, receive, send)
