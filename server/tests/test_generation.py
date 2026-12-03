from __future__ import annotations

import asyncio
import base64
import io
import json
from pathlib import Path

import httpx
import pytest
from PIL import Image

from app.core.errors import CapabilityNotSupportedError, ProviderError
from app.providers import generation as generation_module
from app.services import generation_service as generation_service_module
from app.providers.generation import (
    GeminiGenerationProvider,
    GenerationMedia,
    OpenAIGenerationProvider,
    VideoJob,
    VideoPoll,
    ensure_public_url,
    get_generation_provider,
)
from app.schemas.generation import GenerationRequest
from app.schemas.upload import UploadMeta
from app.services.generation_service import GenerationJob, GenerationService
from app.services.upload_service import UploadService


def png_bytes() -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (32, 24), (90, 40, 160)).save(buffer, format="PNG")
    return buffer.getvalue()


def install_transport(
    monkeypatch: pytest.MonkeyPatch,
    handler,
    *,
    calls: list[httpx.Request] | None = None,
) -> None:
    def factory(proxy: str | None) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    monkeypatch.setattr(generation_module, "make_client", factory)
    monkeypatch.setattr(generation_module, "ensure_public_url", _noop_public_url)


async def _noop_public_url(url: str) -> None:
    return None


def request(kind: str = "image", **overrides) -> GenerationRequest:
    payload = {
        "conversation_id": "c1",
        "provider_id": "openai",
        "model": "gpt-image-1",
        "kind": kind,
        "prompt": "a neon cat",
        **overrides,
    }
    return GenerationRequest(**payload)


# ------------------------------------------------------------------ OpenAI


async def test_openai_image_uses_b64_response(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}
    encoded = base64.b64encode(png_bytes()).decode("ascii")

    def handler(req: httpx.Request) -> httpx.Response:
        captured["url"] = str(req.url)
        captured["headers"] = dict(req.headers)
        captured["body"] = json.loads(req.content)
        return httpx.Response(200, json={"data": [{"b64_json": encoded}]})

    install_transport(monkeypatch, handler)
    provider = OpenAIGenerationProvider(
        "openai",
        api_key="sk-test",
        base_url="https://api.test/v1",
        model="gpt-image-1",
    )

    media = await provider.generate_image("a neon cat", "1024x1024")

    assert captured["url"] == "https://api.test/v1/images/generations"
    assert captured["headers"]["authorization"] == "Bearer sk-test"
    assert captured["body"]["response_format"] == "b64_json"
    assert captured["body"]["size"] == "1024x1024"
    assert captured["body"]["n"] == 1
    assert media.data == png_bytes()
    assert media.mime == "image/png"
    assert media.suffix == ".png"


async def test_openai_image_retries_without_response_format(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bodies: list[dict] = []
    encoded = base64.b64encode(png_bytes()).decode("ascii")

    def handler(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        bodies.append(body)
        if "response_format" in body:
            return httpx.Response(
                400, json={"error": {"message": "unsupported response_format"}}
            )
        return httpx.Response(200, json={"data": [{"b64_json": encoded}]})

    install_transport(monkeypatch, handler)
    provider = OpenAIGenerationProvider(
        "relay", api_key="k", base_url="https://relay.test/v1", model="flux-1.1"
    )

    media = await provider.generate_image("cat", "auto")

    assert len(bodies) == 2
    assert "response_format" not in bodies[1]
    assert "size" not in bodies[0]
    assert media.data is not None


async def test_openai_image_downloads_url_result(monkeypatch: pytest.MonkeyPatch) -> None:
    png = png_bytes()

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path.endswith("/images/generations"):
            return httpx.Response(
                200, json={"data": [{"url": "https://cdn.example.com/result.png"}]}
            )
        assert str(req.url) == "https://cdn.example.com/result.png"
        return httpx.Response(200, content=png, headers={"content-type": "image/png"})

    install_transport(monkeypatch, handler)
    provider = OpenAIGenerationProvider(
        "openai", api_key="k", base_url="https://api.test/v1", model="dall-e-3"
    )

    media = await provider.generate_image("cat", None)

    assert media.path is not None
    assert media.path.exists()
    assert media.path.read_bytes() == png
    assert media.mime == "image/png"
    media.path.unlink(missing_ok=True)


async def test_openai_sora_video_job_flow(monkeypatch: pytest.MonkeyPatch) -> None:
    polls = {"count": 0}
    calls: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(str(req.url))
        if req.method == "POST" and req.url.path.endswith("/videos"):
            return httpx.Response(200, json={"id": "video-1"})
        if req.url.path.endswith("/videos/video-1/content"):
            return httpx.Response(
                200, content=b"mp4-bytes", headers={"content-type": "video/mp4"}
            )
        polls["count"] += 1
        if polls["count"] < 2:
            return httpx.Response(
                200, json={"id": "video-1", "status": "in_progress", "progress": 42}
            )
        return httpx.Response(200, json={"id": "video-1", "status": "completed"})

    install_transport(monkeypatch, handler)
    provider = OpenAIGenerationProvider(
        "openai", api_key="k", base_url="https://api.test/v1", model="sora-2"
    )

    job = await provider.create_video("a cat", "1280x720", 8)
    assert job.remote_id == "video-1"

    first = await provider.poll_video(job)
    assert first.done is False
    assert first.progress == 42

    second = await provider.poll_video(job)
    assert second.done is True
    assert second.download_url is None

    media = await provider.download_video(job)
    assert media.mime == "video/mp4"
    assert media.path is not None and media.path.read_bytes() == b"mp4-bytes"
    media.path.unlink(missing_ok=True)
    assert any("/videos/video-1/content" in url for url in calls)


async def test_openai_video_failure_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "POST":
            return httpx.Response(200, json={"id": "v"})
        return httpx.Response(
            200,
            json={"status": "failed", "error": {"message": "内容被拒绝"}},
        )

    install_transport(monkeypatch, handler)
    provider = OpenAIGenerationProvider(
        "openai", api_key="k", base_url="https://api.test/v1", model="sora-2"
    )
    job = await provider.create_video("x", None, None)
    poll = await provider.poll_video(job)
    assert poll.done is True
    assert poll.failed is True
    assert poll.error == "内容被拒绝"


# ------------------------------------------------------------------ Gemini


async def test_gemini_imagen_predict(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict = {}
    encoded = base64.b64encode(png_bytes()).decode("ascii")

    def handler(req: httpx.Request) -> httpx.Response:
        captured["url"] = str(req.url)
        captured["headers"] = dict(req.headers)
        captured["body"] = json.loads(req.content)
        return httpx.Response(200, json={"predictions": [{"bytesBase64Encoded": encoded}]})

    install_transport(monkeypatch, handler)
    provider = GeminiGenerationProvider(
        "gemini",
        api_key="g-key",
        base_url="https://generativelanguage.googleapis.com/v1beta",
        model="imagen-4.0-generate",
    )

    media = await provider.generate_image("cat", "1792x1024")

    assert captured["url"].endswith("/models/imagen-4.0-generate:predict")
    assert captured["headers"]["x-goog-api-key"] == "g-key"
    assert captured["body"]["parameters"]["aspectRatio"] == "16:9"
    assert media.data is not None


async def test_gemini_native_image_model_uses_generate_content(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict = {}
    encoded = base64.b64encode(png_bytes()).decode("ascii")

    def handler(req: httpx.Request) -> httpx.Response:
        captured["url"] = str(req.url)
        captured["body"] = json.loads(req.content)
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {"text": "done"},
                                {
                                    "inlineData": {
                                        "mimeType": "image/png",
                                        "data": encoded,
                                    }
                                },
                            ]
                        }
                    }
                ]
            },
        )

    install_transport(monkeypatch, handler)
    provider = GeminiGenerationProvider(
        "gemini",
        api_key="g-key",
        base_url="https://generativelanguage.googleapis.com/v1beta",
        model="gemini-2.5-flash-image",
    )

    media = await provider.generate_image("cat", "1024x1024")

    assert captured["url"].endswith(
        "/models/gemini-2.5-flash-image:generateContent"
    )
    assert captured["body"]["generationConfig"]["responseModalities"] == [
        "TEXT",
        "IMAGE",
    ]
    assert captured["body"]["generationConfig"]["imageConfig"] == {"aspectRatio": "1:1"}
    assert media.data is not None


async def test_gemini_veo_operation_flow(monkeypatch: pytest.MonkeyPatch) -> None:
    downloads: list[dict] = []

    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "POST":
            assert str(req.url).endswith("/models/veo-3.0-generate:predictLongRunning")
            return httpx.Response(200, json={"name": "models/veo/operations/abc"})
        if not req.url.path.endswith(":download") and req.url.host == (
            "generativelanguage.googleapis.com"
        ):
            return httpx.Response(
                200,
                json={
                    "done": True,
                    "response": {
                        "generatedVideos": [
                            {
                                "video": {
                                    "uri": "https://generativelanguage.googleapis.com/v1beta/files/x:download"
                                }
                            }
                        ]
                    },
                },
            )
        downloads.append(dict(req.headers))
        return httpx.Response(200, content=b"veo", headers={"content-type": "video/mp4"})

    install_transport(monkeypatch, handler)
    provider = GeminiGenerationProvider(
        "gemini",
        api_key="g-key",
        base_url="https://generativelanguage.googleapis.com/v1beta",
        model="veo-3.0-generate",
    )

    job = await provider.create_video("cat", "720x1280", 8)
    assert job.operation == "models/veo/operations/abc"

    poll = await provider.poll_video(job)
    assert poll.done is True
    assert poll.download_url is not None

    job.download_url = poll.download_url
    media = await provider.download_video(job)
    assert media.path is not None and media.path.read_bytes() == b"veo"
    media.path.unlink(missing_ok=True)
    # The API key only travels to Google-hosted artifact hosts.
    assert downloads[0]["x-goog-api-key"] == "g-key"


async def test_gemini_video_download_omits_key_for_foreign_hosts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict = {}

    def handler(req: httpx.Request) -> httpx.Response:
        captured.update(dict(req.headers))
        return httpx.Response(200, content=b"veo", headers={"content-type": "video/mp4"})

    install_transport(monkeypatch, handler)
    provider = GeminiGenerationProvider(
        "gemini",
        api_key="g-key",
        base_url="https://generativelanguage.googleapis.com/v1beta",
        model="veo-3.0-generate",
    )

    media = await provider.download_video(
        VideoJob(download_url="https://cdn.example.com/clip.mp4")
    )
    assert "x-goog-api-key" not in captured
    assert media.path is not None
    media.path.unlink(missing_ok=True)


# ------------------------------------------------------------------ download safety


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost/file.png",
        "http://127.0.0.1/file.png",
        "http://192.168.1.2/file.png",
        "http://[::1]/file.png",
        "ftp://example.com/file.png",
        "file:///etc/passwd",
    ],
)
async def test_ensure_public_url_rejects_unsafe_targets(url: str) -> None:
    with pytest.raises(ProviderError) as error:
        await ensure_public_url(url)
    assert error.value.code == "invalid_download_url"


async def test_download_rejects_oversized_body(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"x" * 32, headers={"content-type": "image/png"})

    install_transport(monkeypatch, handler)
    with pytest.raises(ProviderError) as error:
        await generation_module.download_media(
            "https://cdn.example.com/a.png", proxy=None, limit=16
        )
    assert error.value.code == "file_too_large"


async def test_download_revalidates_redirects(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(str(req.url))
        if len(seen) == 1:
            return httpx.Response(
                302, headers={"location": "http://127.0.0.1/evil.png"}
            )
        raise AssertionError("must not follow an unsafe redirect")

    async def guarded(url: str) -> None:
        if "127.0.0.1" in url:
            raise ProviderError("invalid_download_url", "生成结果地址指向本机", status=400)

    def factory(proxy: str | None) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    monkeypatch.setattr(generation_module, "make_client", factory)
    monkeypatch.setattr(generation_module, "ensure_public_url", guarded)
    with pytest.raises(ProviderError) as error:
        await generation_module.download_media(
            "https://cdn.example.com/a.png", proxy=None, limit=1024
        )
    assert error.value.code == "invalid_download_url"
    assert seen == ["https://cdn.example.com/a.png"]


def test_get_generation_provider_rejects_unknown_adapter() -> None:
    with pytest.raises(ProviderError) as error:
        get_generation_provider(
            "anthropic",
            adapter="anthropic",
            api_key="k",
            base_url="https://api.anthropic.com/v1",
            model="claude",
            proxy=None,
        )
    assert error.value.code == "capability_not_supported"


# ------------------------------------------------------------------ service


class StubUploadService:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    def save_generated(self, **kwargs) -> UploadMeta:
        self.calls.append(kwargs)
        return UploadMeta(
            id="a" * 32,
            name=str(kwargs["name"]),
            mime=str(kwargs["mime"]),
            size=len(kwargs.get("data") or b""),
            kind=str(kwargs["kind"]),
            created_at="2026-01-01T00:00:00+00:00",
        )


class FakeImageProvider:
    def __init__(self, *, fail: Exception | None = None) -> None:
        self.fail = fail

    async def generate_image(self, prompt: str, size: str | None) -> GenerationMedia:
        if self.fail:
            raise self.fail
        return GenerationMedia(mime="image/png", suffix=".png", data=b"png")


class FakeVideoProvider:
    async def create_video(self, prompt, size, duration_seconds) -> VideoJob:
        return VideoJob(remote_id="v1")

    async def poll_video(self, job: VideoJob) -> VideoPoll:
        return VideoPoll(done=True, progress=100, message="下载结果")

    async def download_video(self, job: VideoJob) -> GenerationMedia:
        return GenerationMedia(mime="video/mp4", suffix=".mp4", data=b"mp4")


def make_service(upload, settings) -> GenerationService:
    return GenerationService(settings, object(), upload)  # type: ignore[arg-type]


class _SessionContext:
    """最小数据库会话上下文；submit 只用到 resolve_credentials/effective。"""

    def __enter__(self):
        return object()

    def __exit__(self, *args):
        return False


class _FakeKeyService:
    def __init__(self, base_url: str | None) -> None:
        self.base_url = base_url

    def resolve_credentials(self, session, provider_id: str):
        return "sk-test", self.base_url


class _FakeCapabilityService:
    def effective(self, session, provider_id: str, model: str):
        return ["image-gen", "text", "tools"]


class _HangingProvider:
    async def generate_image(self, prompt: str, size: str | None) -> GenerationMedia:
        await asyncio.Event().wait()
        raise AssertionError("unreachable")


@pytest.mark.parametrize(
    ("provider_id", "base_url", "default_base_url", "expected"),
    [
        ("deepseek", "https://api.deepseek.com", None, True),
        ("deepseek", "https://api.deepseek.com/v1/", None, True),
        ("deepseek", "api.deepseek.com/v1", None, True),
        ("deepseek", "https://API.DEEPSEEK.COM:443", None, True),
        ("deepseek", None, "https://api.deepseek.com/v1", True),
        ("deepseek", None, None, True),
        ("custom", "https://api.deepseek.com/v1", None, True),
        ("deepseek", "https://relay.example.com/v1", None, False),
        ("deepseek", "https://api.deepseek.com.evil.test", None, False),
        ("deepseek", "https://notapi.deepseek.com", None, False),
        ("custom", None, None, False),
    ],
)
def test_is_official_deepseek_endpoint(
    provider_id: str,
    base_url: str | None,
    default_base_url: str | None,
    expected: bool,
) -> None:
    assert (
        generation_service_module._is_official_deepseek_endpoint(
            provider_id, base_url, default_base_url
        )
        is expected
    )


@pytest.mark.parametrize("kind", ["image", "video"])
async def test_service_rejects_official_deepseek_generation(
    monkeypatch: pytest.MonkeyPatch, settings, kind: str
) -> None:
    monkeypatch.setattr(
        generation_service_module, "get_session_factory", lambda: _SessionContext
    )
    monkeypatch.setattr(
        generation_service_module,
        "get_generation_provider",
        lambda *args, **kwargs: pytest.fail("provider factory must not be called"),
    )
    service = GenerationService(
        settings,
        _FakeKeyService("https://api.deepseek.com"),
        object(),  # type: ignore[arg-type]
        _FakeCapabilityService(),  # type: ignore[arg-type]
    )

    with pytest.raises(CapabilityNotSupportedError) as excinfo:
        await service.submit(
            request(kind=kind, provider_id="deepseek", model="deepseek-flash"), None
        )

    assert excinfo.value.code == "capability_not_supported"
    assert "DeepSeek 官方 API" in excinfo.value.message


async def test_service_allows_custom_deepseek_relay(
    monkeypatch: pytest.MonkeyPatch, settings
) -> None:
    monkeypatch.setattr(
        generation_service_module, "get_session_factory", lambda: _SessionContext
    )
    monkeypatch.setattr(
        generation_service_module,
        "get_generation_provider",
        lambda *args, **kwargs: _HangingProvider(),
    )
    service = GenerationService(
        settings,
        _FakeKeyService("https://relay.example.com/v1"),  # type: ignore[arg-type]
        object(),  # type: ignore[arg-type]
        _FakeCapabilityService(),  # type: ignore[arg-type]
    )

    job_id = await service.submit(
        request(provider_id="deepseek", model="deepseek-flash"), None
    )
    assert job_id
    await service.shutdown()


async def test_service_persists_successful_image(settings) -> None:
    upload = StubUploadService()
    service = make_service(upload, settings)
    job = GenerationJob(
        id="j1", request=request("image"), provider=FakeImageProvider()
    )

    await service._run(job)

    assert job.status == "succeeded"
    assert job.progress == 100
    assert job.error is None
    assert job.attachment is not None
    assert upload.calls[0]["kind"] == "image"
    assert upload.calls[0]["data"] == b"png"
    assert upload.calls[0]["name"].startswith("generated-image-")


async def test_service_maps_provider_errors(settings) -> None:
    service = make_service(StubUploadService(), settings)
    job = GenerationJob(
        id="j2",
        request=request("image"),
        provider=FakeImageProvider(fail=ProviderError("rate_limited", "额度不足", retryable=True)),
    )

    await service._run(job)

    assert job.status == "failed"
    assert job.error is not None
    assert job.error.code == "rate_limited"
    assert job.error.retryable is True


async def test_service_runs_video_job(settings) -> None:
    upload = StubUploadService()
    service = make_service(upload, settings)
    job = GenerationJob(
        id="j3",
        request=request("video", model="sora-2", size="1280x720", duration_seconds=8),
        provider=FakeVideoProvider(),
    )

    await service._run(job)

    assert job.status == "succeeded"
    assert upload.calls[0]["kind"] == "video"
    assert upload.calls[0]["name"].startswith("generated-video-")
    assert job.attachment is not None


async def test_service_cancel_marks_job_cancelled(settings) -> None:
    class NeverFinishes:
        async def generate_image(self, prompt, size):
            await asyncio.Event().wait()

    service = make_service(StubUploadService(), settings)
    job = GenerationJob(id="j4", request=request("image"), provider=NeverFinishes())
    service._jobs[job.id] = job
    job.task = asyncio.create_task(service._run(job))
    await asyncio.sleep(0.01)

    await service.cancel(job.id)
    await asyncio.gather(job.task, return_exceptions=True)

    assert job.status == "cancelled"
    assert job.message == "已取消"


@pytest.mark.parametrize(
    ("overrides", "code"),
    [
        ({"prompt": "   "}, "empty_prompt"),
        ({"size": "999x999"}, "invalid_size"),
        ({"kind": "video", "size": "1024x1024"}, "invalid_size"),
        ({"kind": "video", "duration_seconds": 7}, "invalid_duration"),
    ],
)
def test_service_validation(overrides: dict, code: str) -> None:
    with pytest.raises(ProviderError) as error:
        GenerationService._validate(request(**overrides))
    assert error.value.code == code


# ------------------------------------------------------------------ storage


async def test_save_generated_image_writes_metadata(settings) -> None:
    service = UploadService(settings)
    meta = service.save_generated(
        conversation_id="c1",
        kind="image",
        name="generated-image.png",
        mime="image/png",
        data=png_bytes(),
    )

    directory = settings.uploads_dir() / meta.id
    payload = json.loads((directory / "meta.json").read_text(encoding="utf-8"))
    assert payload["source"] == "generation"
    assert payload["normalizedPath"] == "processed/normalized.jpg"
    assert (directory / "original.png").exists()
    assert meta.thumbnail_data_url is not None
    assert meta.warning is None


async def test_save_generated_video_without_ffmpeg(settings) -> None:
    service = UploadService(settings)
    meta = service.save_generated(
        conversation_id="c1",
        kind="video",
        name="clip.mp4",
        mime="video/mp4",
        data=b"\x00\x00\x00\x18ftypmp42",
    )

    directory = settings.uploads_dir() / meta.id
    payload = json.loads((directory / "meta.json").read_text(encoding="utf-8"))
    assert payload["source"] == "generation"
    assert payload["kind"] == "video"
    assert payload.get("posterPath") is None
    assert meta.thumbnail_data_url is None


def test_save_generated_rejects_empty_or_invalid(settings) -> None:
    service = UploadService(settings)
    with pytest.raises(ProviderError):
        service.save_generated(
            conversation_id="c1", kind="image", name="x.png", mime="image/png"
        )
    with pytest.raises(ProviderError):
        service.save_generated(
            conversation_id="c1", kind="audio", name="x.mp3", mime="audio/mpeg", data=b"x"
        )
    with pytest.raises(ProviderError):
        UploadService(settings).save_generated(
            conversation_id="", kind="image", name="x.png", mime="image/png", data=b"x"
        )
