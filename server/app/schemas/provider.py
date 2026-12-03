"""供应商、密钥与模型能力的线格式模型。

所有响应都不会包含明文密钥：最多回传 `hasKey` 之类的布尔标记。
"""

from __future__ import annotations

from datetime import datetime

from app.schemas.base import CamelModel


# 模型信息及其能力标记。
class ModelInfo(CamelModel):
    # 供应商返回的原始模型 ID。
    id: str
    # 展示名；供应商未提供时为空。
    label: str | None = None
    # 能力列表（vision/pdf/image-gen 等），空列表表示未知。
    capabilities: list[str] = []
    # 仅当能力来自用户手动覆盖时为真；自动推断保持为假，
    # 以便界面区分“自动识别”与“手动标记”。
    capabilities_overridden: bool = False


# 供应商详情（不含任何密钥材料）。
class ProviderInfo(CamelModel):
    # 供应商标识。
    id: str
    # 展示名。
    label: str
    # 适配器类型（openai / anthropic / gemini 等）。
    adapter: str
    # 内置默认端点。
    default_base_url: str | None = None
    # 用户配置的覆盖端点。
    base_url: str | None = None
    # 是否必须配置密钥（本地服务为否）。
    requires_key: bool = True
    # 是否已保存有效配置。
    has_key: bool = False
    # 已发现的模型列表。
    models: list[ModelInfo] = []
    # 最近一次验证成功的时间。
    last_validated_at: datetime | None = None


# 保存供应商配置的请求；`api_key` 为空表示保留已存在密钥。
class KeyUpsertRequest(CamelModel):
    # 目标供应商。
    provider_id: str
    # 新密钥明文（仅本次传输，侧车立即加密入库）。
    api_key: str = ""
    # 覆盖端点；None 表示使用默认值。
    base_url: str | None = None
    # 可选的默认模型 ID。
    model: str | None = None


# 删除密钥后的状态响应。
class KeyStatus(CamelModel):
    # 供应商标识。
    provider_id: str
    # 操作结果状态（如 deleted）。
    status: str
    # 删除后是否仍存在密钥。
    has_key: bool = True


# 测试连接的请求；未提供的字段沿用已保存配置。
class ProviderTestRequest(CamelModel):
    # 目标供应商。
    provider_id: str
    # 临时密钥；为空时使用已保存密钥。
    api_key: str | None = None
    # 临时端点。
    base_url: str | None = None
    # 要探测的模型。
    model: str | None = None


# 测试结果。
class ProviderTestResult(CamelModel):
    # 连接是否成功。
    ok: bool
    # 结果说明。
    message: str
    # 成功时返回新发现的模型列表。
    models: list[ModelInfo] | None = None


# 保存模型能力覆盖的请求。
class ModelCapabilitiesRequest(CamelModel):
    # 目标模型 ID。
    model_id: str
    # 覆盖后的能力列表；空列表表示恢复自动识别。
    capabilities: list[str] = []
