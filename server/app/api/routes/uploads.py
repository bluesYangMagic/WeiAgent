"""附件上传与孤儿清理路由。

上传只负责把文件安全落盘并生成元数据；真正的多模态预处理
（图片压缩、文档抽取、视频抽帧）在使用时由聊天服务按需执行。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, File, Form, UploadFile

from app.api.deps import get_upload_service
from app.schemas.upload import PruneRequest
from app.services.upload_service import UploadService

router = APIRouter(prefix="/v1/uploads", tags=["uploads"])


# POST /v1/uploads：接收 multipart 文件并返回附件元数据。
@router.post("")
async def upload(
    file: UploadFile = File(...),
    conversation_id: str = Form(...),
    kind: str = Form(...),
    service: UploadService = Depends(get_upload_service),
) -> dict[str, object]:
    meta = await service.create(file, conversation_id=conversation_id, kind=kind)
    return meta.wire()


# POST /v1/uploads/prune：删除已无消息引用的旧上传文件。
# 侧车没有消息表，因此由主进程先提供仍被引用的附件 ID 集合。
@router.post("/prune")
async def prune(
    payload: PruneRequest,
    service: UploadService = Depends(get_upload_service),
) -> dict[str, int]:
    removed = service.cleanup_orphans(keep=set(payload.keep))
    return {"removed": removed}
