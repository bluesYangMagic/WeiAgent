from __future__ import annotations

import json
import logging

import httpx
import pytest

from app.core.errors import ProviderError
from app.providers import anthropic_adapter, gemini_adapter, openai_adapter
from app.providers.anthropic_adapter import AnthropicProvider
from app.providers.gemini_adapter import GeminiProvider
from app.providers.openai_adapter import OpenAIProvider
from app.providers.params import (
    anthropic_options,
    gemini_generation_config,
    openai_options,
)
from app.schemas.chat import ChatMessage, ChatOptions, ChatRequest
from app.schemas.stream import (
    DoneEvent,
    ReasoningDelta,
    TextDelta,
    ToolCall,
    ToolCallEvent,
    UsageEvent,
)


def mock_client(monkeypatch: pytest.MonkeyPatch, module, handler, captured: dict) -> None:
    def factory(proxy: str | None) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    monkeypatch.setattr(module, "make_client", factory)


def request(model: str = "test-model", provider: str = "openai") -> ChatRequest:
    return ChatRequest(
        conversation_id="c1",
        provider_id=provider,
        model=model,
        messages=[
            ChatMessage(role="system", content="be brief"),
            ChatMessage(role="user", content="hello"),
        ],
    )


def sse(*payloads: dict) -> bytes:
    lines = [f"data: {json.dumps(payload, ensure_ascii=False)}" for payload in payloads]
    lines.append("data: [DONE]")
    return ("\n\n".join(lines) + "\n\n").encode()


def test_openai_parameter_mapping() -> None:
    assert openai_options(
        "gpt-4o", "openai", ChatOptions(temperature=0.7, max_tokens=2048)
    ) == {"temperature": 0.7, "max_tokens": 2048}

    # Reasoning models reject temperature and use the newer token field.
    reasoning = ChatOptions(
        temperature=0.7, max_tokens=2048, reasoning_effort="max"
    )
    assert openai_options("gpt-5", "openai", reasoning) == {
        "max_completion_tokens": 2048,
        "reasoning_effort": "high",
    }

    # Third-party OpenAI-compatible endpoints only get the conservative field.
    assert openai_options("gpt-5", "custom", reasoning) == {"max_tokens": 2048}
    assert openai_options(
        "deepseek-chat", "deepseek", ChatOptions(temperature=0.5)
    ) == {"temperature": 0.5}

    # DeepSeek V4 thinking models ignore temperature but accept reasoning_effort.
    assert openai_options(
        "deepseek-flash",
        "deepseek",
        ChatOptions(temperature=1, reasoning_effort="high"),
    ) == {"reasoning_effort": "high"}
    assert openai_options(
        "deepseek-v4-pro",
        "deepseek",
        ChatOptions(temperature=1, max_tokens=4096, reasoning_effort="medium"),
    ) == {"max_tokens": 4096, "reasoning_effort": "high"}
    assert openai_options(
        "deepseek-v4-pro", "deepseek", ChatOptions(reasoning_effort="max")
    ) == {"reasoning_effort": "max"}
    assert openai_options(
        "deepseek-v4-pro", "deepseek", ChatOptions(temperature=0.7)
    ) == {}
    assert openai_options(
        "deepseek-reasoner",
        "deepseek",
        ChatOptions(temperature=0.7, reasoning_effort="high"),
    ) == {}
    assert openai_options(
        "deepseek-coder",
        "deepseek",
        ChatOptions(temperature=0.5, reasoning_effort="high"),
    ) == {"temperature": 0.5}
    # A DeepSeek model through a custom compatible endpoint keeps old behavior.
    assert openai_options(
        "deepseek-v4-pro",
        "custom",
        ChatOptions(temperature=0.7, reasoning_effort="high"),
    ) == {"temperature": 0.7}

    assert openai_options("gpt-4o", "openai", None) == {}


def test_anthropic_parameter_mapping() -> None:
    # max_tokens is required; 5.x defaults to 16K and always uses adaptive
    # thinking. Sampling parameters are never sent.
    assert anthropic_options("claude-opus-5-5", None) == {
        "max_tokens": 16_384,
        "thinking": {"type": "adaptive", "display": "summarized"},
    }

    capped = anthropic_options(
        "claude-opus-5-5",
        ChatOptions(temperature=0.7, max_tokens=200_000, reasoning_effort="max"),
    )
    assert capped["max_tokens"] == 128_000
    assert "temperature" not in capped
    assert capped["output_config"] == {"effort": "max"}

    # Pre-4.6 families use an explicit thinking budget below max_tokens.
    budget = anthropic_options(
        "claude-sonnet-4-5-20250929",
        ChatOptions(max_tokens=8192, reasoning_effort="high"),
    )
    assert budget["max_tokens"] == 8192
    assert budget["thinking"] == {
        "type": "enabled",
        "budget_tokens": 7168,
        "display": "summarized",
    }

    # Unknown families get a safe default without guessing a thinking shape.
    assert anthropic_options(
        "claude-test", ChatOptions(temperature=0.7, reasoning_effort="high")
    ) == {"max_tokens": 8192}


def test_gemini_generation_config_mapping() -> None:
    assert gemini_generation_config(
        "models/gemini-2.5-pro",
        ChatOptions(temperature=0.4, max_tokens=8192, reasoning_effort="high"),
    ) == {
        "temperature": 0.4,
        "maxOutputTokens": 8192,
        "thinkingConfig": {"thinkingBudget": 7168},
    }

    # Gemini 3 collapses every level above low into high.
    assert gemini_generation_config(
        "gemini-3-pro-preview", ChatOptions(reasoning_effort="medium")
    ) == {"thinkingConfig": {"thinkingLevel": "high"}}
    assert gemini_generation_config(
        "gemini-3-pro-preview", ChatOptions(reasoning_effort="low")
    ) == {"thinkingConfig": {"thinkingLevel": "low"}}

    # Older families have no reliable thinking knob.
    assert (
        gemini_generation_config("gemini-1.5-pro", ChatOptions(reasoning_effort="high"))
        == {}
    )
    assert gemini_generation_config("gemini-2.5-pro", None) == {}


def test_adapters_merge_request_prompt_before_system_history() -> None:
    # 运行时上下文与用户提示都在 options.system_prompt 中；适配器必须把它
    # 放在历史 system 消息之前，保持“请求级提示优先”。
    request_with_prompt = ChatRequest(
        conversation_id="c1",
        provider_id="openai",
        model="gpt-test",
        messages=[
            ChatMessage(role="system", content="history system"),
            ChatMessage(role="user", content="hi"),
        ],
        options=ChatOptions(system_prompt="request prompt"),
    )
    providers = [
        OpenAIProvider("openai", "sk-test", "https://api.test/v1", "gpt-test"),
        AnthropicProvider("anthropic", "sk-ant", "https://api.test/v1", "claude-test"),
        GeminiProvider("gemini", "key", "https://api.test/v1beta", "gemini-test"),
    ]

    for provider in providers:
        assert provider._system_prompt(request_with_prompt) == (
            "request prompt\n\nhistory system"
        )


async def test_openai_stream_translation(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}
    body = sse(
        {"choices": [{"delta": {"reasoning_content": "think "}}]},
        {"choices": [{"delta": {"content": "Hel"}}]},
        {"choices": [{"delta": {"content": "lo"}}]},
        {
            "choices": [{"delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 12, "completion_tokens": 4},
        },
    )

    def handler(req: httpx.Request) -> httpx.Response:
        captured["url"] = str(req.url)
        captured["headers"] = dict(req.headers)
        captured["body"] = json.loads(req.content)
        return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})

    mock_client(monkeypatch, openai_adapter, handler, captured)
    provider = OpenAIProvider(
        provider_id="openai",
        api_key="sk-test",
        base_url="https://api.test/v1",
        model="gpt-test",
    )

    events = [event async for event in provider.chat(request(), {})]

    assert captured["url"] == "https://api.test/v1/chat/completions"
    assert captured["headers"]["authorization"] == "Bearer sk-test"
    assert captured["body"]["stream"] is True
    assert captured["body"]["stream_options"] == {"include_usage": True}
    assert captured["body"]["messages"][0] == {"role": "system", "content": "be brief"}
    assert captured["body"]["messages"][1] == {"role": "user", "content": "hello"}
    assert [type(event) for event in events] == [
        ReasoningDelta,
        TextDelta,
        TextDelta,
        UsageEvent,
        DoneEvent,
    ]
    usage = events[3]
    assert isinstance(usage, UsageEvent)
    assert (usage.input_tokens, usage.output_tokens) == (12, 4)


async def test_openai_stream_tool_calls(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}
    body = sse(
        {
            "choices": [
                {
                    "delta": {
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": "call_1",
                                "function": {"name": "get_weather", "arguments": '{"city":'},
                            }
                        ]
                    }
                }
            ]
        },
        {
            "choices": [
                {
                    "delta": {
                        "tool_calls": [
                            {"index": 0, "function": {"arguments": '"Paris"}'}}
                        ]
                    },
                    "finish_reason": "tool_calls",
                }
            ]
        },
    )

    def handler(req: httpx.Request) -> httpx.Response:
        captured["body"] = json.loads(req.content)
        return httpx.Response(200, content=body)

    mock_client(monkeypatch, openai_adapter, handler, captured)
    provider = OpenAIProvider("openai", "sk-test", "https://api.test/v1", "gpt-test")

    events = [event async for event in provider.chat(request(), {})]
    tool_events = [event for event in events if isinstance(event, ToolCallEvent)]

    assert len(tool_events) == 1
    assert tool_events[0].call.id == "call_1"
    assert tool_events[0].call.name == "get_weather"
    assert tool_events[0].call.arguments == '{"city":"Paris"}'
    assert isinstance(events[-1], DoneEvent)


async def test_openai_length_finish_reason_raises_truncated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    body = sse(
        {"choices": [{"delta": {"content": "partial"}}]},
        {"choices": [{"delta": {}, "finish_reason": "length"}]},
    )

    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=body)

    mock_client(monkeypatch, openai_adapter, handler, {})
    provider = OpenAIProvider("openai", "sk-test", "https://api.test/v1", "gpt-test")

    with pytest.raises(ProviderError) as error:
        _ = [event async for event in provider.chat(request(), {})]
    assert error.value.code == "output_truncated"


async def test_openai_tool_call_without_id_gets_stable_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    body = sse(
        {
            "choices": [
                {
                    "delta": {
                        "tool_calls": [
                            {
                                "index": 0,
                                "function": {"name": "get_weather", "arguments": "{}"},
                            }
                        ]
                    },
                    "finish_reason": "tool_calls",
                }
            ]
        }
    )

    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=body)

    mock_client(monkeypatch, openai_adapter, handler, {})
    provider = OpenAIProvider("openai", "sk-test", "https://api.test/v1", "gpt-test")
    events = [event async for event in provider.chat(request(), {})]
    tool_events = [event for event in events if isinstance(event, ToolCallEvent)]
    assert len(tool_events) == 1
    assert tool_events[0].call.id == "call_0"


async def test_openai_http_error_mapping(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}

    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": {"message": "Incorrect API key provided"}})

    mock_client(monkeypatch, openai_adapter, handler, captured)
    provider = OpenAIProvider("openai", "bad-key", "https://api.test/v1", "gpt-test")

    with pytest.raises(ProviderError) as error:
        [event async for event in provider.chat(request(), {})]

    assert error.value.code == "invalid_api_key"
    assert error.value.status == 400
    assert "bad-key" not in error.value.message


async def test_openai_warns_when_the_served_model_differs(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    body = sse(
        {
            "model": "deepseek-chat",
            "choices": [{"delta": {"content": "hi"}}],
        }
    )

    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})

    mock_client(monkeypatch, openai_adapter, handler, {})
    provider = OpenAIProvider(
        "deepseek", "sk-test", "https://api.test/v1", "deepseek-v4-pro"
    )
    request_with_model = ChatRequest(
        conversation_id="c1",
        provider_id="deepseek",
        model="deepseek-v4-pro",
        messages=[ChatMessage(role="user", content="hi")],
    )

    with caplog.at_level(logging.WARNING, logger="app.providers.openai_adapter"):
        _ = [event async for event in provider.chat(request_with_model, {})]

    assert any("served model deepseek-chat" in record.message for record in caplog.records)


async def test_openai_does_not_warn_when_the_served_model_matches(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    body = sse(
        {
            "model": "deepseek-v4-pro",
            "choices": [{"delta": {"content": "hi"}}],
        }
    )

    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})

    mock_client(monkeypatch, openai_adapter, handler, {})
    provider = OpenAIProvider(
        "deepseek", "sk-test", "https://api.test/v1", "deepseek-v4-pro"
    )
    request_with_model = ChatRequest(
        conversation_id="c1",
        provider_id="deepseek",
        model="deepseek-v4-pro",
        messages=[ChatMessage(role="user", content="hi")],
    )

    with caplog.at_level(logging.WARNING, logger="app.providers.openai_adapter"):
        _ = [event async for event in provider.chat(request_with_model, {})]

    assert not any("served model" in record.message for record in caplog.records)


async def test_anthropic_stream_translation(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}
    body = (
        'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n'
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"calc"}}\n\n'
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"thinking_delta","thinking":"why"}}\n\n'
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"hi"}}\n\n'
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"x\\":1}"}}\n\n'
        'data: {"type":"content_block_stop","index":0}\n\n'
        'data: {"type":"message_delta","usage":{"output_tokens":5}}\n\n'
        'data: {"type":"message_stop"}\n\n'
    ).encode()

    def handler(req: httpx.Request) -> httpx.Response:
        captured["url"] = str(req.url)
        captured["headers"] = dict(req.headers)
        captured["body"] = json.loads(req.content)
        return httpx.Response(200, content=body)

    mock_client(monkeypatch, anthropic_adapter, handler, captured)
    provider = AnthropicProvider(
        "anthropic", "sk-ant", "https://api.anthropic.test/v1", "claude-test"
    )

    events = [event async for event in provider.chat(request(provider="anthropic"), {})]

    assert captured["url"] == "https://api.anthropic.test/v1/messages"
    assert captured["headers"]["x-api-key"] == "sk-ant"
    assert captured["headers"]["anthropic-version"] == "2023-06-01"
    assert captured["body"]["system"] == "be brief"
    assert [type(event) for event in events] == [
        ReasoningDelta,
        TextDelta,
        ToolCallEvent,
        UsageEvent,
        DoneEvent,
    ]
    tool = events[2]
    assert isinstance(tool, ToolCallEvent)
    assert tool.call.id == "t1"
    assert tool.call.name == "calc"
    assert tool.call.arguments == '{"x":1}'
    usage = events[3]
    assert isinstance(usage, UsageEvent)
    assert (usage.input_tokens, usage.output_tokens) == (10, 5)


def test_anthropic_omits_auth_header_without_key() -> None:
    provider = AnthropicProvider("anthropic", "", "https://relay.test/v1", "claude-test")
    headers = provider._headers()

    assert "x-api-key" not in headers
    assert headers["anthropic-version"] == "2023-06-01"


def test_gemini_omits_auth_header_without_key() -> None:
    provider = GeminiProvider("gemini", "", "https://relay.test/v1beta", "gemini-test")
    headers = provider._headers()

    assert "x-goog-api-key" not in headers


async def test_gemini_stream_translation(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}
    body = sse(
        {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {"text": "plan", "thought": True},
                            {"text": "hello"},
                            {"functionCall": {"name": "search", "args": {"q": "x"}}},
                        ]
                    }
                }
            ],
            "usageMetadata": {"promptTokenCount": 3, "candidatesTokenCount": 7},
        }
    )

    def handler(req: httpx.Request) -> httpx.Response:
        captured["url"] = str(req.url)
        captured["headers"] = dict(req.headers)
        captured["body"] = json.loads(req.content)
        return httpx.Response(200, content=body)

    mock_client(monkeypatch, gemini_adapter, handler, captured)
    provider = GeminiProvider(
        "gemini", "AIza-test", "https://generativelanguage.test/v1beta", "gemini-test"
    )

    events = [event async for event in provider.chat(request(provider="gemini"), {})]

    assert captured["url"].startswith(
        "https://generativelanguage.test/v1beta/models/gemini-test:streamGenerateContent"
    )
    assert "alt=sse" in captured["url"]
    assert captured["headers"]["x-goog-api-key"] == "AIza-test"
    assert captured["body"]["systemInstruction"] == {"parts": [{"text": "be brief"}]}
    assert [type(event) for event in events] == [
        ReasoningDelta,
        TextDelta,
        ToolCallEvent,
        UsageEvent,
        DoneEvent,
    ]
    tool = events[2]
    assert isinstance(tool, ToolCallEvent)
    assert tool.call.name == "search"
    assert json.loads(tool.call.arguments) == {"q": "x"}


async def test_openai_declares_tools_and_serializes_tool_turns(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """工具定义随请求下发，assistant/tool 轮次按协议序列化。"""
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["body"] = json.loads(request.content)
        return httpx.Response(
            200, content=sse({"choices": [{"delta": {}, "finish_reason": "stop"}]})
        )

    mock_client(monkeypatch, openai_adapter, handler, captured)
    provider = OpenAIProvider(
        "openai", api_key="k", base_url="https://api.test/v1", model="gpt-4o"
    )
    turn = ChatRequest(
        conversation_id="c1",
        provider_id="openai",
        model="gpt-4o",
        messages=[
            ChatMessage(role="user", content="draw"),
            ChatMessage(
                role="assistant",
                tool_calls=[
                    ToolCall(id="t1", name="generate_image", arguments='{"prompt":"cat"}')
                ],
            ),
            ChatMessage(role="tool", tool_call_id="t1", content='{"ok":true}'),
        ],
    )
    tools = [
        {
            "type": "function",
            "function": {"name": "generate_image", "parameters": {"type": "object"}},
        }
    ]

    _ = [event async for event in provider.chat(turn, {}, tools=tools)]

    body = captured["body"]
    assert body["tools"] == tools
    assistant = body["messages"][1]
    assert assistant["role"] == "assistant"
    assert assistant["content"] is None
    assert assistant["tool_calls"][0]["id"] == "t1"
    assert assistant["tool_calls"][0]["function"]["name"] == "generate_image"
    assert body["messages"][2] == {
        "role": "tool",
        "tool_call_id": "t1",
        "content": '{"ok":true}',
    }


async def test_openai_omits_tools_when_not_provided(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["body"] = json.loads(request.content)
        return httpx.Response(
            200, content=sse({"choices": [{"delta": {}, "finish_reason": "stop"}]})
        )

    mock_client(monkeypatch, openai_adapter, handler, captured)
    provider = OpenAIProvider(
        "openai", api_key="k", base_url="https://api.test/v1", model="gpt-4o"
    )

    _ = [event async for event in provider.chat(request(), {})]

    assert "tools" not in captured["body"]


async def test_openai_synthesizes_missing_tool_call_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """供应商未给调用 ID 时生成稳定兜底值，避免兼容服务拒绝历史。"""
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["body"] = json.loads(request.content)
        return httpx.Response(
            200, content=sse({"choices": [{"delta": {}, "finish_reason": "stop"}]})
        )

    mock_client(monkeypatch, openai_adapter, handler, captured)
    provider = OpenAIProvider(
        "openai", api_key="k", base_url="https://api.test/v1", model="gpt-4o"
    )
    turn = ChatRequest(
        conversation_id="c1",
        provider_id="openai",
        model="gpt-4o",
        messages=[
            ChatMessage(
                role="assistant",
                tool_calls=[ToolCall(name="generate_image", arguments="{}")],
            )
        ],
    )

    _ = [event async for event in provider.chat(turn, {})]

    assert captured["body"]["messages"][0]["tool_calls"][0]["id"].startswith("call_")
