"""FastAPI 依赖：服务单例与代理参数解析。

所有服务（密钥、上传、聊天、生成等）都是进程级单例，
通过 `lru_cache` 保证同一进程内只构建一次；它们内部依赖的其他
服务也由这里统一注入，避免路由层重复组装。
"""

from __future__ import annotations

from functools import lru_cache
from urllib.parse import urlparse

from fastapi import Request

from app.core.config import get_settings
from app.services.capability_service import CapabilityService
from app.services.chat_service import ChatService
from app.services.generation_service import GenerationService
from app.services.key_service import KeyService
from app.services.provider_service import ProviderService
from app.services.upload_service import UploadService
from app.services.usage_service import UsageService

# 允许的代理协议；其余一律丢弃，避免把任意 URL 当作代理使用。
PROXY_SCHEMES = {"http", "https", "socks5", "socks5h"}


@lru_cache
def get_key_service() -> KeyService:
    """密钥服务：负责加密存取供应商凭据。"""
    return KeyService(get_settings())


@lru_cache
def get_upload_service() -> UploadService:
    """上传服务：落盘、分类与预处理附件。"""
    return UploadService(get_settings())


@lru_cache
def get_usage_service() -> UsageService:
    """用量服务：记录 token 统计。"""
    return UsageService()


@lru_cache
def get_capability_service() -> CapabilityService:
    """能力服务：推断并合并模型能力。"""
    return CapabilityService()


@lru_cache
def get_provider_service() -> ProviderService:
    """供应商服务：列表、验证与模型刷新。"""
    return ProviderService(get_key_service(), get_capability_service())


@lru_cache
def get_chat_service() -> ChatService:
    """聊天服务：把历史消息展开为供应商请求并归一化流事件。"""
    return ChatService(
        get_settings(),
        get_key_service(),
        get_upload_service(),
        get_usage_service(),
        get_capability_service(),
        # 内置图像工具复用生成服务的作业管理；单例在同一进程内共享。
        get_generation_service(),
    )


@lru_cache
def get_generation_service() -> GenerationService:
    """生成服务：管理异步图片/视频作业。"""
    return GenerationService(
        get_settings(),
        get_key_service(),
        get_upload_service(),
        get_capability_service(),
    )


def normalize_proxy(raw: str | None) -> str | None:
    """校验主进程转发的代理地址，非法时返回 None（按直连处理）。

    只接受 http/https/socks5/socks5h，且不得带路径、查询串或片段；
    缺少协议时补全为 http://。
    """
    if not raw:
        return None
    value = raw.strip()
    if not value or len(value) > 300 or any(char.isspace() for char in value):
        return None
    if "://" not in value:
        value = f"http://{value}"
    parsed = urlparse(value)
    if parsed.scheme.lower() not in PROXY_SCHEMES or not parsed.hostname:
        return None
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        return None
    try:
        parsed.port
    except ValueError:
        return None
    return value


def get_proxy(request: Request) -> str | None:
    """从请求头读取主进程设置的代理；无效值返回 None。"""
    return normalize_proxy(request.headers.get("x-weiagent-proxy"))
