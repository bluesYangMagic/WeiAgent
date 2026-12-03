"""蒙版局部重绘的测试。

覆盖 OpenAI `/images/edits` 的 multipart 形状、response_format 降级、
Gemini 的明确拒绝，以及 GenerationService 的尺寸校验/缩放/落库。
"""

from __future__ import annotations

import base64
import io

import httpx
import pytest
from PIL import Image

from app.core.errors import CapabilityNotSupportedError, ProviderError
from app.providers import generation as generation_module
from app.providers.generation import (
    GeminiGenerationProvider,
    GenerationMedia,
    OpenAIGenerationProvider,
)
from app.schemas.upload import UploadMeta
from app.services import generation_service as generation_service_module
from app.services.generation_service import GenerationService


def png_bytes(width: int = 32, height: int = 24) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGBA", (width, height), (90, 40, 160, 255)).save(buffer, format="PNG")
    return buffer.getvalue()


def mask_bytes(width: int = 32, height: int = 24) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGBA", (width, height), (0, 0, 0, 0)).save(buffer, format="PNG")
    return buffer.getvalue()


def install_transport(monkeypatch: pytest.MonkeyPatch, handler) -> None:
    def factory(proxy: str | None) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    monkeypatch.setattr(generation_module, "make_client", factory)


# ------------------------------------------------------------------ provider


async def test_openai_edit_image_posts_multipart(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}
    encoded = base64.b64encode(png_bytes()).decode("ascii")

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["content_type"] = request.headers.get("content-type", "")
        captured["body"] = request.content.decode("utf-8", errors="ignore")
        return httpx.Response(200, json={"data": [{"b64_json": encoded}]})

    install_transport(monkeypatch, handler)
    provider = OpenAIGenerationProvider(
        "openai", api_key="k", base_url="https://api.test/v1", model="gpt-image-1"
    )

    media = await provider.edit_image(
        "make it blue", "1024x1024", png_bytes(), mask_bytes()
    )

    assert media.data == png_bytes()
    assert media.mime == "image/png"
    assert captured["url"].endswith("/images/edits")
    assert "multipart/form-data" in captured["content_type"]
    body = captured["body"]
    assert 'name="image"' in body
    assert 'name="mask"' in body
    assert 'name="model"' in body
    assert "make it blue" in body
    assert "1024x1024" in body


async def test_openai_edit_image_retries_without_response_format(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bodies: list[str] = []
    encoded = base64.b64encode(png_bytes()).decode("ascii")

    def handler(request: httpx.Request) -> httpx.Response:
        body = request.content.decode("utf-8", errors="ignore")
        bodies.append(body)
        if "response_format" in body:
            return httpx.Response(400, json={"error": {"message": "unsupported"}})
        return httpx.Response(200, json={"data": [{"b64_json": encoded}]})

    install_transport(monkeypatch, handler)
    provider = OpenAIGenerationProvider(
        "openai", api_key="k", base_url="https://api.test/v1", model="gpt-image-1"
    )

    media = await provider.edit_image("x", None, png_bytes(), mask_bytes())

    assert media.data == png_bytes()
    assert len(bodies) == 2
    assert "response_format" not in bodies[1]


async def test_gemini_edit_image_is_explicitly_unsupported() -> None:
    provider = GeminiGenerationProvider(
        "gemini",
        api_key="k",
        base_url="https://generativelanguage.test/v1beta",
        model="imagen-4",
    )
    with pytest.raises(ProviderError) as caught:
        await provider.edit_image("x", "1024x1024", png_bytes(), mask_bytes())
    assert caught.value.code == "capability_not_supported"


# ------------------------------------------------------------------- service


class _Session:
    def __enter__(self) -> object:
        return object()

    def __exit__(self, *exc: object) -> bool:
        return False


class _Keys:
    def resolve_credentials(self, session: object, provider_id: str) -> tuple[str, None]:
        return "k", None


class _Caps:
    def __init__(self, capabilities: list[str]) -> None:
        self.capabilities = capabilities

    def effective(self, session: object, provider_id: str, model: str) -> list[str]:
        return self.capabilities


class _Upload:
    def __init__(self) -> None:
        self.saved: dict | None = None

    def save_generated(self, **kwargs: object) -> UploadMeta:
        self.saved = kwargs
        return UploadMeta(
            id="a" * 32,
            name=str(kwargs.get("name")),
            mime="image/png",
            size=10,
            kind="image",
            created_at="2026-11-19T00:00:00Z",
        )


class _FakeProvider:
    def __init__(self, media: GenerationMedia) -> None:
        self.media = media
        self.calls: list[tuple[object, ...]] = []

    async def edit_image(
        self,
        prompt: str,
        size: str | None,
        image: bytes,
        mask: bytes,
        image_mime: str = "image/png",
    ) -> GenerationMedia:
        self.calls.append((prompt, size, image, mask))
        return self.media


def make_service(
    monkeypatch: pytest.MonkeyPatch,
    *,
    capabilities: list[str] | None = None,
    upload: _Upload | None = None,
) -> GenerationService:
    monkeypatch.setattr(
        generation_service_module, "get_session_factory", lambda: lambda: _Session()
    )
    return GenerationService(
        settings=object(),  # type: ignore[arg-type]
        key_service=_Keys(),  # type: ignore[arg-type]
        upload_service=(upload or _Upload()),  # type: ignore[arg-type]
        capability_service=_Caps(capabilities or ["text", "image-gen"]),  # type: ignore[arg-type]
    )


async def test_inpaint_resizes_back_and_saves(monkeypatch: pytest.MonkeyPatch) -> None:
    upload = _Upload()
    provider = _FakeProvider(
        GenerationMedia(mime="image/png", suffix=".png", data=png_bytes(1024, 1024))
    )
    monkeypatch.setattr(
        generation_service_module, "get_generation_provider", lambda *a, **k: provider
    )
    service = make_service(monkeypatch, upload=upload)

    meta = await service.inpaint(
        provider_id="openai",
        model="gpt-image-1",
        prompt="换成蓝色",
        image=png_bytes(40, 30),
        mask=mask_bytes(40, 30),
        conversation_id="c1",
        size="1024x1024",
        out_width=40,
        out_height=30,
    )

    assert meta.id == "a" * 32
    # 发给供应商的输入被缩放到 1024x1024
    sent_image = provider.calls[0][2]
    with Image.open(io.BytesIO(sent_image)) as picture:  # type: ignore[arg-type]
        assert picture.size == (1024, 1024)
    # 落库的结果又被缩回选区尺寸
    assert upload.saved is not None
    with Image.open(io.BytesIO(upload.saved["data"])) as picture:  # type: ignore[arg-type]
        assert picture.size == (40, 30)


async def test_inpaint_rejects_mismatched_dimensions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = make_service(monkeypatch)
    with pytest.raises(ProviderError) as caught:
        await service.inpaint(
            provider_id="openai",
            model="gpt-image-1",
            prompt="x",
            image=png_bytes(40, 30),
            mask=mask_bytes(32, 24),
            conversation_id="c1",
            size=None,
            out_width=None,
            out_height=None,
        )
    assert caught.value.code == "invalid_argument"


async def test_inpaint_rejects_official_deepseek(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = make_service(monkeypatch)
    with pytest.raises(CapabilityNotSupportedError):
        await service.inpaint(
            provider_id="deepseek",
            model="deepseek-chat",
            prompt="x",
            image=png_bytes(),
            mask=mask_bytes(),
            conversation_id="c1",
            size=None,
            out_width=None,
            out_height=None,
        )


async def test_inpaint_rejects_non_openai_adapter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = make_service(monkeypatch)
    with pytest.raises(CapabilityNotSupportedError):
        await service.inpaint(
            provider_id="gemini",
            model="imagen-4",
            prompt="x",
            image=png_bytes(),
            mask=mask_bytes(),
            conversation_id="c1",
            size=None,
            out_width=None,
            out_height=None,
        )
