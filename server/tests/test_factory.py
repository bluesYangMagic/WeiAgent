from __future__ import annotations

import pytest

from app.core.errors import ProviderError
from app.providers.factory import LLMFactory, normalize_base_url


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("https://api.test/v1", "https://api.test/v1"),
        ("https://api.test/v1/", "https://api.test/v1"),
        ("https://api.test/v1/chat/completions", "https://api.test/v1"),
        ("https://api.test/v1/chat/completions/", "https://api.test/v1"),
        ("https://api.test/v1/messages", "https://api.test/v1"),
        ("https://api.test/v1/models", "https://api.test/v1"),
        ("  https://api.test/v1/  ", "https://api.test/v1"),
        ("http://127.0.0.1:11434/v1", "http://127.0.0.1:11434/v1"),
    ],
)
def test_normalize_base_url_strips_endpoint_suffixes(raw: str, expected: str) -> None:
    assert normalize_base_url(raw) == expected


def test_normalize_base_url_strips_full_gemini_url() -> None:
    full = (
        "https://generativelanguage.googleapis.com/v1beta/models/"
        "gemini-2.5-flash:streamGenerateContent?alt=sse"
    )
    assert normalize_base_url(full) == "https://generativelanguage.googleapis.com/v1beta"


def test_normalize_base_url_rejects_unsupported_schemes() -> None:
    with pytest.raises(ProviderError) as error:
        normalize_base_url("ftp://api.test/v1")
    assert error.value.code == "invalid_base_url"

    with pytest.raises(ProviderError):
        normalize_base_url("file:///tmp/socket")


def test_custom_provider_requires_base_url() -> None:
    with pytest.raises(ProviderError) as error:
        LLMFactory.get_provider("custom", api_key="", base_url=None, model="m")
    assert error.value.code == "invalid_base_url"


def test_factory_uses_normalized_base_url() -> None:
    provider = LLMFactory.get_provider(
        "openai",
        api_key="",
        base_url="https://gateway.test/v1/chat/completions/",
        model="m",
    )

    assert provider.base_url == "https://gateway.test/v1"


def test_factory_uses_deepseek_v1_for_the_bare_official_host() -> None:
    provider = LLMFactory.get_provider(
        "deepseek",
        api_key="",
        base_url="https://api.deepseek.com/",
        model="deepseek-v4-pro",
    )

    assert provider.base_url == "https://api.deepseek.com/v1"


def test_factory_leaves_custom_deepseek_relays_untouched() -> None:
    provider = LLMFactory.get_provider(
        "deepseek",
        api_key="",
        base_url="https://relay.example.com/v1",
        model="deepseek-v4-pro",
    )

    assert provider.base_url == "https://relay.example.com/v1"
