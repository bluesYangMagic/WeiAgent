"""API 边界的模型基类。

Python 内部使用 snake_case，跨进程传输使用 camelCase：
`CamelModel` 通过别名生成器自动完成转换，`wire()` / `wire_json()`
始终按别名序列化，并省略值为 None 的字段。
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict


def to_camel(value: str) -> str:
    """把 snake_case 字段名转换为 camelCase 别名。"""
    head, *tail = value.split("_")
    return head + "".join(part.title() for part in tail)


# API 边界模型：Python 侧 snake_case，线上 camelCase。
class CamelModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")

    def wire(self) -> dict[str, Any]:
        """按线上别名导出字典，并去掉 None 字段。"""
        return self.model_dump(by_alias=True, exclude_none=True)

    def wire_json(self) -> str:
        """按线上别名导出 JSON 字符串，并去掉 None 字段。"""
        return self.model_dump_json(by_alias=True, exclude_none=True)
