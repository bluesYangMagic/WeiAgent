"""结构化日志与敏感信息脱敏。

侧车日志输出为单行 JSON，便于主进程收集。
所有消息与堆栈在写出前都会经过 `scrub`，确保密钥、Bearer Token
与用户主目录路径不会进入日志文件。
"""

from __future__ import annotations

import json
import logging
import re
import sys
from contextvars import ContextVar
from datetime import UTC, datetime

# 当前请求 ID；由 RequestIdMiddleware 在每个请求内设置，默认 "-"。
request_id_var: ContextVar[str] = ContextVar("request_id", default="-")

# 需要脱敏的敏感片段：常见密钥格式、Bearer 头、密钥字段与 macOS 用户目录。
_SECRET_PATTERNS = [
    re.compile(r"(sk-[A-Za-z0-9_\-]{8,})"),
    re.compile(r"(Bearer\s+)[A-Za-z0-9._\-]{8,}", re.IGNORECASE),
    re.compile(r"((?:api[_-]?key|x-api-key|authorization)\"?\s*[:=]\s*\"?)[^\s\",}]+", re.IGNORECASE),
    re.compile(r"(/Users/)[^/\s]+"),
]


def scrub(text: str) -> str:
    """把敏感内容替换为 `***`，保留可辨识的前缀。"""
    scrubbed = text
    for pattern in _SECRET_PATTERNS:
        if pattern.groups == 1:
            scrubbed = pattern.sub(r"\1***", scrubbed)
        else:
            scrubbed = pattern.sub(r"\1***", scrubbed)
    return scrubbed


class JsonFormatter(logging.Formatter):
    """把日志记录格式化为单行 JSON，并附带 requestId。"""

    def format(self, record: logging.LogRecord) -> str:
        """输出包含时间、级别、请求 ID 与脱敏消息的单行 JSON。"""
        payload = {
            "ts": datetime.now(UTC).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "requestId": request_id_var.get(),
            "message": scrub(record.getMessage()),
        }
        # 异常堆栈同样脱敏，避免上游报错信息泄漏密钥。
        if record.exc_info:
            payload["exception"] = scrub(self.formatException(record.exc_info))
        return json.dumps(payload, ensure_ascii=False)


def setup_logging(level: str = "INFO") -> None:
    """重置根日志器为 JSON 输出，并压低 HTTP 客户端噪音。

    重复调用是安全的（会先清空已有 handler），因此测试与开发热重载都能使用。
    """
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(level.upper())
    # httpx/httpcore 的 DEBUG 日志会包含请求头，统一压到 WARNING。
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
