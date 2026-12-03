from __future__ import annotations

import json

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.core.config import Settings
from app.core.errors import ProviderError
from app.db.models import Base
from app.providers.factory import LLMFactory
from app.schemas.provider import ModelInfo
from app.schemas.stream import DoneEvent, ErrorEvent, TextDelta
from app.services.key_service import KeyService
from app.services.provider_service import ProviderService


class StubKeyService:
    """test_connection does not touch the database."""


def model(model_id: str) -> ModelInfo:
    return ModelInfo(id=model_id, label=model_id, capabilities=["text"])


def make_service() -> ProviderService:
    return ProviderService(StubKeyService())  # type: ignore[arg-type]


def install(
    service: ProviderService,
    *,
    models: list[ModelInfo] | None = None,
    models_error: ProviderError | None = None,
    probe_error: ProviderError | None = None,
    calls: dict | None = None,
) -> None:
    async def fetch_models(provider_id, *, api_key, base_url, proxy):  # type: ignore[no-untyped-def]
        if calls is not None:
            calls["fetch"] = {
                "provider_id": provider_id,
                "api_key": api_key,
                "base_url": base_url,
            }
        if models_error is not None:
            raise models_error
        assert models is not None
        return models

    async def probe(provider_id, *, api_key, base_url, model, proxy):  # type: ignore[no-untyped-def]
        if calls is not None:
            calls["probe"] = {
                "provider_id": provider_id,
                "api_key": api_key,
                "base_url": base_url,
                "model": model,
            }
        if probe_error is not None:
            raise probe_error

    service.fetch_models = fetch_models  # type: ignore[method-assign]
    service._probe_model = probe  # type: ignore[method-assign]


async def test_empty_key_is_not_rejected_before_models_lookup() -> None:
    service = make_service()
    calls: dict = {}
    install(service, models=[model("m1")], calls=calls)

    result = await service.test_connection(
        "custom", api_key="", base_url="http://127.0.0.1:8080/v1", proxy=None
    )

    assert result.ok is True
    assert calls["fetch"]["api_key"] == ""
    assert [item.id for item in result.models or []] == ["m1"]


async def test_model_in_list_skips_probe() -> None:
    service = make_service()
    calls: dict = {}
    install(service, models=[model("m1")], calls=calls)

    result = await service.test_connection(
        "custom", api_key="", base_url="https://gateway.test/v1", proxy=None, model="m1"
    )

    assert result.ok is True
    assert "probe" not in calls


@pytest.mark.parametrize("model_id", ["dall-e-3", "gpt-image-1", "sora-2"])
async def test_generation_model_outside_list_skips_chat_probe(model_id: str) -> None:
    # Image/video endpoints reject chat requests, so probing them would report
    # a working generation model as broken.
    service = make_service()
    calls: dict = {}
    install(service, models=[model("m1")], calls=calls)

    result = await service.test_connection(
        "custom", api_key="", base_url="https://gateway.test/v1", proxy=None, model=model_id
    )

    assert result.ok is True
    assert "probe" not in calls
    assert "生成模型" in result.message
    assert [item.id for item in result.models or []] == ["m1"]


async def test_manual_model_outside_list_is_probed_and_cache_kept() -> None:
    service = make_service()
    calls: dict = {}
    install(service, models=[model("m1")], calls=calls)

    result = await service.test_connection(
        "custom", api_key="", base_url="https://gateway.test/v1", proxy=None, model="m2"
    )

    assert result.ok is True
    assert calls["probe"]["model"] == "m2"
    assert [item.id for item in result.models or []] == ["m1"]
    assert "已用最小对话验证" in result.message


async def test_manual_model_probe_failure_is_reported() -> None:
    service = make_service()
    install(
        service,
        models=[model("m1")],
        probe_error=ProviderError("model_not_found", "model m2 not found"),
    )

    result = await service.test_connection(
        "custom", api_key="", base_url="https://gateway.test/v1", proxy=None, model="m2"
    )

    assert result.ok is False
    assert "m2" in result.message
    assert "model m2 not found" in result.message


async def test_models_failure_falls_back_to_probe_and_preserves_cache() -> None:
    service = make_service()
    calls: dict = {}
    install(
        service,
        models_error=ProviderError("model_not_found", "404 /models"),
        calls=calls,
    )

    result = await service.test_connection(
        "custom", api_key="", base_url="https://gateway.test/v1", proxy=None, model="m2"
    )

    assert result.ok is True
    assert result.models is None
    assert calls["probe"]["model"] == "m2"
    assert "未提供 /models" in result.message


async def test_models_failure_without_model_asks_for_one() -> None:
    service = make_service()
    calls: dict = {}
    install(
        service,
        models_error=ProviderError("model_not_found", "404 /models"),
        calls=calls,
    )

    result = await service.test_connection(
        "custom", api_key="", base_url="https://gateway.test/v1", proxy=None
    )

    assert result.ok is False
    assert "404 /models" in result.message
    assert "请填写模型 ID" in result.message
    assert "probe" not in calls


async def test_empty_model_list_without_model_fails() -> None:
    service = make_service()
    install(service, models=[])

    result = await service.test_connection(
        "custom", api_key="", base_url="https://gateway.test/v1", proxy=None
    )

    assert result.ok is False
    assert "未返回任何模型" in result.message


async def test_invalid_base_url_does_not_ask_for_model() -> None:
    service = make_service()
    install(
        service,
        models_error=ProviderError("invalid_base_url", "请填写 Base URL"),
    )

    result = await service.test_connection(
        "custom", api_key="", base_url=None, proxy=None
    )

    assert result.ok is False
    assert result.message == "请填写 Base URL"
    assert "模型 ID" not in result.message


async def test_empty_key_auth_failure_mentions_keyless_state() -> None:
    service = make_service()
    install(
        service,
        models_error=ProviderError("invalid_api_key", "API Key 无效或没有访问权限"),
    )

    result = await service.test_connection(
        "openai", api_key="", base_url=None, proxy=None
    )

    assert result.ok is False
    assert result.message == "端点要求鉴权，请填写 API Key（当前为空）"


async def test_models_auth_failure_with_model_still_probes() -> None:
    service = make_service()
    calls: dict = {}
    install(
        service,
        models_error=ProviderError("invalid_api_key", "API Key 无效或没有访问权限"),
        calls=calls,
    )

    result = await service.test_connection(
        "openai", api_key="", base_url=None, proxy=None, model="gpt-4o-mini"
    )

    assert result.ok is True
    assert result.models is None
    assert calls["probe"]["model"] == "gpt-4o-mini"


def test_build_infos_omits_custom_flag_and_tracks_keyless_records() -> None:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    keys = KeyService(Settings(master_key="master-one"))
    service = ProviderService(keys)

    with factory() as session:
        infos = {info.id: info for info in service.build_infos(session)}
        assert infos["openai"].has_key is False
        assert infos["ollama"].has_key is True
        assert "supportsCustomBaseUrl" not in infos["openai"].wire()

        keys.upsert(session, "openai", "", "https://proxy.example/v1")
        refreshed = {info.id: info for info in service.build_infos(session)}
        assert refreshed["openai"].has_key is True
        assert refreshed["openai"].base_url == "https://proxy.example/v1"


def test_build_infos_recomputes_cached_capabilities() -> None:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    keys = KeyService(Settings(master_key="master-one"))
    service = ProviderService(keys)
    cached = json.dumps(
        [
            {
                "id": "deepseek-flash",
                "label": "DeepSeek-V4.1-Flash",
                "capabilities": ["text"],
            },
            {
                "id": "deepseek-chat",
                "label": "DeepSeek Chat",
                "capabilities": ["text"],
            },
        ]
    )

    with factory() as session:
        keys.save_models(session, "deepseek", cached)
        infos = {info.id: info for info in service.build_infos(session)}
        models = {item.id: item for item in infos["deepseek"].models}

        assert models["deepseek-flash"].capabilities == ["text", "tools"]
        assert models["deepseek-flash"].label == "DeepSeek-V4.1-Flash"
        assert models["deepseek-flash"].capabilities_overridden is False
        assert "text-only" in models["deepseek-chat"].capabilities
        assert "tools" not in models["deepseek-chat"].capabilities

        # A manual override is exposed as such so the UI can label it.
        service.capability_service.set_override(
            session, "deepseek", "deepseek-flash", ["text", "vision"]
        )
        overridden = {
            item.id: item
            for item in {info.id: info for info in service.build_infos(session)}[
                "deepseek"
            ].models
        }
        assert overridden["deepseek-flash"].capabilities == [
            "text",
            "video-frames",
            "vision",
        ]
        assert overridden["deepseek-flash"].capabilities_overridden is True
        assert overridden["deepseek-chat"].capabilities_overridden is False

        service.capability_service.set_override(session, "deepseek", "deepseek-flash", [])
        restored = {
            item.id: item
            for item in {info.id: info for info in service.build_infos(session)}[
                "deepseek"
            ].models
        }
        assert restored["deepseek-flash"].capabilities_overridden is False

        # Inference is read-side only: the stored cache stays untouched.
        session.expire_all()
        record = keys.get_record(session, "deepseek")
        assert record is not None
        assert record.models_json == cached


async def test_probe_sends_minimal_request_and_closes_stream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class FakeProvider:
        def __init__(self) -> None:
            self.request = None
            self.closed = False

        async def chat(self, request, attachments):  # type: ignore[no-untyped-def]
            self.request = request
            try:
                yield TextDelta(text="hello")
                yield DoneEvent()
            finally:
                self.closed = True

    fake = FakeProvider()
    monkeypatch.setattr(LLMFactory, "get_provider", lambda *args, **kwargs: fake)

    service = make_service()
    await service._probe_model(
        "custom", api_key="", base_url="https://gateway.test/v1", model="m1", proxy=None
    )

    assert fake.request is not None
    assert fake.request.options is None
    assert fake.request.messages[0].content == "hi"
    assert fake.closed is True


async def test_probe_maps_error_event(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeProvider:
        async def chat(self, request, attachments):  # type: ignore[no-untyped-def]
            yield ErrorEvent(code="bad_request", message="model missing", retryable=False)

    monkeypatch.setattr(LLMFactory, "get_provider", lambda *args, **kwargs: FakeProvider())

    service = make_service()
    with pytest.raises(ProviderError) as error:
        await service._probe_model(
            "custom", api_key="", base_url="https://gateway.test/v1", model="m1", proxy=None
        )

    assert error.value.code == "bad_request"
    assert error.value.message == "model missing"


def test_build_infos_sorts_chat_models_before_generation() -> None:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    keys = KeyService(Settings(master_key="master-one"))
    service = ProviderService(keys)
    cached = json.dumps(
        [
            {"id": "dall-e-3", "capabilities": ["image-gen"]},
            {"id": "text-embedding-3-small", "capabilities": ["text"]},
            {"id": "gpt-4o", "capabilities": ["text", "vision"]},
        ]
    )

    with factory() as session:
        keys.save_models(session, "openai", cached)
        infos = {info.id: info for info in service.build_infos(session)}
        ids = [item.id for item in infos["openai"].models]

        # Chat models first; the non-chat group keeps its original order.
        assert ids == ["gpt-4o", "dall-e-3", "text-embedding-3-small"]
