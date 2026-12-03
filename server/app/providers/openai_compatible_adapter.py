"""OpenAI 兼容适配器。

DeepSeek / Qwen / Moonshot / Zhipu / OpenRouter / Ollama / vLLM / 自定义端点
的线协议都与 OpenAI Chat Completions 一致，区别只在 base_url 与鉴权，
因此直接继承 `OpenAIProvider`，仅覆写少量差异点。
"""

from __future__ import annotations

from app.providers.openai_adapter import OpenAIProvider


class OpenAICompatibleProvider(OpenAIProvider):
    """所有 OpenAI 兼容供应商的统一实现。"""

    adapter = "openai-compatible"

    @property
    def _supports_stream_options(self) -> bool:
        """是否发送 `stream_options`；兼容供应商与 OpenAI 行为一致。"""
        # Ollama 会忽略未知字段，但部分极简服务会直接拒绝，因此统一跳过。
        return self.provider_id != "ollama"
