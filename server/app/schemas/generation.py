"""图片/视频生成请求与作业状态的线格式模型。

生成是异步作业：创建请求立即返回 jobId，主进程随后轮询状态。
"""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from app.schemas.base import CamelModel
from app.schemas.upload import UploadMeta


# 创建生成任务的请求。
class GenerationRequest(CamelModel):
    # 所属会话 ID。
    conversation_id: str = Field(min_length=1, max_length=128)
    # 目标供应商。
    provider_id: str = Field(min_length=1, max_length=128)
    # 目标模型。
    model: str = Field(min_length=1, max_length=200)
    # 生成类型：单张图片或一段视频。
    kind: Literal["image", "video"]
    # 生成提示词。
    prompt: str = Field(min_length=1, max_length=4000)
    # 输出尺寸；为空时由供应商决定。
    size: str | None = Field(default=None, max_length=32)
    # 视频时长（秒），仅视频生成使用。
    duration_seconds: int | None = Field(default=None, ge=1, le=60)


# 生成失败时的结构化错误，语义与聊天错误一致。
class GenerationError(CamelModel):
    # 机器可读错误码。
    code: str
    # 面向用户的说明。
    message: str
    # 是否值得重试。
    retryable: bool = False


# 作业状态快照；终态为 succeeded / failed / cancelled。
class GenerationJobState(CamelModel):
    # 作业 ID。
    id: str
    # 当前阶段。
    status: Literal["queued", "running", "succeeded", "failed", "cancelled"]
    # 进度百分比（0–100）。
    progress: int = 0
    # 当前阶段的说明文字。
    message: str | None = None
    # 成功时生成的媒体附件。
    attachment: UploadMeta | None = None
    # 失败时的错误详情。
    error: GenerationError | None = None


# 创建任务的响应，只返回主进程后续轮询所需的 ID。
class GenerationJobCreated(CamelModel):
    # 新作业的 ID。
    job_id: str
