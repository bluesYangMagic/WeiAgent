"""附件存储与预处理。

每个附件的磁盘布局（`<uploads_dir>/<upload_id>/`）：
- `original.<ext>`：原始文件；
- `processed/`：图片归一化结果；
- `text.txt`：文档抽取的纯文本；
- `frames/`：视频抽帧图片；
- `meta.json`：写入 attach 的元数据（见 :meth:`UploadService.create`）。

安全边界：ID 必须是 32 位十六进制；所有读路径都经 `_safe_path` 校验，
拒绝跳出附件目录的相对路径。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import re
import shutil
import subprocess
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import UploadFile

from app.core.config import Settings
from app.core.errors import ProviderError
from app.core.limits import LIMIT_BY_KIND
from app.multimodal.document import DOCUMENT_MIMES, DocumentProcessingError, extract_text
from app.multimodal.image import ImageProcessingError, normalize_image
from app.multimodal.video import (
    VideoProcessingError,
    extract_frames,
    resolve_ffmpeg,
)
from app.providers.base import Frame, PreparedAttachment
from app.schemas.upload import UploadMeta

logger = logging.getLogger(__name__)

# 合法的附件 ID：32 位十六进制（uuid4().hex），同时防止路径穿越。
UPLOAD_ID_RE = re.compile(r"^[a-f0-9]{32}$")
# 读写文件的分块大小（1 MiB），压低内存峰值。
CHUNK_SIZE = 1024 * 1024
# 未被任何会话引用的附件保留天数。
ORPHAN_MAX_AGE_DAYS = 7
# 生成产物的落盘上限（与下载上限保持一致）。
GENERATED_LIMIT_BY_KIND = {
    "image": 50 * 1024 * 1024,
    "video": 500 * 1024 * 1024,
}
# 生成产物缺少可用扩展名时的回退映射。
_EXT_BY_MIME = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
}

# 扩展名 → MIME：浏览器给出的 content_type 常常缺失或不准，用文件名兜底。
_MIME_BY_SUFFIX = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".doc": "application/msword",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xls": "application/vnd.ms-excel",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".ppt": "application/vnd.ms-powerpoint",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".json": "application/json",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
}


def _clean_name(raw: str | None) -> str:
    """只保留文件名部分（去掉目录），并限制长度，防止路径注入。"""
    name = (raw or "upload").replace("\\", "/").split("/")[-1].strip()
    return name[:200] or "upload"


def _refine_mime(kind: str, mime: str, name: str) -> str:
    """当声明类型与附件种类不符时，用扩展名推断结果修正。"""
    guessed = _MIME_BY_SUFFIX.get(Path(name).suffix.lower(), "")
    if kind == "image" and not mime.startswith("image/"):
        return guessed if guessed.startswith("image/") else mime
    if kind == "video" and not mime.startswith("video/"):
        return guessed if guessed.startswith("video/") else mime
    if kind == "document" and mime not in DOCUMENT_MIMES:
        return guessed if guessed in DOCUMENT_MIMES else mime
    return mime


def _validate_kind(kind: str, mime: str) -> None:
    """确认 MIME 与附件种类匹配；不匹配时返回 400。"""
    if kind == "image" and not mime.startswith("image/"):
        raise ProviderError("invalid_mime", "该文件不是受支持的图片格式", status=400)
    if kind == "video" and not mime.startswith("video/"):
        raise ProviderError("invalid_mime", "该文件不是受支持的视频格式", status=400)
    if kind == "document" and mime not in DOCUMENT_MIMES:
        raise ProviderError(
            "invalid_mime",
            "该文件不是受支持的文档格式（PDF / DOCX / DOC / XLSX / XLS / PPTX / PPT / TXT / MD / CSV / JSON）",
            status=400,
        )


class UploadService:
    """附件的创建、预处理、读取与清理。"""

    def __init__(self, settings: Settings) -> None:
        """保存设置对象；附件根目录由 `settings.uploads_dir()` 决定。"""
        self.settings = settings

    # ---------------------------------------------------------------- create

    async def create(
        self, file: UploadFile, *, conversation_id: str, kind: str
    ) -> UploadMeta:
        """接收上传并完成落盘与预处理。

        流式写入并累计大小，超过种类上限立即中止；任何异常都会删除
        整个附件目录，保证不会留下半成品。
        """
        if kind not in LIMIT_BY_KIND:
            raise ProviderError("invalid_kind", f"不支持的附件类型：{kind}", status=400)
        if not conversation_id:
            raise ProviderError("invalid_conversation", "缺少会话 ID", status=400)

        name = _clean_name(file.filename)
        mime = _refine_mime(kind, file.content_type or "", name)
        _validate_kind(kind, mime)

        upload_id = uuid.uuid4().hex
        directory = self._directory(upload_id)
        directory.mkdir(parents=True, exist_ok=False)
        # 扩展名只接受简短的安全字符，其余情况不保留扩展名。
        suffix = Path(name).suffix.lower()
        if not re.fullmatch(r"\.[a-z0-9]{1,10}", suffix):
            suffix = ""
        original = directory / f"original{suffix}"

        limit = LIMIT_BY_KIND[kind]
        size = 0
        digest = hashlib.sha256()
        try:
            # 分块写入：同时限制大小并计算 sha256（用于去重与完整性）。
            with original.open("wb") as target:
                while True:
                    chunk = await file.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > limit:
                        raise ProviderError(
                            "file_too_large",
                            f"文件超过 {limit // (1024 * 1024)} MB 大小限制",
                            status=413,
                        )
                    digest.update(chunk)
                    target.write(chunk)
            if size == 0:
                raise ProviderError("empty_file", "上传的文件为空", status=400)

            # meta.json 结构（键名沿用 camelCase，直接对应渲染进程字段）：
            #   id / name / mime / size / kind / conversationId / createdAt / sha256
            #   —— 基本信息与会话归属；
            #   originalPath / normalizedPath / textPath / frames
            #   —— 相对于附件目录的路径，读取时必须经 _safe_path 校验；
            #   thumbnailDataUrl —— 内联缩略图；preprocessError —— 预处理警告。
            meta: dict[str, Any] = {
                "id": upload_id,
                "name": name,
                "mime": mime,
                "size": size,
                "kind": kind,
                "conversationId": conversation_id,
                "createdAt": datetime.now(UTC).isoformat(),
                "sha256": digest.hexdigest(),
                "originalPath": original.name,
                "normalizedPath": None,
                "textPath": None,
                "thumbnailDataUrl": None,
                "frames": [],
                "preprocessError": None,
            }
            # 预处理会调用阻塞的图像/文档/ffmpeg 逻辑，放到线程池执行。
            await asyncio.to_thread(self._preprocess, upload_id, meta)
            self._write_meta(upload_id, meta)
        except BaseException:
            # 任何失败（含取消）都清空目录，避免残留孤儿附件。
            shutil.rmtree(directory, ignore_errors=True)
            raise

        return UploadMeta(
            id=upload_id,
            name=name,
            mime=mime,
            size=size,
            kind=kind,
            thumbnail_data_url=meta.get("thumbnailDataUrl"),
            warning=meta.get("preprocessError"),
            created_at=meta["createdAt"],
        )

    def save_generated(
        self,
        *,
        conversation_id: str,
        kind: str,
        name: str,
        mime: str,
        data: bytes | None = None,
        source_path: Path | None = None,
    ) -> UploadMeta:
        """把供应商生成的图片/视频保存为普通附件。

        与上传不同，产物可能来自内存（`data`）或临时文件（`source_path`），
        上限使用生成专用的额度；图片走归一化流程，视频只生成封面图。
        """
        if kind not in GENERATED_LIMIT_BY_KIND:
            raise ProviderError("invalid_kind", f"不支持的生成类型：{kind}", status=400)
        if not conversation_id:
            raise ProviderError("invalid_conversation", "缺少会话 ID", status=400)
        if data is None and source_path is None:
            raise ProviderError("empty_file", "生成结果为空", status=400)

        clean = _clean_name(name)
        mime = _refine_mime(kind, (mime or "").split(";")[0].strip(), clean)
        _validate_kind(kind, mime)
        # 生成产物可能没有可用扩展名，此时按 MIME 补全文件名。
        suffix = Path(clean).suffix.lower()
        if not re.fullmatch(r"\.[a-z0-9]{1,10}", suffix):
            suffix = _EXT_BY_MIME.get(mime, ".bin")
            clean = f"{clean}{suffix}"

        upload_id = uuid.uuid4().hex
        directory = self._directory(upload_id)
        directory.mkdir(parents=True, exist_ok=False)
        original = directory / f"original{suffix}"
        limit = GENERATED_LIMIT_BY_KIND[kind]
        size = 0
        digest = hashlib.sha256()
        try:
            with original.open("wb") as target:
                # 两种来源：内存字节（图片）或临时文件（视频）。
                if data is not None:
                    size = len(data)
                    if size > limit:
                        raise ProviderError(
                            "file_too_large",
                            f"生成结果超过 {limit // (1024 * 1024)} MB 大小限制",
                            status=413,
                        )
                    digest.update(data)
                    target.write(data)
                else:
                    assert source_path is not None
                    with source_path.open("rb") as source:
                        while True:
                            chunk = source.read(CHUNK_SIZE)
                            if not chunk:
                                break
                            size += len(chunk)
                            if size > limit:
                                raise ProviderError(
                                    "file_too_large",
                                    f"生成结果超过 {limit // (1024 * 1024)} MB 大小限制",
                                    status=413,
                                )
                            digest.update(chunk)
                            target.write(chunk)
            if size == 0:
                raise ProviderError("empty_file", "生成结果为空", status=400)

            # 结构同上传附件，额外标记 source=generation 以便区分来源。
            meta: dict[str, Any] = {
                "id": upload_id,
                "name": clean,
                "mime": mime,
                "size": size,
                "kind": kind,
                "conversationId": conversation_id,
                "createdAt": datetime.now(UTC).isoformat(),
                "sha256": digest.hexdigest(),
                "source": "generation",
                "originalPath": original.name,
                "normalizedPath": None,
                "textPath": None,
                "thumbnailDataUrl": None,
                "frames": [],
                "preprocessError": None,
            }
            # 图片生成缩略图即可；视频只抽一张封面，不再做抽帧分析。
            if kind == "image":
                self._preprocess(upload_id, meta)
            else:
                self._make_video_poster(upload_id, meta)
            self._write_meta(upload_id, meta)
        except BaseException:
            shutil.rmtree(directory, ignore_errors=True)
            raise

        return UploadMeta(
            id=upload_id,
            name=clean,
            mime=mime,
            size=size,
            kind=kind,
            thumbnail_data_url=meta.get("thumbnailDataUrl"),
            warning=None,
            created_at=meta["createdAt"],
        )

    def _make_video_poster(self, upload_id: str, meta: dict[str, Any]) -> None:
        """用 ffmpeg 抽取首帧作为视频封面；失败时静默跳过。

        封面不是必需产物：没有 ffmpeg 或抽帧失败时，界面用默认图标，
        不应因此让生成结果保存失败。
        """
        ffmpeg = resolve_ffmpeg(self.settings.ffmpeg_path)
        if ffmpeg is None:
            return
        directory = self._directory(upload_id)
        original = directory / str(meta["originalPath"])
        out_dir = directory / "processed"
        out_dir.mkdir(parents=True, exist_ok=True)
        poster = out_dir / "poster.jpg"
        try:
            # 取首帧并缩放到宽度 ≤640，质量 3；-y 覆盖已有输出。
            result = subprocess.run(
                [
                    str(ffmpeg),
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-ss",
                    "0",
                    "-i",
                    str(original),
                    "-frames:v",
                    "1",
                    "-vf",
                    r"scale=min(640\,iw):-2",
                    "-q:v",
                    "3",
                    str(poster),
                ],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return
        if result.returncode != 0 or not poster.exists():
            return
        try:
            encoded = base64.b64encode(poster.read_bytes()).decode("ascii")
        except OSError:
            return
        meta["posterPath"] = str(poster.relative_to(directory))
        meta["thumbnailDataUrl"] = f"data:image/jpeg;base64,{encoded}"

    def _preprocess(self, upload_id: str, meta: dict[str, Any]) -> None:
        """按附件种类准备模型真正需要的输入。

        - 图片：归一化为 JPEG（统一尺寸/色彩），生成缩略图；
        - 文档：抽取纯文本，失败只记 warning，不阻止上传；
        - 视频：抽帧供不支持原生视频的模型使用，ffmpeg 缺失时记 warning。
        """
        directory = self._directory(upload_id)
        original = directory / str(meta["originalPath"])
        kind = str(meta["kind"])

        # 图片：解码失败属于用户输入问题，直接拒绝上传。
        if kind == "image":
            try:
                normalized, thumb = normalize_image(original, directory / "processed")
            except ImageProcessingError as exc:
                raise ProviderError("image_processing_failed", str(exc), status=400) from exc
            meta["normalizedPath"] = str(normalized.relative_to(directory))
            meta["thumbnailDataUrl"] = thumb
            return

        # 文档：抽取失败时保留原件，由适配器在需要时降级为占位文本。
        if kind == "document":
            try:
                text = extract_text(original, str(meta["mime"]))
                text_path = directory / "text.txt"
                text_path.write_text(text, encoding="utf-8")
                meta["textPath"] = text_path.name
            except DocumentProcessingError as exc:
                # 解析器给出的原因通常已经足够具体；统一加前缀便于界面识别。
                reason = str(exc)
                meta["preprocessError"] = (
                    reason if reason.startswith("文档解析失败：") else f"文档解析失败：{reason}"
                )
            except Exception as exc:
                logger.exception("document extraction failed")
                meta["preprocessError"] = f"文档解析失败：{exc}"
            return

        # 视频：ffmpeg 缺失时不报错，只提示用户可改用支持原生视频的模型。
        if kind == "video":
            ffmpeg = resolve_ffmpeg(self.settings.ffmpeg_path)
            if ffmpeg is None:
                meta["preprocessError"] = (
                    "未找到 ffmpeg，无法抽帧；支持原生视频的 Gemini 可直接读取。"
                )
                return
            try:
                frames = extract_frames(ffmpeg, original, directory / "frames")
                meta["frames"] = [
                    {
                        "file": str(frame.path.relative_to(directory)),
                        "timestamp": frame.timestamp,
                    }
                    for frame in frames
                ]
            except VideoProcessingError as exc:
                meta["preprocessError"] = str(exc)
            except Exception as exc:
                logger.exception("video frame extraction failed")
                meta["preprocessError"] = f"视频处理失败：{exc}"

    # ----------------------------------------------------------------- load

    def load_prepared(self, upload_id: str, conversation_id: str) -> PreparedAttachment:
        """加载附件供发送给模型使用。

        除 ID 合法性外还校验会话归属，避免跨会话引用他人的附件。
        """
        meta = self._read_meta(upload_id)
        if meta.get("conversationId") != conversation_id:
            raise ProviderError("attachment_not_found", "附件不存在或已被清理", status=404)
        return self._build_prepared(meta)

    def _build_prepared(self, meta: dict[str, Any]) -> PreparedAttachment:
        """把 meta.json 还原为适配器可用的附件对象。

        原文件必须存在；缺失的抽帧/归一化产物会被跳过（可能已被清理），
        由能力门禁决定最终是否可用。
        """
        directory = self._directory(str(meta["id"]))
        original = self._safe_path(directory, str(meta.get("originalPath") or ""))
        if not original.exists():
            raise ProviderError("attachment_not_found", "附件文件已丢失，请重新上传", status=404)
        normalized = meta.get("normalizedPath")
        text_path = meta.get("textPath")
        frames: list[Frame] = []
        for item in meta.get("frames") or []:
            path = self._safe_path(directory, str(item.get("file") or ""))
            if path and path.exists():
                frames.append(Frame(path=path, timestamp=float(item.get("timestamp") or 0)))
        return PreparedAttachment(
            id=str(meta["id"]),
            kind=str(meta["kind"]),
            name=str(meta["name"]),
            mime=str(meta["mime"]),
            size=int(meta["size"]),
            original_path=original,
            normalized_path=self._safe_path(directory, normalized) if normalized else None,
            text_path=self._safe_path(directory, text_path) if text_path else None,
            frames=frames,
            thumbnail_data_url=meta.get("thumbnailDataUrl"),
            preprocess_error=meta.get("preprocessError"),
        )

    def _read_meta(self, upload_id: str) -> dict[str, Any]:
        """读取并解析 meta.json；ID 非法、缺失或损坏统一按 404 处理。"""
        if not UPLOAD_ID_RE.fullmatch(upload_id):
            raise ProviderError("attachment_not_found", "附件不存在或已被清理", status=404)
        meta_path = self._directory(upload_id) / "meta.json"
        if not meta_path.exists():
            raise ProviderError("attachment_not_found", "附件不存在或已被清理", status=404)
        try:
            return json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ProviderError(
                "attachment_not_found", "附件元数据损坏，请重新上传", status=404
            ) from exc

    # --------------------------------------------------------------- helpers

    def _directory(self, upload_id: str) -> Path:
        """附件根目录下的单附件目录（调用方需保证 ID 已校验）。"""
        return self.settings.uploads_dir() / upload_id

    def _safe_path(self, directory: Path, relative: str) -> Path:
        """解析相对路径并确认仍在附件目录内（防路径穿越）。"""
        candidate = (directory / relative).resolve()
        root = directory.resolve()
        if not candidate.is_relative_to(root):
            raise ProviderError("attachment_not_found", "附件路径无效", status=404)
        return candidate

    def _write_meta(self, upload_id: str, meta: dict[str, Any]) -> None:
        """原子写入 meta.json：先写临时文件再替换，避免读到半截 JSON。"""
        directory = self._directory(upload_id)
        target = directory / "meta.json"
        temp = directory / "meta.json.tmp"
        temp.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        temp.replace(target)

    # -------------------------------------------------------------- cleanup

    def cleanup_orphans(
        self, max_age_days: int = ORPHAN_MAX_AGE_DAYS, keep: set[str] | None = None
    ) -> int:
        """删除超过保留期且未被引用的附件目录，返回删除数量。

        `keep` 由调用方传入当前会话仍引用的 ID，避免误删。
        无法确定创建时间的目录会被保留（宁可少删）。
        """
        root = self.settings.uploads_dir()
        if not root.exists():
            return 0
        cutoff = datetime.now(UTC) - timedelta(days=max_age_days)
        removed = 0
        for entry in root.iterdir():
            if not entry.is_dir() or not UPLOAD_ID_RE.fullmatch(entry.name):
                continue
            if keep and entry.name in keep:
                continue
            created = self._created_at(entry)
            if created is None or created >= cutoff:
                continue
            shutil.rmtree(entry, ignore_errors=True)
            removed += 1
        if removed:
            logger.info("cleaned up %s orphaned uploads", removed)
        return removed

    @staticmethod
    def _created_at(directory: Path) -> datetime | None:
        """读取附件创建时间；meta 损坏时退回文件系统修改时间。"""
        meta_path = directory / "meta.json"
        try:
            raw = json.loads(meta_path.read_text(encoding="utf-8")).get("createdAt")
            parsed = datetime.fromisoformat(str(raw))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=UTC)
            return parsed
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            try:
                return datetime.fromtimestamp(directory.stat().st_mtime, tz=UTC)
            except OSError:
                return None
