"""图片/视频生成任务管理。

生成是异步的：submit 只负责校验与创建后台任务并立即返回 job id，
渲染进程通过轮询 state 获取进度，成功后拿到已入库的附件。

约束：
- 同时最多 :data:`MAX_ACTIVE_JOBS` 个未结束任务，避免并发耗尽配额；
- 任务状态只保存在内存，结束 30 分钟后被清理；
- 临时媒体文件无论成功、失败还是取消都会删除。
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from urllib.parse import urlparse

from PIL import Image

from app.core.config import Settings
from app.core.errors import CapabilityNotSupportedError, ProviderError
from app.db.session import get_session_factory
from app.providers.generation import (
    BaseGenerationProvider,
    GenerationMedia,
    VideoJob,
    get_generation_provider,
)
from app.providers.registry import get_meta
from app.schemas.generation import (
    GenerationError,
    GenerationJobState,
    GenerationRequest,
)
from app.schemas.upload import UploadMeta
from app.services.capability_service import CapabilityService
from app.services.key_service import KeyService
from app.services.upload_service import UploadService

logger = logging.getLogger(__name__)

# 同时运行的生成任务上限（视频任务耗时且昂贵）。
MAX_ACTIVE_JOBS = 2
# 已结束任务在内存中保留的时长：足够界面取走结果，又不会无限增长。
JOB_RETENTION_SECONDS = 30 * 60
# 视频作业轮询间隔（秒），避免过于频繁地请求供应商。
VIDEO_POLL_INTERVAL = 3.0
# 图片单次请求的超时（秒）。
IMAGE_TIMEOUT_SECONDS = 10 * 60
# 视频作业从创建到完成的总时长上限（秒）。
VIDEO_TIMEOUT_SECONDS = 30 * 60

# 允许的图片尺寸（"auto" 由供应商决定）。
_IMAGE_SIZES = {"auto", "1024x1024", "1792x1024", "1024x1792"}
# 允许的视频尺寸，仅表示横屏/竖屏比例。
_VIDEO_SIZES = {"1280x720", "720x1280"}
# 允许的视频时长（秒），与供应商支持的档位一致。
_VIDEO_DURATIONS = {4, 8, 12}
# 能提供生成能力的适配器类型。
_GENERATION_ADAPTERS = {"openai", "openai-compatible", "gemini"}
# 终态集合：处于这些状态的任务不再计入并发、不可取消。
_TERMINAL = {"succeeded", "failed", "cancelled"}
# 局部重绘输入的大小上限（图片与蒙版各自）。
MAX_INPAINT_BYTES = 20 * 1024 * 1024
# 局部重绘的整体超时（秒）。
INPAINT_TIMEOUT_SECONDS = 120


@dataclass
class GenerationJob:
    """一次生成任务的内存状态。

    生命周期：queued → running → succeeded / failed / cancelled。
    """

    # 任务 ID（随机十六进制），作为 IPC 轮询键。
    id: str
    # 原始请求，后台任务据此执行。
    request: GenerationRequest
    # 构建好的供应商实现；构建失败时为空。
    provider: BaseGenerationProvider | None = None
    # 当前状态字符串，取值见本类文档。
    status: str = "queued"
    # 进度百分比（0–100）。
    progress: int = 0
    # 面向用户的阶段说明；结束后为 None。
    message: str | None = "排队中"
    # 成功后的附件元数据（已落库）。
    attachment: UploadMeta | None = None
    # 失败时的结构化原因。
    error: GenerationError | None = None
    # 创建时间（Unix 秒）。
    created_at: float = field(default_factory=time.time)
    # 结束时间（Unix 秒）；未结束时为 None。
    finished_at: float | None = None
    # 是否收到取消请求（用于在保存阶段提前退出）。
    cancelled: bool = False
    # 后台协程句柄，取消与关闭时使用。
    task: asyncio.Task[None] | None = None

    def to_state(self) -> GenerationJobState:
        """转换为可序列化的状态快照，供轮询接口返回。"""
        return GenerationJobState(
            id=self.id,
            status=self.status,  # type: ignore[arg-type]
            progress=self.progress,
            message=self.message,
            attachment=self.attachment,
            error=self.error,
        )


_OFFICIAL_DEEPSEEK_HOST = "api.deepseek.com"


def _is_official_deepseek_endpoint(
    provider_id: str,
    base_url: str | None,
    default_base_url: str | None,
) -> bool:
    """判断生成请求是否会落到 DeepSeek 官方 API 主机。

    官方 DeepSeek 不提供 `/images/generations` 等生成接口。这里按 host
    判断，允许用户把 `deepseek` 供应商指向真正实现了生成接口的中转地址；
    没有配置地址时，只有 DeepSeek 供应商的默认地址属于官方主机。
    """
    raw = (base_url or "").strip() or (default_base_url or "").strip()
    if not raw:
        return provider_id == "deepseek"
    parsed = urlparse(raw if "://" in raw else f"https://{raw}")
    return (parsed.hostname or "").lower() == _OFFICIAL_DEEPSEEK_HOST


def _inpaint_dimensions(image: bytes, mask: bytes) -> tuple[int, int]:
    """校验图片与蒙版可解析且同尺寸；返回尺寸。"""
    try:
        with Image.open(BytesIO(image)) as picture:
            image_size = picture.size
        with Image.open(BytesIO(mask)) as picture:
            mask_size = picture.size
    except Exception as exc:  # noqa: BLE001 - Pillow 抛出的具体类型不稳定
        raise ProviderError(
            "invalid_argument", "图片或蒙版不是有效的图片", status=400
        ) from exc
    if image_size != mask_size:
        raise ProviderError(
            "invalid_argument", "图片与蒙版尺寸必须一致", status=400
        )
    return image_size


def _parse_size(size: str | None) -> tuple[int, int] | None:
    """解析 `1024x1024` 形式；auto/空返回 None。"""
    if not size or size == "auto":
        return None
    try:
        width, height = size.lower().split("x", 1)
        return int(width), int(height)
    except (ValueError, AttributeError):
        return None


def _resize_image(data: bytes, width: int, height: int, *, mask: bool) -> bytes:
    """把 PNG 缩放到目标尺寸；蒙版用最近邻以保住硬边与 alpha。"""
    try:
        with Image.open(BytesIO(data)) as picture:
            resized = picture.resize(
                (width, height), Image.Resampling.NEAREST if mask else Image.Resampling.LANCZOS
            )
            out = BytesIO()
            resized.save(out, format="PNG")
            return out.getvalue()
    except Exception as exc:  # noqa: BLE001
        raise ProviderError(
            "invalid_argument", "图片无法缩放到目标尺寸", status=400
        ) from exc


class GenerationService:
    """生成任务的提交、查询、取消与后台执行。"""

    def __init__(
        self,
        settings: Settings,
        key_service: KeyService,
        upload_service: UploadService,
        capability_service: CapabilityService | None = None,
    ) -> None:
        """注入依赖并初始化任务表；任务表仅在本进程内存中。"""
        self.settings = settings
        self.key_service = key_service
        self.upload_service = upload_service
        self.capability_service = capability_service or CapabilityService()
        self._jobs: dict[str, GenerationJob] = {}

    # ---------------------------------------------------------------- submit

    async def submit(self, request: GenerationRequest, proxy: str | None = None) -> str:
        """校验请求、检查并发与能力，创建后台任务并返回任务 ID。

        凭据只在构建供应商对象时读取；能力为 None 时放行，
        由供应商自行判断是否支持。
        """
        self._validate(request)
        try:
            meta = get_meta(request.provider_id)
        except KeyError as exc:
            raise ProviderError(
                "unknown_provider", f"未知供应商：{request.provider_id}", status=400
            ) from exc
        if meta.adapter not in _GENERATION_ADAPTERS:
            raise ProviderError(
                "capability_not_supported",
                f"供应商 {meta.label} 暂不支持图片或视频生成",
                status=400,
            )

        # 先清理过期任务，再统计仍在运行的个数。
        self._prune()
        active = sum(
            1 for job in self._jobs.values() if job.status not in _TERMINAL
        )
        if active >= MAX_ACTIVE_JOBS:
            raise ProviderError(
                "too_many_jobs", "已有生成任务在进行中，请等待完成或取消", status=429
            )

        with get_session_factory()() as session:
            api_key, base_url = self.key_service.resolve_credentials(
                session, request.provider_id
            )
            resolved_base = base_url or meta.default_base_url
            # 官方 DeepSeek 没有生成接口；即使有手动能力标记也提前拒绝，
            # 避免把必然 404 的请求发到上游。
            if _is_official_deepseek_endpoint(
                request.provider_id, base_url, meta.default_base_url
            ):
                label = "图片" if request.kind == "image" else "视频"
                raise CapabilityNotSupportedError(
                    label,
                    f"DeepSeek 官方 API 不提供{label}生成（手动能力标记不会改变这一限制）。"
                    "请改用 OpenAI、Google Gemini 等支持生成的供应商，"
                    "或使用确实实现了生成接口的中转服务。",
                )
            capabilities = self.capability_service.effective(
                session, request.provider_id, request.model
            )

        # 能力已知时才做门禁；未知模型交给供应商报错。
        if capabilities is not None:
            tag = "image-gen" if request.kind == "image" else "video-gen"
            if tag not in capabilities:
                label = "图片" if request.kind == "image" else "视频"
                raise CapabilityNotSupportedError(
                    label,
                    f"模型 {request.model} 未声明{label}生成能力。"
                    "请在供应商页标记该模型能力，或切换到支持生成的模型。",
                )

        provider = get_generation_provider(
            request.provider_id,
            adapter=meta.adapter,
            api_key=api_key,
            base_url=resolved_base,
            model=request.model,
            proxy=proxy,
        )

        # 创建后台任务后立即返回：HTTP 响应不等待实际生成完成。
        job = GenerationJob(id=uuid.uuid4().hex, request=request, provider=provider)
        self._jobs[job.id] = job
        job.task = asyncio.create_task(self._run(job))
        return job.id

    async def inpaint(
        self,
        *,
        provider_id: str,
        model: str,
        prompt: str,
        image: bytes,
        mask: bytes,
        conversation_id: str,
        size: str | None,
        out_width: int | None,
        out_height: int | None,
        proxy: str | None = None,
    ) -> UploadMeta:
        """基于蒙版做一次同步的局部重绘并落库。

        与异步生成任务不同，局部重绘通常几十秒内返回，直接等待更简单。
        只有 OpenAI 系适配器支持 `/images/edits`。
        """
        if not prompt.strip():
            raise ProviderError("empty_prompt", "请输入重绘提示词", status=400)
        if not conversation_id:
            raise ProviderError("invalid_conversation", "缺少会话 ID", status=400)
        if len(image) > MAX_INPAINT_BYTES or len(mask) > MAX_INPAINT_BYTES:
            raise ProviderError("file_too_large", "图片或蒙版超过 20MB 上限", status=413)

        meta = get_meta(provider_id)
        if meta.adapter not in ("openai", "openai-compatible"):
            raise CapabilityNotSupportedError(
                "局部重绘", "当前供应商不支持蒙版局部重绘，请使用 OpenAI 兼容的图像模型"
            )

        _inpaint_dimensions(image, mask)

        with get_session_factory()() as session:
            api_key, base_url = self.key_service.resolve_credentials(session, provider_id)
            resolved_base = base_url or meta.default_base_url
            if _is_official_deepseek_endpoint(
                provider_id, base_url, meta.default_base_url
            ):
                raise CapabilityNotSupportedError(
                    "局部重绘", "DeepSeek 官方 API 不提供图像编辑能力"
                )
            capabilities = self.capability_service.effective(session, provider_id, model)
        if capabilities is not None and "image-gen" not in capabilities:
            raise CapabilityNotSupportedError(
                "局部重绘",
                f"模型 {model} 未声明图片生成能力，请先标记能力或切换模型",
            )

        target = _parse_size(size)
        if target is not None:
            image = _resize_image(image, target[0], target[1], mask=False)
            mask = _resize_image(mask, target[0], target[1], mask=True)

        provider = get_generation_provider(
            provider_id,
            adapter=meta.adapter,
            api_key=api_key,
            base_url=resolved_base,
            model=model,
            proxy=proxy,
        )
        try:
            async with asyncio.timeout(INPAINT_TIMEOUT_SECONDS):
                media = await provider.edit_image(prompt, size, image, mask)
        except TimeoutError as exc:
            raise ProviderError(
                "generation_timeout", "局部重绘超时，请缩小选区后重试", retryable=True
            ) from exc

        data = media.data
        if data is None and media.path is not None:
            data = await asyncio.to_thread(media.path.read_bytes)
        if data is None:
            raise ProviderError("empty_result", "供应商未返回图片数据", status=502)
        # 供应商返回的是请求尺寸；按选区原始尺寸缩回去再落库。
        if out_width and out_height:
            with Image.open(BytesIO(data)) as picture:
                current_size = picture.size
            if current_size != (out_width, out_height):
                data = _resize_image(data, out_width, out_height, mask=False)

        stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
        return await asyncio.to_thread(
            self.upload_service.save_generated,
            conversation_id=conversation_id,
            kind="image",
            name=f"generated-inpaint-{stamp}.png",
            mime="image/png",
            data=data,
            source_path=None,
        )

    def state(self, job_id: str) -> GenerationJobState:
        """返回任务状态快照；任务不存在或已被清理时返回 404。"""
        job = self._jobs.get(job_id)
        if job is None:
            raise ProviderError("job_not_found", "生成任务不存在或已过期", status=404)
        return job.to_state()

    async def cancel(self, job_id: str) -> None:
        """取消任务：标记状态并中断后台协程；终态任务直接返回。"""
        job = self._jobs.get(job_id)
        if job is None:
            raise ProviderError("job_not_found", "生成任务不存在或已过期", status=404)
        if job.status in _TERMINAL:
            return
        job.cancelled = True
        if job.task is not None and not job.task.done():
            job.task.cancel()
        job.status = "cancelled"
        job.message = "已取消"
        job.finished_at = time.time()

    async def shutdown(self) -> None:
        """取消并等待所有运行中的任务，供应用退出时调用。"""
        tasks = [
            job.task
            for job in self._jobs.values()
            if job.task is not None and not job.task.done()
        ]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    # -------------------------------------------------------------------- run

    async def _run(self, job: GenerationJob) -> None:
        """后台执行一次生成并维护任务状态。

        无论成功、失败、取消都会进入 finally，清理临时文件并写入结束时间；
        用户可见错误只暴露结构化信息，堆栈仅进日志。
        """
        request = job.request
        provider = job.provider
        media: GenerationMedia | None = None
        temp_path: Path | None = None
        started = time.monotonic()
        try:
            assert provider is not None
            job.status = "running"
            job.progress = 5
            job.message = "排队中"

            # 图片是单次调用；视频需要创建 → 轮询 → 下载。
            if request.kind == "image":
                job.progress = 20
                job.message = "生成中"
                media = await provider.generate_image(request.prompt, request.size)
                if time.monotonic() - started > IMAGE_TIMEOUT_SECONDS:
                    raise ProviderError("generation_timeout", "图片生成超时，请重试")
            else:
                media = await self._run_video(job, provider, started)

            # 记录临时文件路径，finally 中统一删除。
            if media.path is not None:
                temp_path = media.path
            job.progress = 90
            job.message = "保存中"
            name = self._artifact_name(request.kind, media)
            attachment = await asyncio.to_thread(
                self.upload_service.save_generated,
                conversation_id=request.conversation_id,
                kind=request.kind,
                name=name,
                mime=media.mime,
                data=media.data,
                source_path=media.path,
            )
            # 保存期间可能收到取消：不再把结果标记为成功。
            if job.cancelled:
                raise asyncio.CancelledError
            job.attachment = attachment
            job.status = "succeeded"
            job.progress = 100
            job.message = None
        except asyncio.CancelledError:
            job.status = "cancelled"
            job.message = "已取消"
        except ProviderError as exc:
            job.status = "failed"
            job.message = None
            job.error = GenerationError(
                code=exc.code, message=exc.message, retryable=exc.retryable
            )
        except Exception:
            logger.exception(
                "generation job %s failed (kind=%s)", job.id, request.kind
            )
            job.status = "failed"
            job.message = None
            job.error = GenerationError(
                code="generation_failed",
                message="生成失败，请稍后重试",
                retryable=True,
            )
        finally:
            job.finished_at = time.time()
            # 清理下载得到的临时媒体；文件可能已被 upload_service 移动或消费。
            if temp_path is not None:
                try:
                    temp_path.unlink(missing_ok=True)
                except OSError:
                    logger.warning("failed to remove temp media file")

    async def _run_video(
        self,
        job: GenerationJob,
        provider: BaseGenerationProvider,
        started: float,
    ) -> GenerationMedia:
        """执行视频的三步流程：创建作业 → 轮询直到结束 → 下载文件。

        进度只增不减（`max`），避免供应商返回的进度抖动让界面倒退；
        未完成时最多显示 88%，把 90–100 留给下载与保存阶段。
        """
        request = job.request
        remote = await provider.create_video(
            request.prompt, request.size, request.duration_seconds
        )
        job.progress = 10
        job.message = "排队中"
        while True:
            if job.cancelled:
                raise asyncio.CancelledError
            elapsed = time.monotonic() - started
            if elapsed > VIDEO_TIMEOUT_SECONDS:
                raise ProviderError(
                    "generation_timeout",
                    "视频生成超过 30 分钟仍未完成，请稍后重试",
                    retryable=True,
                )
            poll = await provider.poll_video(remote)
            job.progress = max(job.progress, min(88, poll.progress))
            job.message = poll.message
            if poll.failed:
                raise ProviderError(
                    "generation_failed",
                    poll.error or "视频生成失败",
                    retryable=True,
                )
            if poll.done:
                # 轮询可能带回临时下载地址，写回作业句柄供下载步骤使用。
                if poll.download_url:
                    remote = VideoJob(
                        remote_id=remote.remote_id,
                        operation=remote.operation,
                        download_url=poll.download_url,
                        extra=remote.extra,
                    )
                break
            await asyncio.sleep(VIDEO_POLL_INTERVAL)

        job.progress = 90
        job.message = "下载结果"
        return await provider.download_video(remote)

    # ---------------------------------------------------------------- helpers

    @staticmethod
    def _validate(request: GenerationRequest) -> None:
        """校验提示词与尺寸/时长，把非法参数挡在创建任务之前。"""
        if not request.prompt.strip():
            raise ProviderError("empty_prompt", "请输入生成提示词", status=400)
        if request.kind == "image":
            if request.size is not None and request.size not in _IMAGE_SIZES:
                raise ProviderError("invalid_size", "不支持的图片尺寸", status=400)
            return
        if request.size is not None and request.size not in _VIDEO_SIZES:
            raise ProviderError("invalid_size", "不支持的视频比例", status=400)
        if (
            request.duration_seconds is not None
            and request.duration_seconds not in _VIDEO_DURATIONS
        ):
            raise ProviderError("invalid_duration", "不支持的视频时长", status=400)

    @staticmethod
    def _artifact_name(kind: str, media: GenerationMedia) -> str:
        """按时间戳生成可读的产物文件名，扩展名以实际媒体为准。"""
        stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
        suffix = media.suffix if media.suffix.startswith(".") else f".{media.suffix}"
        label = "image" if kind == "image" else "video"
        return f"generated-{label}-{stamp}{suffix or '.bin'}"

    def _prune(self) -> None:
        """移除超过保留期的已结束任务，限制内存占用。"""
        cutoff = time.time() - JOB_RETENTION_SECONDS
        stale = [
            job_id
            for job_id, job in self._jobs.items()
            if job.finished_at is not None and job.finished_at < cutoff
        ]
        for job_id in stale:
            self._jobs.pop(job_id, None)
