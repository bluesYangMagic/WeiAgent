"""图片/视频生成路由。

生成任务由 `GenerationService` 异步执行：创建接口立即返回 jobId，
主进程按固定间隔轮询状态，并可在需要时取消。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, File, Form, Response, UploadFile

from app.api.deps import get_generation_service, get_proxy
from app.schemas.generation import (
    GenerationJobCreated,
    GenerationJobState,
    GenerationRequest,
)
from app.schemas.upload import UploadMeta
from app.services.generation_service import GenerationService

router = APIRouter(prefix="/v1/generation", tags=["generation"])


# POST /v1/generation/jobs：创建任务并返回作业 ID。
@router.post("/jobs", response_model=GenerationJobCreated)
async def create_job(
    body: GenerationRequest,
    proxy: str | None = Depends(get_proxy),
    service: GenerationService = Depends(get_generation_service),
) -> GenerationJobCreated:
    job_id = await service.submit(body, proxy)
    return GenerationJobCreated(job_id=job_id)


# GET /v1/generation/jobs/{id}：查询作业状态与结果。
@router.get("/jobs/{job_id}", response_model=GenerationJobState)
def get_job(
    job_id: str,
    service: GenerationService = Depends(get_generation_service),
) -> GenerationJobState:
    return service.state(job_id)


# POST /v1/generation/inpaint：基于蒙版做一次同步局部重绘并返回附件。
@router.post("/inpaint", response_model=UploadMeta)
async def inpaint(
    image: UploadFile = File(...),
    mask: UploadFile = File(...),
    prompt: str = Form(..., max_length=4000),
    provider_id: str = Form(...),
    model: str = Form(...),
    conversation_id: str = Form(...),
    size: str | None = Form(default=None),
    out_width: int | None = Form(default=None),
    out_height: int | None = Form(default=None),
    proxy: str | None = Depends(get_proxy),
    service: GenerationService = Depends(get_generation_service),
) -> UploadMeta:
    return await service.inpaint(
        provider_id=provider_id,
        model=model,
        prompt=prompt,
        image=await image.read(),
        mask=await mask.read(),
        conversation_id=conversation_id,
        size=size,
        out_width=out_width,
        out_height=out_height,
        proxy=proxy,
    )


# POST /v1/generation/jobs/{id}/cancel：请求取消作业。
@router.post("/jobs/{job_id}/cancel", status_code=204)
async def cancel_job(
    job_id: str,
    service: GenerationService = Depends(get_generation_service),
) -> Response:
    await service.cancel(job_id)
    return Response(status_code=204)
