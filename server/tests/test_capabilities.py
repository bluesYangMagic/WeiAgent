from __future__ import annotations

import json

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.errors import ProviderError
from app.db.models import Base, ProviderKey
from app.services.capability_service import CapabilityService


@pytest.fixture
def session() -> Session:
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    with factory() as instance:
        yield instance


def cache_models(session: Session, provider_id: str, model_ids: list[str]) -> None:
    session.add(
        ProviderKey(
            provider_id=provider_id,
            encrypted_key=b"ciphertext",
            models_json=json.dumps([{"id": model_id} for model_id in model_ids]),
        )
    )
    session.commit()


def test_unknown_model_has_no_capability_signal(session: Session) -> None:
    service = CapabilityService()
    assert service.effective(session, "deepseek", "deepseek-v4-pro") is None


def test_cached_model_uses_inference(session: Session) -> None:
    cache_models(session, "openai", ["gpt-4o"])
    capabilities = CapabilityService().effective(session, "openai", "gpt-4o")
    assert capabilities is not None
    assert "vision" in capabilities


def test_override_takes_precedence_over_inference(session: Session) -> None:
    cache_models(session, "openai", ["gpt-4o"])
    service = CapabilityService()
    service.set_override(session, "openai", "gpt-4o", ["text", "text-only"])
    assert service.effective(session, "openai", "gpt-4o") == ["text", "text-only"]


def test_override_works_for_free_text_model(session: Session) -> None:
    service = CapabilityService()
    service.set_override(session, "custom", "my-model", ["text", "vision"])
    # Vision implies frame-based video reading.
    assert service.effective(session, "custom", "my-model") == [
        "text",
        "video-frames",
        "vision",
    ]


def test_override_normalizes_implied_capabilities(session: Session) -> None:
    service = CapabilityService()

    # Native video also implies both frames and image understanding.
    service.set_override(session, "custom", "video-model", ["video-native"])
    assert service.effective(session, "custom", "video-model") == [
        "text",
        "video-frames",
        "video-native",
        "vision",
    ]

    # Gemini vision models can read native video as well.
    service.set_override(session, "gemini", "gemini-2.5-pro", ["vision"])
    assert "video-native" in service.effective(session, "gemini", "gemini-2.5-pro")

    # text-only stays authoritative and never gains media tags.
    service.set_override(session, "custom", "plain", ["text-only"])
    assert service.effective(session, "custom", "plain") == ["text", "text-only"]

    # Generation-only models must not be turned into chat models.
    service.set_override(session, "custom", "painter", ["image-gen"])
    assert service.effective(session, "custom", "painter") == ["image-gen"]


def test_empty_override_restores_inference(session: Session) -> None:
    cache_models(session, "openai", ["dall-e-3"])
    service = CapabilityService()
    service.set_override(session, "openai", "dall-e-3", ["image-gen"])
    assert service.effective(session, "openai", "dall-e-3") == ["image-gen"]

    restored = service.set_override(session, "openai", "dall-e-3", [])
    assert restored == ["image-gen"]
    # No override row remains, so inference is authoritative again.
    assert service.overrides_for(session, "openai") == {}


def test_set_override_rejects_unknown_tags(session: Session) -> None:
    with pytest.raises(ProviderError) as error:
        CapabilityService().set_override(session, "openai", "gpt-4o", ["telepathy"])
    assert error.value.code == "invalid_capability"


def test_overrides_are_scoped_by_provider(session: Session) -> None:
    service = CapabilityService()
    service.set_override(session, "openai", "same-model", ["vision"])
    service.set_override(session, "custom", "same-model", ["text-only"])
    assert service.effective(session, "openai", "same-model") == [
        "text",
        "video-frames",
        "vision",
    ]
    assert service.effective(session, "custom", "same-model") == ["text", "text-only"]
