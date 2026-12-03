"""聊天请求的线格式模型。

主进程把完整的消息历史（含附件引用）交给侧车，由适配器负责
把统一格式翻译成各供应商的协议。
"""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from app.schemas.base import CamelModel
from app.schemas.stream import ChatMessage

# 不允许客户端声明的保留工具名（与内置执行器冲突）。
RESERVED_TOOL_NAMES = frozenset({"generate_image"})


# 由调用方（主进程）执行、侧车只负责声明与交接的工具。
class ClientTool(CamelModel):
    # 工具名；限制字符以兼容各供应商。
    name: str = Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9_-]+$")
    # 给模型看的说明。
    description: str = Field(default="", max_length=2000)
    # JSON Schema 参数定义；原样转发给供应商。
    parameters: dict[str, object] = Field(default_factory=dict)


# 可选的内置图像工具：用户单独配置的生图模型，独立于聊天模型。
class ImageToolConfig(CamelModel):
    # 提供生图能力的供应商 ID。
    provider_id: str = Field(min_length=1, max_length=128)
    # 生图模型 ID。
    model: str = Field(min_length=1, max_length=200)


# 可选的图片识别工具：不具备视觉的聊天模型通过它把图片转写为文字。
class VisionToolConfig(CamelModel):
    # 提供视觉能力的供应商 ID。
    provider_id: str = Field(min_length=1, max_length=128)
    # 视觉模型 ID。
    model: str = Field(min_length=1, max_length=200)


# 可选的推理参数；为空表示使用供应商默认值。
class ChatOptions(CamelModel):
    # 追加到对话开头的系统提示。
    system_prompt: str | None = None
    # 采样温度。
    temperature: float | None = None
    # 最大输出 token 数。
    max_tokens: int | None = None
    # 推理强度；None 表示使用供应商默认值。
    reasoning_effort: Literal["low", "medium", "high", "max"] | None = None


# 一次聊天请求：会话标识用于附件归属，provider/model 决定实际调用目标。
class ChatRequest(CamelModel):
    # 主进程中的会话 ID。
    conversation_id: str
    # 目标供应商标识。
    provider_id: str
    # 具体模型 ID。
    model: str
    # 按时间顺序排列的消息历史。
    messages: list[ChatMessage]
    # 可选推理参数。
    options: ChatOptions | None = None
    # 可选的内置图像工具配置；由主进程按全局设置附加。
    image_tool: ImageToolConfig | None = None
    # 可选的图片识别工具配置；仅对显式 text-only 的聊天模型生效。
    vision_tool: VisionToolConfig | None = None
    # 由主进程执行的客户端工具；侧车只声明给模型并交接调用，不执行。
    client_tools: list[ClientTool] = Field(default_factory=list, max_length=32)

    @model_validator(mode="after")
    def _validate_client_tools(self) -> "ChatRequest":
        """拒绝重复名与保留名，避免与内置执行器冲突。"""
        names = [tool.name for tool in self.client_tools]
        if len(names) != len(set(names)):
            raise ValueError("clientTools 中存在重复的工具名")
        reserved = RESERVED_TOOL_NAMES.intersection(names)
        if reserved:
            raise ValueError(
                f"clientTools 不能使用保留名：{', '.join(sorted(reserved))}"
            )
        return self
