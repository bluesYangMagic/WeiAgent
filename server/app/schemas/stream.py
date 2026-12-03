"""统一流式事件与消息模型。

各供应商的原始事件先由适配器归一化为这里的类型，
再用 SSE 推给主进程；`type` 字段是判别式（discriminator）。
"""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from app.schemas.base import CamelModel
from app.schemas.generation import GenerationError
from app.schemas.upload import UploadMeta


# 模型请求的一次工具调用；内置 generate_image 会在侧车执行。
class ToolCall(CamelModel):
    # 供应商侧调用 ID。
    id: str | None = None
    # 工具名。
    name: str
    # 原始 JSON 参数（字符串形式，避免二次序列化差异）。
    arguments: str = ""


# 正文增量。
class TextDelta(CamelModel):
    type: Literal["text-delta"] = "text-delta"
    # 新增的正文片段。
    text: str


# 推理/思考过程增量。
class ReasoningDelta(CamelModel):
    type: Literal["reasoning-delta"] = "reasoning-delta"
    # 新增的推理片段。
    text: str


# 工具调用事件（一次调用完整出现，而不是增量）。
class ToolCallEvent(CamelModel):
    type: Literal["tool-call"] = "tool-call"
    call: ToolCall


# 内置生图工具的阶段进度；用于在助手消息内联展示进度卡片。
class GenerationProgressEvent(CamelModel):
    type: Literal["generation-progress"] = "generation-progress"
    # 关联的工具调用 ID；供应商未提供时为 None。
    call_id: str | None = None
    # 阶段：排队或生成中。
    status: Literal["queued", "running"] = "running"
    # 进度百分比（0–100）。
    progress: int = 0
    # 阶段说明。
    message: str | None = None


# 内置生图工具的终态；attachment 与 error 必有其一。
class GenerationResultEvent(CamelModel):
    type: Literal["generation-result"] = "generation-result"
    # 关联的工具调用 ID；供应商未提供时为 None。
    call_id: str | None = None
    # 成功时已入库的媒体附件。
    attachment: UploadMeta | None = None
    # 失败时的结构化原因。
    error: GenerationError | None = None


# 一次内置工具的执行结果，供客户端在交接时重建历史。
class ToolResult(CamelModel):
    # 对应的工具调用 ID。
    call_id: str
    # 工具名。
    name: str
    # 回填给模型的内容（紧凑 JSON 字符串）。
    content: str


# 客户端工具交接：侧车已声明工具、收到调用，但执行权交给调用方。
class ToolHandoffEvent(CamelModel):
    type: Literal["tool-handoff"] = "tool-handoff"
    # 本轮全部工具调用（含内置与客户端工具），顺序与模型输出一致。
    calls: list[ToolCall]
    # 本轮已经在侧车执行完的内置工具结果。
    results: list[ToolResult] = Field(default_factory=list)
    # 本轮工具调用之前的助手正文，重建历史时需要。
    assistant_text: str = ""


# 图片识别工具的状态；在聊天模型开始输出之前推送。
class VisionStatusEvent(CamelModel):
    type: Literal["vision-status"] = "vision-status"
    # describing：正在识别；done：全部完成；failed：至少一张识别失败。
    status: Literal["describing", "done", "failed"] = "describing"
    # 已处理（成功或失败）的图片数。
    completed: int = 0
    # 需要识别的图片总数。
    total: int = 0
    # 面向用户的补充说明。
    message: str | None = None


# token 用量事件，通常在流末尾出现。
class UsageEvent(CamelModel):
    type: Literal["usage"] = "usage"
    # 输入 token 数。
    input_tokens: int = 0
    # 输出 token 数。
    output_tokens: int = 0


# 流内错误；主进程仍会负责写入终态。
class ErrorEvent(CamelModel):
    type: Literal["error"] = "error"
    # 机器可读错误码。
    code: str
    # 面向用户的说明。
    message: str
    # 是否值得重试。
    retryable: bool = False


# 流正常结束标记。
class DoneEvent(CamelModel):
    type: Literal["done"] = "done"


# 所有可能的流事件联合类型。
UnifiedStreamEvent = (
    TextDelta
    | ReasoningDelta
    | ToolCallEvent
    | GenerationProgressEvent
    | GenerationResultEvent
    | ToolHandoffEvent
    | VisionStatusEvent
    | UsageEvent
    | ErrorEvent
    | DoneEvent
)


# 发送给侧车的一条历史消息。
class ChatMessage(CamelModel):
    # 角色；tool 表示一次工具执行结果（仅由侧车在循环内部追加）。
    role: Literal["user", "assistant", "system", "tool"]
    # 文本内容（附件内容由侧车按 attachmentIds 读取并展开）。
    content: str = ""
    # 关联的附件 ID 列表。
    attachment_ids: list[str] = Field(default_factory=list)
    # 该消息对应的工具调用 ID；仅 role=tool 时使用。
    tool_call_id: str | None = None
    # 助手发起的工具调用；仅 role=assistant 时可能非空。
    tool_calls: list[ToolCall] = Field(default_factory=list)
