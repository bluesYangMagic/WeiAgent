"""供应商路由：列表、连接测试、模型刷新与能力覆盖。

路由函数不加 docstring（会写入 OpenAPI 描述），说明统一用 `#`。
所有响应都经过 `wire()` 转成 camelCase，且不包含任何密钥材料。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.api.deps import get_key_service, get_provider_service, get_proxy
from app.core.errors import ProviderError
from app.core.security import KeyVaultError
from app.db.session import get_session
from app.providers.registry import get_meta
from app.schemas.provider import (
    ModelCapabilitiesRequest,
    ModelInfo,
    ProviderTestRequest,
    ProviderTestResult,
)
from app.services.key_service import KeyService
from app.services.provider_service import ProviderService

router = APIRouter(prefix="/v1/providers", tags=["providers"])


# GET /v1/providers：返回所有内置供应商及已保存配置。
@router.get("")
def list_providers(
    session: Session = Depends(get_session),
    service: ProviderService = Depends(get_provider_service),
) -> list[dict[str, object]]:
    return [info.wire() for info in service.build_infos(session)]


# POST /v1/providers/test：使用临时输入或已保存配置测试连接。
@router.post("/test")
async def test_provider(
    body: ProviderTestRequest,
    proxy: str | None = Depends(get_proxy),
    session: Session = Depends(get_session),
    key_service: KeyService = Depends(get_key_service),
    service: ProviderService = Depends(get_provider_service),
) -> dict[str, object]:
    try:
        get_meta(body.provider_id)
    except KeyError:
        return ProviderTestResult(
            ok=False, message=f"未知供应商：{body.provider_id}"
        ).wire()

    record = key_service.get_record(session, body.provider_id)
    api_key = (body.api_key or "").strip()
    # 显式传入 base_url（即使为空）表示“本次使用该值”；未传则沿用已保存配置。
    base_provided = "base_url" in body.model_fields_set
    base_url = ((body.base_url or "").strip() or None) if base_provided else None

    if not api_key and record is not None:
        try:
            api_key, stored_base = key_service.resolve_credentials(session, body.provider_id)
        except ProviderError as exc:
            return ProviderTestResult(ok=False, message=exc.message).wire()
        except KeyVaultError as exc:
            return ProviderTestResult(ok=False, message=str(exc)).wire()
        if not base_provided:
            base_url = stored_base

    result = await service.test_connection(
        body.provider_id,
        api_key=api_key,
        base_url=base_url,
        proxy=proxy,
        model=body.model,
    )
    return result.wire()


# POST /v1/providers/{id}/models/refresh：从供应商 /models 端点重新拉取列表。
@router.post("/{provider_id}/models/refresh")
async def refresh_models(
    provider_id: str,
    proxy: str | None = Depends(get_proxy),
    session: Session = Depends(get_session),
    service: ProviderService = Depends(get_provider_service),
) -> list[dict[str, object]]:
    models = await service.refresh_models(session, provider_id, proxy=proxy)
    return [model.wire() for model in models]


# PUT /v1/providers/{id}/model-capabilities：保存（或清空）手动能力覆盖。
@router.put("/{provider_id}/model-capabilities")
def set_model_capabilities(
    provider_id: str,
    body: ModelCapabilitiesRequest,
    session: Session = Depends(get_session),
    service: ProviderService = Depends(get_provider_service),
) -> dict[str, object]:
    try:
        get_meta(provider_id)
    except KeyError as exc:
        raise ProviderError(
            "unknown_provider", f"未知供应商：{provider_id}", status=400
        ) from exc
    capabilities = service.capability_service.set_override(
        session, provider_id, body.model_id, body.capabilities
    )
    # 空列表会删除覆盖记录并回退到自动推断。
    return ModelInfo(
        id=body.model_id,
        capabilities=capabilities,
        capabilities_overridden=bool(body.capabilities),
    ).wire()
