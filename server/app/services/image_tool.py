"""内置图像工具的声明与执行。

聊天模型只负责决定"画什么"；具体用哪个供应商、哪个模型由用户在主进程
设置里单独配置，并通过 `ChatRequest.image_tool` 传给侧车。

执行复用 :class:`GenerationService` 的异步作业，因此自动继承它的参数校验、
能力门禁、官方 DeepSeek 拦截、并发上限、临时文件清理与附件入库。
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from dataclasses import dataclass

from sqlalchemy.orm import Session

from app.core.errors import ProviderError
from app.providers.registry import PROVIDERS
from app.schemas.chat import ImageToolConfig
from app.schemas.generation import GenerationError, GenerationRequest
from app.schemas.stream import (
    GenerationProgressEvent,
    GenerationResultEvent,
    UnifiedStreamEvent,
)
from app.services.generation_service import GenerationService, _IMAGE_SIZES
from app.services.key_service import KeyService

# 工具名；模型侧按此名称调用。
TOOL_NAME = "generate_image"
# 轮询间隔（秒）：渲染层 4 秒静默会触发对账轮询，1 秒一条进度也兼作 SSE 保活。
POLL_INTERVAL_SECONDS = 1.0
# 提示词上限，与 GenerationRequest 的约束保持一致。
MAX_PROMPT_LENGTH = 4000

# 可以主动发起工具调用的聊天适配器。
_CHAT_TOOL_ADAPTERS = frozenset({"openai", "openai-compatible"})
# 能执行图片生成的供应商适配器。
_IMAGE_ADAPTERS = frozenset({"openai", "openai-compatible", "gemini"})

# OpenAI function 协议的工具定义。
GENERATE_IMAGE_TOOL: dict[str, object] = {
    "type": "function",
    "function": {
        "name": TOOL_NAME,
        "description": (
            "根据文字描述生成一张图片。当用户要求画图、生成图片、插画、海报、"
            "头像、壁纸等视觉内容时调用。不要回答自己无法生成图片。"
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "prompt": {
                    "type": "string",
                    "description": "画面的详细描述，包含主体、风格、构图、光线等。",
                },
                "size": {
                    "type": "string",
                    "enum": sorted(_IMAGE_SIZES),
                    "description": "输出尺寸；不确定时使用 auto，由供应商决定。",
                },
            },
            "required": ["prompt"],
        },
    },
}


@dataclass(frozen=True)
class ToolOutcome:
    """一次工具执行的最终结果，作为 `tool` 消息回填给模型。"""

    # 紧凑 JSON 字符串；不含 base64，避免把图片塞回上下文。
    content: str


def _failure(code: str, message: str) -> ToolOutcome:
    """构造失败结果；模型据此向用户解释或自行重试。"""
    return ToolOutcome(
        content=json.dumps(
            {"ok": False, "error": {"code": code, "message": message}},
            ensure_ascii=False,
        )
    )


def image_tool_available(
    session: Session,
    chat_adapter: str,
    config: ImageToolConfig | None,
    key_service: KeyService,
) -> bool:
    """判断是否应把 `generate_image` 告诉模型。

    只做廉价判断；能力门禁、端点拦截与密钥有效性由
    :meth:`GenerationService.submit` 在执行时统一裁决。
    """
    if config is None or chat_adapter not in _CHAT_TOOL_ADAPTERS:
        return False
    meta = PROVIDERS.get(config.provider_id)
    if meta is None or meta.adapter not in _IMAGE_ADAPTERS:
        return False
    if not config.model.strip():
        return False
    # 仅确认"已配置"；空密钥仍可能在上游 401，属可接受的启发式。
    if meta.requires_key and key_service.get_record(session, config.provider_id) is None:
        return False
    return True


def _parse_arguments(raw: str) -> tuple[str, str] | ToolOutcome:
    """解析工具参数并夹紧到服务端允许的取值。

    模型给错参数不应中断对话：所有异常都转成可回填的失败结果。
    """
    try:
        payload = json.loads(raw or "{}")
    except (json.JSONDecodeError, TypeError):
        return _failure("invalid_arguments", "工具参数不是合法的 JSON")
    if not isinstance(payload, dict):
        return _failure("invalid_arguments", "工具参数必须是对象")

    prompt = payload.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        return _failure("empty_prompt", "缺少画面描述（prompt）")
    prompt = prompt.strip()[:MAX_PROMPT_LENGTH]

    size = payload.get("size")
    if not isinstance(size, str) or size not in _IMAGE_SIZES:
        size = "auto"
    return prompt, size


def _success(attachment: object) -> ToolOutcome:
    """构造成功结果；只回传附件元数据，图片本身由界面展示。"""
    return ToolOutcome(
        content=json.dumps(
            {
                "ok": True,
                "attachmentId": getattr(attachment, "id", ""),
                "name": getattr(attachment, "name", ""),
                "mime": getattr(attachment, "mime", "image/png"),
                "size": getattr(attachment, "size", 0),
                "note": "图片已生成并展示给用户",
            },
            ensure_ascii=False,
        )
    )


async def run_generate_image(
    arguments: str,
    *,
    call_id: str | None,
    config: ImageToolConfig,
    conversation_id: str,
    proxy: str | None,
    generation_service: GenerationService,
) -> AsyncIterator[UnifiedStreamEvent | ToolOutcome]:
    """执行一次生图：提交任务 → 轮询 → 产出进度/结果 → 回填工具结果。

    生成器同时承担"推送流事件"与"返回工具结果"两件事：流事件照常 yield，
    最后以一个 :class:`ToolOutcome` 结束。
    """
    parsed = _parse_arguments(arguments)
    if isinstance(parsed, ToolOutcome):
        yield parsed
        return
    prompt, size = parsed

    request = GenerationRequest(
        conversation_id=conversation_id,
        provider_id=config.provider_id,
        model=config.model,
        kind="image",
        prompt=prompt,
        size=size,
    )

    # 提交失败（缺密钥、并发上限、能力不符）只影响本次工具调用。
    try:
        job_id = await generation_service.submit(request, proxy)
    except ProviderError as exc:
        error = GenerationError(code=exc.code, message=exc.message, retryable=exc.retryable)
        yield GenerationResultEvent(call_id=call_id, error=error)
        yield _failure(exc.code, exc.message)
        return

    finished = False
    try:
        # 首条进度必须在 try 之内：若客户端恰好在此时中断，
        # finally 才能取消刚提交的远端任务。
        yield GenerationProgressEvent(
            call_id=call_id, status="queued", progress=0, message="排队中"
        )
        while True:
            try:
                state = generation_service.state(job_id)
            except ProviderError as exc:
                yield GenerationResultEvent(
                    call_id=call_id,
                    error=GenerationError(code=exc.code, message=exc.message, retryable=True),
                )
                yield _failure(exc.code, exc.message)
                return

            if state.status == "succeeded":
                finished = True
                if state.attachment is None:
                    error = GenerationError(
                        code="empty_result", message="生成完成但未返回文件", retryable=True
                    )
                    yield GenerationResultEvent(call_id=call_id, error=error)
                    yield _failure(error.code, error.message)
                    return
                yield GenerationResultEvent(call_id=call_id, attachment=state.attachment)
                yield _success(state.attachment)
                return

            if state.status == "failed":
                finished = True
                error = state.error or GenerationError(
                    code="generation_failed", message="图片生成失败", retryable=True
                )
                yield GenerationResultEvent(call_id=call_id, error=error)
                yield _failure(error.code, error.message)
                return

            if state.status == "cancelled":
                finished = True
                error = GenerationError(
                    code="cancelled", message="图片生成已取消", retryable=True
                )
                yield GenerationResultEvent(call_id=call_id, error=error)
                yield _failure(error.code, error.message)
                return

            yield GenerationProgressEvent(
                call_id=call_id,
                status="running" if state.status == "running" else "queued",
                progress=state.progress,
                message=state.message,
            )
            await asyncio.sleep(POLL_INTERVAL_SECONDS)
    finally:
        # 任何提前退出（客户端取消、异常）都要停掉远端任务，
        # 否则它会占用 MAX_ACTIVE_JOBS 的一个槽直到超时。
        if not finished:
            try:
                await generation_service.cancel(job_id)
            except Exception:  # noqa: BLE001 - 取消是尽力而为
                pass
