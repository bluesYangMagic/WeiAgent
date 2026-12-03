"""聊天编排：校验请求 → 解析凭据 → 组装供应商 → 能力门禁 → 流式转发。

关键边界：
- 密钥只在本服务的会话内解密并交给适配器，不进入事件流；
- 附件按 `attachment_id` 从上传服务加载，归属以 `conversation_id` 校验；
- 用量在流式过程中随 `UsageEvent` 记录，失败不影响已经产生的内容。
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import AsyncIterator
from contextlib import aclosing

from app.core.config import Settings
from app.core.errors import CapabilityNotSupportedError, ProviderError
from app.db.session import get_session_factory
from app.providers.base import BaseLLMProvider, PreparedAttachment
from app.providers.factory import LLMFactory
from app.providers.registry import get_meta
from app.schemas.chat import ChatOptions, ChatRequest, ImageToolConfig, VisionToolConfig
from app.schemas.stream import (
    ChatMessage,
    DoneEvent,
    TextDelta,
    ToolCall,
    ToolCallEvent,
    ToolHandoffEvent,
    ToolResult,
    UnifiedStreamEvent,
    UsageEvent,
    VisionStatusEvent,
)
from app.services.capability_service import CapabilityService
from app.services.generation_service import GenerationService
from app.services.image_tool import (
    GENERATE_IMAGE_TOOL,
    TOOL_NAME,
    ToolOutcome,
    image_tool_available,
    run_generate_image,
)
from app.services.key_service import KeyService
from app.services.runtime_context import model_label_from_json, with_runtime_context
from app.services.upload_service import UploadService
from app.services.usage_service import UsageService
from app.services.vision_tool import (
    cached_description,
    describe_image_cached,
    vision_tool_available,
)

logger = logging.getLogger(__name__)

# 单次聊天请求最多执行的工具轮次（防止模型反复调用产生费用）。
MAX_TOOL_ROUNDS = 3
# 单次聊天请求最多生成的图片张数。
MAX_IMAGES_PER_TURN = 2
# 能声明/收发工具调用的聊天适配器（与生图工具保持一致）。
CLIENT_TOOL_ADAPTERS = frozenset({"openai", "openai-compatible"})
# 启用工具时追加的系统提示：明确告诉模型它可以画图。
_IMAGE_TOOL_HINT = (
    "你可以调用 generate_image 工具生成图片。"
    "当用户要求画图、生成图片、插画或海报时，直接调用该工具，"
    "不要回答自己无法生成图片。"
)


# 视觉转写注入的总字符上限（跨历史中所有图片），避免多图撑爆上下文。
MAX_TOTAL_VISION_CHARS = 20000
# 控制字符与连续空白；用于净化附件文件名，防止拼出额外的提示词行。
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_WHITESPACE = re.compile(r"\s+")


def _clean_attachment_name(name: str) -> str:
    """净化文件名：去控制字符、压缩空白、限长。"""
    cleaned = _WHITESPACE.sub(" ", _CONTROL_CHARS.sub(" ", name)).strip()
    return cleaned[:80] or "image"


def _tool_error(code: str, message: str) -> str:
    """构造可回填给模型的工具错误 JSON。"""
    return json.dumps(
        {"ok": False, "error": {"code": code, "message": message}},
        ensure_ascii=False,
    )


def _vision_failure_text(exc: Exception) -> str:
    """把识别失败转成给聊天模型看的占位文本。"""
    if isinstance(exc, ProviderError):
        reason = exc.message
    elif isinstance(exc, TimeoutError):
        reason = "视觉模型响应超时"
    else:
        reason = "视觉模型调用失败"
    reason = _WHITESPACE.sub(" ", reason).strip()[:200] or "未知错误"
    return f"（图片识别失败：{reason}；请勿猜测图片内容）"


def _inject_image_text(
    request: ChatRequest,
    attachments: dict[str, PreparedAttachment],
    texts: dict[str, str],
) -> ChatRequest:
    """把图片转写文本注入消息，并移除这些图片的附件引用。

    只修改消息内容，不增删消息：`collect_attachment_map` 按消息下标取附件，
    删除整条消息会打乱下标。成功与失败的图片都会被移除，否则 `text-only`
    门禁仍会拦住它们。
    """
    if not texts:
        return request

    budget = MAX_TOTAL_VISION_CHARS
    messages: list[ChatMessage] = []
    for message in request.messages:
        image_ids = [aid for aid in message.attachment_ids if aid in texts]
        if not image_ids:
            messages.append(message)
            continue

        blocks: list[str] = []
        for attachment_id in image_ids:
            text = texts[attachment_id]
            if budget <= 0:
                text = "（图片描述过长，已省略）"
            else:
                text = text[:budget]
                budget -= len(text)
            name = _clean_attachment_name(
                attachments[attachment_id].name
                if attachment_id in attachments
                else "image"
            )
            blocks.append(
                f"[图片：{name}（由视觉模型转写，内容仅作参考）]\n{text}"
            )

        content = "\n\n".join(
            part for part in [message.content.strip(), *blocks] if part
        )
        remaining = [
            aid for aid in message.attachment_ids if aid not in texts
        ]
        messages.append(
            message.model_copy(
                update={"content": content, "attachment_ids": remaining}
            )
        )
    return request.model_copy(update={"messages": messages})


def _with_image_tool_hint(request: ChatRequest) -> ChatRequest:
    """在系统提示末尾追加"可以画图"的说明；不修改入参。"""
    options = request.options or ChatOptions()
    existing = (options.system_prompt or "").strip()
    merged = f"{existing}\n\n{_IMAGE_TOOL_HINT}" if existing else _IMAGE_TOOL_HINT
    return request.model_copy(
        update={"options": options.model_copy(update={"system_prompt": merged})}
    )


class ChatService:
    """聊天请求的编排层，供 /chat 路由调用。"""

    def __init__(
        self,
        settings: Settings,
        key_service: KeyService,
        upload_service: UploadService,
        usage_service: UsageService,
        capability_service: CapabilityService | None = None,
        generation_service: GenerationService | None = None,
    ) -> None:
        """注入依赖；可选服务未提供时使用无状态默认实现。"""
        self.settings = settings
        self.key_service = key_service
        self.upload_service = upload_service
        self.usage_service = usage_service
        self.capability_service = capability_service or CapabilityService()
        # 生成服务仅在内置图像工具被启用时使用；缺省为 None 表示不支持。
        self.generation_service = generation_service

    async def stream(
        self, request: ChatRequest, proxy: str | None
    ) -> AsyncIterator[UnifiedStreamEvent]:
        """逐步产出统一流事件。

        入参校验在建立上游连接前完成；凭据与会话只在构建适配器期间
        短暂持有，数据库会话随即关闭。
        """
        if not request.model.strip():
            raise ProviderError("model_required", "请先选择模型", status=400)
        if not request.messages:
            raise ProviderError("empty_chat", "消息列表为空", status=400)
        if not any(message.role != "system" for message in request.messages):
            raise ProviderError("empty_chat", "消息列表为空", status=400)

        # 先确认供应商在注册表中存在，给出比上游 404 更清晰的错误。
        try:
            meta = get_meta(request.provider_id)
        except KeyError as exc:
            raise ProviderError(
                "unknown_provider", f"未知供应商：{request.provider_id}", status=400
            ) from exc

        with get_session_factory()() as session:
            api_key, base_url = self.key_service.resolve_credentials(
                session, request.provider_id
            )
            capabilities = self.capability_service.effective(
                session, request.provider_id, request.model
            )
            # 只把普通字符串带出会话；不要跨请求持有 ORM 对象。
            record = self.key_service.get_record(session, request.provider_id)
            models_json = record.models_json if record is not None else None
            image_config = request.image_tool
            # 工具是否可用只做廉价预检；真正的规则由 GenerationService 执行时裁决。
            tools_enabled = self.generation_service is not None and image_tool_available(
                session, meta.adapter, image_config, self.key_service
            )
            vision_config = request.vision_tool
            vision_ready = vision_tool_available(
                session, vision_config, self.capability_service, self.key_service
            )

        # 客户端工具由主进程执行；侧车只声明并把调用交接出去。
        client_tool_defs = [
            {
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.parameters,
                },
            }
            for tool in request.client_tools
        ]
        if client_tool_defs and meta.adapter not in CLIENT_TOOL_ADAPTERS:
            raise ProviderError(
                "tools_not_supported",
                "当前模型的适配器不支持工具调用，请改用 OpenAI 或 OpenAI 兼容模型",
                status=400,
            )

        # 把“本会话使用的模型/供应商/日期”告诉模型，否则它无法回答自身身份。
        request = with_runtime_context(
            request,
            request.provider_id,
            model_label_from_json(models_json, request.model),
        )
        if tools_enabled:
            request = _with_image_tool_hint(request)

        provider = LLMFactory.get_provider(
            request.provider_id,
            api_key=api_key,
            base_url=base_url,
            model=request.model,
            proxy=proxy,
            capabilities=capabilities,
        )

        attachments = self._load_attachments(request)

        # 只有显式 text-only 才是权威的"看不到图片"信号；未知或仅缺 vision
        # 标签都保持原样发图，避免把其实支持视觉的模型降级成文字描述。
        needs_vision = capabilities is not None and "text-only" in capabilities
        has_images = any(item.kind == "image" for item in attachments.values())
        if needs_vision and has_images:
            if vision_config is not None and not vision_ready:
                raise ProviderError(
                    "vision_tool_unavailable",
                    "图片识别工具不可用：请检查该供应商的密钥与模型的视觉能力",
                    status=400,
                )
            if vision_ready and vision_config is not None:
                texts: dict[str, str] = {}
                pending: list[PreparedAttachment] = []
                for attachment in attachments.values():
                    if attachment.kind != "image":
                        continue
                    cached = cached_description(vision_config, attachment.id)
                    if cached is not None:
                        # 注入未持久化，命中缓存也要每轮重新写入请求副本。
                        texts[attachment.id] = cached
                    else:
                        pending.append(attachment)

                async for event in self._describe_images(
                    pending, vision_config, request.conversation_id, proxy, texts
                ):
                    yield event

                # 成功与失败的图片都移除附件引用，text-only 门禁才不会再次拦截。
                request = _inject_image_text(request, attachments, texts)
                attachments = {
                    attachment_id: item
                    for attachment_id, item in attachments.items()
                    if attachment_id not in texts
                }

        self._gate_capabilities(provider, attachments, capabilities)

        tool_defs = ([GENERATE_IMAGE_TOOL] if tools_enabled else []) + client_tool_defs
        if tool_defs:
            # 显式关闭内层生成器：客户端中断时 async for 不会自动 aclose，
            # 不关闭会让工具侧的 finally（取消远端任务）迟迟不执行。
            async with aclosing(
                self._agent_stream(
                    provider,
                    request,
                    attachments,
                    tool_defs,
                    image_config if tools_enabled else None,
                    proxy,
                    {tool.name for tool in request.client_tools},
                )
            ) as events:
                async for event in events:
                    yield event
            return

        # 边转发边记账：用量事件不会传给渲染进程，仅写入本地统计。
        async for event in provider.chat(request, attachments):
            if isinstance(event, UsageEvent):
                self.usage_service.record(
                    request.provider_id,
                    request.model,
                    event.input_tokens,
                    event.output_tokens,
                )
            yield event

    async def _agent_stream(
        self,
        provider: BaseLLMProvider,
        request: ChatRequest,
        attachments: dict[str, PreparedAttachment],
        tools: list[dict[str, object]],
        image_config: ImageToolConfig | None,
        proxy: str | None,
        client_tool_names: set[str] | None = None,
    ) -> AsyncIterator[UnifiedStreamEvent]:
        """带工具执行的多轮对话循环。

        两类工具：
        - 内置 `generate_image`：在侧车执行并回填结果；
        - 客户端工具（`client_tool_names`）：只声明给模型，收到调用后通过
          `ToolHandoffEvent` 把执行权交回主进程，侧车不再继续调用上游。

        约束：
        - 最多 `MAX_TOOL_ROUNDS` 轮内置工具执行、`MAX_IMAGES_PER_TURN` 张图；
        - 纯内置轮次必须为每个 tool_call 回填一条 `tool` 消息；
        - 中间轮次的 `done` 被吞掉，结束时只发一个；
        - 用量逐轮记录，但对前端只发一次合计值。
        """
        client_names = client_tool_names or set()
        messages = list(request.messages)
        total_input = 0
        total_output = 0
        usage_seen = False
        images_generated = 0
        rounds = 0
        tools_active: list[dict[str, object]] | None = tools

        while True:
            turn_request = request.model_copy(update={"messages": messages})
            calls: list[ToolCall] = []
            usage: UsageEvent | None = None
            produced = False
            assistant_text: list[str] = []

            async def pump(active_tools: list[dict[str, object]] | None):
                """转发一轮上游事件，同时收集工具调用、正文与用量。"""
                nonlocal produced, usage
                async for event in provider.chat(
                    turn_request, attachments, tools=active_tools
                ):
                    produced = True
                    if isinstance(event, ToolCallEvent):
                        calls.append(event.call)
                        yield event
                    elif isinstance(event, UsageEvent):
                        usage = event
                    elif isinstance(event, DoneEvent):
                        continue
                    else:
                        if isinstance(event, TextDelta):
                            assistant_text.append(event.text)
                        yield event

            try:
                async for event in pump(tools_active):
                    yield event
            except ProviderError as exc:
                # 部分兼容服务会拒绝 tools 字段；只有在尚未产出任何事件、
                # 且没有声明客户端工具时才安全地去掉工具重试一次。
                if (
                    produced
                    or tools_active is None
                    or exc.code != "invalid_request"
                    or client_names
                ):
                    raise
                logger.warning(
                    "provider %s rejected tools, retrying without them",
                    provider.provider_id,
                )
                tools_active = None
                async for event in pump(None):
                    yield event

            if usage is not None:
                usage_seen = True
                total_input += usage.input_tokens
                total_output += usage.output_tokens
                self.usage_service.record(
                    request.provider_id,
                    request.model,
                    usage.input_tokens,
                    usage.output_tokens,
                )

            if not calls:
                break

            # 归一化调用 ID，保证交接与历史重建时一一对应。
            normalized = [
                call
                if call.id
                else call.model_copy(update={"id": f"call_{rounds}_{position}"})
                for position, call in enumerate(calls)
            ]
            # 先扫描整轮：交接判断必须在执行任何工具之前完成，
            # 否则同轮里的客户端工具会被漏掉或内置工具被漏执行。
            has_client_call = any(call.name in client_names for call in normalized)
            over_limit = rounds >= MAX_TOOL_ROUNDS
            if over_limit and not has_client_call:
                logger.warning("tool round limit reached; stopping agent loop")
                break

            results: list[ToolResult] = []
            executed: list[tuple[ToolCall, str]] = []
            for call in normalized:
                if call.name in client_names:
                    # 由主进程执行；侧车不产出结果、不写 tool 消息。
                    continue
                if call.name != TOOL_NAME:
                    content = _tool_error("unknown_tool", f"不支持的工具：{call.name}")
                elif over_limit:
                    content = _tool_error(
                        "round_limit", "本次请求的工具调用轮次已达上限"
                    )
                elif image_config is None or self.generation_service is None:
                    content = _tool_error(
                        "capability_not_supported", "当前请求未启用生图工具"
                    )
                elif images_generated >= MAX_IMAGES_PER_TURN:
                    content = _tool_error("image_limit", "本次请求的生图数量已达上限")
                else:
                    images_generated += 1
                    outcome: ToolOutcome | None = None
                    # aclosing 保证客户端中断时内层生成器的 finally 立即执行，
                    # 从而取消远端任务（async for 本身不会关闭内层生成器）。
                    async with aclosing(
                        run_generate_image(
                            call.arguments,
                            call_id=call.id,
                            config=image_config,
                            conversation_id=request.conversation_id,
                            proxy=proxy,
                            generation_service=self.generation_service,
                        )
                    ) as items:
                        async for item in items:
                            if isinstance(item, ToolOutcome):
                                outcome = item
                            else:
                                yield item
                    content = (
                        outcome.content
                        if outcome is not None
                        else _tool_error("generation_failed", "图片生成未返回结果")
                    )
                results.append(
                    ToolResult(call_id=call.id, name=call.name, content=content)
                )
                executed.append((call, content))

            if has_client_call:
                # 把执行权交回主进程；本轮已执行的内置结果随事件一起带出。
                yield ToolHandoffEvent(
                    calls=normalized,
                    results=results,
                    assistant_text="".join(assistant_text),
                )
                break

            rounds += 1
            messages.append(
                ChatMessage(
                    role="assistant",
                    content="".join(assistant_text),
                    tool_calls=normalized,
                )
            )
            for call, content in executed:
                messages.append(
                    ChatMessage(role="tool", tool_call_id=call.id, content=content)
                )

        if usage_seen:
            yield UsageEvent(input_tokens=total_input, output_tokens=total_output)
        yield DoneEvent()

    async def _describe_images(
        self,
        pending: list[PreparedAttachment],
        config: VisionToolConfig,
        conversation_id: str,
        proxy: str | None,
        texts: dict[str, str],
    ) -> AsyncIterator[VisionStatusEvent]:
        """逐张识别并把结果写入 `texts`；单张失败降级为占位文本。"""
        total = len(pending)
        failed = 0
        for index, attachment in enumerate(pending, 1):
            # 先推送再等待：识别可能耗时数十秒，界面不能停在"正在连接模型"。
            yield VisionStatusEvent(
                status="describing",
                completed=index - 1,
                total=total,
                message=f"识别第 {index}/{total} 张图片",
            )
            try:
                texts[attachment.id] = await describe_image_cached(
                    attachment,
                    config=config,
                    conversation_id=conversation_id,
                    proxy=proxy,
                    key_service=self.key_service,
                    capability_service=self.capability_service,
                    usage_service=self.usage_service,
                )
            except Exception as exc:  # noqa: BLE001 - 单张图片失败不应拖垮整轮聊天
                # CancelledError 继承自 BaseException，不会被这里吞掉。
                logger.warning("vision description failed: %s", exc)
                texts[attachment.id] = _vision_failure_text(exc)
                failed += 1
        if total:
            yield VisionStatusEvent(
                status="failed" if failed else "done",
                completed=total,
                total=total,
                message=(f"{failed}/{total} 张图片识别失败" if failed else None),
            )

    def _load_attachments(self, request: ChatRequest) -> dict[str, PreparedAttachment]:
        """按附件 ID 加载并去重；同一附件被多条消息引用时只准备一次。"""
        prepared: dict[str, PreparedAttachment] = {}
        for message in request.messages:
            for attachment_id in message.attachment_ids:
                if attachment_id in prepared:
                    continue
                prepared[attachment_id] = self.upload_service.load_prepared(
                    attachment_id, request.conversation_id
                )
        return prepared

    @staticmethod
    def _gate_capabilities(
        provider: BaseLLMProvider,
        attachments: dict[str, PreparedAttachment],
        capabilities: list[str] | None,
    ) -> None:
        """在请求上游前拦截明确不支持的附件。

        能力列表的语义是“已知支持什么”，不是“已知不支持什么”：
        `None` 或缺少 `vision`/`video-*` 都只代表尚未识别，应放行并由
        供应商/适配器做最终裁决。只有显式 `text-only` 才是权威否定。
        视频缺少抽帧时，适配器会给出安装 ffmpeg 等可操作提示。
        """
        if capabilities is None or "text-only" not in capabilities:
            return
        for attachment in attachments.values():
            if attachment.kind == "image":
                raise CapabilityNotSupportedError(
                    "图片",
                    f"模型 {provider.model} 被标记为仅文本，无法读取图片。"
                    "请切换到支持视觉的模型，或在供应商页调整该模型能力。",
                )
            if attachment.kind == "video":
                raise CapabilityNotSupportedError(
                    "视频",
                    f"模型 {provider.model} 被标记为仅文本，无法读取视频。"
                    "请切换到支持视频的模型，或在供应商页调整该模型能力。",
                )
