from __future__ import annotations

import json
from datetime import date

from app.schemas.chat import ChatMessage, ChatOptions, ChatRequest
from app.services.runtime_context import (
    build_generation_context,
    build_runtime_context,
    model_label_from_json,
    provider_label,
    with_runtime_context,
)


def make_request(options: ChatOptions | None = None, model: str = "deepseek-v4-pro") -> ChatRequest:
    return ChatRequest(
        conversation_id="c1",
        provider_id="deepseek",
        model=model,
        messages=[ChatMessage(role="user", content="hi")],
        options=options,
    )


def test_context_includes_model_provider_and_dated_offset() -> None:
    context = build_runtime_context(
        "deepseek",
        "deepseek-v4-pro",
        model_label="DeepSeek-V4-Pro",
        today=date(2026, 11, 19),
        tz_offset="UTC+08:00",
    )

    assert "本会话通过 DeepSeek 调用模型 DeepSeek-V4-Pro" in context
    assert "模型 ID：deepseek-v4-pro" in context
    assert "当前日期：2026-11-19（UTC+08:00）" in context
    assert "不要说系统未提供模型信息" in context
    assert "不必主动报告训练截止年份" in context
    # 直接调用且未传 generation 时保持旧输出，不插入参数块。
    assert "【本次生成参数】" not in context


def test_context_avoids_duplicate_label_and_unknown_provider() -> None:
    context = build_runtime_context(
        "not-a-provider",
        "custom-model",
        model_label="custom-model",
        today=date(2026, 11, 19),
        tz_offset="UTC",
    )

    assert "本会话通过 not-a-provider 调用模型 custom-model" in context
    assert "custom-model（模型 ID" not in context


def test_context_strips_control_characters_and_caps_length() -> None:
    context = build_runtime_context(
        "custom",
        "evil\nmodel\tname",
        model_label="bad\r\nlabel",
        today=date(2026, 11, 19),
        tz_offset="UTC",
    )

    assert "evil model name" in context
    assert "bad label" in context
    assert "evil\nmodel" not in context

    long_context = build_runtime_context(
        "custom", "x" * 300, model_label="y" * 300, today=date(2026, 11, 19)
    )
    assert "x" * 201 not in long_context
    assert "y" * 121 not in long_context


def test_generation_context_for_deepseek_thinking_model() -> None:
    context = build_generation_context(
        "deepseek",
        "deepseek-flash",
        ChatOptions(temperature=1, reasoning_effort="high"),
    )

    assert "【本次生成参数】" in context
    assert "以下为应用实际发送给供应商的请求参数" in context
    assert "温度：1（已设置；DeepSeek 思考模式不使用温度，未发送）" in context
    assert "推理强度：high（已作为 reasoning_effort=high 发送）" in context
    assert "最大输出：自动（未发送上限，由供应商/模型决定）" in context


def test_generation_context_maps_deepseek_medium() -> None:
    context = build_generation_context(
        "deepseek",
        "deepseek-v4-pro",
        ChatOptions(reasoning_effort="medium"),
    )

    assert "medium（已映射为 reasoning_effort=high 发送）" in context


def test_generation_context_for_deepseek_legacy() -> None:
    context = build_generation_context(
        "deepseek",
        "deepseek-chat",
        ChatOptions(temperature=0.5, reasoning_effort="high"),
    )

    assert "温度：0.5（已作为 temperature 发送）" in context
    assert "推理强度：high（已设置；当前模型/供应商不发送该参数）" in context


def test_generation_context_for_anthropic() -> None:
    context = build_generation_context(
        "anthropic",
        "claude-opus-5-5",
        ChatOptions(temperature=0.7, max_tokens=200_000, reasoning_effort="max"),
    )

    assert "温度：0.7（已设置；Anthropic 不发送采样参数，未生效）" in context
    assert "推理强度：max（已作为 output_config.effort=max 发送）" in context
    assert "最大输出：200000（超过模型上限，已按 max_tokens=128000 发送）" in context


def test_generation_context_for_anthropic_default_max() -> None:
    context = build_generation_context("anthropic", "claude-opus-5-5", None)

    assert "温度：自动（未发送，使用供应商默认值）" in context
    assert "推理强度：自动（未发送，使用供应商默认值）" in context
    assert "最大输出：自动（必填，已发送模型默认 max_tokens=16384）" in context


def test_generation_context_anthropic_budget_skipped() -> None:
    context = build_generation_context(
        "anthropic",
        "claude-sonnet-4-5-20250929",
        ChatOptions(max_tokens=2048, reasoning_effort="low"),
    )

    assert "未发送思考预算" in context


def test_generation_context_for_gemini() -> None:
    context = build_generation_context(
        "gemini",
        "gemini-2.5-pro",
        ChatOptions(temperature=0.4, max_tokens=8192, reasoning_effort="high"),
    )

    assert "温度：0.4（已作为 temperature 发送）" in context
    assert "推理强度：high（已转换为 thinkingBudget=7168）" in context
    assert "最大输出：8192（已作为 maxOutputTokens 发送）" in context


def test_generation_context_maps_gemini_three_level() -> None:
    context = build_generation_context(
        "gemini",
        "gemini-3-pro-preview",
        ChatOptions(reasoning_effort="medium"),
    )

    assert "medium（Gemini 3 仅支持两档，已作为 thinkingLevel=high 发送）" in context


def test_generation_context_for_openai_reasoning() -> None:
    context = build_generation_context(
        "openai",
        "gpt-5",
        ChatOptions(temperature=0.7, max_tokens=2048, reasoning_effort="max"),
    )

    assert "温度：0.7（已设置；推理模型不支持采样温度，未发送）" in context
    assert "推理强度：max（OpenAI 无 max 档，已作为 reasoning_effort=high 发送）" in context
    assert "最大输出：2048（已作为 max_completion_tokens 发送）" in context


def test_generation_context_unknown_provider_is_empty() -> None:
    assert build_generation_context("not-a-provider", "some-model", None) == ""


def test_with_runtime_context_keeps_existing_prompt_and_params() -> None:
    request = make_request(
        ChatOptions(
            system_prompt="自定义提示",
            temperature=0.7,
            max_tokens=2048,
            reasoning_effort="high",
        )
    )

    enriched = with_runtime_context(
        request, today=date(2026, 11, 19), tz_offset="UTC+08:00"
    )

    assert enriched.options is not None
    prompt = enriched.options.system_prompt or ""
    assert prompt.startswith("自定义提示\n\n")
    assert prompt.index("【运行环境】") > prompt.index("自定义提示")
    assert "【本次生成参数】" in prompt
    assert "DeepSeek 思考模式不使用温度" in prompt
    assert "reasoning_effort=high" in prompt
    assert enriched.options.temperature == 0.7
    assert enriched.options.max_tokens == 2048
    assert enriched.options.reasoning_effort == "high"

    # 入参保持不变。
    assert request.options is not None
    assert request.options.system_prompt == "自定义提示"


def test_with_runtime_context_creates_options_when_missing() -> None:
    enriched = with_runtime_context(make_request(), today=date(2026, 11, 19))

    assert enriched.options is not None
    assert "【运行环境】" in (enriched.options.system_prompt or "")
    assert enriched.options.temperature is None


def test_model_label_lookup_handles_bad_payloads() -> None:
    payload = json.dumps(
        [
            {"id": "deepseek-flash", "label": "DeepSeek-V4.1-Flash"},
            {"id": "deepseek-v4-pro", "label": "DeepSeek-V4-Pro"},
            {"id": "no-label"},
            {"label": "missing id"},
        ]
    )
    assert model_label_from_json(payload, "deepseek-v4-pro") == "DeepSeek-V4-Pro"
    assert model_label_from_json(payload, "no-label") is None
    assert model_label_from_json(payload, "unknown") is None

    for bad in (None, "", "not json", "{}", "[]"):
        assert model_label_from_json(bad, "deepseek-v4-pro") is None


def test_model_label_lookup_normalizes_models_prefix() -> None:
    payload = json.dumps([{"id": "models/gemini-2.5-pro", "label": "Gemini 2.5 Pro"}])
    assert model_label_from_json(payload, "gemini-2.5-pro") == "Gemini 2.5 Pro"
    assert model_label_from_json(payload, "models/gemini-2.5-pro") == "Gemini 2.5 Pro"


def test_provider_label_falls_back_to_identifier() -> None:
    assert provider_label("deepseek") == "DeepSeek"
    assert provider_label("missing-provider") == "missing-provider"
