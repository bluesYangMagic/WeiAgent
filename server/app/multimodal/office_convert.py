"""旧版 Office 格式的尽力转换。

只有本地服务（侧车）会调用外部转换器，渲染进程从不执行；
每次调用都传参数列表（不经 shell）并设置超时。失败返回 None，
由上层给出可操作的提示，而不是把原始文件字节丢给模型。
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
from pathlib import Path

# 单个外部转换进程的超时（秒），防止卡死在异常文件上。
TIMEOUT_SECONDS = 30

# LibreOffice 在 macOS / Windows 的常见安装位置；不在 PATH 时的兜底。
_SOFFICE_CANDIDATES = (
    Path("/Applications/LibreOffice.app/Contents/MacOS/soffice"),
    Path(r"C:\Program Files\LibreOffice\program\soffice.exe"),
    Path(r"C:\Program Files (x86)\LibreOffice\program\soffice.exe"),
)


def find_soffice() -> str | None:
    """定位 LibreOffice 可执行文件；优先 PATH，其次常见安装目录。"""
    found = shutil.which("soffice") or shutil.which("libreoffice")
    if found:
        return found
    for candidate in _SOFFICE_CANDIDATES:
        if candidate.exists():
            return str(candidate)
    return None


def _find_textutil() -> str | None:
    """macOS 自带的 textutil，可转换 RTF/Word 等格式。"""
    candidate = Path("/usr/bin/textutil")
    return str(candidate) if candidate.exists() else None


def _run(command: list[str]) -> subprocess.CompletedProcess[bytes] | None:
    """执行外部命令并捕获输出；启动失败或超时返回 None。"""
    try:
        return subprocess.run(
            command, capture_output=True, timeout=TIMEOUT_SECONDS, check=False
        )
    except (OSError, subprocess.SubprocessError):
        return None


def convert_with_soffice(source: Path, target: str, outdir: Path) -> Path | None:
    """把 `source` 转换为 `target` 格式（如 ``pptx``），输出到 `outdir`。

    使用独立的临时用户配置目录，避免与正在运行的 LibreOffice 实例冲突；
    成功后按扩展名查找输出文件并返回。
    """
    binary = find_soffice()
    if binary is None:
        return None
    profile = outdir / "profile"
    result = _run(
        [
            binary,
            "--headless",
            "--norestore",
            "--invisible",
            f"-env:UserInstallation={profile.as_uri()}",
            "--convert-to",
            target,
            "--outdir",
            str(outdir),
            str(source),
        ]
    )
    if result is None or result.returncode != 0:
        return None
    # 目标可能带过滤器参数（如 "txt:Text"），扩展名取冒号前的部分。
    extension = target.split(":", 1)[0]
    expected = outdir / f"{source.stem}.{extension}"
    if expected.exists():
        return expected
    # 文件名被转换器改写时，退而取第一个同扩展名文件。
    matches = sorted(outdir.glob(f"*.{extension}"))
    return matches[0] if matches else None


def soffice_to_text(source: Path) -> str | None:
    """用 LibreOffice 把任意文档转成 UTF-8 文本；失败返回 None。"""
    with tempfile.TemporaryDirectory(prefix="weiagent-doc-") as tmp:
        converted = convert_with_soffice(source, "txt", Path(tmp))
        if converted is None:
            return None
        try:
            return converted.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None


def doc_to_text(path: Path) -> str | None:
    """按可用工具顺序抽取旧版 .doc 文本，全部失败时返回 None。

    顺序：textutil（macOS）→ antiword / catdoc → LibreOffice。
    """
    textutil = _find_textutil()
    if textutil is not None:
        result = _run(
            [textutil, "-convert", "txt", "-stdout", "-encoding", "UTF-8", str(path)]
        )
        if result is not None and result.returncode == 0:
            text = result.stdout.decode("utf-8", errors="replace")
            if text.strip():
                return text
    for tool in ("antiword", "catdoc"):
        binary = shutil.which(tool)
        if binary is None:
            continue
        result = _run([binary, str(path)])
        if result is not None and result.returncode == 0:
            text = result.stdout.decode("utf-8", errors="replace")
            if text.strip():
                return text
    return soffice_to_text(path)
