"""供应商适配器工厂。

根据注册表中的 `adapter` 字段实例化具体实现，并统一把用户输入的
Base URL 规范化成“适配器可直接拼接路径”的形式。
"""

from __future__ import annotations

from urllib.parse import urlparse

from app.core.errors import ProviderError
from app.providers.anthropic_adapter import AnthropicProvider
from app.providers.base import BaseLLMProvider
from app.providers.gemini_adapter import GeminiProvider
from app.providers.openai_adapter import OpenAIProvider
from app.providers.openai_compatible_adapter import OpenAICompatibleProvider
from app.providers.registry import get_meta

# 常见端点后缀：用户粘贴完整端点时会被去掉，避免适配器重复拼接。
_ENDPOINT_SUFFIXES = ("/chat/completions", "/messages", "/models")
# Gemini 的模型路径动作；只有这类地址才需要截断到 /v1beta 之类的根路径。
_GEMINI_ACTIONS = {"streamGenerateContent", "generateContent"}


def normalize_base_url(raw: str | None) -> str:
    """把用户粘贴的端点整理成适配器期望的 Base URL。

    支持三种输入：
    - 已规范化的裸主机地址（渲染进程已处理过）；
    - 完整端点（如 `.../v1/chat/completions`、`.../v1/models`）；
    - Gemini 的 `models/<id>:streamGenerateContent` 完整地址。
    只接受 http/https，其余一律报 `invalid_base_url`。
    """
    value = (raw or "").strip().rstrip("/")
    if not value:
        raise ProviderError("invalid_base_url", "请填写 Base URL", status=400)

    for suffix in _ENDPOINT_SUFFIXES:
        if value.endswith(suffix):
            value = value[: -len(suffix)].rstrip("/")
            break

    # 处理形如 `<base>/models/<model>:streamGenerateContent` 的地址。
    marker = "/models/"
    marker_index = value.find(marker)
    if marker_index != -1:
        tail = value[marker_index + len(marker) :]
        action = tail.split(":", 1)[1].split("?", 1)[0] if ":" in tail else ""
        if action in _GEMINI_ACTIONS:
            value = value[:marker_index].rstrip("/")

    parsed = urlparse(value)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ProviderError(
            "invalid_base_url", "Base URL 必须是 http:// 或 https:// 地址", status=400
        )
    return value


class LLMFactory:
    """按供应商元数据创建适配器实例。"""

    @staticmethod
    def get_provider(
        provider_id: str,
        *,
        api_key: str,
        base_url: str | None,
        model: str,
        proxy: str | None = None,
        capabilities: list[str] | None = None,
    ) -> BaseLLMProvider:
        """创建并返回适配器；未知供应商或非法地址会抛出 `ProviderError`。"""
        try:
            meta = get_meta(provider_id)
        except KeyError as exc:
            raise ProviderError("unknown_provider", f"未知供应商：{provider_id}", status=400) from exc

        # 用户未填写地址时回退到供应商标配端点。
        resolved_base = normalize_base_url(base_url or meta.default_base_url)

        # DeepSeek 官方同时接受根路径与 /v1；统一使用注册表的 /v1，
        # 与主流客户端保持一致，避免根路径落到旧兼容层。
        if provider_id == "deepseek" and resolved_base == "https://api.deepseek.com":
            resolved_base = "https://api.deepseek.com/v1"

        adapter = meta.adapter
        if adapter == "openai":
            provider_class: type[BaseLLMProvider] = OpenAIProvider
        elif adapter == "anthropic":
            provider_class = AnthropicProvider
        elif adapter == "gemini":
            provider_class = GeminiProvider
        else:
            # 其余（deepseek/qwen/ollama/custom 等）统一走 OpenAI 兼容实现。
            provider_class = OpenAICompatibleProvider

        return provider_class(
            provider_id=provider_id,
            api_key=api_key,
            base_url=resolved_base,
            model=model,
            proxy=proxy,
            capabilities=capabilities,
        )
