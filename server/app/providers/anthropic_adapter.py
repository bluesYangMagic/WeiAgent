"""Anthropic Messages API 适配器。

与 OpenAI 的差异：
- system 提示是顶层字段，而不是一条消息；
- 附件使用 `image` / `document` 内容块，PDF 在大小允许时可直接内联；
- 流事件以 `content_block_*` 组织，工具参数通过 `input_json_delta` 增量拼接。
"""

from __future__ import annotations

import asyncio
import base64
import json
from collections.abc import AsyncIterator
from typing import Any

import httpx

from app.core.errors import ProviderError
from app.providers.base import (
    BaseLLMProvider,
    PreparedAttachment,
    collect_attachment_map,
    ensure_ok,
    iter_sse_data,
    make_client,
    network_error,
)
from app.providers.params import anthropic_options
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

# Anthropic 要求的 API 版本头。
ANTHROPIC_VERSION = "2023-06-01"
# PDF 原生内联的大小上限；超过则降级为文本抽取。
MAX_NATIVE_PDF_BYTES = 10 * 1024 * 1024


class AnthropicProvider(BaseLLMProvider):
    """Anthropic Messages 协议的流式实现。"""

    adapter = "anthropic"

    def _headers(self) -> dict[str, str]:
        """构造请求头；密钥通过 `x-api-key` 传递而非 Bearer。"""
        headers = {
            "anthropic-version": ANTHROPIC_VERSION,
            "content-type": "application/json",
            "accept": "text/event-stream",
        }
        if self.api_key:
            headers["x-api-key"] = self.api_key
        return headers

    def _system_prompt(self, request: ChatRequest) -> str | None:
        """合并 system 消息与系统提示（请求级提示优先）。"""
        pieces = [
            message.content.strip()
            for message in request.messages
            if message.role == "system" and message.content.strip()
        ]
        if request.options and request.options.system_prompt:
            pieces.insert(0, request.options.system_prompt.strip())
        return "\n\n".join(piece for piece in pieces if piece) or None

    def _attachment_blocks(self, attachment: PreparedAttachment) -> list[dict[str, Any]]:
        """把单个附件转换为 Anthropic 内容块。

        - 图片：base64 图片块；
        - PDF（≤10MB）：原生 document 块，其余文档降级为文本；
        - 视频：仅支持抽帧，没有帧时明确报错。
        """
        if attachment.kind == "image":
            mime, data = attachment.image_payload()
            return [{"type": "image", "source": {"type": "base64", "media_type": mime, "data": data}}]

        if attachment.kind == "document":
            if attachment.mime == "application/pdf" and attachment.size <= MAX_NATIVE_PDF_BYTES:
                encoded = base64.b64encode(attachment.original_path.read_bytes()).decode("ascii")
                return [
                    {
                        "type": "document",
                        "source": {
                            "type": "base64",
                            "media_type": "application/pdf",
                            "data": encoded,
                        },
                        "title": attachment.name,
                    }
                ]
            return [
                {
                    "type": "text",
                    "text": f"[文档：{attachment.name}]\n{attachment.document_text()}",
                }
            ]

        if attachment.kind == "video":
            if not attachment.frames:
                raise ProviderError(
                    "capability_not_supported",
                    attachment.preprocess_error
                    or "当前模型无法读取视频：请改用支持原生视频的 Gemini，或安装 ffmpeg 以启用抽帧。",
                    status=400,
                )
            blocks: list[dict[str, Any]] = []
            for frame in attachment.frames:
                encoded = base64.b64encode(frame.path.read_bytes()).decode("ascii")
                blocks.append(
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/jpeg",
                            "data": encoded,
                        },
                    }
                )
                blocks.append({"type": "text", "text": f"[视频帧 @ {frame.timestamp:.0f}s]"})
            return blocks

        return []

    def _build_messages(
        self,
        request: ChatRequest,
        attachments: dict[str, list[PreparedAttachment]],
    ) -> list[dict[str, Any]]:
        """构建 messages 数组（system 消息由调用方放入顶层字段）。"""
        messages: list[dict[str, Any]] = []
        for index, message in enumerate(request.messages):
            if message.role == "system":
                continue
            blocks: list[dict[str, Any]] = []
            if message.content:
                blocks.append({"type": "text", "text": message.content})
            for attachment in attachments.get(str(index), []):
                blocks.extend(self._attachment_blocks(attachment))
            if not blocks:
                blocks.append({"type": "text", "text": ""})
            messages.append(
                {
                    "role": "assistant" if message.role == "assistant" else "user",
                    "content": blocks,
                }
            )
        return messages

    async def chat(
        self,
        request: ChatRequest,
        attachments: dict[str, PreparedAttachment],
        *,
        tools: list[dict[str, object]] | None = None,
    ) -> AsyncIterator[UnifiedStreamEvent]:
        """发起流式消息并转换为统一事件。

        `tools` 本轮未实现（调用方只会对 OpenAI 兼容适配器下发工具）。

        `max_tokens` 是 Anthropic 的必填项；默认值与思考配置由 params.py
        按模型家族给出。采样参数（temperature 等）一律不发送。
        """
        payload: dict[str, Any] = {
            "model": self.model,
            **anthropic_options(self.model, request.options),
            "messages": self._build_messages(request, collect_attachment_map(request, attachments)),
            "stream": True,
        }
        system = self._system_prompt(request)
        if system:
            payload["system"] = system

        input_tokens = 0
        output_tokens = 0
        tool_blocks: dict[int, dict[str, Any]] = {}

        try:
            async with make_client(self.proxy) as client:
                async with client.stream(
                    "POST",
                    f"{self.base_url}/messages",
                    json=payload,
                    headers=self._headers(),
                ) as response:
                    await ensure_ok(response)
                    async for data in iter_sse_data(response):
                        event = json.loads(data)
                        event_type = event.get("type")

                        if event_type == "message_start":
                            usage = (event.get("message") or {}).get("usage") or {}
                            input_tokens = int(usage.get("input_tokens") or 0)
                        elif event_type == "content_block_start":
                            index = int(event.get("index", 0))
                            block = event.get("content_block") or {}
                            if block.get("type") == "tool_use":
                                tool_blocks[index] = {
                                    "id": block.get("id"),
                                    "name": block.get("name") or "",
                                    "arguments": "",
                                }
                        elif event_type == "content_block_delta":
                            delta = event.get("delta") or {}
                            delta_type = delta.get("type")
                            if delta_type == "text_delta":
                                text = delta.get("text") or ""
                                if text:
                                    yield TextDelta(text=text)
                            elif delta_type == "thinking_delta":
                                thinking = delta.get("thinking") or ""
                                if thinking:
                                    yield ReasoningDelta(text=thinking)
                            elif delta_type == "input_json_delta":
                                index = int(event.get("index", 0))
                                entry = tool_blocks.setdefault(
                                    index, {"id": None, "name": "", "arguments": ""}
                                )
                                entry["arguments"] += delta.get("partial_json") or ""
                        elif event_type == "content_block_stop":
                            index = int(event.get("index", 0))
                            entry = tool_blocks.pop(index, None)
                            if entry and entry["name"]:
                                yield ToolCallEvent(
                                    call=ToolCall(
                                        id=entry["id"],
                                        name=entry["name"],
                                        arguments=entry["arguments"],
                                    )
                                )
                        elif event_type == "message_delta":
                            usage = event.get("usage") or {}
                            output_tokens = int(usage.get("output_tokens") or output_tokens)
                        elif event_type == "error":
                            detail = event.get("error") or {}
                            raise ProviderError(
                                str(detail.get("type") or "provider_error"),
                                str(detail.get("message") or "供应商返回错误"),
                                status=400,
                            )
                        elif event_type == "message_stop":
                            break
        except asyncio.CancelledError:
            raise
        except ProviderError:
            raise
        except httpx.TimeoutException as exc:
            raise network_error(self.proxy, f"请求超时：{exc}") from exc
        except httpx.HTTPError as exc:
            raise network_error(self.proxy, str(exc)) from exc
        except json.JSONDecodeError as exc:
            raise ProviderError(
                "bad_provider_response", f"无法解析供应商流式响应：{exc}", retryable=True
            ) from exc

        for entry in tool_blocks.values():
            if entry["name"]:
                yield ToolCallEvent(
                    call=ToolCall(id=entry["id"], name=entry["name"], arguments=entry["arguments"])
                )
        if input_tokens or output_tokens:
            yield UsageEvent(input_tokens=input_tokens, output_tokens=output_tokens)
        yield DoneEvent()

    async def list_models(self) -> list[ModelInfo]:
        """拉取模型列表；Anthropic 的显示名在 `display_name` 字段。"""
        try:
            async with make_client(self.proxy) as client:
                response = await client.get(
                    f"{self.base_url}/models",
                    params={"limit": 1000},
                    headers=self._headers(),
                )
                await ensure_ok(response)
                payload = response.json()
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise network_error(self.proxy, str(exc)) from exc

        models: list[ModelInfo] = []
        for item in payload.get("data") or []:
            model_id = item.get("id")
            if not model_id:
                continue
            models.append(
                ModelInfo(
                    id=model_id,
                    label=item.get("display_name") or model_id,
                    capabilities=infer_capabilities(self.provider_id, model_id),
                )
            )
        return models
