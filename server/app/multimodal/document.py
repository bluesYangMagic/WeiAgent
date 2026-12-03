"""文档文本抽取：把各类文档转成纯文本供模型阅读。

支持 PDF、DOCX/DOC、XLSX/XLS、PPTX/PPT，以及纯文本类格式。
所有解析都在字符预算（:data:`MAX_DOCUMENT_CHARS`）内提前停止，
避免超大表格或演示文稿撑爆内存与上下文。
"""

from __future__ import annotations

import tempfile
from collections.abc import Iterable
from pathlib import Path

from app.core.limits import MAX_DOCUMENT_CHARS
from app.multimodal.office_convert import convert_with_soffice, doc_to_text

# 各文档格式的 MIME 常量；键名与解析分支一一对应。
PDF_MIME = "application/pdf"
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
DOC_MIME = "application/msword"
XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
XLS_MIME = "application/vnd.ms-excel"
PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
PPT_MIME = "application/vnd.ms-powerpoint"
# 纯文本类格式：直接按编码解码，不做结构化解析。
PLAIN_TEXT_MIMES = {
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "text/x-markdown",
}
# 所有受支持的文档 MIME，供上传校验使用。
DOCUMENT_MIMES = {
    PDF_MIME,
    DOCX_MIME,
    DOC_MIME,
    XLSX_MIME,
    XLS_MIME,
    PPTX_MIME,
    PPT_MIME,
} | PLAIN_TEXT_MIMES

# 最多解析的 PDF 页数：超过部分通常超出上下文价值，还会拖慢解析。
MAX_PDF_PAGES = 500


class DocumentProcessingError(RuntimeError):
    """文档无法解析；由上传服务转为预处理警告或 400 响应。"""


def _truncate(text: str) -> str:
    """按字符预算截断，并附上明确提示说明结果不完整。"""
    if len(text) <= MAX_DOCUMENT_CHARS:
        return text
    return text[:MAX_DOCUMENT_CHARS] + "\n\n（文档过长，已截断）"


class _TextBuilder:
    """按行累积文本，并在达到字符预算时停止。

    表格和演示文稿可能任意大；在循环内部停止，避免把整个工作簿
    物化进内存。
    """

    def __init__(self) -> None:
        """初始化缓冲区；`full` 表示预算已用尽。"""
        self._chunks: list[str] = []
        self._total = 0
        self.full = False

    def add(self, text: str) -> None:
        """追加一段文本（去空白）；预算用尽后调用为空操作。"""
        if self.full:
            return
        text = text.strip()
        if not text:
            return
        remaining = MAX_DOCUMENT_CHARS - self._total
        if remaining <= 0:
            self.full = True
            return
        self._chunks.append(text[:remaining])
        self._total += len(text)
        if self._total >= MAX_DOCUMENT_CHARS:
            self.full = True

    def add_row(self, cells: Iterable[object]) -> None:
        """把表格行用 ` | ` 连接后追加；空行直接跳过。"""
        values = [
            str(value).strip()
            for value in cells
            if value is not None and str(value).strip()
        ]
        if values:
            self.add(" | ".join(values))

    def text(self) -> str:
        """返回累积结果的拼接文本。"""
        return "\n".join(self._chunks)


def _read_pdf(path: Path) -> str:
    """抽取 PDF 文本；逐页容错，跳过无法解析或空白的页面。

    扫描件没有文本层时会抛出可读错误，提示用户改用可复制文本的 PDF。
    """
    from pypdf import PdfReader

    try:
        reader = PdfReader(str(path))
    except Exception as exc:
        raise DocumentProcessingError(f"无法读取 PDF：{exc}") from exc
    if reader.is_encrypted:
        raise DocumentProcessingError("PDF 已加密，无法提取文本")
    # 单页解析失败不影响整体：继续处理其余页面。
    chunks: list[str] = []
    total = 0
    for page in reader.pages[:MAX_PDF_PAGES]:
        try:
            text = page.extract_text() or ""
        except Exception:
            continue
        if not text.strip():
            continue
        chunks.append(text.strip())
        total += len(text)
        if total >= MAX_DOCUMENT_CHARS:
            break
    if not chunks:
        raise DocumentProcessingError("该 PDF 没有可提取的文本（可能是扫描件）")
    return "\n\n".join(chunks)


def _read_docx(path: Path) -> str:
    """抽取 DOCX 的段落与表格文本，按行拼接。"""
    from docx import Document

    try:
        document = Document(str(path))
    except Exception as exc:
        raise DocumentProcessingError(f"无法读取 DOCX：{exc}") from exc

    chunks: list[str] = [paragraph.text for paragraph in document.paragraphs if paragraph.text.strip()]
    for table in document.tables:
        for row in table.rows:
            cells = [cell.text.strip() for cell in row.cells if cell.text.strip()]
            if cells:
                chunks.append(" | ".join(cells))
    if not chunks:
        raise DocumentProcessingError("该 DOCX 没有可提取的文本")
    return "\n".join(chunks)


def _read_legacy_doc(path: Path) -> str:
    """读取旧版 .doc：优先尝试本地解析，不支持时提示另存为 .docx。"""
    text = doc_to_text(path)
    if text is None:
        raise DocumentProcessingError("暂不支持解析旧版 .doc，请另存为 .docx 后重试")
    if not text.strip():
        raise DocumentProcessingError("该 DOC 没有可提取的文本")
    return text


def _read_xlsx(path: Path) -> str:
    """以只读、仅取值模式读取 XLSX，逐行追加并在预算用尽时停止。"""
    try:
        from openpyxl import load_workbook
    except ImportError as exc:  # pragma: no cover - dependency is bundled
        raise DocumentProcessingError(
            "缺少 XLSX 解析组件，请将文件另存为 CSV 后重试"
        ) from exc

    try:
        workbook = load_workbook(str(path), read_only=True, data_only=True)
    except Exception as exc:
        raise DocumentProcessingError(f"无法读取 XLSX：{exc}") from exc

    builder = _TextBuilder()
    try:
        # 逐工作表、逐行追加；预算用尽立即跳出。
        for sheet in workbook.worksheets:
            if builder.full:
                break
            for row in sheet.iter_rows(values_only=True):
                builder.add_row(row)
                if builder.full:
                    break
    finally:
        workbook.close()
    if not builder.text():
        raise DocumentProcessingError("该表格没有可提取的文本")
    return builder.text()


def _read_xls(path: Path) -> str:
    """读取旧版 XLS，同样按字符预算逐行累积。"""
    try:
        import xlrd
    except ImportError as exc:  # pragma: no cover - dependency is bundled
        raise DocumentProcessingError(
            "缺少 XLS 解析组件，请将文件另存为 XLSX 或 CSV 后重试"
        ) from exc

    try:
        book = xlrd.open_workbook(str(path))
    except Exception as exc:
        raise DocumentProcessingError(f"无法读取 XLS：{exc}") from exc

    builder = _TextBuilder()
    for sheet in book.sheets():
        if builder.full:
            break
        for index in range(sheet.nrows):
            builder.add_row(sheet.row_values(index))
            if builder.full:
                break
    if not builder.text():
        raise DocumentProcessingError("该表格没有可提取的文本")
    return builder.text()


def _read_pptx(path: Path) -> str:
    """抽取 PPTX 每页的文本框与表格内容。"""
    try:
        from pptx import Presentation
    except ImportError as exc:  # pragma: no cover - dependency is bundled
        raise DocumentProcessingError(
            "缺少 PPTX 解析组件，请将文件另存为 PDF 后重试"
        ) from exc

    try:
        presentation = Presentation(str(path))
    except Exception as exc:
        raise DocumentProcessingError(f"无法读取 PPTX：{exc}") from exc

    builder = _TextBuilder()
    for slide in presentation.slides:
        if builder.full:
            break
        # 形状可能是文本框、表格或图片占位符，只处理有文本的两种。
        for shape in slide.shapes:
            if getattr(shape, "has_text_frame", False):
                builder.add(shape.text_frame.text)
            if getattr(shape, "has_table", False):
                for row in shape.table.rows:
                    builder.add_row(cell.text for cell in row.cells)
                    if builder.full:
                        break
            if builder.full:
                break
    if not builder.text():
        raise DocumentProcessingError("该演示文稿没有可提取的文本")
    return builder.text()


def _read_legacy_ppt(path: Path) -> str:
    """旧版 .ppt 先用 LibreOffice 转成 .pptx，再复用 PPTX 解析。"""
    with tempfile.TemporaryDirectory(prefix="weiagent-ppt-") as tmp:
        converted = convert_with_soffice(path, "pptx", Path(tmp))
        if converted is None:
            raise DocumentProcessingError("暂不支持解析旧版 .ppt，请另存为 .pptx 后重试")
        return _read_pptx(converted)


def _read_plain(path: Path) -> str:
    """按 UTF-8 → GB18030 顺序尝试解码，最后用替换字符兜底。"""
    raw = path.read_bytes()
    for encoding in ("utf-8", "gb18030"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def extract_text(path: Path, mime: str) -> str:
    """按 MIME 选择解析器并返回截断后的纯文本。

    未知 MIME 按纯文本处理（上传层已限制可用类型）。
    """
    if mime == PDF_MIME:
        text = _read_pdf(path)
    elif mime == DOCX_MIME:
        text = _read_docx(path)
    elif mime == DOC_MIME:
        text = _read_legacy_doc(path)
    elif mime == XLSX_MIME:
        text = _read_xlsx(path)
    elif mime == XLS_MIME:
        text = _read_xls(path)
    elif mime == PPTX_MIME:
        text = _read_pptx(path)
    elif mime == PPT_MIME:
        text = _read_legacy_ppt(path)
    else:
        text = _read_plain(path)
    return _truncate(text.strip())
