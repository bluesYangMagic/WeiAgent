"""内置图片识别工具。

不具备视觉能力的聊天模型（显式标记为 `text-only`）无法读取图片。
这里用用户单独配置的视觉模型把每张图片转写成详尽文字（含逐字 OCR），
再由 `ChatService` 把文本注入消息，聊天模型即可"读到"图片内容。

设计要点：
- 直接消费适配器的异步流，不经过 `ChatService.stream`，避免注入运行时上下文；
- 结果按 `(提示词版本, 供应商, 模型, 附件)` 缓存在进程内，同一张图只识别一次；
- 只缓存成功且非空的结果，临时失败会在下次重试时重新识别。
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from contextlib import aclosing

from sqlalchemy.orm import Session

from app.core.errors import ProviderError
from app.db.session import get_session_factory
from app.providers.base import PreparedAttachment
from app.providers.factory import LLMFactory
from app.providers.registry import PROVIDERS
from app.schemas.chat import ChatMessage, ChatOptions, ChatRequest, VisionToolConfig
from app.schemas.stream import TextDelta, UsageEvent
from app.services.capability_service import CapabilityService
from app.services.key_service import KeyService
from app.services.usage_service import UsageService

# 提示词版本：修改 VISION_PROMPT 时递增，旧缓存自动失效。
PROMPT_VERSION = 1
# 视觉模型单次调用的总时长上限（秒）。
VISION_TIMEOUT_SECONDS = 90
# 单张图片描述的最大字符数，避免挤占聊天上下文。
MAX_DESCRIPTION_CHARS = 8000
# 进程内缓存上限；按 FIFO 淘汰。
MAX_CACHE_ENTRIES = 256

# 要求泛用、可复用的全量转写：后续追问都基于这段文字，因此不能只写摘要。
VISION_PROMPT = (
    "请仔细分析这张图片，用中文输出结构化的完整描述：\n"
    "1. 图片类型与整体场景；\n"
    "2. 所有可见文字，逐字转录，保留原文语言与换行；\n"
    "3. 关键对象、人物、界面元素及其状态；\n"
    "4. 图表、表格中的标签、坐标轴与数值；\n"
    "5. 版面布局与主要元素的相对位置。\n"
    "只描述图片中确实可见的内容；无法确认的细节请明确说明，不要编造。"
)

# (提示词版本, 供应商, 模型, 附件 ID) → 描述文本。
_CACHE: OrderedDict[tuple[int, str, str, str], str] = OrderedDict()


def _cache_key(
    config: VisionToolConfig, attachment_id: str
) -> tuple[int, str, str, str]:
    """缓存键同时包含模型与提示词版本，换模型或改提示词不会读到旧结果。"""
    return (PROMPT_VERSION, config.provider_id, config.model, attachment_id)


def cached_description(
    config: VisionToolConfig | None, attachment_id: str
) -> str | None:
    """取出已缓存的描述；未命中返回 None。"""
    if config is None:
        return None
    key = _cache_key(config, attachment_id)
    value = _CACHE.get(key)
    if value is not None:
        _CACHE.move_to_end(key)
    return value


def _store_description(key: tuple[int, str, str, str], text: str) -> None:
    """写入缓存并按 FIFO 淘汰；只应传入成功且非空的结果。"""
    _CACHE[key] = text
    _CACHE.move_to_end(key)
    while len(_CACHE) > MAX_CACHE_ENTRIES:
        _CACHE.popitem(last=False)


def clear_description_cache() -> None:
    """清空进程内缓存；测试与手动排障使用。"""
    _CACHE.clear()


def vision_tool_available(
    session: Session,
    config: VisionToolConfig | None,
    capability_service: CapabilityService,
    key_service: KeyService,
) -> bool:
    """判断图片识别工具是否可用。

    只做配置层面的廉价判断；真正的调用错误由 :func:`describe_image_cached`
    抛出，并由调用方逐张降级。
    """
    if config is None:
        return False
    meta = PROVIDERS.get(config.provider_id)
    if meta is None or not config.model.strip():
        return False
    if meta.requires_key and key_service.get_record(session, config.provider_id) is None:
        return False
    # 未知能力放行（与全局三态规则一致）；只有显式 text-only 才是权威否定。
    # 缺少 vision 标签时按原样发图，交给供应商裁决。
    capabilities = capability_service.effective(
        session, config.provider_id, config.model
    )
    return capabilities is None or "text-only" not in capabilities


async def describe_image_cached(
    attachment: PreparedAttachment,
    *,
    config: VisionToolConfig,
    conversation_id: str,
    proxy: str | None,
    key_service: KeyService,
    capability_service: CapabilityService,
    usage_service: UsageService,
) -> str:
    """返回图片的文本描述；命中缓存时不产生上游请求。

    失败时抛出 `ProviderError` 或 `TimeoutError`；`CancelledError` 原样上抛。
    """
    key = _cache_key(config, attachment.id)
    cached = _CACHE.get(key)
    if cached is not None:
        _CACHE.move_to_end(key)
        return cached

    # 凭据只在构建适配器期间持有，离开会话后不再触碰 ORM 对象。
    with get_session_factory()() as session:
        api_key, base_url = key_service.resolve_credentials(session, config.provider_id)
        capabilities = capability_service.effective(
            session, config.provider_id, config.model
        )

    provider = LLMFactory.get_provider(
        config.provider_id,
        api_key=api_key,
        base_url=base_url,
        model=config.model,
        proxy=proxy,
        capabilities=capabilities,
    )
    request = ChatRequest(
        conversation_id=conversation_id,
        provider_id=config.provider_id,
        model=config.model,
        messages=[
            ChatMessage(
                role="user",
                content=VISION_PROMPT,
                attachment_ids=[attachment.id],
            )
        ],
        # 思考型视觉模型把思维链计入输出预算，预算给足才能完整转录。
        options=ChatOptions(max_tokens=4000),
    )

    parts: list[str] = []
    usage: UsageEvent | None = None
    async with asyncio.timeout(VISION_TIMEOUT_SECONDS):
        # 显式关闭上游流：超时或取消时避免连接悬挂。
        async with aclosing(
            provider.chat(request, {attachment.id: attachment})
        ) as events:
            async for event in events:
                if isinstance(event, TextDelta):
                    parts.append(event.text)
                elif isinstance(event, UsageEvent):
                    usage = event

    if usage is not None:
        usage_service.record(
            config.provider_id,
            config.model,
            usage.input_tokens,
            usage.output_tokens,
        )

    text = "".join(parts).strip()[:MAX_DESCRIPTION_CHARS]
    if not text:
        raise ProviderError(
            "empty_result", "视觉模型未返回图片描述", retryable=True
        )
    _store_description(key, text)
    return text
