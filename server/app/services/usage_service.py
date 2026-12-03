"""用量记录：把每次请求的 token 消耗写入本地统计表。

用量属于旁路功能：任何写入失败都只记录日志，绝不打断正在进行的聊天。
"""

from __future__ import annotations

import logging

from app.db.models import UsageEvent
from app.db.session import get_session_factory

logger = logging.getLogger(__name__)


class UsageService:
    """写入 token 用量的轻量服务。"""

    def record(
        self, provider_id: str, model: str, input_tokens: int, output_tokens: int
    ) -> None:
        """记录一次请求的输入/输出 token。

        两者都为 0 时不落库（供应商未返回用量，避免产生无意义的空行）；
        负数会被夹到 0，异常只记日志不外抛。
        """
        if not input_tokens and not output_tokens:
            return
        try:
            with get_session_factory()() as session:
                session.add(
                    UsageEvent(
                        provider_id=provider_id,
                        model=model,
                        input_tokens=max(0, input_tokens),
                        output_tokens=max(0, output_tokens),
                    )
                )
                session.commit()
        except Exception:  # 用量记录绝不能导致聊天失败
            logger.exception("failed to record usage event")
