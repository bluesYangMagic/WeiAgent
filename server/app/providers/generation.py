"""图片与视频生成的供应商实现。

生成与聊天不同：图片通常同步返回，视频是异步作业（创建 → 轮询 → 下载）。
本模块同时负责把供应商返回的媒体安全下载到临时文件：
- 只允许 http/https 且解析后不得指向本机/内网（防 SSRF）；
- 每次重定向都重新校验，最多 3 跳；
- 下载超过大小上限立即中止并删除半成品。
"""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import os
import socket
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlparse

import httpx

from app.core.errors import ProviderError
from app.providers.base import ensure_ok, make_client, network_error

# 生成结果下载上限：图片 50 MB、视频 500 MB。
MAX_IMAGE_DOWNLOAD = 50 * 1024 * 1024
MAX_VIDEO_DOWNLOAD = 500 * 1024 * 1024
# 流式下载的分块大小（1 MiB）。
_DOWNLOAD_CHUNK = 1024 * 1024
# 允许的最大重定向次数。
_MAX_REDIRECTS = 3

# 界面尺寸 → 供应商宽高比（图片）。
_IMAGE_ASPECT_RATIOS = {
    "1024x1024": "1:1",
    "1792x1024": "16:9",
    "1024x1792": "9:16",
}
# 界面尺寸 → 供应商宽高比（视频）。
_VIDEO_ASPECT_RATIOS = {
    "1280x720": "16:9",
    "720x1280": "9:16",
}


@dataclass
class GenerationMedia:
    """一次生成得到的媒体。

    小文件可能直接在内存（`data`），下载类结果则落在临时文件（`path`）；
    两者必有其一。
    """

    # MIME 类型。
    mime: str
    # 文件扩展名（含点号）。
    suffix: str
    # 内存中的字节；未使用内存模式时为空。
    data: bytes | None = None
    # 临时文件路径；未落盘时为空。
    path: Path | None = None


@dataclass
class VideoJob:
    """异步视频作业的远端句柄。

    不同供应商使用不同字段：OpenAI 兼容用 `remote_id`，
    Gemini 用长运行操作名 `operation`；`download_url` 在轮询完成后写入。
    """

    # OpenAI 兼容供应商的任务 ID。
    remote_id: str | None = None
    # Gemini 的长运行操作名。
    operation: str | None = None
    # 轮询完成后得到的下载地址。
    download_url: str | None = None
    # 供应商特有的附加信息，便于后续轮询。
    extra: dict[str, str] = field(default_factory=dict)


@dataclass
class VideoPoll:
    """一次视频状态轮询的结果。"""

    # 是否已结束（无论成功或失败）。
    done: bool
    # 是否以失败结束。
    failed: bool = False
    # 进度百分比（0–100）。
    progress: int = 50
    # 阶段说明。
    message: str = "生成中"
    # 成功时的下载地址。
    download_url: str | None = None
    # 失败原因。
    error: str | None = None


def _temp_path(suffix: str) -> Path:
    """创建一个空的临时文件并返回路径（mkstemp 已安全创建）。"""
    descriptor, raw = tempfile.mkstemp(suffix=suffix)
    os.close(descriptor)
    return Path(raw)


def _extension_for_mime(mime: str, fallback: str) -> str:
    """按 MIME 推断扩展名；未知类型使用调用方的回退值。"""
    mapping = {
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/webp": ".webp",
        "video/mp4": ".mp4",
        "video/webm": ".webm",
        "video/quicktime": ".mov",
    }
    return mapping.get(mime.split(";")[0].strip().lower(), fallback)


def _is_private_address(address: str) -> bool:
    """判断 IP 是否属于本机、内网或保留地址（SSRF 防护）。"""
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
    )


async def ensure_public_url(url: str) -> None:
    """拒绝可能访问本机或内网服务的下载地址。

    既检查字面主机名（localhost/.local），也解析 DNS 逐个检查 A/AAAA 记录，
    防止通过域名指向内网地址绕过校验。
    """
    parsed = urlparse(url)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
        raise ProviderError("invalid_download_url", "供应商返回了无效的生成结果地址", status=400)
    host = parsed.hostname.lower()
    if host == "localhost" or host.endswith(".localhost") or host.endswith(".local"):
        raise ProviderError("invalid_download_url", "生成结果地址指向本机，已拒绝下载", status=400)
    if _is_private_address(host):
        raise ProviderError("invalid_download_url", "生成结果地址指向内网，已拒绝下载", status=400)
    try:
        infos = await asyncio.to_thread(socket.getaddrinfo, host, parsed.port or None)
    except OSError as exc:
        raise ProviderError(
            "invalid_download_url", f"无法解析生成结果地址：{exc}", status=400
        ) from exc
    for info in infos:
        address = str(info[4][0])
        if _is_private_address(address):
            raise ProviderError(
                "invalid_download_url", "生成结果地址解析到内网，已拒绝下载", status=400
            )


async def download_media(
    url: str,
    *,
    proxy: str | None,
    limit: int,
    headers: dict[str, str] | None = None,
    suffix: str = ".bin",
) -> tuple[Path, str]:
    """把供应商产物流式下载到临时文件，并对每一跳做安全校验。

    返回 `(临时文件路径, MIME)`。任何失败（包括取消）都会删除半成品，
    避免残留不完整文件。
    """
    current = url
    for _ in range(_MAX_REDIRECTS + 1):
        await ensure_public_url(current)
        try:
            async with make_client(proxy) as client:
                async with client.stream(
                    "GET",
                    current,
                    headers=headers or {},
                    follow_redirects=False,
                    timeout=httpx.Timeout(connect=20.0, read=300.0, write=60.0, pool=20.0),
                ) as response:
                    if response.status_code in (301, 302, 303, 307, 308):
                        location = response.headers.get("location")
                        if not location:
                            raise ProviderError(
                                "invalid_download_url", "生成结果下载重定向无效", status=400
                            )
                        current = str(response.url.join(location))
                        continue
                    await ensure_ok(response)
                    mime = response.headers.get("content-type", "").split(";")[0].strip()
                    target = _temp_path(_extension_for_mime(mime, suffix))
                    size = 0
                    try:
                        with target.open("wb") as handle:
                            async for chunk in response.aiter_bytes(_DOWNLOAD_CHUNK):
                                size += len(chunk)
                                if size > limit:
                                    raise ProviderError(
                                        "file_too_large",
                                        "生成结果超过大小上限，已停止下载",
                                        status=413,
                                    )
                                handle.write(chunk)
                    except BaseException:
                        # 包含取消：绝不留下不完整的产物。
                        target.unlink(missing_ok=True)
                        raise
                    return target, mime or "application/octet-stream"
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise network_error(proxy, str(exc)) from exc
    raise ProviderError("invalid_download_url", "生成结果下载重定向过多", status=400)


class BaseGenerationProvider:
    """图片/视频生成适配器的抽象接口。

    图片是单次调用；视频由 create/poll/download 三步组成。
    """

    def __init__(
        self,
        provider_id: str,
        *,
        api_key: str,
        base_url: str,
        model: str,
        proxy: str | None = None,
    ) -> None:
        """保存连接参数；`base_url` 去掉末尾斜杠以便安全拼接路径。

        密钥只保存在实例内，不会出现在日志或错误信息中。
        """
        self.provider_id = provider_id
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.proxy = proxy

    async def generate_image(self, prompt: str, size: str | None) -> GenerationMedia:
        """生成一张图片；`size` 为空或 `auto` 时由供应商决定。"""
        raise NotImplementedError

    async def edit_image(
        self,
        prompt: str,
        size: str | None,
        image: bytes,
        mask: bytes,
        image_mime: str = "image/png",
    ) -> GenerationMedia:
        """基于蒙版局部重绘；不支持的供应商抛出可读错误。"""
        raise NotImplementedError

    async def create_video(
        self, prompt: str, size: str | None, duration_seconds: int | None
    ) -> VideoJob:
        """创建异步视频作业并返回远端句柄。"""
        raise NotImplementedError

    async def poll_video(self, job: VideoJob) -> VideoPoll:
        """查询一次视频作业状态。"""
        raise NotImplementedError

    async def download_video(self, job: VideoJob) -> GenerationMedia:
        """作业成功后下载视频文件。"""
        raise NotImplementedError


class OpenAIGenerationProvider(BaseGenerationProvider):
    """OpenAI 图片（Images）/ 视频（Sora）协议实现。

    OpenAI 兼容中转服务也复用该实现，因此对返回字段做了宽松兜底。
    """

    def _auth_headers(self) -> dict[str, str]:
        """只在存在密钥时附加 Authorization；multipart 复用。"""
        headers: dict[str, str] = {}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    def _headers(self) -> dict[str, str]:
        """构造 JSON 请求头；multipart 不能带 Content-Type。"""
        return {"Content-Type": "application/json", **self._auth_headers()}

    async def _post_json(self, path: str, body: dict[str, object]) -> dict[str, object]:
        """向供应商 POST 一个 JSON 请求并返回解析后的响应体。"""
        try:
            async with make_client(self.proxy) as client:
                response = await client.post(
                    f"{self.base_url}{path}", json=body, headers=self._headers()
                )
                await ensure_ok(response)
                return response.json()
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise network_error(self.proxy, str(exc)) from exc

    async def _post_multipart(
        self,
        path: str,
        *,
        files: dict[str, tuple[str, bytes, str]],
        data: dict[str, str],
    ) -> dict[str, object]:
        """向供应商 POST multipart；Content-Type 由 httpx 自动生成。"""
        try:
            async with make_client(self.proxy) as client:
                response = await client.post(
                    f"{self.base_url}{path}",
                    files=files,
                    data=data,
                    headers=self._auth_headers(),
                )
                await ensure_ok(response)
                return response.json()
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise network_error(self.proxy, str(exc)) from exc

    async def _decode_image_payload(
        self, payload: dict[str, object], suffix: str = ".png"
    ) -> GenerationMedia:
        """把 /images/* 的响应解析为媒体；优先 base64，回退受控下载。"""
        items = payload.get("data")
        item = items[0] if isinstance(items, list) and items else None
        if not isinstance(item, dict):
            raise ProviderError("empty_result", "供应商未返回图片数据", status=502)
        encoded = item.get("b64_json")
        if isinstance(encoded, str) and encoded:
            try:
                data = base64.b64decode(encoded)
            except (ValueError, TypeError) as exc:
                raise ProviderError(
                    "bad_result", "供应商返回的图片数据无法解码", status=502
                ) from exc
            mime = str(item.get("mime_type") or "image/png")
            return GenerationMedia(
                mime=mime, suffix=_extension_for_mime(mime, suffix), data=data
            )
        url = item.get("url")
        if isinstance(url, str) and url:
            path, mime = await download_media(
                url, proxy=self.proxy, limit=MAX_IMAGE_DOWNLOAD, suffix=suffix
            )
            return GenerationMedia(mime=mime, suffix=path.suffix or suffix, path=path)
        raise ProviderError("empty_result", "供应商未返回图片数据", status=502)

    async def generate_image(self, prompt: str, size: str | None) -> GenerationMedia:
        """调用 /images/generations 生成图片。

        优先要求 base64 返回，避免额外的下载请求；若中转服务拒绝该参数，
        则回退为 URL 返回并通过受控下载取回文件。
        """
        body: dict[str, object] = {
            "model": self.model,
            "prompt": prompt,
            "n": 1,
            "response_format": "b64_json",
        }
        if size and size != "auto":
            body["size"] = size
        try:
            payload = await self._post_json("/images/generations", body)
        except ProviderError as exc:
            # 部分中转服务不接受 response_format，去掉该字段后重试一次。
            if exc.code not in ("invalid_request", "invalid_request_error"):
                raise
            body.pop("response_format", None)
            payload = await self._post_json("/images/generations", body)
        return await self._decode_image_payload(payload)

    async def edit_image(
        self,
        prompt: str,
        size: str | None,
        image: bytes,
        mask: bytes,
        image_mime: str = "image/png",
    ) -> GenerationMedia:
        """调用 /images/edits 做蒙版局部重绘。

        OpenAI 的约定：mask 中**透明**的区域会被重绘；image 与 mask 必须同尺寸。
        """
        form: dict[str, str] = {
            "model": self.model,
            "prompt": prompt,
            "n": "1",
            "response_format": "b64_json",
        }
        if size and size != "auto":
            form["size"] = size
        files = {
            "image": ("image.png", image, image_mime),
            "mask": ("mask.png", mask, "image/png"),
        }
        try:
            payload = await self._post_multipart("/images/edits", files=files, data=form)
        except ProviderError as exc:
            if exc.code not in ("invalid_request", "invalid_request_error"):
                raise
            form.pop("response_format", None)
            payload = await self._post_multipart("/images/edits", files=files, data=form)
        return await self._decode_image_payload(payload)

    async def create_video(
        self, prompt: str, size: str | None, duration_seconds: int | None
    ) -> VideoJob:
        """调用 /videos 创建异步视频作业。

        不同中转服务分别返回 `id` 或 `task_id`，两者都接受。
        """
        body: dict[str, object] = {"model": self.model, "prompt": prompt}
        if size:
            body["size"] = size
        if duration_seconds:
            body["seconds"] = duration_seconds
        payload = await self._post_json("/videos", body)
        remote_id = payload.get("id") or payload.get("task_id")
        if not isinstance(remote_id, str) or not remote_id:
            raise ProviderError("empty_result", "供应商未返回视频任务 ID", status=502)
        return VideoJob(remote_id=remote_id)

    async def poll_video(self, job: VideoJob) -> VideoPoll:
        """查询视频作业状态，把供应商状态词归一为统一结果。

        未完成时进度被夹在 10–90 之间：终态由后续下载步骤报告，
        避免界面过早显示 100% 而实际仍在取文件。
        """
        if not job.remote_id:
            return VideoPoll(done=True, failed=True, error="视频任务 ID 丢失")
        payload = await self._get_json(f"/videos/{job.remote_id}")
        status = str(payload.get("status") or "").lower()
        raw_progress = payload.get("progress")
        progress = raw_progress if isinstance(raw_progress, (int, float)) else 50
        # 成功终态：进度先到 100，下一步才会真正下载文件。
        if status in ("completed", "succeeded", "success"):
            return VideoPoll(done=True, progress=100, message="下载结果")
        # 失败终态：兼容 error 为字符串或对象两种返回。
        if status in ("failed", "error", "cancelled", "canceled"):
            error = payload.get("error")
            message = (
                error.get("message")
                if isinstance(error, dict)
                else str(error or payload.get("message") or "视频生成失败")
            )
            return VideoPoll(done=True, failed=True, error=message)
        # 其他状态一律视为进行中：running 显示「生成中」，其余（如 queued）显示「排队中」。
        return VideoPoll(
            done=False,
            progress=max(10, min(90, int(progress))),
            message="生成中" if status in ("in_progress", "running") else "排队中",
        )

    async def _get_json(self, path: str) -> dict[str, object]:
        """向供应商 GET 一个 JSON 接口并返回解析后的响应体。"""
        try:
            async with make_client(self.proxy) as client:
                response = await client.get(f"{self.base_url}{path}", headers=self._headers())
                await ensure_ok(response)
                return response.json()
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise network_error(self.proxy, str(exc)) from exc

    async def download_video(self, job: VideoJob) -> GenerationMedia:
        """从 /videos/{id}/content 流式下载视频到临时文件。

        该端点由供应商直接提供（不经过任意 URL），但仍设 500MB 上限，
        并在任何异常（含取消）时删除半成品。
        """
        if not job.remote_id:
            raise ProviderError("empty_result", "视频任务 ID 丢失", status=502)
        try:
            async with make_client(self.proxy) as client:
                async with client.stream(
                    "GET",
                    f"{self.base_url}/videos/{job.remote_id}/content",
                    headers=self._headers(),
                ) as response:
                    await ensure_ok(response)
                    mime = response.headers.get("content-type", "video/mp4").split(";")[0]
                    target = _temp_path(_extension_for_mime(mime, ".mp4"))
                    size = 0
                    try:
                        with target.open("wb") as handle:
                            async for chunk in response.aiter_bytes(_DOWNLOAD_CHUNK):
                                size += len(chunk)
                                if size > MAX_VIDEO_DOWNLOAD:
                                    raise ProviderError(
                                        "file_too_large",
                                        "生成的视频超过 500MB 上限",
                                        status=413,
                                    )
                                handle.write(chunk)
                    except BaseException:
                        target.unlink(missing_ok=True)
                        raise
                    return GenerationMedia(
                        mime=mime or "video/mp4",
                        suffix=target.suffix or ".mp4",
                        path=target,
                    )
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise network_error(self.proxy, str(exc)) from exc


class GeminiGenerationProvider(BaseGenerationProvider):
    """Google Gemini 的图片/视频生成实现。

    - 原生图片模型（"nano banana"）走 generateContent 并内联返回图片；
    - Imagen 走 predict 端点；
    - 视频走 predictLongRunning，随后轮询长运行操作。
    """

    def _headers(self) -> dict[str, str]:
        """构造请求头；密钥通过 `x-goog-api-key` 传递。"""
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["x-goog-api-key"] = self.api_key
        return headers

    async def _post_json(self, path: str, body: dict[str, object]) -> dict[str, object]:
        """向供应商 POST 一个 JSON 请求并返回解析后的响应体。"""
        try:
            async with make_client(self.proxy) as client:
                response = await client.post(
                    f"{self.base_url}{path}", json=body, headers=self._headers()
                )
                await ensure_ok(response)
                return response.json()
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise network_error(self.proxy, str(exc)) from exc

    async def generate_image(self, prompt: str, size: str | None) -> GenerationMedia:
        """生成图片；模型名含 gemini+image 时走原生端点，否则走 Imagen predict。"""
        ratio = _IMAGE_ASPECT_RATIOS.get(size or "")
        # Gemini 原生图片模型（"nano banana"）通过 generateContent 生成；
        # Imagen 系列则使用 predict 端点。
        if "gemini" in self.model and "image" in self.model:
            generation_config: dict[str, object] = {
                "responseModalities": ["TEXT", "IMAGE"]
            }
            if ratio:
                generation_config["imageConfig"] = {"aspectRatio": ratio}
            payload = await self._post_json(
                f"/models/{self.model}:generateContent",
                {
                    "contents": [{"role": "user", "parts": [{"text": prompt}]}],
                    "generationConfig": generation_config,
                },
            )
            # 原生端点把图片放在首个候选的 inlineData 里，可能有多个 part。
            candidates = payload.get("candidates")
            candidate = (
                candidates[0] if isinstance(candidates, list) and candidates else None
            )
            parts = (
                (candidate.get("content") or {}).get("parts")
                if isinstance(candidate, dict)
                else None
            )
            for part in parts or []:
                inline = part.get("inlineData") if isinstance(part, dict) else None
                if not isinstance(inline, dict):
                    continue
                encoded = inline.get("data")
                if isinstance(encoded, str) and encoded:
                    mime = str(inline.get("mimeType") or "image/png")
                    try:
                        data = base64.b64decode(encoded)
                    except (ValueError, TypeError) as exc:
                        raise ProviderError(
                            "bad_result", "供应商返回的图片数据无法解码", status=502
                        ) from exc
                    return GenerationMedia(
                        mime=mime, suffix=_extension_for_mime(mime, ".png"), data=data
                    )
            raise ProviderError("empty_result", "供应商未返回图片数据", status=502)

        # Imagen 路径：请求 predict 端点，只取第一张结果。
        parameters: dict[str, object] = {"sampleCount": 1}
        if ratio:
            parameters["aspectRatio"] = ratio
        payload = await self._post_json(
            f"/models/{self.model}:predict",
            {"instances": [{"prompt": prompt}], "parameters": parameters},
        )
        predictions = payload.get("predictions")
        item = predictions[0] if isinstance(predictions, list) and predictions else None
        if not isinstance(item, dict):
            raise ProviderError("empty_result", "供应商未返回图片数据", status=502)
        encoded = item.get("bytesBase64Encoded")
        if not isinstance(encoded, str) or not encoded:
            raise ProviderError("empty_result", "供应商未返回图片数据", status=502)
        mime = str(item.get("mimeType") or "image/png")
        try:
            data = base64.b64decode(encoded)
        except (ValueError, TypeError) as exc:
            raise ProviderError("bad_result", "供应商返回的图片数据无法解码", status=502) from exc
        return GenerationMedia(mime=mime, suffix=_extension_for_mime(mime, ".png"), data=data)

    async def edit_image(
        self,
        prompt: str,
        size: str | None,
        image: bytes,
        mask: bytes,
        image_mime: str = "image/png",
    ) -> GenerationMedia:
        """Gemini 没有等价的蒙版编辑接口，明确拒绝而不是静默降级。"""
        raise ProviderError(
            "capability_not_supported",
            "Gemini 暂不支持蒙版局部重绘，请使用 OpenAI 兼容的图像模型",
            status=400,
        )

    async def create_video(
        self, prompt: str, size: str | None, duration_seconds: int | None
    ) -> VideoJob:
        """通过 predictLongRunning 创建视频作业，返回长运行操作名。"""
        parameters: dict[str, object] = {}
        ratio = _VIDEO_ASPECT_RATIOS.get(size or "")
        if ratio:
            parameters["aspectRatio"] = ratio
        if duration_seconds:
            parameters["durationSeconds"] = duration_seconds
        payload = await self._post_json(
            f"/models/{self.model}:predictLongRunning",
            {"instances": [{"prompt": prompt}], "parameters": parameters},
        )
        operation = payload.get("name")
        if not isinstance(operation, str) or not operation:
            raise ProviderError("empty_result", "供应商未返回视频任务", status=502)
        return VideoJob(operation=operation)

    async def poll_video(self, job: VideoJob) -> VideoPoll:
        """查询长运行操作；完成后解析出视频 URI 供下载使用。"""
        if not job.operation:
            return VideoPoll(done=True, failed=True, error="视频任务丢失")
        try:
            async with make_client(self.proxy) as client:
                response = await client.get(
                    f"{self.base_url}/{job.operation}", headers=self._headers()
                )
                await ensure_ok(response)
                payload = response.json()
        except ProviderError:
            raise
        except httpx.HTTPError as exc:
            raise network_error(self.proxy, str(exc)) from exc

        if payload.get("error"):
            error = payload["error"]
            message = error.get("message") if isinstance(error, dict) else str(error)
            return VideoPoll(done=True, failed=True, error=message or "视频生成失败")
        if not payload.get("done"):
            return VideoPoll(done=False, progress=50, message="生成中")

        # 不同版本的 API 分别返回 generatedVideos 或 generateVideoResponse.generatedSamples。
        response_body = payload.get("response") or {}
        samples = (
            response_body.get("generatedVideos")
            or (response_body.get("generateVideoResponse") or {}).get("generatedSamples")
            or []
        )
        uri = None
        if isinstance(samples, list) and samples:
            video = samples[0].get("video") if isinstance(samples[0], dict) else None
            if isinstance(video, dict):
                uri = video.get("uri") or video.get("url")
        if not isinstance(uri, str) or not uri:
            return VideoPoll(done=True, failed=True, error="供应商未返回视频文件地址")
        return VideoPoll(done=True, progress=90, message="下载结果", download_url=uri)

    async def download_video(self, job: VideoJob) -> GenerationMedia:
        """下载 Gemini 生成的视频文件（带 SSRF 校验与大小限制）。"""
        if not job.download_url:
            raise ProviderError("empty_result", "视频文件地址丢失", status=502)
        host = (urlparse(job.download_url).hostname or "").lower()
        # 密钥只回传给 Google 官方域名，绝不发送给任意产物托管方。
        headers = self._headers() if host.endswith("googleapis.com") else {}
        path, mime = await download_media(
            job.download_url,
            proxy=self.proxy,
            limit=MAX_VIDEO_DOWNLOAD,
            headers=headers,
            suffix=".mp4",
        )
        return GenerationMedia(mime=mime, suffix=path.suffix or ".mp4", path=path)


def get_generation_provider(
    provider_id: str,
    *,
    adapter: str,
    api_key: str,
    base_url: str,
    model: str,
    proxy: str | None,
) -> BaseGenerationProvider:
    """按适配器类型创建生成实现；不支持生成时抛出可读错误。

    OpenAI 兼容中转与 OpenAI 共用同一实现；其余适配器（如 Anthropic）
    在 v1 中不提供生成能力。
    """
    if adapter == "gemini":
        return GeminiGenerationProvider(
            provider_id, api_key=api_key, base_url=base_url, model=model, proxy=proxy
        )
    if adapter in ("openai", "openai-compatible"):
        return OpenAIGenerationProvider(
            provider_id, api_key=api_key, base_url=base_url, model=model, proxy=proxy
        )
    raise ProviderError(
        "capability_not_supported",
        f"供应商 {provider_id} 暂不支持图片/视频生成",
        status=400,
    )
