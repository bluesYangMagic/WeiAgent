"""模型能力（Modality）解析与覆盖持久化。

能力决定界面是否允许上传图片/PDF/视频，以及是否展示生成入口。
解析优先级：用户显式覆盖 > 模型列表缓存 + 启发式推断 > 未知（None，
表示「未知即放行」，由供应商侧决定是否报错）。
"""

from __future__ import annotations

import json

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import ProviderError
from app.db.models import ModelOverride, ProviderKey
from app.providers.registry import infer_capabilities
from app.schemas.provider import ModelInfo

# 所有合法的能力标签；写入覆盖时据此校验，避免脏数据进入前端。
KNOWN_CAPABILITIES = frozenset(
    {
        "text",
        "vision",
        "pdf",
        "video-native",
        "video-frames",
        "tools",
        "reasoning",
        "image-gen",
        "video-gen",
        "text-only",
    }
)


def _decode(raw: str | None) -> list[str] | None:
    """解析数据库中的能力 JSON；None 表示没有可用的覆盖记录。

    非法 JSON、非数组或未知标签会被丢弃——宁可回退到推断，
    也不把无法识别的能力传给前端。
    """
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, list):
        return None
    return [tag for tag in parsed if isinstance(tag, str) and tag in KNOWN_CAPABILITIES]


def normalize_capabilities(
    provider_id: str, model_id: str, capabilities: list[str]
) -> list[str]:
    """补全手动覆盖中隐含的能力，保证标签之间不自相矛盾。

    例子：
    - 勾选 `vision` 的模型必然也能读抽帧，因此补 `video-frames`；
    - Gemini 的视觉模型还能直接读原生视频，补 `video-native`；
    - `text-only` 是权威否定，覆盖中若出现则只保留 `text` + `text-only`；
    - 只勾生成能力的模型不参与聊天，不做任何补充。
    """
    tags = set(capabilities)
    if not tags:
        return []

    if "text-only" in tags:
        return ["text", "text-only"]

    # 生成模型（Imagen/Veo 等）只提供生成端点，不应被补成聊天模型。
    if tags <= {"image-gen", "video-gen"}:
        return sorted(tags)

    tags.add("text")
    if "vision" in tags:
        tags.add("video-frames")
        model = model_id.lower().removeprefix("models/")
        if provider_id == "gemini" and "gemini" in model:
            tags.add("video-native")
    if "video-native" in tags:
        # 原生视频与抽帧是两种读取方式；能看视频就必然能看图。
        tags.add("video-frames")
        tags.add("vision")
    return sorted(tags)


class CapabilityService:
    """解析模型的最终能力列表：显式覆盖 > 缓存列表推断 > 未知。"""

    def effective(
        self, session: Session, provider_id: str, model_id: str
    ) -> list[str] | None:
        """返回模型当前生效的能力；None 表示无法判断。

        覆盖记录存在但解析失败时返回空列表（明确禁用），
        避免静默回退成推断结果。
        """
        override = session.get(ModelOverride, (provider_id, model_id))
        if override is not None:
            decoded = _decode(override.capabilities_json)
            if decoded is None:
                return []
            return normalize_capabilities(provider_id, model_id, decoded)

        # 只有出现在该供应商模型列表缓存中的模型才做推断，
        # 防止对任意 ID 凭空给出能力。
        record = session.get(ProviderKey, provider_id)
        for cached in self._cached_model_ids(record):
            if cached == model_id:
                return infer_capabilities(provider_id, model_id)
        return None

    def overrides_for(self, session: Session, provider_id: str) -> dict[str, list[str]]:
        """一次取出某供应商的全部覆盖，避免逐模型查询。"""
        rows = session.scalars(
            select(ModelOverride).where(ModelOverride.provider_id == provider_id)
        ).all()
        result: dict[str, list[str]] = {}
        for row in rows:
            decoded = _decode(row.capabilities_json)
            if decoded is not None:
                result[row.model_id] = normalize_capabilities(
                    provider_id, row.model_id, decoded
                )
        return result

    def set_override(
        self,
        session: Session,
        provider_id: str,
        model_id: str,
        capabilities: list[str],
    ) -> list[str]:
        """写入或删除模型的能力覆盖，返回最终生效的能力。

        传空列表表示清除覆盖并回退到推断；未知标签直接拒绝。
        """
        unknown = sorted(set(capabilities) - KNOWN_CAPABILITIES)
        if unknown:
            raise ProviderError(
                "invalid_capability",
                f"未知的能力标签：{', '.join(unknown)}",
                status=400,
            )
        record = session.get(ModelOverride, (provider_id, model_id))
        unique = sorted(set(capabilities))
        if not unique:
            if record is not None:
                session.delete(record)
                session.commit()
            return infer_capabilities(provider_id, model_id)
        # 存储补全后的完整集合，读取时无需再次猜测隐含能力。
        normalized = normalize_capabilities(provider_id, model_id, unique)
        encoded = json.dumps(normalized)
        if record is None:
            session.add(
                ModelOverride(
                    provider_id=provider_id,
                    model_id=model_id,
                    capabilities_json=encoded,
                )
            )
        else:
            record.capabilities_json = encoded
        session.commit()
        return normalized

    def apply(self, provider_id: str, models: list[ModelInfo]) -> list[ModelInfo]:
        """为刚拉取的模型列表重新计算推断能力。

        覆盖记录由持有 session 的调用方通过 :meth:`overrides_for` 叠加；
        该辅助方法保持纯函数，便于测试与复用。
        """
        return [
            model.model_copy(
                update={"capabilities": infer_capabilities(provider_id, model.id)}
            )
            for model in models
        ]

    @staticmethod
    def _cached_model_ids(record: ProviderKey | None) -> set[str]:
        """从缓存的模型列表 JSON 中提取模型 ID 集合；损坏数据视为空集。"""
        if record is None or not record.models_json:
            return set()
        try:
            payload = json.loads(record.models_json)
        except json.JSONDecodeError:
            return set()
        if not isinstance(payload, list):
            return set()
        return {
            str(item.get("id"))
            for item in payload
            if isinstance(item, dict) and item.get("id")
        }
