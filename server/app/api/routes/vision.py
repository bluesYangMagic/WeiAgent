"""视觉比对路由。

主进程在「设计稿 ↔ 代码预览」校验时把两张 PNG 提交到这里，
由用户配置的视觉模型给出差异结论。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, File, Form, UploadFile

from app.api.deps import (
    get_capability_service,
    get_key_service,
    get_proxy,
    get_usage_service,
)
from app.schemas.vision import VisionCompareResult
from app.services.capability_service import CapabilityService
from app.services.key_service import KeyService
from app.services.usage_service import UsageService
from app.services.vision_compare import compare_images, describe_visual

router = APIRouter(prefix="/v1/vision", tags=["vision"])


# POST /v1/vision/describe：对单张图片做描述/检查（画布自检）。
@router.post("/describe", response_model=VisionCompareResult)
async def describe(
    image: UploadFile = File(...),
    provider_id: str = Form(...),
    model: str = Form(...),
    instruction: str = Form(default="", max_length=4000),
    proxy: str | None = Depends(get_proxy),
    key_service: KeyService = Depends(get_key_service),
    capability_service: CapabilityService = Depends(get_capability_service),
    usage_service: UsageService = Depends(get_usage_service),
) -> VisionCompareResult:
    text = await describe_visual(
        provider_id=provider_id,
        model=model,
        instruction=instruction,
        image=await image.read(),
        proxy=proxy,
        key_service=key_service,
        capability_service=capability_service,
        usage_service=usage_service,
    )
    return VisionCompareResult(text=text)


# POST /v1/vision/compare：比对设计目标与实现预览。
@router.post("/compare", response_model=VisionCompareResult)
async def compare(
    image_a: UploadFile = File(...),
    image_b: UploadFile = File(...),
    provider_id: str = Form(...),
    model: str = Form(...),
    instruction: str = Form(default="", max_length=4000),
    proxy: str | None = Depends(get_proxy),
    key_service: KeyService = Depends(get_key_service),
    capability_service: CapabilityService = Depends(get_capability_service),
    usage_service: UsageService = Depends(get_usage_service),
) -> VisionCompareResult:
    text = await compare_images(
        provider_id=provider_id,
        model=model,
        instruction=instruction,
        image_a=await image_a.read(),
        image_b=await image_b.read(),
        proxy=proxy,
        key_service=key_service,
        capability_service=capability_service,
        usage_service=usage_service,
    )
    return VisionCompareResult(text=text)
