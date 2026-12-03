"""供应商适配器的公共基础设施。

包含：附件预处理结果的数据结构、HTTP 客户端构造、错误映射、
SSE 解析工具，以及所有适配器都必须实现的 `BaseLLMProvider` 抽象类。
新增供应商时只需继承 `BaseLLMProvider` 并在 registry 中登记元数据。
"""

from __future__ import annotations

import base64
import json
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path

import httpx

from app.core.errors import ProviderError
from app.core.logging import scrub
from app.providers.registry import infer_capabilities
from app.schemas.chat import ChatRequest
from app.schemas.provider import ModelInfo
from app.schemas.stream import UnifiedStreamEvent


@dataclass(frozen=True)
class Frame:
    """视频抽帧结果：帧图片路径与在视频中的时间点（秒）。"""

    path: Path
    # 该帧对应的时间戳（秒），用于给模型提供时间上下文。
    timestamp: float


@dataclass
class PreparedAttachment:
    """上传附件经过预处理后的产物。

    不同模型能力会用到不同字段：
    - 视觉模型读 `normalized_path`（统一转 JPEG）或原图；
    - 文档模型读 `text_path`（抽取后的纯文本）；
    - 视频模型读原始文件（内联）或 `frames`（抽帧）。
    """

    # 附件 ID（与主进程一致）。
    id: str
    # 类型：image / document / video。
    kind: str
    # 原始文件名。
    name: str
    # 原始 MIME 类型。
    mime: str
    # 原始大小（字节）。
    size: int
    # 原始文件路径。
    original_path: Path
    # 规范化后的图片路径（缩放/转码）；非图片或未处理时为空。
    normalized_path: Path | None = None
    # 文档抽取出的文本文件路径；仅文档有值。
    text_path: Path | None = None
    # 视频抽帧结果；按时间顺序排列。
    frames: list[Frame] = field(default_factory=list)
    # 缩略图 data URL，供界面预览。
    thumbnail_data_url: str | None = None
    # 预处理失败原因；失败时仍保留原文件，由调用方决定降级策略。
    preprocess_error: str | None = None

    def image_payload(self) -> tuple[str, str]:
        """返回图片的 (MIME, base64) 二元组，供视觉请求内联使用。

        如果存在规范化副本则优先使用（统一为 JPEG）。
        """
        path = self.normalized_path or self.original_path
        mime = "image/jpeg" if self.normalized_path else self.mime
        data = base64.b64encode(path.read_bytes()).decode("ascii")
        return mime, data

    def read_text(self) -> str:
        """读取抽取出的文档文本；没有文本产物时返回空串。"""
        if not self.text_path or not self.text_path.exists():
            return ""
        return self.text_path.read_text(encoding="utf-8", errors="replace")

    def document_text(self) -> str:
        """返回可内联到请求中的文档文本。

        抽取失败时把原因一并交给模型，而不是只给一个空占位：
        用户能据此判断是文件损坏、加密还是格式不支持。
        """
        text = self.read_text()
        if text.strip():
            return text
        if self.preprocess_error:
            # 上传服务的 warning 已经带前缀；这里去掉后统一补一次，
            # 避免出现“文档解析失败：文档解析失败：…”。
            reason = self.preprocess_error.removeprefix("文档解析失败：")
            return f"（文档解析失败：{reason}）"
        return "（未提取到文本内容）"

    def video_inline_payload(self) -> tuple[str, str]:
        """返回视频原文件的 (MIME, base64)，用于支持原生视频的供应商。"""
        data = base64.b64encode(self.original_path.read_bytes()).decode("ascii")
        return self.mime, data


def network_error(proxy: str | None, detail: str) -> ProviderError:
    """构造网络/代理错误；有代理时给出更具体的错误码与提示。"""
    suffix = f"（代理：{proxy}）" if proxy else ""
    return ProviderError(
        "proxy_error" if proxy else "network_error",
        f"无法连接供应商，请检查网络或代理设置{suffix}：{scrub(detail)}",
        retryable=True,
    )


def make_client(proxy: str | None) -> httpx.AsyncClient:
    """创建异步 HTTP 客户端。

    - `trust_env=False`：忽略环境变量代理，统一使用显式传入的代理；
    - 超时拆分为连接/读取/写入/连接池四项，读取超时放宽以适配长回复。
    """
    return httpx.AsyncClient(
        proxy=proxy or None,
        trust_env=False,
        follow_redirects=True,
        timeout=httpx.Timeout(connect=20.0, read=300.0, write=120.0, pool=20.0),
    )


def _extract_error_message(raw: bytes) -> str:
    """从供应商的错误响应中提取可读信息，并做脱敏。"""
    text = raw.decode("utf-8", errors="replace").strip()
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        return scrub(text[:500]) or "供应商返回错误"
    error = payload.get("error") if isinstance(payload, dict) else None
    # 各供应商的错误结构不同：可能是对象、字符串或顶层 message/detail。
    if isinstance(error, dict):
        message = error.get("message") or error.get("detail") or json.dumps(error, ensure_ascii=False)
    elif isinstance(error, str):
        message = error
    elif isinstance(payload, dict):
        message = payload.get("message") or payload.get("detail") or text[:500]
    else:
        message = text[:500]
    return scrub(str(message))


def map_http_error(status: int, raw: bytes) -> ProviderError:
    """把供应商的 HTTP 状态码映射为统一的业务错误码。

    401/403 与 404 属于配置类错误（不可重试），
    429 与 5xx 属于临时故障（可重试）。
    """
    message = _extract_error_message(raw)
    if status in (401, 403):
        return ProviderError(
            "invalid_api_key",
            f"API Key 无效或没有访问权限：{message}",
            retryable=False,
            status=400,
        )
    if status == 404:
        return ProviderError("model_not_found", f"模型或接口不存在：{message}", status=400)
    if status == 429:
        return ProviderError("rate_limited", f"请求过于频繁或额度不足：{message}", retryable=True)
    if status >= 500:
        return ProviderError(
            "provider_unavailable", f"供应商服务暂时不可用：{message}", retryable=True
        )
    return ProviderError("invalid_request", message, status=400)


async def ensure_ok(response: httpx.Response) -> None:
    """非 2xx 响应时读取响应体并抛出映射后的 `ProviderError`。"""
    if response.status_code < 400:
        return
    raw = await response.aread()
    raise map_http_error(response.status_code, raw)


async def iter_sse_data(response: httpx.Response) -> AsyncIterator[str]:
    """逐条产出 SSE 的 `data:` 负载；遇到 `[DONE]` 即结束。"""
    async for line in response.aiter_lines():
        if not line or not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if not data:
            continue
        if data == "[DONE]":
            return
        yield data


def collect_attachment_map(
    request: ChatRequest, attachments: dict[str, PreparedAttachment]
) -> dict[str, list[PreparedAttachment]]:
    """按消息序号收集其附件，保持请求中的顺序。

    返回的键是消息下标（字符串），值是已加载的附件列表；
    未找到的附件 ID 会被静默跳过（上传记录可能已被清理）。
    """
    result: dict[str, list[PreparedAttachment]] = {}
    for index, message in enumerate(request.messages):
        loaded = [attachments[aid] for aid in message.attachment_ids if aid in attachments]
        if loaded:
            result[str(index)] = loaded
    return result


class BaseLLMProvider(ABC):
    """所有供应商适配器的抽象基类。"""

    # 适配器类型名，用于日志与诊断。
    adapter: str = "base"

    def __init__(
        self,
        provider_id: str,
        api_key: str,
        base_url: str,
        model: str,
        proxy: str | None = None,
        capabilities: list[str] | None = None,
    ) -> None:
        """保存连接参数；`capabilities` 为手动覆盖值，None 表示按模型推断。"""
        self.provider_id = provider_id
        self.api_key = api_key
        # 统一去掉尾部斜杠，拼接端点时不会出现双斜杠。
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.proxy = proxy
        # 手动能力覆盖必须同时驱动适配器行为（例如 Gemini 是否走原生视频），
        # 而不只是界面的发送校验。
        self._capabilities_override = capabilities

    @property
    def capabilities(self) -> list[str]:
        """当前模型的能力列表：手动覆盖优先，否则按 ID 推断。"""
        if self._capabilities_override is not None:
            return list(self._capabilities_override)
        return infer_capabilities(self.provider_id, self.model)

    def supports(self, capability: str) -> bool:
        """判断当前模型是否声明了某项能力。"""
        return capability in self.capabilities

    @abstractmethod
    async def chat(
        self,
        request: ChatRequest,
        attachments: dict[str, PreparedAttachment],
        *,
        tools: list[dict[str, object]] | None = None,
    ) -> AsyncIterator[UnifiedStreamEvent]:
        """发起流式聊天，产出统一事件。

        实现必须负责：把附件展开为供应商协议、解析增量、
        并在结束前产出 `done`（或在失败时让异常向上传播）。

        `tools` 为 OpenAI function 协议的工具定义；仅支持工具调用的
        适配器需要实现，其余适配器可忽略。
        """
        raise NotImplementedError

    @abstractmethod
    async def list_models(self) -> list[ModelInfo]:
        """返回供应商可用的模型列表。"""
        raise NotImplementedError
