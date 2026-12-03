"""双图视觉比对的测试。"""

from __future__ import annotations

from collections.abc import AsyncIterator

import pytest

from app.core.errors import CapabilityNotSupportedError, ProviderError
from app.schemas.chat import ChatRequest
from app.schemas.stream import DoneEvent, TextDelta, UsageEvent
from app.services import vision_compare as vision_compare_module
from app.services.vision_compare import compare_images


class _Session:
    def __enter__(self) -> object:
        return object()

    def __exit__(self, *exc: object) -> bool:
        return False


class _Keys:
    def resolve_credentials(self, session: object, provider_id: str) -> tuple[str, None]:
        return "k", None


class _Caps:
    def __init__(self, capabilities: list[str] | None) -> None:
        self.capabilities = capabilities

    def effective(self, session: object, provider_id: str, model: str):
        return self.capabilities


class _Usage:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, int, int]] = []

    def record(self, provider_id: str, model: str, input_tokens: int, output_tokens: int) -> None:
        self.calls.append((provider_id, model, input_tokens, output_tokens))


class _Provider:
    provider_id = "openai"
    adapter = "openai"
    model = "gpt-4o"

    def __init__(self, text: str) -> None:
        self.text = text
        self.requests: list[tuple[ChatRequest, dict]] = []

    async def chat(
        self, request: ChatRequest, attachments: dict, *, tools=None
    ) -> AsyncIterator[object]:
        self.requests.append((request, dict(attachments)))
        if self.text:
            yield TextDelta(text=self.text)
        yield UsageEvent(input_tokens=100, output_tokens=20)
        yield DoneEvent()


def install(
    monkeypatch: pytest.MonkeyPatch,
    provider: _Provider,
    capabilities: list[str] | None = None,
) -> _Usage:
    monkeypatch.setattr(
        vision_compare_module, "get_session_factory", lambda: lambda: _Session()
    )
    monkeypatch.setattr(
        vision_compare_module.LLMFactory, "get_provider", lambda *a, **k: provider
    )
    return _Usage()


async def test_compare_sends_two_images_and_returns_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = _Provider("顶部间距偏大")
    usage = install(monkeypatch, provider, ["text", "vision"])

    text = await compare_images(
        provider_id="openai",
        model="gpt-4o",
        instruction="对比设计与预览",
        image_a=b"design",
        image_b=b"preview",
        proxy=None,
        key_service=_Keys(),  # type: ignore[arg-type]
        capability_service=_Caps(["text", "vision"]),  # type: ignore[arg-type]
        usage_service=usage,  # type: ignore[arg-type]
    )

    assert text == "顶部间距偏大"
    request, attachments = provider.requests[0]
    assert len(attachments) == 2
    assert all(
        item.kind == "image" and item.mime == "image/png"
        for item in attachments.values()
    )
    assert "对比设计与预览" in request.messages[0].content
    # 临时文件在调用后被清理
    assert all(not item.original_path.exists() for item in attachments.values())
    assert usage.calls == [("openai", "gpt-4o", 100, 20)]


async def test_compare_allows_model_without_vision_tag(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """缺少 vision 标签只代表未知；只有 text-only 才是权威否定。"""
    provider = _Provider("布局一致")
    install(monkeypatch, provider, ["text", "tools"])

    text = await compare_images(
        provider_id="openai",
        model="gpt-4o",
        instruction="",
        image_a=b"a",
        image_b=b"b",
        proxy=None,
        key_service=_Keys(),  # type: ignore[arg-type]
        capability_service=_Caps(["text", "tools"]),  # type: ignore[arg-type]
        usage_service=_Usage(),  # type: ignore[arg-type]
    )

    assert text == "布局一致"
    _, attachments = provider.requests[0]
    assert len(attachments) == 2


async def test_compare_rejects_text_only_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = _Provider("x")
    install(monkeypatch, provider)

    with pytest.raises(CapabilityNotSupportedError):
        await compare_images(
            provider_id="openai",
            model="gpt-4o",
            instruction="",
            image_a=b"a",
            image_b=b"b",
            proxy=None,
            key_service=_Keys(),  # type: ignore[arg-type]
            capability_service=_Caps(["text", "text-only"]),  # type: ignore[arg-type]
            usage_service=_Usage(),  # type: ignore[arg-type]
        )


async def test_compare_empty_result_is_an_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = _Provider("")
    install(monkeypatch, provider, None)

    with pytest.raises(ProviderError) as caught:
        await compare_images(
            provider_id="openai",
            model="gpt-4o",
            instruction="",
            image_a=b"a",
            image_b=b"b",
            proxy=None,
            key_service=_Keys(),  # type: ignore[arg-type]
            capability_service=_Caps(None),  # type: ignore[arg-type]
            usage_service=_Usage(),  # type: ignore[arg-type]
        )
    assert caught.value.code == "empty_result"


async def test_describe_uses_a_single_image(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.vision_compare import describe_visual

    provider = _Provider("画布整体协调，但底部卡片间距偏小")
    usage = install(monkeypatch, provider, None)

    text = await describe_visual(
        provider_id="openai",
        model="gpt-4o",
        instruction="检查这张画布",
        image=b"canvas",
        proxy=None,
        key_service=_Keys(),  # type: ignore[arg-type]
        capability_service=_Caps(None),  # type: ignore[arg-type]
        usage_service=usage,  # type: ignore[arg-type]
    )

    assert "卡片间距" in text
    _, attachments = provider.requests[0]
    assert len(attachments) == 1
    assert all(not item.original_path.exists() for item in attachments.values())
    assert usage.calls == [("openai", "gpt-4o", 100, 20)]


async def test_describe_allows_model_without_vision_tag_and_uses_full_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.vision_compare import describe_visual

    provider = _Provider("完整转写：深色登录页")
    install(monkeypatch, provider, ["text", "tools"])

    text = await describe_visual(
        provider_id="openai",
        model="gpt-4o",
        instruction="识别这张图",
        image=b"canvas",
        proxy=None,
        key_service=_Keys(),  # type: ignore[arg-type]
        capability_service=_Caps(["text", "tools"]),  # type: ignore[arg-type]
        usage_service=_Usage(),  # type: ignore[arg-type]
    )

    assert text == "完整转写：深色登录页"
    request, _ = provider.requests[0]
    # 参考图/画布图片需要完整转写，预算与聊天识图工具对齐。
    assert request.options.max_tokens == 4000


async def test_describe_rejects_text_only_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.vision_compare import describe_visual

    provider = _Provider("x")
    install(monkeypatch, provider)

    with pytest.raises(CapabilityNotSupportedError):
        await describe_visual(
            provider_id="openai",
            model="gpt-4o",
            instruction="",
            image=b"canvas",
            proxy=None,
            key_service=_Keys(),  # type: ignore[arg-type]
            capability_service=_Caps(["text", "text-only"]),  # type: ignore[arg-type]
            usage_service=_Usage(),  # type: ignore[arg-type]
        )
