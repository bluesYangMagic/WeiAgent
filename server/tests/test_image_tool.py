"""内置图像工具与多轮工具循环的测试。

覆盖：工具注入条件、循环回填、轮次/张数上限、失败回填、取消清理与
"兼容服务拒绝 tools" 的降级重试。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from types import SimpleNamespace

import pytest

from app.core.errors import ProviderError
from app.schemas.chat import ChatMessage, ChatRequest, ImageToolConfig
from app.schemas.generation import GenerationError, GenerationJobState
from app.schemas.stream import (
    ChatMessage as WireChatMessage,
    DoneEvent,
    GenerationProgressEvent,
    GenerationResultEvent,
    TextDelta,
    ToolCall,
    ToolCallEvent,
    UsageEvent,
)
from app.schemas.upload import UploadMeta
from app.services import chat_service as chat_service_module
from app.services import image_tool as image_tool_module
from app.services.chat_service import ChatService, MAX_IMAGES_PER_TURN, MAX_TOOL_ROUNDS
from app.services.image_tool import image_tool_available


CONVERSATION = "c1"


def image_config(provider_id: str = "openai", model: str = "gpt-image-1") -> ImageToolConfig:
    return ImageToolConfig(provider_id=provider_id, model=model)


def tool_call(call_id: str = "t1", name: str = "generate_image", arguments: str = '{"prompt":"a cat"}') -> ToolCallEvent:
    return ToolCallEvent(call=ToolCall(id=call_id, name=name, arguments=arguments))


def request(config: ImageToolConfig | None) -> ChatRequest:
    return ChatRequest(
        conversation_id=CONVERSATION,
        provider_id="deepseek",
        model="deepseek-chat",
        messages=[ChatMessage(role="user", content="画一只猫")],
        image_tool=config,
    )


# --------------------------------------------------------------------- fakes


class _Session:
    def __enter__(self) -> object:
        return object()

    def __exit__(self, *exc: object) -> bool:
        return False


class _KeyService:
    def resolve_credentials(self, session: object, provider_id: str) -> tuple[str, None]:
        return "test-key", None

    def get_record(self, session: object, provider_id: str) -> SimpleNamespace:
        return SimpleNamespace(
            models_json=json.dumps([{"id": "deepseek-chat", "label": "DeepSeek Chat"}])
        )


class _KeyServiceMissingRecord:
    def resolve_credentials(self, session: object, provider_id: str) -> tuple[str, None]:
        return "test-key", None

    def get_record(self, session: object, provider_id: str) -> None:
        return None


class _Capabilities:
    def __init__(self, capabilities: list[str] | None = None) -> None:
        self.capabilities = capabilities

    def effective(self, session: object, provider_id: str, model: str) -> list[str] | None:
        return self.capabilities


class _Upload:
    def load_prepared(self, *args: object, **kwargs: object) -> None:
        raise AssertionError("本次请求没有附件")


class _Usage:
    def __init__(self) -> None:
        self.calls: list[tuple[int, int]] = []

    def record(self, provider_id: str, model: str, input_tokens: int, output_tokens: int) -> None:
        self.calls.append((input_tokens, output_tokens))


class ScriptedProvider:
    """按脚本逐轮产出事件；每轮记录收到的请求与 tools。"""

    adapter = "openai"
    provider_id = "deepseek"
    model = "deepseek-chat"

    def __init__(self, rounds: list[list[object]]) -> None:
        self.rounds = rounds
        self.calls: list[tuple[ChatRequest, list[dict[str, object]] | None]] = []

    async def chat(
        self,
        request: ChatRequest,
        attachments: object,
        *,
        tools: list[dict[str, object]] | None = None,
    ) -> AsyncIterator[object]:
        self.calls.append((request, tools))
        script = self.rounds[min(len(self.calls) - 1, len(self.rounds) - 1)]
        for item in script:
            if isinstance(item, BaseException):
                raise item
            yield item


class FakeGenerationService:
    """用预置状态序列模拟异步作业；记录提交、取消与参数。"""

    def __init__(
        self,
        states: list[GenerationJobState] | None = None,
        submit_error: ProviderError | None = None,
    ) -> None:
        self.states = states or [succeeded_state()]
        self.submit_error = submit_error
        self.submitted: list[tuple[object, str | None]] = []
        self.cancelled: list[str] = []

    async def submit(self, request: object, proxy: str | None = None) -> str:
        self.submitted.append((request, proxy))
        if self.submit_error is not None:
            raise self.submit_error
        return "job-1"

    def state(self, job_id: str) -> GenerationJobState:
        if len(self.states) > 1:
            return self.states.pop(0)
        return self.states[0]

    async def cancel(self, job_id: str) -> None:
        self.cancelled.append(job_id)


def attachment() -> UploadMeta:
    return UploadMeta(
        id="a" * 32,
        name="generated-image.png",
        mime="image/png",
        size=2048,
        kind="image",
        created_at="2026-11-19T10:00:00Z",
    )


def succeeded_state() -> GenerationJobState:
    return GenerationJobState(
        id="job-1", status="succeeded", progress=100, attachment=attachment()
    )


def make_service(
    monkeypatch: pytest.MonkeyPatch,
    provider: ScriptedProvider,
    generation: FakeGenerationService,
    *,
    capabilities: list[str] | None = None,
    key_service: object | None = None,
) -> tuple[ChatService, _Usage, object]:
    monkeypatch.setattr(
        chat_service_module, "get_session_factory", lambda: lambda: _Session()
    )
    monkeypatch.setattr(
        chat_service_module.LLMFactory, "get_provider", lambda *a, **k: provider
    )
    monkeypatch.setattr(image_tool_module, "POLL_INTERVAL_SECONDS", 0)

    usage = _Usage()
    keys = key_service or _KeyService()
    service = ChatService(
        settings=object(),  # type: ignore[arg-type]
        key_service=keys,  # type: ignore[arg-type]
        upload_service=_Upload(),  # type: ignore[arg-type]
        usage_service=usage,  # type: ignore[arg-type]
        capability_service=_Capabilities(capabilities),  # type: ignore[arg-type]
        generation_service=generation,  # type: ignore[arg-type]
    )
    return service, usage, keys


# --------------------------------------------------------------- eligibility


def test_image_tool_available_requires_supported_chat_adapter() -> None:
    session = object()
    assert image_tool_available(session, "openai", image_config(), _KeyService()) is True
    assert (
        image_tool_available(session, "openai-compatible", image_config(), _KeyService())
        is True
    )
    assert image_tool_available(session, "anthropic", image_config(), _KeyService()) is False


def test_image_tool_available_requires_config_and_known_provider() -> None:
    session = object()
    assert image_tool_available(session, "openai", None, _KeyService()) is False
    assert (
        image_tool_available(session, "openai", image_config("nope"), _KeyService()) is False
    )
    # requires_key 且没有记录 → 不把必然失败的玩具告诉模型
    assert (
        image_tool_available(session, "openai", image_config(), _KeyServiceMissingRecord())
        is False
    )


# ------------------------------------------------------------------- loop


async def test_text_only_model_still_gets_tools(monkeypatch: pytest.MonkeyPatch) -> None:
    """deepseek-chat 被判为 text-only，但这描述的是输入模态，不应禁用工具。"""
    provider = ScriptedProvider([[TextDelta(text="好的")], [DoneEvent()]])
    service, _, _ = make_service(
        monkeypatch,
        provider,
        FakeGenerationService(),
        capabilities=["text", "text-only"],
    )

    _ = [event async for event in service.stream(request(image_config()), None)]

    assert provider.calls[0][1] is not None
    assert provider.calls[0][1][0]["function"]["name"] == "generate_image"  # type: ignore[index]


async def test_no_tool_injected_without_config(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = ScriptedProvider([[TextDelta(text="好的"), DoneEvent()]])
    service, _, _ = make_service(monkeypatch, provider, FakeGenerationService())

    _ = [event async for event in service.stream(request(None), None)]

    assert provider.calls[0][1] is None


async def test_tool_call_executes_and_feeds_result_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    running = GenerationJobState(id="job-1", status="running", progress=40, message="生成中")
    provider = ScriptedProvider(
        [
            [tool_call(), UsageEvent(input_tokens=10, output_tokens=5)],
            [TextDelta(text="画好了"), UsageEvent(input_tokens=20, output_tokens=7), DoneEvent()],
        ]
    )
    generation = FakeGenerationService(states=[running, succeeded_state()])
    service, usage, _ = make_service(monkeypatch, provider, generation)

    events = [event async for event in service.stream(request(image_config()), "proxy-1")]

    # 工具被实际提交，且代理被透传
    assert len(generation.submitted) == 1
    submitted, proxy = generation.submitted[0]
    assert submitted.provider_id == "openai"  # type: ignore[attr-defined]
    assert submitted.model == "gpt-image-1"  # type: ignore[attr-defined]
    assert submitted.prompt == "a cat"  # type: ignore[attr-defined]
    assert proxy == "proxy-1"

    # 事件顺序：调用 → 进度 → 结果 → 正文 → 用量 → done
    kinds = [type(event).__name__ for event in events]
    assert kinds.index("ToolCallEvent") < kinds.index("GenerationProgressEvent")
    assert kinds.index("GenerationProgressEvent") < kinds.index("GenerationResultEvent")
    assert kinds.index("GenerationResultEvent") < kinds.index("TextDelta")
    assert kinds[-1] == "DoneEvent"
    assert kinds.count("DoneEvent") == 1

    result = next(event for event in events if isinstance(event, GenerationResultEvent))
    assert result.attachment is not None
    assert result.attachment.id == "a" * 32

    # 第二轮请求带上了 assistant.tool_calls 与 role=tool 的回填
    second = provider.calls[1][0]
    roles = [message.role for message in second.messages]
    assert "tool" in roles
    tool_message = next(m for m in second.messages if m.role == "tool")
    assert tool_message.tool_call_id == "t1"
    payload = json.loads(tool_message.content)
    assert payload["ok"] is True
    assert payload["attachmentId"] == "a" * 32

    # 两轮用量逐轮计费，但对前端只发一次合计值
    usage_events = [event for event in events if isinstance(event, UsageEvent)]
    assert len(usage_events) == 1
    assert (usage_events[0].input_tokens, usage_events[0].output_tokens) == (30, 12)
    assert usage.calls == [(10, 5), (20, 7)]
    assert len(provider.calls) == 2


async def test_parallel_tool_calls_all_get_a_tool_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = ScriptedProvider(
        [
            [
                tool_call("t1", arguments='{"prompt":"one"}'),
                tool_call("t2", arguments='{"prompt":"two"}'),
            ],
            [TextDelta(text="done"), DoneEvent()],
        ]
    )
    generation = FakeGenerationService()
    service, _, _ = make_service(monkeypatch, provider, generation)

    _ = [event async for event in service.stream(request(image_config()), None)]

    second = provider.calls[1][0]
    tool_messages = [message for message in second.messages if message.role == "tool"]
    assert [message.tool_call_id for message in tool_messages] == ["t1", "t2"]
    assert len(generation.submitted) == 2


async def test_image_limit_answers_extra_calls_without_submitting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = [tool_call(f"t{index}", arguments=f'{{"prompt":"p{index}"}}') for index in range(3)]
    provider = ScriptedProvider([calls, [TextDelta(text="done"), DoneEvent()]])
    generation = FakeGenerationService()
    service, _, _ = make_service(monkeypatch, provider, generation)

    _ = [event async for event in service.stream(request(image_config()), None)]

    assert len(generation.submitted) == MAX_IMAGES_PER_TURN
    tool_messages = [m for m in provider.calls[1][0].messages if m.role == "tool"]
    assert len(tool_messages) == 3
    assert json.loads(tool_messages[2].content)["error"]["code"] == "image_limit"


async def test_unknown_tool_is_answered(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = ScriptedProvider(
        [[tool_call("t1", name="browse_web")], [TextDelta(text="done"), DoneEvent()]]
    )
    service, _, _ = make_service(monkeypatch, provider, FakeGenerationService())

    _ = [event async for event in service.stream(request(image_config()), None)]

    tool_message = next(m for m in provider.calls[1][0].messages if m.role == "tool")
    assert json.loads(tool_message.content)["error"]["code"] == "unknown_tool"


async def test_submit_failure_becomes_tool_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = ScriptedProvider([[tool_call()], [TextDelta(text="抱歉"), DoneEvent()]])
    generation = FakeGenerationService(
        submit_error=ProviderError("too_many_jobs", "任务过多", status=429)
    )
    service, _, _ = make_service(monkeypatch, provider, generation)

    events = [event async for event in service.stream(request(image_config()), None)]

    result = next(event for event in events if isinstance(event, GenerationResultEvent))
    assert result.error is not None
    assert result.error.code == "too_many_jobs"
    tool_message = next(m for m in provider.calls[1][0].messages if m.role == "tool")
    assert json.loads(tool_message.content)["ok"] is False


async def test_round_limit_stops_the_loop(monkeypatch: pytest.MonkeyPatch) -> None:
    rounds = [[tool_call(f"t{index}")] for index in range(MAX_TOOL_ROUNDS + 2)]
    provider = ScriptedProvider(rounds)
    generation = FakeGenerationService()
    service, _, _ = make_service(monkeypatch, provider, generation)

    _ = [event async for event in service.stream(request(image_config()), None)]

    # 执行了 MAX_TOOL_ROUNDS 轮，之后不再继续调用上游
    assert len(provider.calls) == MAX_TOOL_ROUNDS + 1


async def test_early_close_cancels_remote_job(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = ScriptedProvider([[tool_call()]])
    running = GenerationJobState(id="job-1", status="running", progress=10, message="生成中")
    generation = FakeGenerationService(states=[running])
    service, _, _ = make_service(monkeypatch, provider, generation)

    stream = service.stream(request(image_config()), None)
    seen: list[object] = []
    async for event in stream:
        seen.append(event)
        if isinstance(event, GenerationProgressEvent):
            break
    await stream.aclose()

    assert generation.cancelled == ["job-1"]


async def test_provider_rejecting_tools_retries_without_them(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = ScriptedProvider(
        [
            [ProviderError("invalid_request", "tools unsupported", status=400)],
            [TextDelta(text="纯文本回答"), DoneEvent()],
        ]
    )
    service, _, _ = make_service(monkeypatch, provider, FakeGenerationService())

    events = [event async for event in service.stream(request(image_config()), None)]

    assert provider.calls[0][1] is not None
    assert provider.calls[1][1] is None
    assert any(isinstance(event, TextDelta) and event.text == "纯文本回答" for event in events)


async def test_wire_message_schema_accepts_tool_turns() -> None:
    message = WireChatMessage(role="tool", content='{"ok":true}', tool_call_id="t1")
    assert message.model_dump(by_alias=True)["toolCallId"] == "t1"

    assistant = WireChatMessage(
        role="assistant", tool_calls=[ToolCall(id="t1", name="generate_image", arguments="{}")]
    )
    assert assistant.model_dump(by_alias=True)["toolCalls"][0]["name"] == "generate_image"


def test_chat_request_parses_image_tool_wire_shape() -> None:
    """主进程发送的是 camelCase；schema 必须能按别名解析。"""
    request = ChatRequest.model_validate(
        {
            "conversationId": "c1",
            "providerId": "deepseek",
            "model": "deepseek-chat",
            "messages": [{"role": "user", "content": "hi"}],
            "imageTool": {"providerId": "openai", "model": "gpt-image-1"},
        }
    )
    assert request.image_tool is not None
    assert request.image_tool.provider_id == "openai"
    assert request.image_tool.model == "gpt-image-1"


def test_new_stream_events_serialize_with_camel_case() -> None:
    from app.schemas.stream import GenerationProgressEvent, GenerationResultEvent

    progress = GenerationProgressEvent(call_id="t1", status="running", progress=40)
    assert json.loads(progress.wire_json()) == {
        "type": "generation-progress",
        "callId": "t1",
        "status": "running",
        "progress": 40,
    }

    result = GenerationResultEvent(call_id="t1", error=GenerationError(code="x", message="y"))
    wire = json.loads(result.wire_json())
    assert "attachment" not in wire
    assert wire["error"] == {"code": "x", "message": "y", "retryable": False}
