from __future__ import annotations

import json
from collections.abc import Iterator

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.routes.keys import upsert_key
from app.api.routes.providers import test_provider as provider_test_route
from app.core.config import Settings
from app.core.errors import ProviderError
from app.db.models import Base
from app.schemas.provider import (
    KeyUpsertRequest,
    ModelInfo,
    ProviderTestRequest,
    ProviderTestResult,
)
from app.services.key_service import KeyService


class FakeProviderService:
    def __init__(self, key_service: KeyService, result: ProviderTestResult) -> None:
        self.key_service = key_service
        self.result = result
        self.calls: list[dict[str, object]] = []

    async def test_connection(  # type: ignore[no-untyped-def]
        self, provider_id, *, api_key, base_url, proxy, model=None
    ):
        self.calls.append(
            {
                "provider_id": provider_id,
                "api_key": api_key,
                "base_url": base_url,
                "model": model,
            }
        )
        return self.result

    async def save_validated_key(  # type: ignore[no-untyped-def]
        self, session, provider_id, *, api_key, base_url, models
    ) -> None:
        self.key_service.upsert(session, provider_id, api_key, base_url)
        if models is not None:
            self.key_service.save_models(
                session,
                provider_id,
                json.dumps([model_item.wire() for model_item in models], ensure_ascii=False),
            )


@pytest.fixture
def env() -> Iterator[tuple[Session, KeyService]]:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    key_service = KeyService(Settings(master_key="master-one"))
    with factory() as session:
        yield session, key_service


async def test_keyless_custom_endpoint_is_saved_and_usable(
    env: tuple[Session, KeyService],
) -> None:
    session, keys = env
    service = FakeProviderService(
        keys,
        ProviderTestResult(ok=True, message="ok", models=[ModelInfo(id="m1")]),
    )
    body = KeyUpsertRequest(
        provider_id="custom",
        api_key="",
        base_url="http://127.0.0.1:8080/v1",
        model="m1",
    )

    result = await upsert_key(
        body, proxy=None, session=session, key_service=keys, service=service
    )

    assert result["ok"] is True
    assert service.calls == [
        {
            "provider_id": "custom",
            "api_key": "",
            "base_url": "http://127.0.0.1:8080/v1",
            "model": "m1",
        }
    ]
    record = keys.get_record(session, "custom")
    assert record is not None
    assert record.base_url == "http://127.0.0.1:8080/v1"
    assert keys.resolve_credentials(session, "custom") == ("", "http://127.0.0.1:8080/v1")


async def test_blank_key_reuses_stored_secret(env: tuple[Session, KeyService]) -> None:
    session, keys = env
    keys.upsert(session, "deepseek", "sk-original", None)
    service = FakeProviderService(
        keys, ProviderTestResult(ok=True, message="ok", models=[ModelInfo(id="m1")])
    )
    body = KeyUpsertRequest(
        provider_id="deepseek",
        api_key="",
        base_url="https://proxy.example/v1",
    )

    await upsert_key(body, proxy=None, session=session, key_service=keys, service=service)

    assert service.calls[0]["api_key"] == "sk-original"
    assert keys.resolve_credentials(session, "deepseek") == (
        "sk-original",
        "https://proxy.example/v1",
    )


async def test_explicit_empty_base_url_resets_to_default(
    env: tuple[Session, KeyService],
) -> None:
    session, keys = env
    keys.upsert(session, "deepseek", "sk-original", "https://old.example/v1")
    service = FakeProviderService(
        keys, ProviderTestResult(ok=True, message="ok", models=[ModelInfo(id="m1")])
    )
    body = KeyUpsertRequest(provider_id="deepseek", api_key="", base_url="")
    assert "base_url" in body.model_fields_set

    await upsert_key(body, proxy=None, session=session, key_service=keys, service=service)

    assert service.calls[0]["base_url"] is None
    record = keys.get_record(session, "deepseek")
    assert record is not None
    assert record.base_url is None


async def test_omitted_base_url_preserves_stored_value(
    env: tuple[Session, KeyService],
) -> None:
    session, keys = env
    keys.upsert(session, "deepseek", "sk-original", "https://old.example/v1")
    service = FakeProviderService(
        keys, ProviderTestResult(ok=True, message="ok", models=[ModelInfo(id="m1")])
    )
    body = KeyUpsertRequest(provider_id="deepseek", api_key="")
    assert "base_url" not in body.model_fields_set

    await upsert_key(body, proxy=None, session=session, key_service=keys, service=service)

    assert service.calls[0]["base_url"] == "https://old.example/v1"
    record = keys.get_record(session, "deepseek")
    assert record is not None
    assert record.base_url == "https://old.example/v1"


async def test_probe_fallback_keeps_previous_model_cache(
    env: tuple[Session, KeyService],
) -> None:
    session, keys = env
    first = FakeProviderService(
        keys, ProviderTestResult(ok=True, message="ok", models=[ModelInfo(id="m1")])
    )
    await upsert_key(
        KeyUpsertRequest(provider_id="custom", api_key="", base_url="https://gateway.test/v1"),
        proxy=None,
        session=session,
        key_service=keys,
        service=first,
    )

    second = FakeProviderService(
        keys, ProviderTestResult(ok=True, message="ok", models=None)
    )
    await upsert_key(
        KeyUpsertRequest(
            provider_id="custom",
            api_key="",
            base_url="https://gateway.test/v1",
            model="m2",
        ),
        proxy=None,
        session=session,
        key_service=keys,
        service=second,
    )

    assert second.calls[0]["model"] == "m2"
    record = keys.get_record(session, "custom")
    assert record is not None
    assert record.models_json is not None
    assert [item["id"] for item in json.loads(record.models_json)] == ["m1"]


async def test_connection_failure_uses_connection_failed_code(
    env: tuple[Session, KeyService],
) -> None:
    session, keys = env
    service = FakeProviderService(
        keys, ProviderTestResult(ok=False, message="获取模型列表超时")
    )

    with pytest.raises(ProviderError) as error:
        await upsert_key(
            KeyUpsertRequest(
                provider_id="custom", api_key="", base_url="https://gateway.test/v1"
            ),
            proxy=None,
            session=session,
            key_service=keys,
            service=service,
        )

    assert error.value.code == "connection_failed"
    assert error.value.status == 400
    assert keys.get_record(session, "custom") is None


async def test_provider_test_route_allows_blank_key_and_empty_base(
    env: tuple[Session, KeyService],
) -> None:
    session, keys = env
    service = FakeProviderService(
        keys, ProviderTestResult(ok=True, message="ok", models=[ModelInfo(id="m1")])
    )
    body = ProviderTestRequest(
        provider_id="custom", api_key="", base_url="", model="m1"
    )

    result = await provider_test_route(
        body, proxy=None, session=session, key_service=keys, service=service
    )

    assert result["ok"] is True
    assert service.calls[0]["api_key"] == ""
    assert service.calls[0]["base_url"] is None
    assert service.calls[0]["model"] == "m1"


async def test_provider_test_route_reuses_stored_key(
    env: tuple[Session, KeyService],
) -> None:
    session, keys = env
    keys.upsert(session, "deepseek", "sk-stored", "https://old.example/v1")
    service = FakeProviderService(
        keys, ProviderTestResult(ok=True, message="ok", models=[ModelInfo(id="m1")])
    )
    body = ProviderTestRequest(provider_id="deepseek", api_key=None, model="m1")

    await provider_test_route(
        body, proxy=None, session=session, key_service=keys, service=service
    )

    assert service.calls[0]["api_key"] == "sk-stored"
    assert service.calls[0]["base_url"] == "https://old.example/v1"
