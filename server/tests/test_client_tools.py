"""客户端工具交接协议的测试。

覆盖：只声明不执行、混合轮先扫描后交接、未声明工具仍回填、适配器门槛、
保留名/重复名校验，以及交接事件的 camelCase 线格式。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.core.errors import ProviderError
from app.schemas.chat import ChatMessage, ChatRequest, ClientTool, ImageToolConfig
from app.schemas.generation import GenerationJobState
from app.schemas.stream import (
    DoneEvent,
    GenerationResultEvent,
    TextDelta,
    ToolCall,
    ToolCallEvent,
    ToolHandoffEvent,
    UsageEvent,
)
from app.schemas.upload import UploadMeta
from app.services import chat_service as chat_service_module
from app.services.chat_service import ChatService
from app.services.image_tool import TOOL_NAME


CONVERSATION = "c1"


def client_tool(name: str = "canvas_update_layer") -> ClientTool:
    return ClientTool(
        name=name,
        description="更新图层",
        parameters={"type": "object", "properties": {"layerId": {"type": "string"}}},
    )


def call(call_id: str, name: str, arguments: str = "{}") -> ToolCallEvent:
    return ToolCallEvent(call=ToolCall(id=call_id, name=name, arguments=arguments))


def request(
    *,
    provider_id: str = "deepseek",
    client_tools: list[ClientTool] | None = None,
    image_tool: ImageToolConfig | None = None,
) -> ChatRequest:
    return ChatRequest(
        conversation_id=CONVERSATION,
        provider_id=provider_id,
        model="deepseek-chat",
        messages=[ChatMessage(role="user", content="改一下画布")],
        client_tools=client_tools or [],
        image_tool=image_tool,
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
        return SimpleNamespace(models_json=json.dumps([]))


class _Capabilities:
    def effective(self, session: object, provider_id: str, model: str) -> None:
        return None


class _Upload:
    def load_prepared(self, *args: object, **kwargs: object) -> None:
        raise AssertionError("本次请求没有附件")


class _Usage:
    def __init__(self) -> None:
        self.calls: list[tuple[int, int]] = []

    def record(self, provider_id: str, model: str, input_tokens: int, output_tokens: int) -> None:
        self.calls.append((input_tokens, output_tokens))


class ScriptedProvider:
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
    def __init__(self) -> None:
        self.submitted: list[object] = []
        self.cancelled: list[str] = []

    async def submit(self, request: object, proxy: str | None = None) -> str:
        self.submitted.append(request)
        return "job-1"

    def state(self, job_id: str) -> GenerationJobState:
        return GenerationJobState(
            id=job_id,
            status="succeeded",
            progress=100,
            attachment=UploadMeta(
                id="a" * 32,
                name="generated.png",
                mime="image/png",
                size=10,
                kind="image",
                created_at="2026-11-19T00:00:00Z",
            ),
        )

    async def cancel(self, job_id: str) -> None:
        self.cancelled.append(job_id)


def make_service(
    monkeypatch: pytest.MonkeyPatch,
    provider: ScriptedProvider,
    generation: FakeGenerationService | None = None,
) -> ChatService:
    monkeypatch.setattr(
        chat_service_module, "get_session_factory", lambda: lambda: _Session()
    )
    monkeypatch.setattr(
        chat_service_module.LLMFactory, "get_provider", lambda *a, **k: provider
    )
    return ChatService(
        settings=object(),  # type: ignore[arg-type]
        key_service=_KeyService(),  # type: ignore[arg-type]
        upload_service=_Upload(),  # type: ignore[arg-type]
        usage_service=_Usage(),  # type: ignore[arg-type]
        capability_service=_Capabilities(),  # type: ignore[arg-type]
        generation_service=generation,  # type: ignore[arg-type]
    )


# ---------------------------------------------------------------- handoff


async def test_client_tool_is_handed_off_without_execution(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = ScriptedProvider(
        [[call("t1", "canvas_update_layer"), DoneEvent()], [TextDelta(text="never")]]
    )
    service = make_service(monkeypatch, provider)

    events = [
        event
        async for event in service.stream(
            request(client_tools=[client_tool()]), None
        )
    ]

    handoffs = [event for event in events if isinstance(event, ToolHandoffEvent)]
    assert len(handoffs) == 1
    handoff = handoffs[0]
    assert [item.name for item in handoff.calls] == ["canvas_update_layer"]
    assert handoff.results == []
    # 只调用了一次上游，没有为了回填而再发请求
    assert len(provider.calls) == 1
    # 唯一的终止事件
    assert [type(event).__name__ for event in events].count("DoneEvent") == 1


async def test_mixed_round_executes_internal_and_hands_off_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = ScriptedProvider(
        [
            [
                call("g1", TOOL_NAME, '{"prompt":"a cat"}'),
                call("t1", "canvas_update_layer", '{"layerId":"x"}'),
                DoneEvent(),
            ]
        ]
    )
    generation = FakeGenerationService()
    service = make_service(monkeypatch, provider, generation)

    events = [
        event
        async for event in service.stream(
            request(
                client_tools=[client_tool()],
                image_tool=ImageToolConfig(provider_id="openai", model="gpt-image-1"),
            ),
            None,
        )
    ]

    assert len(generation.submitted) == 1
    handoff = next(event for event in events if isinstance(event, ToolHandoffEvent))
    assert [item.id for item in handoff.calls] == ["g1", "t1"]
    assert len(handoff.results) == 1
    assert handoff.results[0].call_id == "g1"
    assert json.loads(handoff.results[0].content)["ok"] is True
    assert any(isinstance(event, GenerationResultEvent) for event in events)
    assert len(provider.calls) == 1


async def test_undeclared_tool_still_gets_unknown_tool_reply(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = ScriptedProvider(
        [[call("t1", "bogus_tool"), DoneEvent()], [TextDelta(text="ok"), DoneEvent()]]
    )
    service = make_service(monkeypatch, provider)

    events = [
        event
        async for event in service.stream(
            request(client_tools=[client_tool()]), None
        )
    ]

    assert not any(isinstance(event, ToolHandoffEvent) for event in events)
    assert len(provider.calls) == 2
    second = provider.calls[1][0]
    tool_messages = [message for message in second.messages if message.role == "tool"]
    assert len(tool_messages) == 1
    assert json.loads(tool_messages[0].content)["error"]["code"] == "unknown_tool"


async def test_client_tools_require_supported_adapter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = ScriptedProvider([[DoneEvent()]])
    service = make_service(monkeypatch, provider)

    with pytest.raises(ProviderError) as caught:
        _ = [
            event
            async for event in service.stream(
                request(provider_id="anthropic", client_tools=[client_tool()]), None
            )
        ]
    assert caught.value.code == "tools_not_supported"


async def test_client_tool_at_round_limit_still_hands_off(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """达到内置轮次上限时，客户端调用仍应交给主进程。"""
    rounds = [
        [call("a0", "other_tool"), DoneEvent()],
        [call("a1", "other_tool"), DoneEvent()],
        [call("a2", "other_tool"), DoneEvent()],
        [call("last", "canvas_update_layer"), DoneEvent()],
    ]
    provider = ScriptedProvider(rounds)
    service = make_service(monkeypatch, provider)

    events = [
        event
        async for event in service.stream(
            request(client_tools=[client_tool()]), None
        )
    ]

    handoffs = [event for event in events if isinstance(event, ToolHandoffEvent)]
    assert len(handoffs) == 1
    assert [item.id for item in handoffs[0].calls] == ["last"]
    assert len(provider.calls) == 4
    assert events[-1].type == "done"


# ---------------------------------------------------------------- schema


def test_reserved_and_duplicate_names_are_rejected() -> None:
    with pytest.raises(ValidationError):
        request(client_tools=[client_tool("generate_image")])
    with pytest.raises(ValidationError):
        request(client_tools=[client_tool("dup"), client_tool("dup")])
    with pytest.raises(ValidationError):
        request(client_tools=[client_tool("bad name")])


def test_client_tools_parse_from_camel_case_wire() -> None:
    parsed = ChatRequest.model_validate(
        {
            "conversationId": "c1",
            "providerId": "deepseek",
            "model": "deepseek-chat",
            "messages": [{"role": "user", "content": "hi"}],
            "clientTools": [
                {
                    "name": "canvas_add_layer",
                    "description": "添加图层",
                    "parameters": {"type": "object"},
                }
            ],
        }
    )
    assert parsed.client_tools[0].name == "canvas_add_layer"


def test_handoff_event_serializes_camel_case() -> None:
    event = ToolHandoffEvent(
        calls=[ToolCall(id="t1", name="canvas_update_layer", arguments="{}")],
        results=[],
        assistant_text="好的",
    )
    wire = json.loads(event.wire_json())
    assert wire["type"] == "tool-handoff"
    assert wire["assistantText"] == "好的"
    assert wire["calls"][0]["name"] == "canvas_update_layer"
