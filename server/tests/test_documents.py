from __future__ import annotations

import subprocess
import sys
import types
from pathlib import Path

import pytest
from openpyxl import Workbook
from pptx import Presentation
from pptx.util import Inches

from app.multimodal import document, office_convert
from app.multimodal.document import (
    DOC_MIME,
    DOCUMENT_MIMES,
    PPT_MIME,
    PPTX_MIME,
    XLS_MIME,
    XLSX_MIME,
    DocumentProcessingError,
    extract_text,
)


def write_xlsx(path: Path) -> None:
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "名单"
    sheet.append(["姓名", "年龄"])
    sheet.append(["张三", 30])
    workbook.save(path)


def write_pptx(path: Path) -> None:
    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[6])
    box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
    box.text_frame.text = "季度总结"
    table = slide.shapes.add_table(2, 2, Inches(1), Inches(2.5), Inches(4), Inches(1))
    table.table.cell(0, 0).text = "指标"
    table.table.cell(0, 1).text = "数值"
    table.table.cell(1, 0).text = "营收"
    table.table.cell(1, 1).text = "120"
    presentation.save(path)


def test_plain_text_formats_read_as_utf8_or_gb18030(tmp_path: Path) -> None:
    csv_path = tmp_path / "data.csv"
    csv_path.write_text("城市,人口\n上海,2487", encoding="utf-8")
    assert extract_text(csv_path, "text/csv") == "城市,人口\n上海,2487"

    json_path = tmp_path / "data.json"
    json_path.write_text('{"name": "WeiAgent"}', encoding="utf-8")
    assert extract_text(json_path, "application/json") == '{"name": "WeiAgent"}'

    md_path = tmp_path / "notes.md"
    md_path.write_bytes("# 标题\n正文".encode("gb18030"))
    assert extract_text(md_path, "text/markdown") == "# 标题\n正文"


def test_xlsx_rows_are_flattened(tmp_path: Path) -> None:
    path = tmp_path / "book.xlsx"
    write_xlsx(path)

    text = extract_text(path, XLSX_MIME)

    assert "姓名 | 年龄" in text
    assert "张三 | 30" in text


def test_empty_workbook_reports_a_clear_error(tmp_path: Path) -> None:
    path = tmp_path / "empty.xlsx"
    Workbook().save(path)

    with pytest.raises(DocumentProcessingError, match="没有可提取的文本"):
        extract_text(path, XLSX_MIME)


def test_pptx_collects_text_boxes_and_tables(tmp_path: Path) -> None:
    path = tmp_path / "deck.pptx"
    write_pptx(path)

    text = extract_text(path, PPTX_MIME)

    assert "季度总结" in text
    assert "指标 | 数值" in text
    assert "营收 | 120" in text


def test_xls_rows_are_read_with_xlrd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class Sheet:
        nrows = 2

        def row_values(self, index: int) -> list[object]:
            return [["姓名", "年龄"], ["李四", 22]][index]

    class Book:
        def sheets(self) -> list[Sheet]:
            return [Sheet()]

    fake = types.SimpleNamespace(open_workbook=lambda path: Book())
    monkeypatch.setitem(sys.modules, "xlrd", fake)

    path = tmp_path / "legacy.xls"
    path.write_bytes(b"not a real xls")

    text = extract_text(path, XLS_MIME)

    assert "姓名 | 年龄" in text
    assert "李四 | 22" in text


def test_legacy_doc_uses_textutil(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "old.doc"
    path.write_bytes(b"fake")
    calls: list[list[str]] = []

    def fake_run(command: list[str]) -> subprocess.CompletedProcess[bytes]:
        calls.append(command)
        return subprocess.CompletedProcess(command, 0, stdout="旧文档正文".encode())

    monkeypatch.setattr(office_convert, "_find_textutil", lambda: "/usr/bin/textutil")
    monkeypatch.setattr(office_convert, "_run", fake_run)

    assert extract_text(path, DOC_MIME) == "旧文档正文"
    assert calls[0][1:3] == ["-convert", "txt"]


def test_legacy_doc_without_converters_asks_for_docx(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "old.doc"
    path.write_bytes(b"fake")

    monkeypatch.setattr(office_convert, "_find_textutil", lambda: None)
    monkeypatch.setattr(office_convert.shutil, "which", lambda name: None)
    monkeypatch.setattr(office_convert, "find_soffice", lambda: None)

    with pytest.raises(DocumentProcessingError, match="另存为 .docx"):
        extract_text(path, DOC_MIME)


def test_legacy_ppt_is_converted_then_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "old.ppt"
    source.write_bytes(b"fake")

    def fake_convert(path: Path, target: str, outdir: Path) -> Path:
        assert path == source
        assert target == "pptx"
        converted = outdir / "old.pptx"
        write_pptx(converted)
        return converted

    monkeypatch.setattr(document, "convert_with_soffice", fake_convert)

    assert "季度总结" in extract_text(source, PPT_MIME)


def test_legacy_ppt_without_libreoffice_asks_for_pptx(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "old.ppt"
    source.write_bytes(b"fake")

    monkeypatch.setattr(document, "convert_with_soffice", lambda *args: None)

    with pytest.raises(DocumentProcessingError, match="另存为 .pptx"):
        extract_text(source, PPT_MIME)


def test_document_mimes_accept_office_formats_and_reject_archives() -> None:
    for mime in (XLSX_MIME, PPTX_MIME, DOC_MIME, XLS_MIME, PPT_MIME):
        assert mime in DOCUMENT_MIMES
    assert "application/zip" not in DOCUMENT_MIMES
    assert "application/x-msdownload" not in DOCUMENT_MIMES
