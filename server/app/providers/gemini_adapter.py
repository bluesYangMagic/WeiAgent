"""Google Gemini 适配器。

特点：
- 一条消息由多个 `parts` 组成，图片/视频以 `inlineData` 内联；
- system 提示放在 `systemInstruction`；
- 支持原生视频输入（受大小限制），否则回退到抽帧；
- 流式接口需显式加 `alt=sse` 才返回 SSE。
"""

from __future__ import annotations

import asyncio
import base64
import json
from collections.abc import AsyncIterator
from typing import Any

import httpx

from app.core.errors import ProviderError
from app.core.limits import MAX_INLINE_VIDEO_BYTES
from app.providers.base import (
    BaseLLMProvider,
    PreparedAttachment,
    collect_attachment_map,
    ensure_ok,
    iter_sse_data,
    make_client,
    network_error,
)
from app.providers.params import gemini_generation_config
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


def inline_data(mime: str, data: bytes) -> dict[str, Any]:
    """构造 Gemini 的内联二进制 part（图片或视频）。"""
    return {
        "inlineData": {
            "mimeType": mime,
            "data": base64.b64encode(data).decode("ascii"),
        }
    }


class GeminiProvider(BaseLLMProvider):
    """Gemini generateContent 协议的流式实现。"""

    adapter = "gemini"

    def _headers(self) -> dict[str, str]:
        """构造请求头；密钥通过 `x-goog-api-key` 传递。"""
        headers = {
            "content-type": "application/json",
            "accept": "text/event-stream",
        }
        if self.api_key:
            headers["x-goog-api-key"] = self.api_key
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

    def _attachment_parts(self, attachment: PreparedAttachment) -> list[dict[str, Any]]:
        """把附件转换为 Gemini parts。

        视频优先使用原生内联（要求模型声明 `video-native` 且未超限），
        否则使用抽帧；两者都不可用时抛出可读错误。
        """
        if attachment.kind == "image":
            path = attachment.normalized_path or attachment.original_path
            mime = "image/jpeg" if attachment.normalized_path else attachment.mime
            return [inline_data(mime, path.read_bytes())]

        if attachment.kind == "document":
            return [
                {
                    "text": f"[文档：{attachment.name}]\n{attachment.document_text()}",
                }
            ]

        if attachment.kind == "video":
            can_go_native = (
                "video-native" in self.capabilities
                and attachment.size <= MAX_INLINE_VIDEO_BYTES
            )
            if can_go_native:
                return [inline_data(attachment.mime, attachment.original_path.read_bytes())]
            if not attachment.frames:
                reason = attachment.preprocess_error or "视频过大且未能抽帧，请安装 ffmpeg 或改用更短的视频。"
                raise ProviderError("capability_not_supported", reason, status=400)
            parts: list[dict[str, Any]] = []
            for frame in attachment.frames:
                parts.append(inline_data("image/jpeg", frame.path.read_bytes()))
                parts.append({"text": f"[视频帧 @ {frame.timestamp:.0f}s]"})
            return parts

        return []

    def _build_contents(
        self,
        request: ChatRequest,
        attachments: dict[str, list[PreparedAttachment]],
    ) -> list[dict[str, Any]]:
        """构建 contents 数组；assistant 角色在 Gemini 中写作 `model`。"""
        contents: list[dict[str, Any]] = []
        for index, message in enumerate(request.messages):
            if message.role == "system":
                continue
            parts: list[dict[str, Any]] = []
            if message.content:
                parts.append({"text": message.content})
            for attachment in attachments.get(str(index), []):
                parts.extend(self._attachment_parts(attachment))
            if not parts:
                parts.append({"text": ""})
            contents.append(
                {
                    "role": "model" if message.role == "assistant" else "user",
                    "parts": parts,
                }
            )
        return contents

    async def chat(
        self,
        request: ChatRequest,
        attachments: dict[str, PreparedAttachment],
        *,
        tools: list[dict[str, object]] | None = None,
    ) -> AsyncIterator[UnifiedStreamEvent]:
        """发起流式生成，并把 `parts` 映射为正文/推理/工具事件。

        `tools` 本轮未实现（调用方只会对 OpenAI 兼容适配器下发工具）。

        模型 ID 可能带 `models/` 前缀（来自 /models 列表），拼接路径前需去掉。
        """
        model = self.model.removeprefix("models/")
        payload: dict[str, Any] = {
            "contents": self._build_contents(request, collect_attachment_map(request, attachments))
        }
        system = self._system_prompt(request)
        if system:
            payload["systemInstruction"] = {"parts": [{"text": system}]}
        # 温度、输出上限与思考预算按 Gemini 家族映射；未知字段直接省略。
        generation_config = gemini_generation_config(self.model, request.options)
        if generation_config:
            payload["generationConfig"] = generation_config

        input_tokens = 0
        output_tokens = 0

        try:
            async with make_client(self.proxy) as client:
                async with client.stream(
                    "POST",
                    f"{self.base_url}/models/{model}:streamGenerateContent",
                    params={"alt": "sse"},
                    json=payload,
                    headers=self._headers(),
                ) as response:
                    await ensure_ok(response)
                    async for data in iter_sse_data(response):
                        chunk = json.loads(data)
                        if isinstance(chunk, dict) and chunk.get("error"):
                            detail = chunk["error"]
                            raise ProviderError(
                                "provider_error",
                                str(detail.get("message") or detail),
                                status=400,
                            )

                        usage = chunk.get("usageMetadata") or {}
                        if usage:
                            input_tokens = int(usage.get("promptTokenCount") or input_tokens)
                            output_tokens = int(usage.get("candidatesTokenCount") or output_tokens)

                        for candidate in chunk.get("candidates") or []:
                            content = candidate.get("content") or {}
                            for part in content.get("parts") or []:
                                if part.get("thought") and part.get("text"):
                                    yield ReasoningDelta(text=str(part["text"]))
                                elif part.get("text"):
                                    yield TextDelta(text=str(part["text"]))
                                elif part.get("functionCall"):
                                    call = part["functionCall"]
                                    yield ToolCallEvent(
                                        call=ToolCall(
                                            name=str(call.get("name") or ""),
                                            arguments=json.dumps(
                                                call.get("args") or {}, ensure_ascii=False
                                            ),
                                        )
                                    )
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

        if input_tokens or output_tokens:
            yield UsageEvent(input_tokens=input_tokens, output_tokens=output_tokens)
        yield DoneEvent()

    async def list_models(self) -> list[ModelInfo]:
        """拉取模型列表，过滤掉不支持生成方法的条目。

        没有 `supportedGenerationMethods` 字段时保留（部分中转服务不返回该字段）。
        """
        try:
            async with make_client(self.proxy) as client:
                response = await client.get(
                    f"{self.base_url}/models",
                    params={"pageSize": 1000},
                    headers=self._headers(),
                )
                await ensure_ok(response)
                payload = response.json()
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise network_error(self.proxy, str(exc)) from exc

        models: list[ModelInfo] = []
        for item in payload.get("models") or []:
            name = str(item.get("name") or "")
            methods = item.get("supportedGenerationMethods") or []
            usable = any(
                method in methods
                for method in ("generateContent", "predict", "predictLongRunning")
            )
            if not name or (not usable and methods):
                continue
            model_id = name.removeprefix("models/")
            models.append(
                ModelInfo(
                    id=model_id,
                    label=item.get("displayName") or model_id,
                    capabilities=infer_capabilities(self.provider_id, model_id),
                )
            )
        return models
