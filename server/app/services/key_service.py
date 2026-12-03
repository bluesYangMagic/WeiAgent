"""供应商凭据的存取与解密。

密钥只以密文形式落库，明文仅在 :meth:`KeyService.resolve_credentials`
返回时短暂存在，用于构造适配器；任何接口都不得把明文回传给调用方。
不需要密钥的供应商（如本地 Ollama）仍会保留一条记录，
用来承载模型缓存与「已配置」状态。
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import MissingApiKeyError
from app.core.security import decrypt_api_key, encrypt_api_key
from app.db.models import ProviderKey
from app.providers.registry import get_meta


class KeyService:
    """凭据的增删改查；自身不缓存明文，一切以数据库为准。"""

    def __init__(self, settings: Settings) -> None:
        """保存设置对象，`master_key` 用于加解密。"""
        self.settings = settings

    def get_record(self, session: Session, provider_id: str) -> ProviderKey | None:
        """按供应商 ID 取记录；未配置时返回 None。"""
        return session.get(ProviderKey, provider_id)

    def has_key(self, session: Session, provider_id: str) -> bool:
        """判断供应商是否「可发送请求」：无需密钥的供应商恒为 True。"""
        meta = get_meta(provider_id)
        if not meta.requires_key:
            return True
        return self.get_record(session, provider_id) is not None

    def resolve_credentials(self, session: Session, provider_id: str) -> tuple[str, str | None]:
        """返回 `(明文密钥, base_url)`，供适配器建立单次请求使用。

        未配置且供应商要求密钥时抛 :class:`MissingApiKeyError`；
        无需密钥的供应商返回空字符串和默认地址。
        """
        meta = get_meta(provider_id)
        record = self.get_record(session, provider_id)
        if record is None:
            if meta.requires_key:
                raise MissingApiKeyError(provider_id)
            return "", meta.default_base_url
        return decrypt_api_key(record.encrypted_key, self.settings.master_key), record.base_url

    def upsert(
        self,
        session: Session,
        provider_id: str,
        api_key: str,
        base_url: str | None,
    ) -> ProviderKey:
        """创建或更新供应商配置。

        空密钥表示「保留原密钥」而非清空；首次创建时若无密钥，
        写入一个空值的密文占位，保持列非空的约束。
        """
        record = self.get_record(session, provider_id)
        now = datetime.now(UTC)
        encrypted = encrypt_api_key(api_key, self.settings.master_key) if api_key else None
        if record is None:
            record = ProviderKey(
                provider_id=provider_id,
                encrypted_key=encrypted or encrypt_api_key("", self.settings.master_key),
                base_url=base_url,
                last_validated_at=now,
            )
            session.add(record)
        else:
            if encrypted is not None:
                record.encrypted_key = encrypted
            record.base_url = base_url
            record.last_validated_at = now
        session.commit()
        return record

    def save_models(self, session: Session, provider_id: str, models_json: str) -> None:
        """缓存最近一次拉取的模型列表（JSON 字符串）。"""
        record = self.get_record(session, provider_id)
        if record is None:
            # 无密钥端点（Ollama、本地网关）也需要一条记录，
            # 以便模型缓存和「已配置」状态在重启后保留。
            record = ProviderKey(
                provider_id=provider_id,
                encrypted_key=encrypt_api_key("", self.settings.master_key),
                base_url=None,
            )
            session.add(record)
        record.models_json = models_json
        session.commit()

    def mark_validated(
        self, session: Session, provider_id: str, when: datetime | None = None
    ) -> None:
        """更新「最近一次验证成功」时间；记录不存在时静默跳过。"""
        record = self.get_record(session, provider_id)
        if record is not None:
            record.last_validated_at = when or datetime.now(UTC)
            session.commit()

    def delete(self, session: Session, provider_id: str) -> None:
        """删除供应商配置及其模型缓存。"""
        record = self.get_record(session, provider_id)
        if record is not None:
            session.delete(record)
            session.commit()

    def all_records(self, session: Session) -> list[ProviderKey]:
        """返回全部已配置供应商，用于列表页汇总。"""
        return list(session.scalars(select(ProviderKey)).all())
