"""图片识别回退的测试。

覆盖：text-only 聊天模型触发转写、原生视觉模型不触发、未知能力不触发、
未配置工具时继续拦截、缓存复用、单张失败降级、工具不可用与用量归属。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.core.errors import CapabilityNotSupportedError, ProviderError
from app.providers.base import PreparedAttachment
from app.schemas.chat import ChatMessage, ChatRequest, VisionToolConfig
from app.schemas.stream import (
    DoneEvent,
    TextDelta,
    UsageEvent,
    VisionStatusEvent,
)
from app.services import chat_service as chat_service_module
from app.services import vision_tool as vision_tool_module
from app.services.chat_service import MAX_TOTAL_VISION_CHARS, ChatService
from app.services.vision_tool import clear_description_cache


CONVERSATION = "c1"
DESCRIPTION = "图片是一个终端窗口，红色文字写着：Connection refused。"


def vision_config() -> VisionToolConfig:
    return VisionToolConfig(provider_id="openai", model="gpt-4o")


def make_attachment(tmp_path: Path) -> PreparedAttachment:
    path = tmp_path / "normalized.jpg"
    path.write_bytes(b"fake-image-bytes")
    return PreparedAttachment(
        id="a" * 32,
        kind="image",
        name="shot.png",
        mime="image/png",
        size=len(b"fake-image-bytes"),
        original_path=path,
        normalized_path=path,
    )


# --------------------------------------------------------------------- fakes


class _Session:
    def __enter__(self) -> object:
        return object()

    def __exit__(self, *exc: object) -> bool:
        return False


class _KeyService:
    def __init__(self, missing: set[str] | None = None) -> None:
        self.missing = missing or set()

    def resolve_credentials(self, session: object, provider_id: str) -> tuple[str, None]:
        return "test-key", None

    def get_record(self, session: object, provider_id: str) -> SimpleNamespace | None:
        if provider_id in self.missing:
            return None
        return SimpleNamespace(models_json=json.dumps([]))


class _Capabilities:
    def __init__(self, mapping: dict[tuple[str, str], list[str] | None]) -> None:
        self.mapping = mapping

    def effective(
        self, session: object, provider_id: str, model: str
    ) -> list[str] | None:
        return self.mapping.get((provider_id, model))


class _Upload:
    def __init__(self, attachment: PreparedAttachment) -> None:
        self.attachment = attachment

    def load_prepared(self, attachment_id: str, conversation_id: str) -> PreparedAttachment:
        if attachment_id != self.attachment.id:
            raise AssertionError("未预期的附件 ID")
        return self.attachment


class _Usage:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, int, int]] = []

    def record(
        self, provider_id: str, model: str, input_tokens: int, output_tokens: int
    ) -> None:
        self.calls.append((provider_id, model, input_tokens, output_tokens))


class ScriptedProvider:
    """记录收到的请求并回放预设事件。"""

    provider_id = "x"
    adapter = "openai"
    model = "deepseek-chat"

    def __init__(self, events: list[object]) -> None:
        self.events = events
        self.calls: list[tuple[ChatRequest, dict[str, PreparedAttachment]]] = []

    async def chat(
        self,
        request: ChatRequest,
        attachments: dict[str, PreparedAttachment],
        *,
        tools: list[dict[str, object]] | None = None,
    ) -> AsyncIterator[object]:
        self.calls.append((request, attachments))
        for event in self.events:
            if isinstance(event, BaseException):
                raise event
            yield event


def vision_events() -> list[object]:
    return [
        TextDelta(text=DESCRIPTION),
        UsageEvent(input_tokens=120, output_tokens=30),
        DoneEvent(),
    ]


def make_service(
    monkeypatch: pytest.MonkeyPatch,
    *,
    chat_provider: ScriptedProvider,
    vision_provider: ScriptedProvider,
    attachment: PreparedAttachment,
    capabilities: dict[tuple[str, str], list[str] | None],
    key_service: _KeyService | None = None,
) -> tuple[ChatService, _Usage]:
    monkeypatch.setattr(
        chat_service_module, "get_session_factory", lambda: lambda: _Session()
    )
    # vision_tool 直接引用了函数对象，必须单独替换。
    monkeypatch.setattr(
        vision_tool_module, "get_session_factory", lambda: lambda: _Session()
    )
    providers = {
        "deepseek": chat_provider,
        "openai": vision_provider,
    }
    monkeypatch.setattr(
        chat_service_module.LLMFactory,
        "get_provider",
        lambda provider_id, **kwargs: providers[provider_id],  # type: ignore[arg-type]
    )

    usage = _Usage()
    service = ChatService(
        settings=object(),  # type: ignore[arg-type]
        key_service=(key_service or _KeyService()),  # type: ignore[arg-type]
        upload_service=_Upload(attachment),  # type: ignore[arg-type]
        usage_service=usage,  # type: ignore[arg-type]
        capability_service=_Capabilities(capabilities),  # type: ignore[arg-type]
    )
    return service, usage


def request(config: VisionToolConfig | None) -> ChatRequest:
    return ChatRequest(
        conversation_id=CONVERSATION,
        provider_id="deepseek",
        model="deepseek-chat",
        messages=[
            ChatMessage(
                role="user",
                content="这个报错怎么解决？",
                attachment_ids=["a" * 32],
            )
        ],
        vision_tool=config,
    )


TEXT_ONLY_CHAT = {("deepseek", "deepseek-chat"): ["text", "text-only"]}
VISION_MODEL = {("openai", "gpt-4o"): ["text", "vision"]}


@pytest.fixture(autouse=True)
def _clear_cache() -> None:
    clear_description_cache()


# ------------------------------------------------------------------- tests


async def test_text_only_model_receives_transcription(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    chat = ScriptedProvider([TextDelta(text="看起来是端口没开"), DoneEvent()])
    vision = ScriptedProvider(vision_events())
    service, usage = make_service(
        monkeypatch,
        chat_provider=chat,
        vision_provider=vision,
        attachment=make_attachment(tmp_path),
        capabilities={**TEXT_ONLY_CHAT, **VISION_MODEL},
    )

    events = [event async for event in service.stream(request(vision_config()), None)]

    # 聊天模型收到的消息不再引用图片，正文含转写文本
    sent = chat.calls[0][0]
    assert sent.messages[0].attachment_ids == []
    assert "[图片：shot.png" in sent.messages[0].content
    assert DESCRIPTION in sent.messages[0].content
    assert chat.calls[0][1] == {}

    # 视觉模型确实被调用一次
    assert len(vision.calls) == 1
    assert vision.calls[0][0].model == "gpt-4o"

    # 状态事件：describing → done
    statuses = [event for event in events if isinstance(event, VisionStatusEvent)]
    assert [event.status for event in statuses] == ["describing", "done"]

    # 用量记在视觉模型名下
    assert usage.calls == [("openai", "gpt-4o", 120, 30)]


async def test_native_vision_model_is_not_converted(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    chat = ScriptedProvider([TextDelta(text="我看到了"), DoneEvent()])
    vision = ScriptedProvider(vision_events())
    service, _ = make_service(
        monkeypatch,
        chat_provider=chat,
        vision_provider=vision,
        attachment=make_attachment(tmp_path),
        capabilities={("deepseek", "deepseek-chat"): ["text", "vision"], **VISION_MODEL},
    )

    _ = [event async for event in service.stream(request(vision_config()), None)]

    assert vision.calls == []
    assert chat.calls[0][0].messages[0].attachment_ids == ["a" * 32]


async def test_known_model_without_vision_keeps_native_path(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """既无 vision 也无 text-only：按三态规则原样发送，不转写。"""
    chat = ScriptedProvider([TextDelta(text="ok"), DoneEvent()])
    vision = ScriptedProvider(vision_events())
    service, _ = make_service(
        monkeypatch,
        chat_provider=chat,
        vision_provider=vision,
        attachment=make_attachment(tmp_path),
        capabilities={("deepseek", "deepseek-chat"): ["text", "tools"], **VISION_MODEL},
    )

    _ = [event async for event in service.stream(request(vision_config()), None)]

    assert vision.calls == []
    assert chat.calls[0][0].messages[0].attachment_ids == ["a" * 32]


async def test_without_vision_tool_the_gate_still_blocks(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    chat = ScriptedProvider([DoneEvent()])
    service, _ = make_service(
        monkeypatch,
        chat_provider=chat,
        vision_provider=ScriptedProvider(vision_events()),
        attachment=make_attachment(tmp_path),
        capabilities=TEXT_ONLY_CHAT,
    )

    with pytest.raises(CapabilityNotSupportedError):
        _ = [event async for event in service.stream(request(None), None)]


async def test_description_is_cached_across_turns(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    chat = ScriptedProvider([DoneEvent()])
    vision = ScriptedProvider(vision_events())
    service, _ = make_service(
        monkeypatch,
        chat_provider=chat,
        vision_provider=vision,
        attachment=make_attachment(tmp_path),
        capabilities={**TEXT_ONLY_CHAT, **VISION_MODEL},
    )

    _ = [event async for event in service.stream(request(vision_config()), None)]
    _ = [event async for event in service.stream(request(vision_config()), None)]

    assert len(vision.calls) == 1
    # 第二轮的注入来自缓存，仍然写进了请求副本
    assert DESCRIPTION in chat.calls[1][0].messages[0].content


async def test_failed_description_degrades_instead_of_aborting(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    chat = ScriptedProvider([TextDelta(text="我看不清这张图"), DoneEvent()])
    vision = ScriptedProvider([ProviderError("rate_limited", "请求过于频繁", retryable=True)])
    service, usage = make_service(
        monkeypatch,
        chat_provider=chat,
        vision_provider=vision,
        attachment=make_attachment(tmp_path),
        capabilities={**TEXT_ONLY_CHAT, **VISION_MODEL},
    )

    events = [event async for event in service.stream(request(vision_config()), None)]

    sent = chat.calls[0][0]
    assert sent.messages[0].attachment_ids == []
    assert "图片识别失败" in sent.messages[0].content
    statuses = [event.status for event in events if isinstance(event, VisionStatusEvent)]
    assert statuses[-1] == "failed"
    # 失败不产生用量
    assert usage.calls == []


async def test_unavailable_vision_tool_reports_clearly(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    chat = ScriptedProvider([DoneEvent()])
    service, _ = make_service(
        monkeypatch,
        chat_provider=chat,
        vision_provider=ScriptedProvider(vision_events()),
        attachment=make_attachment(tmp_path),
        capabilities={**TEXT_ONLY_CHAT, **VISION_MODEL},
        key_service=_KeyService(missing={"openai"}),
    )

    with pytest.raises(ProviderError) as caught:
        _ = [event async for event in service.stream(request(vision_config()), None)]
    assert caught.value.code == "vision_tool_unavailable"


async def test_vision_model_without_vision_tag_is_available(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """缺少 vision 标签只代表未知；不是 text-only 就允许尝试读图。"""
    chat = ScriptedProvider([DoneEvent()])
    vision = ScriptedProvider(vision_events())
    service, _ = make_service(
        monkeypatch,
        chat_provider=chat,
        vision_provider=vision,
        attachment=make_attachment(tmp_path),
        capabilities={
            **TEXT_ONLY_CHAT,
            ("openai", "gpt-4o"): ["text", "tools"],
        },
    )

    _ = [event async for event in service.stream(request(vision_config()), None)]

    assert len(vision.calls) == 1
    sent = chat.calls[0][0]
    assert "Connection refused" in sent.messages[0].content


async def test_vision_model_without_vision_capability_is_rejected(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    chat = ScriptedProvider([DoneEvent()])
    service, _ = make_service(
        monkeypatch,
        chat_provider=chat,
        vision_provider=ScriptedProvider(vision_events()),
        attachment=make_attachment(tmp_path),
        capabilities={
            **TEXT_ONLY_CHAT,
            ("openai", "gpt-4o"): ["text", "text-only"],
        },
    )

    with pytest.raises(ProviderError) as caught:
        _ = [event async for event in service.stream(request(vision_config()), None)]
    assert caught.value.code == "vision_tool_unavailable"


def test_injection_caps_total_length_and_sanitizes_name(tmp_path: Path) -> None:
    attachment = make_attachment(tmp_path)
    attachment = PreparedAttachment(
        id=attachment.id,
        kind="image",
        name="bad\nname\x01with\tbrackets]",
        mime=attachment.mime,
        size=attachment.size,
        original_path=attachment.original_path,
        normalized_path=attachment.normalized_path,
    )
    messages = [
        ChatMessage(role="user", content="看图", attachment_ids=[attachment.id]),
        ChatMessage(role="user", content="再问", attachment_ids=[attachment.id]),
    ]
    req = ChatRequest(
        conversation_id="c1",
        provider_id="deepseek",
        model="deepseek-chat",
        messages=messages,
    )
    texts = {attachment.id: "x" * (MAX_TOTAL_VISION_CHARS + 500)}

    result = chat_service_module._inject_image_text(
        req, {attachment.id: attachment}, texts
    )

    first = result.messages[0].content
    second = result.messages[1].content
    assert "\n" not in first.split("[图片：", 1)[1].split("（", 1)[0]
    assert "[图片：bad name with brackets]" in first
    # 总预算耗尽后，后续图片用省略占位
    assert "图片描述过长" in second
    assert all(message.attachment_ids == [] for message in result.messages)


def test_chat_request_parses_vision_tool_wire_shape() -> None:
    """主进程发送的是 camelCase；schema 必须能按别名解析。"""
    request = ChatRequest.model_validate(
        {
            "conversationId": "c1",
            "providerId": "deepseek",
            "model": "deepseek-chat",
            "messages": [{"role": "user", "content": "hi"}],
            "visionTool": {"providerId": "openai", "model": "gpt-4o"},
        }
    )
    assert request.vision_tool is not None
    assert request.vision_tool.provider_id == "openai"
    assert request.vision_tool.model == "gpt-4o"


def test_vision_status_event_serializes_camel_case() -> None:
    event = VisionStatusEvent(
        status="describing", completed=1, total=2, message="识别第 2/2 张图片"
    )
    assert json.loads(event.wire_json()) == {
        "type": "vision-status",
        "status": "describing",
        "completed": 1,
        "total": 2,
        "message": "识别第 2/2 张图片",
    }
