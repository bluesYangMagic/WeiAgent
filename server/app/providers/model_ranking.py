"""模型列表的轻量排序。

供应商通常按字母序返回模型，生成/嵌入模型会排在聊天模型前面。这里只做
一件事：把可聊天的模型稳定地排到前面，其余保持供应商原始顺序。真正的
“默认模型打分”在前端 `shared/lib/model.ts` 中完成，避免两套评分漂移。
"""

from __future__ import annotations

from app.schemas.provider import ModelInfo

# 明确不是聊天模型的 ID 特征（嵌入、语音、审核、生成）。
_NON_CHAT_MARKERS = (
    "embed",
    "whisper",
    "tts",
    "moderation",
    "rerank",
    "dall-e",
    "gpt-image",
    "imagen",
    "sora",
    "veo",
    "seedream",
    "flux",
    "stable-diffusion",
    "sdxl",
    "kolors",
    "wanx",
    "image-preview",
)


def is_chat_model(model: ModelInfo) -> bool:
    """判断模型能否参与对话。

    能力列表为空时视为未知，保留为候选；只有能力明确表明“只生成、不聊天”
    时才排除。
    """
    key = model.id.lower().removeprefix("models/")
    if any(marker in key for marker in _NON_CHAT_MARKERS):
        return False
    tags = set(model.capabilities)
    if tags and "text" not in tags and tags & {"image-gen", "video-gen"}:
        return False
    return True


def sort_models(models: list[ModelInfo]) -> list[ModelInfo]:
    """聊天模型优先，同组内保持原顺序（Python 排序是稳定的）。"""
    return sorted(models, key=lambda model: 0 if is_chat_model(model) else 1)
