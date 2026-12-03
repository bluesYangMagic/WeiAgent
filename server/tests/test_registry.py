from __future__ import annotations

import pytest

from app.providers.registry import get_meta, infer_capabilities


def test_text_only_models_do_not_advertise_vision() -> None:
    capabilities = infer_capabilities("deepseek", "deepseek-chat")
    assert "text" in capabilities
    assert "text-only" in capabilities
    assert "vision" not in capabilities
    assert "tools" not in capabilities


def test_unknown_model_family_is_not_marked_text_only() -> None:
    # New releases and custom IDs carry no reliable modality signal: absent
    # vision tags mean "unknown", never "incapable".
    for model_id in ("deepseek-flash", "deepseek-v4-pro"):
        capabilities = infer_capabilities("deepseek", model_id)
        assert capabilities == ["text", "tools"]
        assert "vision" not in capabilities
        assert "text-only" not in capabilities


def test_explicit_text_marker_is_known_text_only() -> None:
    capabilities = infer_capabilities("custom", "text-embedding-3-large")
    assert "text-only" in capabilities
    assert "vision" not in capabilities
    assert "tools" not in capabilities


def test_vision_and_reasoning_models() -> None:
    capabilities = infer_capabilities("openai", "gpt-4o-mini")
    assert {"text", "vision", "video-frames", "tools"} <= set(capabilities)

    reasoning = infer_capabilities("openai", "o3-mini")
    assert "reasoning" in reasoning


def test_gemini_video_is_native_and_never_text_only() -> None:
    capabilities = infer_capabilities("gemini", "gemini-2.5-flash")
    assert "video-native" in capabilities
    assert "video-frames" in capabilities
    assert "vision" in capabilities


def test_relay_models_infer_vision() -> None:
    assert "vision" in infer_capabilities("custom", "claude-sonnet-4-5")
    assert "vision" in infer_capabilities("openrouter", "google/gemini-2.5-pro")


def test_deepseek_v4_is_not_text_only() -> None:
    capabilities = infer_capabilities("deepseek", "deepseek-v4-pro")
    assert "text-only" not in capabilities
    assert "vision" not in capabilities


@pytest.mark.parametrize(
    ("provider_id", "model_id"),
    [
        ("openai", "dall-e-3"),
        ("openai", "gpt-image-1"),
        ("openai", "dall-e-2"),
        ("gemini", "imagen-3.0-generate-002"),
        ("custom", "seedream-3.0"),
        ("custom", "flux-1.1-pro"),
    ],
)
def test_image_generation_models_are_generation_only(
    provider_id: str, model_id: str
) -> None:
    assert infer_capabilities(provider_id, model_id) == ["image-gen"]


@pytest.mark.parametrize(
    ("provider_id", "model_id"),
    [
        ("openai", "sora-2"),
        ("gemini", "veo-3.0-generate-preview"),
        ("custom", "kling-v2"),
        ("custom", "seedance-1.0-pro"),
    ],
)
def test_video_generation_models_are_generation_only(
    provider_id: str, model_id: str
) -> None:
    capabilities = infer_capabilities(provider_id, model_id)
    assert "video-gen" in capabilities
    assert "text" not in capabilities
    assert "tools" not in capabilities


def test_gemini_image_model_understands_and_generates_images() -> None:
    capabilities = infer_capabilities("gemini", "gemini-2.5-flash-image")
    assert "image-gen" in capabilities
    assert "vision" in capabilities
    assert "text" in capabilities


def test_generation_markers_do_not_leak_into_imagen_vision() -> None:
    # The gemini provider defaults to vision for every model; generation-only
    # endpoints must not inherit that default.
    assert "vision" not in infer_capabilities("gemini", "imagen-4.0-generate")
    assert "vision" not in infer_capabilities("gemini", "veo-3.0-generate")


def test_extended_vision_markers() -> None:
    for model_id in ("glm-4.6v", "kimi-vl", "llama-4-scout", "gemma-3-27b", "qvq-max"):
        assert "vision" in infer_capabilities("custom", model_id), model_id


def test_extended_reasoning_markers() -> None:
    for provider_id, model_id in (
        ("anthropic", "claude-opus-5-5"),
        ("anthropic", "claude-sonnet-5-5"),
        ("custom", "glm-z1-air"),
        ("custom", "kimi-k2-thinking"),
    ):
        assert "reasoning" in infer_capabilities(provider_id, model_id), model_id


def test_models_prefix_is_normalized_before_matching() -> None:
    prefixed = infer_capabilities("gemini", "models/gemini-2.5-pro")
    plain = infer_capabilities("gemini", "gemini-2.5-pro")
    assert prefixed == plain
    assert "vision" in prefixed
    assert "video-native" in prefixed
    assert "vision" in infer_capabilities("openrouter", "models/gpt-4o")


def test_unknown_provider_raises() -> None:
    with pytest.raises(KeyError):
        get_meta("not-a-provider")
