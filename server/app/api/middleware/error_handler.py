"""统一异常处理。

所有错误都转换为同一形状的 JSON：
`{ error: { code, message, retryable }, requestId }`，
前端依据 `code` 与 `retryable` 决定提示与是否展示重试。
内部异常只记录日志，不把细节透传给调用方。
"""

from __future__ import annotations

import logging

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app.core.errors import ProviderError
from app.core.logging import request_id_var
from app.core.security import KeyVaultError

logger = logging.getLogger(__name__)


def _error_body(code: str, message: str, retryable: bool = False) -> dict[str, object]:
    """构造统一错误响应体，并附带当前请求 ID 便于排查。"""
    return {
        "error": {"code": code, "message": message, "retryable": retryable},
        "requestId": request_id_var.get(),
    }


def register_exception_handlers(app: FastAPI) -> None:
    """把各类异常注册为一致的 JSON 响应。"""

    @app.exception_handler(ProviderError)
    async def provider_error(request: Request, exc: ProviderError) -> JSONResponse:
        """把业务错误映射为带状态码与 retryable 标记的响应。"""
        # 供应商错误属于可预期失败，用 warning 级别避免污染错误日志。
        logger.warning("provider error %s: %s", exc.code, exc.message)
        return JSONResponse(
            _error_body(exc.code, exc.message, exc.retryable), status_code=exc.status
        )

    @app.exception_handler(KeyVaultError)
    async def key_vault_error(request: Request, exc: KeyVaultError) -> JSONResponse:
        """密钥加解密失败：记录错误日志，但不泄露底层原因。"""
        # 密钥库错误可能意味着主密钥变更，需要引起注意。
        logger.error("key vault error: %s", exc)
        return JSONResponse(
            _error_body("key_vault_error", str(exc)), status_code=500
        )

    @app.exception_handler(RequestValidationError)
    async def validation_error(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        """请求体校验失败：返回 400 与通用提示。"""
        # 校验细节可能包含内部字段结构，只返回通用提示。
        return JSONResponse(
            _error_body("invalid_request", "请求参数不合法，请检查后重试"), status_code=400
        )

    @app.exception_handler(Exception)
    async def unhandled_error(request: Request, exc: Exception) -> JSONResponse:
        """兜底异常处理：记录堆栈，向调用方返回 500 通用错误。"""
        # 完整堆栈只进日志（已脱敏），响应中只给通用文案。
        logger.exception("unhandled error on %s", request.url.path)
        return JSONResponse(
            _error_body("internal_error", "本地服务处理失败，请稍后重试"), status_code=500
        )
