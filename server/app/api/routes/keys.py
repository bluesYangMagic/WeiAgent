"""供应商密钥路由：列出、保存（先验证再落库）与删除。

保存流程总是先真实调用一次供应商接口，只有验证通过才加密入库，
避免把错误配置持久化。响应中不包含密钥内容。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Response
from sqlalchemy.orm import Session

from app.api.deps import get_key_service, get_provider_service, get_proxy
from app.core.errors import ProviderError
from app.core.security import KeyVaultError
from app.db.session import get_session
from app.providers.registry import get_meta
from app.schemas.provider import KeyStatus, KeyUpsertRequest
from app.services.key_service import KeyService
from app.services.provider_service import ProviderService

router = APIRouter(prefix="/v1/keys", tags=["keys"])


# GET /v1/keys：列出已配置的供应商（只返回状态，不含密钥）。
@router.get("")
def list_keys(
    session: Session = Depends(get_session),
    key_service: KeyService = Depends(get_key_service),
) -> list[dict[str, object]]:
    return [
        KeyStatus(provider_id=record.provider_id, status="configured").wire()
        for record in key_service.all_records(session)
    ]


# POST /v1/keys：保存供应商配置，成功前会先做一次连接验证。
@router.post("")
async def upsert_key(
    body: KeyUpsertRequest,
    proxy: str | None = Depends(get_proxy),
    session: Session = Depends(get_session),
    key_service: KeyService = Depends(get_key_service),
    service: ProviderService = Depends(get_provider_service),
) -> dict[str, object]:
    try:
        get_meta(body.provider_id)
    except KeyError as exc:
        raise ProviderError(
            "unknown_provider", f"未知供应商：{body.provider_id}", status=400
        ) from exc

    api_key = body.api_key.strip()
    record = key_service.get_record(session, body.provider_id)

    if "base_url" in body.model_fields_set:
        # 前端总会带上该字段：空值明确表示“重置为供应商默认地址”。
        base_url = (body.base_url or "").strip() or None
    elif record is not None:
        base_url = record.base_url
    else:
        base_url = None

    # 未提供新密钥时用已保存的密钥做验证；完全没有配置则交给适配器报错。
    test_key = api_key
    if not test_key and record is not None:
        try:
            test_key, _ = key_service.resolve_credentials(session, body.provider_id)
        except KeyVaultError as exc:
            raise ProviderError("key_unavailable", str(exc), status=400) from exc

    result = await service.test_connection(
        body.provider_id,
        api_key=test_key,
        base_url=base_url,
        proxy=proxy,
        model=body.model,
    )
    if not result.ok:
        raise ProviderError("connection_failed", result.message, status=400)

    await service.save_validated_key(
        session,
        body.provider_id,
        api_key=api_key,
        base_url=base_url,
        models=result.models,
    )
    return result.wire()


# DELETE /v1/keys/{id}：删除配置（含密钥与模型缓存）。
@router.delete("/{provider_id}")
def delete_key(
    provider_id: str,
    session: Session = Depends(get_session),
    key_service: KeyService = Depends(get_key_service),
) -> Response:
    try:
        get_meta(provider_id)
    except KeyError as exc:
        raise ProviderError(
            "unknown_provider", f"未知供应商：{provider_id}", status=400
        ) from exc
    key_service.delete(session, provider_id)
    return Response(status_code=204)
