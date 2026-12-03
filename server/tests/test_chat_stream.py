from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from app.api.routes.chat import event_stream, sse_frame
from app.core.errors import CapabilityNotSupportedError, ProviderError
from app.providers.base import Frame, PreparedAttachment
from app.schemas.chat import ChatMessage, ChatOptions, ChatRequest
from app.schemas.stream import DoneEvent, ErrorEvent, TextDelta
from app.services import chat_service as chat_service_module
from app.services.chat_service import ChatService


def make_request() -> ChatRequest:
    return ChatRequest(
        conversation_id="c1",
        provider_id="openai",
        model="gpt-test",
        messages=[ChatMessage(role="user", content="hi")],
    )


def test_sse_frame_is_camel_case_and_terminated() -> None:
    assert sse_frame(TextDelta(text="你好")) == 'data: {"type":"text-delta","text":"你好"}\n\n'.encode()
    assert sse_frame(DoneEvent()) == b'data: {"type":"done"}\n\n'


async def test_event_stream_emits_error_then_done() -> None:
    class FailingService:
        async def stream(self, request, proxy):  # type: ignore[no-untyped-def]
            yield TextDelta(text="partial")
            raise ProviderError("bad_key", "Key 无效", retryable=False)

    chunks = [chunk async for chunk in event_stream(make_request(), FailingService(), None)]
    payloads = [json.loads(chunk.decode().removeprefix("data: ").strip()) for chunk in chunks]

    assert payloads[0] == {"type": "text-delta", "text": "partial"}
    assert payloads[1]["type"] == "error"
    assert payloads[1]["code"] == "bad_key"
    assert payloads[2] == {"type": "done"}


async def test_event_stream_maps_unexpected_errors() -> None:
    class BrokenService:
        async def stream(self, request, proxy):  # type: ignore[no-untyped-def]
            if False:
                yield TextDelta(text="never")
            raise RuntimeError("boom")

    chunks = [chunk async for chunk in event_stream(make_request(), BrokenService(), None)]
    payloads = [json.loads(chunk.decode().removeprefix("data: ").strip()) for chunk in chunks]

    assert payloads[0]["type"] == "error"
    assert payloads[0]["code"] == "internal_error"
    assert payloads[0]["retryable"] is True
    assert payloads[1] == {"type": "done"}


async def test_event_stream_propagates_cancellation() -> None:
    class CancelledService:
        async def stream(self, request, proxy):  # type: ignore[no-untyped-def]
            if False:
                yield TextDelta(text="never")
            raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        [chunk async for chunk in event_stream(make_request(), CancelledService(), None)]


class FakeProvider:
    def __init__(self, model: str, capabilities: set[str]) -> None:
        self.model = model
        self._capabilities = capabilities

    def supports(self, capability: str) -> bool:
        return capability in self._capabilities


def attachment(kind: str, name: str = "file") -> PreparedAttachment:
    return PreparedAttachment(
        id="a" * 32,
        kind=kind,
        name=name,
        mime="application/octet-stream",
        size=10,
        original_path=__import__("pathlib").Path("/tmp/original"),
        frames=[],
    )


def test_capability_gate_rejects_images_for_text_models() -> None:
    provider = FakeProvider("deepseek-chat", {"text", "text-only"})
    with pytest.raises(CapabilityNotSupportedError) as error:
        ChatService._gate_capabilities(
            provider, {"a": attachment("image", "cat.png")}, ["text", "text-only"]
        )
    assert error.value.code == "capability_not_supported"
    assert "视觉" in error.value.message


def test_capability_gate_allows_images_for_known_model_without_vision() -> None:
    # `text,tools` only lists known capabilities; it is not an authoritative
    # "no vision". Custom/relay vision models are often tagged this way, so the
    # provider decides at send time.
    provider = FakeProvider("deepseek-v4-pro", {"text", "tools"})
    ChatService._gate_capabilities(
        provider, {"a": attachment("image", "cat.png")}, ["text", "tools"]
    )


def test_capability_gate_allows_images_for_unknown_models() -> None:
    # A model absent from the provider list has no modality signal at all;
    # the provider decides at send time.
    provider = FakeProvider("deepseek-v4-pro", set())
    ChatService._gate_capabilities(provider, {"a": attachment("image", "cat.png")}, None)


def test_capability_gate_allows_manual_vision_override() -> None:
    provider = FakeProvider("custom-chat", set())
    ChatService._gate_capabilities(
        provider, {"a": attachment("image", "cat.png")}, ["text", "vision"]
    )


def test_capability_gate_manual_text_only_override_blocks_images() -> None:
    provider = FakeProvider("gpt-4o", set())
    with pytest.raises(CapabilityNotSupportedError):
        ChatService._gate_capabilities(
            provider, {"a": attachment("image", "cat.png")}, ["text", "text-only"]
        )


def test_capability_gate_rejects_video_for_text_models() -> None:
    provider = FakeProvider("deepseek-chat", {"text", "text-only"})
    with pytest.raises(CapabilityNotSupportedError) as error:
        ChatService._gate_capabilities(
            provider, {"a": attachment("video", "clip.mp4")}, ["text", "text-only"]
        )
    assert error.value.code == "capability_not_supported"
    assert "视频" in error.value.message


def test_capability_gate_allows_video_for_unknown_models() -> None:
    provider = FakeProvider("deepseek-v4-pro", set())
    ChatService._gate_capabilities(provider, {"a": attachment("video", "clip.mp4")}, None)


def test_capability_gate_allows_native_video() -> None:
    provider = FakeProvider("gemini-2.5-pro", set())
    ChatService._gate_capabilities(
        provider, {"a": attachment("video", "clip.mp4")}, ["text", "vision", "video-native"]
    )


def test_capability_gate_leaves_missing_frames_to_the_adapter() -> None:
    # The gate only enforces authoritative text-only. Missing frames are
    # reported by the adapter with an install-ffmpeg hint.
    provider = FakeProvider("gpt-4o", set())
    item = attachment("video", "clip.mp4")
    item.preprocess_error = "ffmpeg 不可用"
    ChatService._gate_capabilities(
        provider, {"a": item}, ["text", "vision", "video-frames"]
    )


def test_capability_gate_allows_frames_model_with_frames() -> None:
    provider = FakeProvider("gpt-4o", set())
    item = attachment("video", "clip.mp4")
    item.frames.append(Frame(path=__import__("pathlib").Path("/tmp/frame.jpg"), timestamp=1.0))
    ChatService._gate_capabilities(
        provider, {"a": item}, ["text", "vision", "video-frames"]
    )


def test_video_frame_attachment_shape() -> None:
    item = attachment("video")
    item.frames.append(Frame(path=__import__("pathlib").Path("/tmp/frame.jpg"), timestamp=2.0))
    assert item.frames[0].timestamp == 2.0


class _SessionContext:
    """满足 `with get_session_factory()() as session` 的最小上下文。"""

    def __enter__(self) -> object:
        return object()

    def __exit__(self, *exc: object) -> bool:
        return False


class _FakeKeyService:
    def resolve_credentials(self, session: object, provider_id: str) -> tuple[str, None]:
        return "", None

    def get_record(self, session: object, provider_id: str) -> SimpleNamespace:
        return SimpleNamespace(
            models_json=json.dumps(
                [{"id": "deepseek-v4-pro", "label": "DeepSeek-V4-Pro"}]
            )
        )


class _FakeCapabilityService:
    def effective(self, session: object, provider_id: str, model: str) -> None:
        return None


class _FakeUploadService:
    def load_prepared(self, *args: object, **kwargs: object) -> None:
        raise AssertionError("本次请求没有附件")


class _FakeUsageService:
    def record(self, *args: object, **kwargs: object) -> None:
        return None


class _CapturingProvider:
    def __init__(self) -> None:
        self.request: ChatRequest | None = None

    def supports(self, capability: str) -> bool:
        return False

    async def chat(self, request: ChatRequest, attachments: object):
        self.request = request
        yield DoneEvent()


async def test_stream_injects_runtime_context(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = _CapturingProvider()
    monkeypatch.setattr(chat_service_module, "get_session_factory", lambda: lambda: _SessionContext())
    monkeypatch.setattr(
        chat_service_module.LLMFactory,
        "get_provider",
        lambda *args, **kwargs: provider,
    )

    service = ChatService(
        settings=object(),
        key_service=_FakeKeyService(),
        upload_service=_FakeUploadService(),
        usage_service=_FakeUsageService(),
        capability_service=_FakeCapabilityService(),
    )
    request = ChatRequest(
        conversation_id="c1",
        provider_id="deepseek",
        model="deepseek-v4-pro",
        messages=[ChatMessage(role="user", content="hi")],
        options=ChatOptions(system_prompt="原始提示"),
    )

    events = [event async for event in service.stream(request, None)]

    assert provider.request is not None
    assert provider.request.options is not None
    prompt = provider.request.options.system_prompt or ""
    assert prompt.startswith("原始提示\n\n")
    assert "【运行环境】" in prompt
    assert "【本次生成参数】" in prompt
    assert "推理强度：自动" in prompt
    assert "deepseek-v4-pro" in prompt
    assert "DeepSeek-V4-Pro" in prompt
    assert "DeepSeek" in prompt
    assert isinstance(events[-1], DoneEvent)
