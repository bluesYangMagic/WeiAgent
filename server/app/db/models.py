"""侧车数据库表模型（SQLAlchemy 2.x 声明式）。

三张表分别保存：加密后的供应商配置、用户手动确认的模型能力覆盖、
以及用于统计的 token 用量事件。时间字段统一使用 UTC。
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import DateTime, Integer, LargeBinary, String, Text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


def utcnow() -> datetime:
    """返回带时区的当前 UTC 时间，作为所有时间列的默认值。"""
    return datetime.now(UTC)


class Base(DeclarativeBase):
    """所有 ORM 模型的声明式基类。"""


class ProviderKey(Base):
    """单个供应商的持久化配置。

    主键即供应商 ID；密钥列只保存密文，绝无明文。
    """

    __tablename__ = "provider_keys"

    # 供应商标识（与主进程/前端一致）。
    provider_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # 经 Fernet 加密后的 API Key 密文。
    encrypted_key: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    # 自定义端点；为空表示使用供应商默认地址。
    base_url: Mapped[str | None] = mapped_column(String(500), nullable=True)
    # 创建/最后更新时间。
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow
    )
    # 最近一次连接验证成功的时间。
    last_validated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    # 最近一次拉取的模型列表（JSON 字符串）。
    models_json: Mapped[str | None] = mapped_column(Text, nullable=True)


class ModelOverride(Base):
    """用户确认的模型能力，优先级高于自动推断。

    以“供应商 + 原始模型 ID”为键，因此针对从未出现在 ``/models``
    列表中的手写 ID 也能保存覆盖项。
    """

    __tablename__ = "model_overrides"

    # 供应商标识。
    provider_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # 原始模型 ID，与供应商返回值保持完全一致。
    model_id: Mapped[str] = mapped_column(String(200), primary_key=True)
    # 覆盖后的能力列表（JSON 字符串数组）。
    capabilities_json: Mapped[str] = mapped_column(Text, nullable=False)
    # 最后修改时间。
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow
    )


class UsageEvent(Base):
    """一次模型调用的 token 用量记录（仅用于统计，不关联具体消息）。"""

    __tablename__ = "usage_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    # 调用所用供应商。
    provider_id: Mapped[str] = mapped_column(String(64), index=True)
    # 使用的模型 ID。
    model: Mapped[str] = mapped_column(String(200))
    # 输入 token 数。
    input_tokens: Mapped[int] = mapped_column(Integer, default=0)
    # 输出 token 数。
    output_tokens: Mapped[int] = mapped_column(Integer, default=0)
    # 记录时间。
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
