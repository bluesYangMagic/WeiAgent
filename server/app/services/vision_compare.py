"""双图视觉比对。

用于「代码预览截图 vs 画布设计目标」的自动校对：把两张图片交给一个视觉
模型，返回结构化的差异说明。与图片识别工具不同，这里不做缓存——每次预览
都是新的画面。
"""

from __future__ import annotations

import asyncio
import os
import tempfile
from contextlib import aclosing
from pathlib import Path

from app.core.errors import CapabilityNotSupportedError, ProviderError
from app.db.session import get_session_factory
from app.providers.base import PreparedAttachment
from app.providers.factory import LLMFactory
from app.providers.registry import get_meta
from app.schemas.chat import ChatMessage, ChatOptions, ChatRequest
from app.schemas.stream import TextDelta, UsageEvent
from app.services.capability_service import CapabilityService
from app.services.key_service import KeyService
from app.services.usage_service import UsageService

# 单张图片上限。
MAX_COMPARE_BYTES = 10 * 1024 * 1024
# 比对调用的整体超时。
COMPARE_TIMEOUT_SECONDS = 120
# 返回文本上限，避免过长内容挤占调用方上下文。
MAX_COMPARE_CHARS = 8000

_DEFAULT_INSTRUCTION = (
    "图 A 是设计目标（画布导出），图 B 是实现预览（代码渲染）。"
    "请对比两者的布局、间距、字号层级、颜色与遮挡关系，"
    "按严重程度列出具体差异，并给出可执行的修正建议。"
    "只描述确实可见的差异，不要猜测。"
)


def _write_temp(data: bytes, suffix: str) -> Path:
    """把上传字节写成临时文件，供适配器读取；调用方负责删除。"""
    descriptor, raw = tempfile.mkstemp(suffix=suffix)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(data)
    return Path(raw)


def _attachment(identifier: str, path: Path, data: bytes, label: str) -> PreparedAttachment:
    return PreparedAttachment(
        id=identifier,
        kind="image",
        name=label,
        mime="image/png",
        size=len(data),
        original_path=path,
    )


async def _run_vision(
    *,
    provider_id: str,
    model: str,
    content: str,
    images: list[bytes],
    labels: list[str],
    proxy: str | None,
    key_service: KeyService,
    capability_service: CapabilityService,
    usage_service: UsageService,
    max_tokens: int = 2000,
) -> str:
    """共用的一次视觉调用：把若干图片与指令交给视觉模型。"""
    if not model.strip():
        raise ProviderError("model_required", "请先配置视觉比对模型", status=400)
    for image in images:
        if len(image) > MAX_COMPARE_BYTES:
            raise ProviderError("file_too_large", "图片超过 10MB 上限", status=413)

    try:
        meta = get_meta(provider_id)
    except KeyError as exc:
        raise ProviderError(
            "unknown_provider", f"未知供应商：{provider_id}", status=400
        ) from exc

    with get_session_factory()() as session:
        api_key, base_url = key_service.resolve_credentials(session, provider_id)
        capabilities = capability_service.effective(session, provider_id, model)
    # 与聊天侧车保持一致：只有显式 text-only 才是权威否定；
    # 缺少 vision 标签只代表尚未识别，按原样发图交给供应商裁决。
    if capabilities is not None and "text-only" in capabilities:
        raise CapabilityNotSupportedError(
            "视觉", f"模型 {model} 被标记为仅文本，无法读取图片"
        )
    if meta.adapter not in ("openai", "openai-compatible", "anthropic", "gemini"):
        raise CapabilityNotSupportedError("视觉", "当前适配器不支持图片输入")

    provider = LLMFactory.get_provider(
        provider_id,
        api_key=api_key,
        base_url=base_url,
        model=model,
        proxy=proxy,
        capabilities=capabilities,
    )

    paths = [_write_temp(image, ".png") for image in images]
    try:
        ids = [f"{index:032x}" for index in range(len(images))]
        request = ChatRequest(
            conversation_id="vision-assist",
            provider_id=provider_id,
            model=model,
            messages=[
                ChatMessage(role="user", content=content, attachment_ids=ids)
            ],
            options=ChatOptions(max_tokens=max_tokens),
        )
        attachments = {
            identifier: _attachment(identifier, path, image, label)
            for identifier, path, image, label in zip(ids, paths, images, labels)
        }

        parts: list[str] = []
        usage: UsageEvent | None = None
        async with asyncio.timeout(COMPARE_TIMEOUT_SECONDS):
            async with aclosing(provider.chat(request, attachments)) as events:
                async for event in events:
                    if isinstance(event, TextDelta):
                        parts.append(event.text)
                    elif isinstance(event, UsageEvent):
                        usage = event
        if usage is not None:
            usage_service.record(
                provider_id, model, usage.input_tokens, usage.output_tokens
            )
        text = "".join(parts).strip()[:MAX_COMPARE_CHARS]
        if not text:
            raise ProviderError("empty_result", "视觉模型未返回结论", retryable=True)
        return text
    finally:
        for path in paths:
            path.unlink(missing_ok=True)


async def describe_visual(
    *,
    provider_id: str,
    model: str,
    instruction: str,
    image: bytes,
    proxy: str | None,
    key_service: KeyService,
    capability_service: CapabilityService,
    usage_service: UsageService,
) -> str:
    """对单张图片做描述/检查；用于画布自检。"""
    return await _run_vision(
        provider_id=provider_id,
        model=model,
        content=instruction.strip() or "请描述这张图片，并指出明显的排版或可读性问题。",
        images=[image],
        labels=["canvas.png"],
        proxy=proxy,
        key_service=key_service,
        capability_service=capability_service,
        usage_service=usage_service,
        # 参考图/画布图片需要完整转写，预算与聊天内置识图工具对齐。
        max_tokens=4000,
    )


async def compare_images(
    *,
    provider_id: str,
    model: str,
    instruction: str,
    image_a: bytes,
    image_b: bytes,
    proxy: str | None,
    key_service: KeyService,
    capability_service: CapabilityService,
    usage_service: UsageService,
) -> str:
    """调用视觉模型比对两张图片，返回文本结论。"""
    if not model.strip():
        raise ProviderError("model_required", "请先配置视觉比对模型", status=400)
    if len(image_a) > MAX_COMPARE_BYTES or len(image_b) > MAX_COMPARE_BYTES:
        raise ProviderError("file_too_large", "图片超过 10MB 上限", status=413)

    try:
        meta = get_meta(provider_id)
    except KeyError as exc:
        raise ProviderError(
            "unknown_provider", f"未知供应商：{provider_id}", status=400
        ) from exc

    with get_session_factory()() as session:
        api_key, base_url = key_service.resolve_credentials(session, provider_id)
        capabilities = capability_service.effective(session, provider_id, model)
    if capabilities is not None and "text-only" in capabilities:
        raise CapabilityNotSupportedError(
            "视觉", f"模型 {model} 被标记为仅文本，无法用于图片比对"
        )
    if meta.adapter not in ("openai", "openai-compatible", "anthropic", "gemini"):
        raise CapabilityNotSupportedError("视觉", "当前适配器不支持图片输入")

    provider = LLMFactory.get_provider(
        provider_id,
        api_key=api_key,
        base_url=base_url,
        model=model,
        proxy=proxy,
        capabilities=capabilities,
    )

    path_a = _write_temp(image_a, ".png")
    path_b = _write_temp(image_b, ".png")
    try:
        id_a = "a" * 32
        id_b = "b" * 32
        request = ChatRequest(
            conversation_id="vision-compare",
            provider_id=provider_id,
            model=model,
            messages=[
                ChatMessage(
                    role="user",
                    content=(
                        f"{instruction.strip() or _DEFAULT_INSTRUCTION}\n\n"
                        "图 A（design.png）是设计目标；图 B（preview.png）是实现预览。"
                    ),
                    attachment_ids=[id_a, id_b],
                )
            ],
            options=ChatOptions(max_tokens=2000),
        )
        attachments = {
            id_a: _attachment(id_a, path_a, image_a, "design.png"),
            id_b: _attachment(id_b, path_b, image_b, "preview.png"),
        }

        parts: list[str] = []
        usage: UsageEvent | None = None
        async with asyncio.timeout(COMPARE_TIMEOUT_SECONDS):
            async with aclosing(provider.chat(request, attachments)) as events:
                async for event in events:
                    if isinstance(event, TextDelta):
                        parts.append(event.text)
                    elif isinstance(event, UsageEvent):
                        usage = event
        if usage is not None:
            usage_service.record(
                provider_id, model, usage.input_tokens, usage.output_tokens
            )
        text = "".join(parts).strip()[:MAX_COMPARE_CHARS]
        if not text:
            raise ProviderError("empty_result", "视觉模型未返回比对结论", retryable=True)
        return text
    finally:
        path_a.unlink(missing_ok=True)
        path_b.unlink(missing_ok=True)
