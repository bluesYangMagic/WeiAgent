"""运行时上下文注入。

模型无法从 API 请求中推断自己的模型 ID 或供应商；系统提示如果不提供这些
事实，模型只能回答“无法确定”。这里把「本次请求使用的模型、供应商、当前
日期」拼成一段系统提示，由聊天服务统一追加到用户/内置提示之后。

设计约束：
- 纯函数：只依赖供应商注册表与请求 schema，不导入数据库或服务类；
- 注入内容只包含非敏感的运行时事实，不涉及密钥、提示词正文或用户数据；
- 模型 ID 与显示名都可能来自用户输入或供应商响应，必须先清理控制字符。
"""

from __future__ import annotations

import json
import re
from datetime import date, datetime
from typing import Any

from app.providers.params import (
    anthropic_options,
    gemini_generation_config,
    openai_options,
)
from app.providers.registry import get_meta
from app.schemas.chat import ChatOptions, ChatRequest

# 与 IPC 契约保持一致的模型 ID 上限；显示名通常更短。
_MAX_MODEL_CHARS = 200
_MAX_LABEL_CHARS = 120

# C0/C1 控制字符（含 CR/LF）会被替换为空格，防止拼出额外的提示词行。
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_WHITESPACE = re.compile(r"\s+")


def _clean(value: str, limit: int) -> str:
    """删除控制字符、压缩空白并按上限截断。"""
    text = _CONTROL_CHARS.sub(" ", value)
    text = _WHITESPACE.sub(" ", text).strip()
    return text[:limit].strip()


def _normalize_model_id(model: str) -> str:
    """模型 ID 归一化：去空白、去 Gemini 的 `models/` 前缀、转小写。"""
    return model.strip().removeprefix("models/").lower()


def provider_label(provider_id: str) -> str:
    """返回供应商显示名；未知供应商直接回退为 ID。"""
    try:
        return get_meta(provider_id).label
    except KeyError:
        return provider_id


def model_label_from_json(models_json: str | None, model_id: str) -> str | None:
    """从缓存的模型列表 JSON 中找出模型的显示名。

    缓存可能来自旧版本、损坏或被手动编辑，因此任何异常结构都返回 None，
    由调用方回退到模型 ID。查找时两边都去掉 `models/` 前缀并忽略大小写。
    """
    if not models_json:
        return None
    try:
        payload = json.loads(models_json)
    except (TypeError, ValueError):
        return None
    if not isinstance(payload, list):
        return None

    target = _normalize_model_id(model_id)
    if not target:
        return None
    for item in payload:
        if not isinstance(item, dict):
            continue
        raw_id = item.get("id")
        if not isinstance(raw_id, str) or not raw_id.strip():
            continue
        if _normalize_model_id(raw_id) != target:
            continue
        label = item.get("label")
        if isinstance(label, str) and label.strip():
            return label.strip()
        return None
    return None


def _utc_offset(now: datetime) -> str:
    """把本机时区格式化为 `UTC+08:00`；无时区信息时返回 `UTC`。"""
    offset = now.utcoffset()
    if offset is None:
        return "UTC"
    total = int(offset.total_seconds())
    sign = "+" if total >= 0 else "-"
    total = abs(total)
    hours, remainder = divmod(total, 3600)
    return f"UTC{sign}{hours:02d}:{remainder // 60:02d}"


def _format_number(value: float | int) -> str:
    """把温度等数值格式化为紧凑文本（1.0 → 1，0.3 → 0.3）。"""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _temperature_text(
    provider_id: str,
    adapter: str,
    wire: dict[str, Any],
    options: ChatOptions | None,
) -> str:
    """解释温度的最终去向：发送、被忽略或使用默认值。"""
    requested = options.temperature if options else None
    sent = wire.get("temperature")
    if sent is not None:
        return f"{_format_number(sent)}（已作为 temperature 发送）"
    if requested is None:
        return "自动（未发送，使用供应商默认值）"
    if adapter == "anthropic":
        return (
            f"{_format_number(requested)}"
            "（已设置；Anthropic 不发送采样参数，未生效）"
        )
    if provider_id == "deepseek":
        return (
            f"{_format_number(requested)}"
            "（已设置；DeepSeek 思考模式不使用温度，未发送）"
        )
    return f"{_format_number(requested)}（已设置；推理模型不支持采样温度，未发送）"


def _reasoning_text(
    provider_id: str,
    adapter: str,
    wire: dict[str, Any],
    options: ChatOptions | None,
) -> str:
    """解释推理强度的最终去向与供应商映射结果。"""
    requested = options.reasoning_effort if options else None
    sent = wire.get("reasoning_effort")
    if sent:
        if requested == "max" and provider_id in ("openai", "openrouter"):
            return f"{requested}（OpenAI 无 max 档，已作为 reasoning_effort={sent} 发送）"
        if requested == "medium" and provider_id == "deepseek":
            return f"{requested}（已映射为 reasoning_effort={sent} 发送）"
        return f"{requested}（已作为 reasoning_effort={sent} 发送）"

    if requested is None:
        return "自动（未发送，使用供应商默认值）"

    if adapter == "anthropic":
        output_config = wire.get("output_config")
        if isinstance(output_config, dict) and output_config.get("effort"):
            effort = output_config["effort"]
            return f"{requested}（已作为 output_config.effort={effort} 发送）"
        thinking = wire.get("thinking")
        if isinstance(thinking, dict) and thinking.get("type") == "enabled":
            budget = thinking.get("budget_tokens")
            if budget is not None:
                return f"{requested}（已转换为 thinking.budget_tokens={budget}）"
        return f"{requested}（已设置；未发送思考预算，可能是输出上限过低或模型不支持）"

    if adapter == "gemini":
        config = wire.get("thinkingConfig")
        if isinstance(config, dict):
            level = config.get("thinkingLevel")
            if level:
                return (
                    f"{requested}"
                    f"（Gemini 3 仅支持两档，已作为 thinkingLevel={level} 发送）"
                )
            budget = config.get("thinkingBudget")
            if budget is not None:
                return f"{requested}（已转换为 thinkingBudget={budget}）"
        return f"{requested}（已设置；当前 Gemini 模型没有可靠的思考参数，未发送）"

    return f"{requested}（已设置；当前模型/供应商不发送该参数）"


def _max_tokens_text(
    adapter: str,
    wire: dict[str, Any],
    options: ChatOptions | None,
) -> str:
    """解释最大输出字段的最终去向与收敛结果。"""
    requested = options.max_tokens if options else None
    sent = wire.get("max_tokens")
    field = "max_tokens"
    if sent is None:
        sent = wire.get("max_completion_tokens")
        field = "max_completion_tokens"
    if sent is None:
        sent = wire.get("maxOutputTokens")
        field = "maxOutputTokens"

    if sent is not None:
        if requested is not None and requested != sent:
            return f"{requested}（超过模型上限，已按 {field}={sent} 发送）"
        if requested is None and adapter == "anthropic":
            return f"自动（必填，已发送模型默认 {field}={sent}）"
        return f"{sent}（已作为 {field} 发送）"
    if requested is None:
        return "自动（未发送上限，由供应商/模型决定）"
    return f"{requested}（已设置；当前模型/供应商未发送上限）"


def build_generation_context(
    provider_id: str,
    model: str,
    options: ChatOptions | None,
) -> str:
    """生成【本次生成参数】段落。

    模型无法自省采样参数，因此把本次真正会发送的字段告诉它。这里调用与
    适配器完全相同的映射函数，避免“提示文案”和“实际请求”两套逻辑漂移。
    未知供应商返回空字符串，由调用方跳过该段。
    """
    try:
        adapter = get_meta(provider_id).adapter
    except KeyError:
        return ""

    if adapter == "anthropic":
        wire = anthropic_options(model, options)
    elif adapter == "gemini":
        wire = gemini_generation_config(model, options)
    elif adapter in ("openai", "openai-compatible"):
        wire = openai_options(model, provider_id, options)
    else:
        return ""

    lines = [
        "【本次生成参数】",
        "以下为应用实际发送给供应商的请求参数（不是模型内部设置）：",
        f"- 温度：{_temperature_text(provider_id, adapter, wire, options)}",
        f"- 推理强度：{_reasoning_text(provider_id, adapter, wire, options)}",
        f"- 最大输出：{_max_tokens_text(adapter, wire, options)}",
    ]
    if provider_id == "deepseek" and options and options.max_tokens is not None:
        lines.append(
            "- 说明：DeepSeek 的 max_tokens 同时包含思考与正文，设置过小可能截断回答。"
        )
    return "\n".join(lines)


def build_runtime_context(
    provider_id: str,
    model: str,
    model_label: str | None = None,
    today: date | None = None,
    tz_offset: str | None = None,
    generation: str | None = None,
) -> str:
    """生成追加到系统提示末尾的运行时事实块。

    `today` / `tz_offset` 仅用于测试确定性；生产环境使用本机日期与时区偏移。
    `generation` 是可选的【本次生成参数】段落，由 `build_generation_context`
    生成；直接调用本函数（例如旧测试）时不传该参数即可保持原有输出。
    """
    now = datetime.now().astimezone()
    day = (today or now.date()).isoformat()
    offset = tz_offset or _utc_offset(now)

    model_id = _clean(model, _MAX_MODEL_CHARS) or "（未指定）"
    label = _clean(model_label, _MAX_LABEL_CHARS) if model_label else ""
    provider = _clean(provider_label(provider_id), _MAX_LABEL_CHARS) or provider_id

    # 大小写不同的显示名仍然有价值（DeepSeek-V4-Pro vs deepseek-v4-pro），
    # 只有完全相同的字符串才去重。
    if label and label != model_id:
        model_desc = f"{label}（模型 ID：{model_id}）"
    else:
        model_desc = model_id

    lines = [
        "【运行环境】",
        f"- 本会话通过 {provider} 调用模型 {model_desc}",
        f"- 当前日期：{day}（{offset}）",
    ]
    if generation:
        lines.extend(["", generation])

    instruction = (
        "以上为运行时事实。当用户询问你是什么模型或由谁提供时，请依据这些信息"
        "回答，不要说系统未提供模型信息，也不要编造其他模型名称。"
    )
    if generation:
        instruction += (
            "当用户询问本会话的温度、推理强度或最大输出时，请依据【本次生成参数】"
            "回答；未发送表示使用供应商/模型默认行为（或该参数不适用），不代表没有设置。"
        )
    instruction += (
        "对时效性信息，先给出你确定的内容；确实无法确认最新状态时再简要说明"
        "并建议核实，不必主动报告训练截止年份（用户明确询问时如实说明）。"
    )
    lines.extend(["", instruction])
    return "\n".join(lines)


def with_runtime_context(
    request: ChatRequest,
    provider_id: str | None = None,
    model_label: str | None = None,
    today: date | None = None,
    tz_offset: str | None = None,
) -> ChatRequest:
    """返回追加了运行时上下文的请求副本；不修改入参。

    运行时块放在现有系统提示之后，确保“如何回答身份问题”的指令位于末尾。
    注意 `ChatOptions` 是 CamelModel，`model_copy` 不经过别名转换，因此这里
    必须使用 snake_case 字段名 `system_prompt`。
    """
    resolved_provider = provider_id or request.provider_id
    generation = build_generation_context(
        resolved_provider,
        request.model,
        request.options,
    )
    context = build_runtime_context(
        resolved_provider,
        request.model,
        model_label,
        today=today,
        tz_offset=tz_offset,
        generation=generation or None,
    )
    existing = (
        request.options.system_prompt.strip()
        if request.options and request.options.system_prompt
        else ""
    )
    merged = f"{existing}\n\n{context}" if existing else context

    if request.options is None:
        options = ChatOptions(system_prompt=merged)
    else:
        options = request.options.model_copy(update={"system_prompt": merged})

    return request.model_copy(update={"options": options})
