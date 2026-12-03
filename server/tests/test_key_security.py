from __future__ import annotations

import base64

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.core.errors import MissingApiKeyError
from app.core.security import KeyVaultError, decrypt_api_key, encrypt_api_key
from app.db.models import Base
from app.services.key_service import KeyService


def test_fernet_round_trip_and_no_plaintext() -> None:
    plaintext = "sk-super-secret-value"
    cipher = encrypt_api_key(plaintext, "master-one")

    assert plaintext.encode() not in cipher
    assert base64.urlsafe_b64decode(cipher).decode("utf-8", errors="ignore").find(plaintext) == -1
    assert decrypt_api_key(cipher, "master-one") == plaintext


def test_wrong_master_key_is_rejected() -> None:
    cipher = encrypt_api_key("sk-abc", "master-one")
    with pytest.raises(KeyVaultError):
        decrypt_api_key(cipher, "master-two")


def test_empty_master_key_is_rejected() -> None:
    with pytest.raises(KeyVaultError):
        encrypt_api_key("sk-abc", "")


def _service(master_key: str = "master-one") -> tuple[KeyService, sessionmaker]:
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    from app.core.config import Settings

    return KeyService(Settings(master_key=master_key)), factory


def test_upsert_without_key_preserves_existing_secret() -> None:
    service, factory = _service()
    with factory() as session:
        first = service.upsert(session, "deepseek", "sk-original", None)
        assert b"sk-original" not in first.encrypted_key

        updated = service.upsert(session, "deepseek", "", "https://proxy.example/v1")
        assert updated.base_url == "https://proxy.example/v1"
        assert decrypt_api_key(updated.encrypted_key, "master-one") == "sk-original"


def test_resolve_credentials_for_keyless_provider() -> None:
    service, factory = _service()
    with factory() as session:
        api_key, base_url = service.resolve_credentials(session, "ollama")
        assert api_key == ""
        assert base_url == "http://127.0.0.1:11434/v1"


def test_empty_key_record_can_be_created_and_reset() -> None:
    service, factory = _service()
    with factory() as session:
        created = service.upsert(session, "custom", "", "https://gateway.example/v1")
        assert decrypt_api_key(created.encrypted_key, "master-one") == ""
        assert created.base_url == "https://gateway.example/v1"

        reset = service.upsert(session, "custom", "", None)
        assert reset.base_url is None
        assert decrypt_api_key(reset.encrypted_key, "master-one") == ""


def test_save_models_creates_keyless_record() -> None:
    service, factory = _service()
    with factory() as session:
        assert service.get_record(session, "ollama") is None
        service.save_models(session, "ollama", '[{"id": "llama3"}]')

        record = service.get_record(session, "ollama")
        assert record is not None
        assert record.base_url is None
        assert record.models_json == '[{"id": "llama3"}]'
        assert decrypt_api_key(record.encrypted_key, "master-one") == ""


def test_missing_key_raises() -> None:
    service, factory = _service()
    with factory() as session:
        with pytest.raises(MissingApiKeyError):
            service.resolve_credentials(session, "openai")
