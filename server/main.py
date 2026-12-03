"""WeiAgent 侧车进程入口。

侧车是由 Electron 主进程以临时 Bearer Token 启动的本地 FastAPI 服务：
- 只监听回环地址，不暴露 OpenAPI 文档（docs_url/redoc_url/openapi_url 均为 None）；
- 所有请求必须携带主进程生成的一次性 Token（见 BearerAuthMiddleware）；
- 启动时初始化目录与数据库，退出时取消仍在执行的生成任务并清理临时文件。
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI

from app.api.middleware.auth import BearerAuthMiddleware
from app.api.middleware.error_handler import register_exception_handlers
from app.api.middleware.request_id import RequestIdMiddleware
from app.api.routes import chat, generation, health, keys, providers, uploads, vision
from app.core.config import get_settings
from app.core.logging import setup_logging
from app.db.session import init_db
from app.multimodal.video import self_check

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """服务生命周期：启动时准备运行环境，关闭时优雅收尾。"""
    settings = get_settings()
    settings.ensure_dirs()
    init_db()
    # ffmpeg 自检放到线程池执行，避免阻塞事件循环；结果缓存在 app.state 供健康检查读取。
    app.state.ffmpeg_status = await asyncio.to_thread(self_check, settings.ffmpeg_path)
    # 孤儿附件清理需要主进程提供的消息引用，因此由前端加载完成后调用
    # POST /v1/uploads/prune 触发，不在这里执行。
    logger.info(
        "sidecar ready on %s:%s (ffmpeg=%s)",
        settings.host,
        settings.port,
        "ok" if app.state.ffmpeg_status[0] else "missing",
    )
    yield
    # 在事件循环停止前取消进行中的生成任务，确保临时产物被清理，
    # 而不是在下载途中被直接遗弃。
    from app.api.deps import get_generation_service

    await get_generation_service().shutdown()
    logger.info("sidecar shutting down")


def create_app() -> FastAPI:
    """构建 FastAPI 应用：注册中间件、异常处理器与路由。"""
    settings = get_settings()
    setup_logging(settings.log_level)

    # 关闭所有文档端点：侧车仅供本机主进程调用，不需要也不会公开 API 说明。
    app = FastAPI(
        title="WeiAgent Sidecar",
        version=settings.version,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    # 后添加的中间件位于更外层：Token 校验先于请求 ID 分配执行，
    # 未认证请求在进入业务逻辑前即被拒绝。
    app.add_middleware(BearerAuthMiddleware, token=settings.token)
    app.add_middleware(RequestIdMiddleware)
    register_exception_handlers(app)

    app.include_router(health.router)
    app.include_router(providers.router)
    app.include_router(keys.router)
    app.include_router(uploads.router)
    app.include_router(chat.router)
    app.include_router(generation.router)
    app.include_router(vision.router)
    return app


# 模块级应用实例，供 uvicorn 与测试直接引用。
app = create_app()


def main() -> None:
    """以 uvicorn 启动侧车（供 `python -m` 或 PyInstaller 入口调用）。"""
    settings = get_settings()
    uvicorn.run(
        app,
        host=settings.host,
        port=settings.port,
        # 日志已由 setup_logging 配置，禁用 uvicorn 自带配置与访问日志。
        log_config=None,
        access_log=False,
        timeout_graceful_shutdown=5,
    )


if __name__ == "__main__":
    main()
