from __future__ import annotations

import io
from pathlib import Path

import pytest
from fastapi import UploadFile
from PIL import Image
from starlette.datastructures import Headers

from app.core.errors import ProviderError
from app.services import upload_service as upload_module
from app.services.upload_service import UploadService


def upload_file(data: bytes, name: str, mime: str) -> UploadFile:
    return UploadFile(
        file=io.BytesIO(data),
        filename=name,
        headers=Headers({"content-type": mime}),
    )


def png_bytes() -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (64, 48), (12, 34, 56)).save(buffer, format="PNG")
    return buffer.getvalue()


async def test_image_upload_normalizes_and_creates_thumbnail(settings) -> None:
    service = UploadService(settings)
    meta = await service.create(
        upload_file(png_bytes(), "cat.png", "image/png"),
        conversation_id="conversation-1",
        kind="image",
    )

    assert meta.kind == "image"
    assert meta.name == "cat.png"
    assert meta.thumbnail_data_url is not None
    assert meta.thumbnail_data_url.startswith("data:image/jpeg;base64,")

    directory = settings.uploads_dir() / meta.id
    assert (directory / "meta.json").exists()
    normalized = directory / "processed" / "normalized.jpg"
    assert normalized.exists()

    prepared = service.load_prepared(meta.id, "conversation-1")
    assert prepared.normalized_path == normalized
    assert prepared.preprocess_error is None


async def test_document_upload_extracts_text(settings) -> None:
    service = UploadService(settings)
    meta = await service.create(
        upload_file("你好 WeiAgent".encode(), "notes.txt", "text/plain"),
        conversation_id="conversation-1",
        kind="document",
    )

    prepared = service.load_prepared(meta.id, "conversation-1")
    assert prepared.read_text() == "你好 WeiAgent"


async def test_xlsx_upload_extracts_sheet_text(settings, tmp_path: Path) -> None:
    from openpyxl import Workbook

    workbook = Workbook()
    workbook.active.append(["城市", "人口"])
    workbook.active.append(["上海", 2487])
    path = tmp_path / "data.xlsx"
    workbook.save(path)

    service = UploadService(settings)
    meta = await service.create(
        upload_file(
            path.read_bytes(),
            "data.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ),
        conversation_id="conversation-1",
        kind="document",
    )

    assert meta.warning is None
    prepared = service.load_prepared(meta.id, "conversation-1")
    assert prepared.text_path is not None
    assert "上海 | 2487" in prepared.read_text()


async def test_document_parse_failure_keeps_reason_for_the_model(settings) -> None:
    service = UploadService(settings)
    meta = await service.create(
        upload_file(
            b"not a real docx",
            "broken.docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
        conversation_id="conversation-1",
        kind="document",
    )

    assert meta.warning is not None
    assert meta.warning.startswith("文档解析失败：")
    prepared = service.load_prepared(meta.id, "conversation-1")
    assert prepared.preprocess_error == meta.warning
    # The placeholder carries the reason once, not the duplicated prefix.
    text = prepared.document_text()
    assert text.startswith("（文档解析失败：")
    assert text.count("文档解析失败") == 1


def test_document_text_placeholder_without_a_file(tmp_path: Path) -> None:
    from app.providers.base import PreparedAttachment

    item = PreparedAttachment(
        id="a" * 32,
        kind="document",
        name="missing.txt",
        mime="text/plain",
        size=0,
        original_path=tmp_path / "missing.txt",
    )
    assert item.document_text() == "（未提取到文本内容）"


async def test_unsupported_document_mime_lists_all_formats(settings) -> None:
    service = UploadService(settings)

    with pytest.raises(ProviderError) as error:
        await service.create(
            upload_file(b"PK\x03\x04", "archive.zip", "application/zip"),
            conversation_id="conversation-1",
            kind="document",
        )

    assert error.value.code == "invalid_mime"
    assert "XLSX" in error.value.message
    assert "PPTX" in error.value.message


async def test_oversized_upload_is_rejected_and_cleaned_up(
    settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setitem(upload_module.LIMIT_BY_KIND, "document", 5)
    service = UploadService(settings)

    with pytest.raises(ProviderError) as error:
        await service.create(
            upload_file(b"0123456789", "big.txt", "text/plain"),
            conversation_id="conversation-1",
            kind="document",
        )

    assert error.value.code == "file_too_large"
    assert error.value.status == 413
    assert list(settings.uploads_dir().iterdir()) == []


async def test_upload_requires_valid_kind(settings) -> None:
    service = UploadService(settings)
    with pytest.raises(ProviderError) as error:
        await service.create(
            upload_file(b"abc", "a.txt", "text/plain"),
            conversation_id="conversation-1",
            kind="spreadsheet",
        )
    assert error.value.code == "invalid_kind"


async def test_mime_is_refined_from_extension(settings) -> None:
    service = UploadService(settings)
    meta = await service.create(
        upload_file(png_bytes(), "photo.png", "application/octet-stream"),
        conversation_id="conversation-1",
        kind="image",
    )
    assert meta.mime == "image/png"


async def test_attachment_belongs_to_conversation(settings) -> None:
    service = UploadService(settings)
    meta = await service.create(
        upload_file(b"hello", "a.txt", "text/plain"),
        conversation_id="conversation-1",
        kind="document",
    )
    with pytest.raises(ProviderError) as error:
        service.load_prepared(meta.id, "conversation-2")
    assert error.value.code == "attachment_not_found"


async def test_empty_file_is_rejected(settings) -> None:
    service = UploadService(settings)
    with pytest.raises(ProviderError) as error:
        await service.create(
            upload_file(b"", "empty.txt", "text/plain"),
            conversation_id="conversation-1",
            kind="document",
        )
    assert error.value.code == "empty_file"


async def test_cleanup_removes_only_old_uploads(settings) -> None:
    service = UploadService(settings)
    meta = await service.create(
        upload_file(b"hello", "a.txt", "text/plain"),
        conversation_id="conversation-1",
        kind="document",
    )

    assert service.cleanup_orphans(max_age_days=7) == 0
    assert (settings.uploads_dir() / meta.id).exists()
    # Referenced attachments are never pruned, however old they are.
    assert service.cleanup_orphans(max_age_days=-1, keep={meta.id}) == 0
    assert (settings.uploads_dir() / meta.id).exists()
    assert service.cleanup_orphans(max_age_days=-1) == 1
    assert list(settings.uploads_dir().iterdir()) == []
