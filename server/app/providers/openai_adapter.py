"""OpenAI 原生适配器。

负责 /chat/completions 流式解析、附件内联（图片 base64、文档转文本、
视频抽帧），以及 /models 列表拉取。DeepSeek/Qwen/Ollama 等
OpenAI 兼容服务复用该实现（见 openai_compatible_adapter）。
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from collections.abc import AsyncIterator
from typing import Any

import httpx

from app.core.errors import ProviderError
from app.core.logging import scrub
from app.providers.base import (
    BaseLLMProvider,
    PreparedAttachment,
    collect_attachment_map,
    ensure_ok,
    iter_sse_data,
    make_client,
)
from app.providers.model_ranking import sort_models
from app.providers.params import openai_options
from app.providers.registry import infer_capabilities
from app.schemas.chat import ChatRequest
from app.schemas.provider import ModelInfo
from app.schemas.stream import (
    DoneEvent,
    ReasoningDelta,
    TextDelta,
    ToolCall,
    ToolCallEvent,
    UnifiedStreamEvent,
    UsageEvent,
)

logger = logging.getLogger(__name__)


def as_openai_content(parts: list[dict[str, Any]]) -> str | list[dict[str, Any]]:
    """纯文本消息折叠为字符串，含多模态部分时保持数组结构。

    部分兼容服务对纯字符串 content 支持更好，因此这里做最小化降级。
    """
    if all(part.get("type") == "text" for part in parts):
        return "".join(str(part.get("text", "")) for part in parts)
    return parts


def image_part_b64(mime: str, data_b64: str) -> dict[str, Any]:
    """构造 OpenAI 的 base64 图片内容块。"""
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data_b64}"}}


def image_part_bytes(mime: str, data: bytes) -> dict[str, Any]:
    """把原始字节编码为 base64 图片内容块。"""
    return image_part_b64(mime, base64.b64encode(data).decode("ascii"))


class OpenAIProvider(BaseLLMProvider):
    """OpenAI 协议实现（含兼容服务的公共行为）。"""

    adapter = "openai"

    @property
    def _supports_stream_options(self) -> bool:
        """Ollama 不认识 `stream_options`，需要跳过以免请求被拒。"""
        return self.provider_id != "ollama"

    def _headers(self) -> dict[str, str]:
        """构造请求头；仅在存在密钥时附加 Authorization。"""
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        if self.provider_id == "openrouter":
            # OpenRouter 用这两个头做来源统计，不会影响功能。
            headers["HTTP-Referer"] = "https://weiagent.local"
            headers["X-Title"] = "WeiAgent"
        return headers

    def _system_prompt(self, request: ChatRequest) -> str | None:
        """合并历史中的 system 消息与请求级系统提示。

        请求级提示排在最前，多个片段用空行分隔。
        """
        pieces = [
            message.content.strip()
            for message in request.messages
            if message.role == "system" and message.content.strip()
        ]
        if request.options and request.options.system_prompt:
            pieces.insert(0, request.options.system_prompt.strip())
        return "\n\n".join(piece for piece in pieces if piece) or None

    def _build_messages(
        self,
        request: ChatRequest,
        attachments: dict[str, list[PreparedAttachment]],
    ) -> list[dict[str, Any]]:
        """把统一消息与附件转换为 OpenAI messages 结构。

        附件展开规则：
        - 图片：内联 base64；
        - 文档：读取抽取文本，作为带文件名的文本块；
        - 视频：使用抽帧（每帧一张图片 + 时间戳文本）；没有帧时明确报错。
        """
        messages: list[dict[str, Any]] = []
        system = self._system_prompt(request)
        if system:
            messages.append({"role": "system", "content": system})

        for index, message in enumerate(request.messages):
            if message.role == "system":
                continue
            # 工具结果必须是纯字符串 content，并携带对应的 tool_call_id；
            # 不能走下面的多模态 parts 展开路径。
            if message.role == "tool":
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": message.tool_call_id or "",
                        "content": message.content,
                    }
                )
                continue
            # 带工具调用的助手消息：content 可能为空，用 null 表示。
            # ID 缺失时生成稳定兜底值，保证与后续 tool 消息能对上。
            if message.role == "assistant" and message.tool_calls:
                messages.append(
                    {
                        "role": "assistant",
                        "content": message.content or None,
                        "tool_calls": [
                            {
                                "id": call.id or f"call_{index}_{position}",
                                "type": "function",
                                "function": {
                                    "name": call.name,
                                    "arguments": call.arguments or "{}",
                                },
                            }
                            for position, call in enumerate(message.tool_calls)
                        ],
                    }
                )
                continue
            parts: list[dict[str, Any]] = []
            if message.content:
                parts.append({"type": "text", "text": message.content})

            for attachment in attachments.get(str(index), []):
                if attachment.kind == "image":
                    mime, data = attachment.image_payload()
                    parts.append(image_part_b64(mime, data))
                elif attachment.kind == "document":
                    parts.append(
                        {
                            "type": "text",
                            "text": f"[文档：{attachment.name}]\n{attachment.document_text()}",
                        }
                    )
                elif attachment.kind == "video":
                    if not attachment.frames:
                        raise ProviderError(
                            "capability_not_supported",
                            attachment.preprocess_error
                            or "当前模型无法读取视频：请改用支持原生视频的 Gemini，或安装 ffmpeg 以启用抽帧。",
                            status=400,
                        )
                    for frame in attachment.frames:
                        parts.append(image_part_bytes("image/jpeg", frame.path.read_bytes()))
                        parts.append(
                            {"type": "text", "text": f"[视频帧 @ {frame.timestamp:.0f}s]"}
                        )

            if not parts:
                parts.append({"type": "text", "text": ""})

            role = "assistant" if message.role == "assistant" else "user"
            messages.append({"role": role, "content": as_openai_content(parts)})
        return messages

    async def chat(
        self,
        request: ChatRequest,
        attachments: dict[str, PreparedAttachment],
        *,
        tools: list[dict[str, object]] | None = None,
    ) -> AsyncIterator[UnifiedStreamEvent]:
        """发起流式聊天并逐步产出统一事件。

        工具调用是增量到达的，按 `index` 累积，在 finish_reason 或流结束时
        才整体发出。异常路径会把底层错误转换为可读的 `ProviderError`。
        """
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": self._build_messages(request, collect_attachment_map(request, attachments)),
            "stream": True,
        }
        # 仅在有工具时下发；不设 tool_choice，保持供应商默认的 auto。
        if tools:
            payload["tools"] = tools
        if self._supports_stream_options:
            payload["stream_options"] = {"include_usage": True}
        # 参数映射集中在 params.py：温度、token 上限字段名与推理强度
        # 都按供应商/模型家族裁剪，避免未知字段触发 400。
        payload.update(openai_options(self.model, self.provider_id, request.options))

        tool_accumulator: dict[int, dict[str, Any]] = {}
        usage: tuple[int, int] | None = None
        # 只告警一次：部分中转会返回与实际请求不同的 model，便于用户排查。
        served_warned = False

        try:
            async with make_client(self.proxy) as client:
                async with client.stream(
                    "POST",
                    f"{self.base_url}/chat/completions",
                    json=payload,
                    headers=self._headers(),
                ) as response:
                    await ensure_ok(response)
                    async for data in iter_sse_data(response):
                        chunk = json.loads(data)
                        if isinstance(chunk, dict) and chunk.get("error"):
                            raise ProviderError(
                                "provider_error",
                                str(chunk["error"].get("message", chunk["error"])),
                                status=400,
                            )

                        # 记录供应商实际返回的模型 ID；与请求不一致时告警一次。
                        served = chunk.get("model") if isinstance(chunk, dict) else None
                        if (
                            not served_warned
                            and isinstance(served, str)
                            and served
                            and served != self.model
                        ):
                            served_warned = True
                            logger.warning(
                                "provider served model %s for requested model %s",
                                served,
                                self.model,
                            )

                        raw_usage = chunk.get("usage") or {}
                        if raw_usage:
                            usage = (
                                int(raw_usage.get("prompt_tokens") or raw_usage.get("input_tokens") or 0),
                                int(
                                    raw_usage.get("completion_tokens")
                                    or raw_usage.get("output_tokens")
                                    or 0
                                ),
                            )

                        for choice in chunk.get("choices") or []:
                            delta = choice.get("delta") or {}
                            reasoning = delta.get("reasoning_content") or delta.get("reasoning")
                            if isinstance(reasoning, str) and reasoning:
                                yield ReasoningDelta(text=reasoning)

                            content = delta.get("content")
                            if isinstance(content, str) and content:
                                yield TextDelta(text=content)
                            elif isinstance(content, list):
                                for part in content:
                                    if isinstance(part, dict) and part.get("text"):
                                        yield TextDelta(text=str(part["text"]))

                            for tool_delta in delta.get("tool_calls") or []:
                                index = int(tool_delta.get("index", 0))
                                entry = tool_accumulator.setdefault(
                                    index, {"id": None, "name": "", "arguments": ""}
                                )
                                if tool_delta.get("id"):
                                    entry["id"] = tool_delta["id"]
                                function = tool_delta.get("function") or {}
                                if function.get("name"):
                                    entry["name"] = function["name"]
                                if function.get("arguments"):
                                    entry["arguments"] += function["arguments"]

                            finish_reason = choice.get("finish_reason")
                            if finish_reason == "length":
                                raise ProviderError(
                                    "output_truncated",
                                    "模型输出达到最大长度限制（finish_reason=length），"
                                    "本轮内容可能被截断。请发送「继续」，或在设置中提高最大输出 token。",
                                    retryable=False,
                                    status=400,
                                )
                            if finish_reason and tool_accumulator:
                                for index in sorted(tool_accumulator):
                                    entry = tool_accumulator[index]
                                    if entry["name"]:
                                        yield ToolCallEvent(
                                            call=ToolCall(
                                                id=entry["id"] or f"call_{index}",
                                                name=entry["name"],
                                                arguments=entry["arguments"],
                                            )
                                        )
                                tool_accumulator.clear()
        except asyncio.CancelledError:
            raise
        except ProviderError:
            raise
        except httpx.TimeoutException as exc:
            raise self._network_error(f"请求超时：{exc}") from exc
        except httpx.HTTPError as exc:
            raise self._network_error(str(exc)) from exc
        except (json.JSONDecodeError, ValueError) as exc:
            raise ProviderError(
                "bad_provider_response", f"无法解析供应商流式响应：{exc}", retryable=True
            ) from exc

        for index in sorted(tool_accumulator):
            entry = tool_accumulator[index]
            if entry["name"]:
                yield ToolCallEvent(
                    call=ToolCall(
                        id=entry["id"] or f"call_{index}",
                        name=entry["name"],
                        arguments=entry["arguments"],
                    )
                )
        if usage:
            yield UsageEvent(input_tokens=usage[0], output_tokens=usage[1])
        yield DoneEvent()

    def _network_error(self, detail: str) -> ProviderError:
        """构造网络错误；配置了代理时归因为代理问题并提示具体地址。"""
        suffix = f"（代理：{self.proxy}）" if self.proxy else ""
        return ProviderError(
            "proxy_error" if self.proxy else "network_error",
            f"无法连接供应商，请检查网络或代理设置{suffix}：{scrub(detail)}",
            retryable=True,
        )

    async def list_models(self) -> list[ModelInfo]:
        """拉取 /models 并按 ID 排序；能力由注册表启发式推断。"""
        try:
            async with make_client(self.proxy) as client:
                response = await client.get(f"{self.base_url}/models", headers=self._headers())
                await ensure_ok(response)
                payload = response.json()
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise self._network_error(str(exc)) from exc

        items = payload.get("data") if isinstance(payload, dict) else payload
        models: list[ModelInfo] = []
        for item in items or []:
            model_id = item.get("id") if isinstance(item, dict) else str(item)
            if not model_id:
                continue
            models.append(
                ModelInfo(
                    id=model_id,
                    label=(item.get("name") if isinstance(item, dict) else None) or model_id,
                    capabilities=infer_capabilities(self.provider_id, model_id),
                )
            )
        return sort_models(models)
