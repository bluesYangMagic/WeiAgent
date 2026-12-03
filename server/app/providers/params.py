"""供应商参数映射。

把统一的 `ChatOptions` 翻译成各供应商的线格式字段。集中在一处的目的：

- 只发送模型明确支持的参数，避免因未知字段触发 400；
- 同一套优先级（显式值 → 家族默认 → 省略）在三个适配器间保持一致；
- 测试可以直接断言“给定模型与参数，应生成什么请求体”。

注意：Anthropic 自 2026-10 起对 `temperature`/`top_p`/`top_k` 一律返回 400，
且这些参数与思考模式冲突，因此这里**从不**为 Anthropic 生成采样字段。
"""

from __future__ import annotations

import re
from typing import Any, Literal

from app.schemas.chat import ChatOptions

# 统一的推理强度档位；与前端 `ReasoningEffort` 一致。
Effort = Literal["low", "medium", "high", "max"]

# OpenAI 推理模型：o1/o3/o4 与 GPT-5 系列。
_OPENAI_REASONING = re.compile(r"^(o[134]|gpt-5)(?:-|$|\.)")
# `-chat` 变体（如 gpt-5-chat-latest）是普通对话模型，不接受推理参数。
_OPENAI_CHAT_VARIANT = re.compile(r"-chat(?:-|$)")

# DeepSeek 思考模式家族：V4 系列、flash/pro 别名与旧版 reasoner。
# 思考模式默认开启，并会忽略 temperature（官方文档）。
_DEEPSEEK_THINKING = re.compile(
    r"^deepseek-(?:v4(?:[.\-]|$)|flash(?:[.\-]|$)|pro(?:[.\-]|$)|reasoner(?:[.\-]|$))"
)
# 官方支持 reasoning_effort 的 DeepSeek 家族；旧版 reasoner/chat/coder 不在内。
_DEEPSEEK_EFFORT = re.compile(
    r"^deepseek-(?:v4(?:[.\-]|$)|flash(?:[.\-]|$)|pro(?:[.\-]|$))"
)

# Anthropic 家族识别；允许日期后缀（claude-sonnet-4-5-20250929）。
_ANTHROPIC_5 = re.compile(r"^claude-(?:fable|opus|sonnet|haiku)-5(?:-|$)")
_ANTHROPIC_46 = re.compile(r"^claude-(?:opus|sonnet)-4-6(?:-|$)")
_ANTHROPIC_45 = re.compile(r"^claude-(?:opus|sonnet|haiku)-4-5(?:-|$)")
_ANTHROPIC_41 = re.compile(r"^claude-opus-4-1(?:-|$)")
_ANTHROPIC_4 = re.compile(r"^claude-(?:opus|sonnet)-4(?:-|$)")
_ANTHROPIC_3 = re.compile(r"^claude-3(?:-|$)")

# Anthropic 旧版思考预算（仅在用户显式选择推理强度时使用）。
_ANTHROPIC_BUDGETS: dict[Effort, int] = {
    "low": 2048,
    "medium": 4096,
    "high": 8192,
    "max": 16384,
}

# Gemini 2.5 的思考预算；2.5 Pro 的最低有效值为 128。
_GEMINI_BUDGETS: dict[Effort, int] = {
    "low": 1024,
    "medium": 4096,
    "high": 8192,
    "max": 24576,
}


def _model_tail(model: str) -> str:
    """取模型 ID 的最后一段并转小写，兼容 OpenRouter 的 `vendor/model` 形式。"""
    return model.lower().removeprefix("models/").rsplit("/", 1)[-1]


def _is_openai_reasoning_model(model: str) -> bool:
    """判断是否为接受 `reasoning_effort` 的 OpenAI 推理模型。"""
    tail = _model_tail(model)
    return bool(_OPENAI_REASONING.match(tail)) and not _OPENAI_CHAT_VARIANT.search(tail)


def _is_openai_token_param_model(model: str) -> bool:
    """判断是否应使用 `max_completion_tokens`（o 系列 / GPT-5）。"""
    return bool(_OPENAI_REASONING.match(_model_tail(model)))


def _openai_effort(effort: Effort) -> str:
    """OpenAI 没有 `max` 档，映射到最高档 `high`。"""
    return "high" if effort == "max" else effort


def _is_deepseek_thinking_model(model: str) -> bool:
    """判断 DeepSeek 模型是否默认开启思考模式。

    DeepSeek V4 / flash / pro 与旧版 reasoner 都属于思考模型；温度在思考
    模式下会被忽略，因此不应继续发送。未知的 `deepseek-*` 模型保持旧行为
    （发送温度），避免对未识别的兼容端点造成回归。
    """
    return bool(_DEEPSEEK_THINKING.match(_model_tail(model)))


def _is_deepseek_effort_model(model: str) -> bool:
    """判断 DeepSeek 模型是否接受 `reasoning_effort`。

    官方文档只为 V4 家族（含 flash/pro 别名）提供 OpenAI Chat Completions
    的推理强度映射；旧版 reasoner/chat/coder 保守地不发送该字段。
    """
    return bool(_DEEPSEEK_EFFORT.match(_model_tail(model)))


def _deepseek_effort(effort: Effort) -> str:
    """DeepSeek 支持 low/high/max；`medium` 按官方文档收敛到 `high`。"""
    return "high" if effort == "medium" else effort


def openai_options(
    model: str,
    provider_id: str,
    options: ChatOptions | None,
) -> dict[str, Any]:
    """生成 OpenAI Chat Completions 的参数字段。

    只对 OpenAI 官方与 OpenRouter 发送 OpenAI 专属字段；其他兼容端点
    （Qwen/GLM/Ollama 等）使用保守的 `max_tokens` 且不发送
    `reasoning_effort`，避免未知字段导致请求失败。

    DeepSeek 是例外：V4 / flash / pro 思考模式支持 `reasoning_effort`，
    但会忽略 temperature；因此在思考模型上不发送温度，并为这些模型发送
    推理强度。旧版 chat/coder 仍按普通兼容端点处理。
    """
    if options is None:
        return {}

    reasoning = _is_openai_reasoning_model(model)
    official = provider_id in ("openai", "openrouter")
    deepseek = provider_id == "deepseek"
    deepseek_thinking = deepseek and _is_deepseek_thinking_model(model)
    deepseek_effort = deepseek and _is_deepseek_effort_model(model)
    result: dict[str, Any] = {}

    # 推理模型与 DeepSeek 思考模型都会忽略采样温度，普通模型才发送。
    if options.temperature is not None and not reasoning and not deepseek_thinking:
        result["temperature"] = options.temperature

    if options.max_tokens is not None:
        # OpenAI 新一代模型优先接受 max_completion_tokens；兼容端点仍用旧字段。
        key = (
            "max_completion_tokens"
            if official and _is_openai_token_param_model(model)
            else "max_tokens"
        )
        result[key] = options.max_tokens

    if options.reasoning_effort is not None:
        if official and reasoning:
            result["reasoning_effort"] = _openai_effort(options.reasoning_effort)
        elif deepseek_effort:
            result["reasoning_effort"] = _deepseek_effort(options.reasoning_effort)

    return result


def _anthropic_family(model: str) -> tuple[int, int | None, str]:
    """返回 (默认输出上限, 家族硬上限, 思考模式)。

    思考模式：`adaptive`（4.6+/5.x）、`budget`（4.5 及更早）或 `none`（未知）。
    """
    key = _model_tail(model)
    if _ANTHROPIC_5.match(key):
        return 16_384, 128_000, "adaptive"
    if _ANTHROPIC_46.match(key):
        return 8_192, 64_000, "adaptive"
    if _ANTHROPIC_45.match(key):
        return 8_192, 64_000, "budget"
    if _ANTHROPIC_41.match(key) or _ANTHROPIC_4.match(key):
        return 8_192, 32_000, "budget"
    if _ANTHROPIC_3.match(key):
        return 8_192, 8_192, "budget"
    # 未知家族：给一个安全的 8K 默认，但不猜测其思考协议。
    return 8_192, None, "none"


def anthropic_options(model: str, options: ChatOptions | None) -> dict[str, Any]:
    """生成 Anthropic Messages 的参数与思考字段。

    `max_tokens` 是必填项；温度等采样参数一律不发送。
    """
    default_max, cap, mode = _anthropic_family(model)
    requested = options.max_tokens if options else None
    max_tokens = requested or default_max
    if cap is not None:
        max_tokens = min(max_tokens, cap)

    result: dict[str, Any] = {"max_tokens": max_tokens}
    effort = options.reasoning_effort if options else None

    if mode == "adaptive":
        # 4.6+/5.x 使用自适应思考；display 让流式响应返回思考摘要。
        result["thinking"] = {"type": "adaptive", "display": "summarized"}
        if effort is not None:
            result["output_config"] = {"effort": effort}
        return result

    if mode == "budget" and effort is not None:
        budget = _ANTHROPIC_BUDGETS[effort]
        # Anthropic 要求 budget_tokens < max_tokens；给正文留出至少 1024 token。
        budget = min(budget, max_tokens - 1024)
        if budget >= 2048:
            result["thinking"] = {
                "type": "enabled",
                "budget_tokens": budget,
                "display": "summarized",
            }
    return result


def gemini_generation_config(
    model: str,
    options: ChatOptions | None,
) -> dict[str, Any]:
    """生成 Gemini 的 `generationConfig`（温度、输出上限与思考配置）。"""
    if options is None:
        return {}

    key = _model_tail(model)
    config: dict[str, Any] = {}
    if options.temperature is not None:
        config["temperature"] = options.temperature
    if options.max_tokens is not None:
        config["maxOutputTokens"] = options.max_tokens
        max_tokens = options.max_tokens
    else:
        max_tokens = None

    effort = options.reasoning_effort
    if effort is None:
        return config

    if "gemini-3" in key:
        # Gemini 3 只稳定支持 low/high 两档；更高档位统一收敛到 high。
        config["thinkingConfig"] = {
            "thinkingLevel": "low" if effort == "low" else "high"
        }
    elif "gemini-2.5" in key:
        budget = _GEMINI_BUDGETS[effort]
        if max_tokens is not None:
            # 思考 token 计入输出上限，预留 1024 给正文。
            budget = min(budget, max(0, max_tokens - 1024))
        if 0 < budget < 128:
            budget = 128
        config["thinkingConfig"] = {"thinkingBudget": budget}
    # 其他 Gemini 家族没有可靠的思考参数，直接省略。

    return config
