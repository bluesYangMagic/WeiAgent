"""内置供应商注册表与模型能力推断。

新增供应商只需在这里登记 `ProviderMeta`；适配器类型决定使用哪个实现。
能力推断仅依据模型 ID 的特征词——它是启发式规则，因此：
- 只有明确命中“纯文本”特征时才标记 `text-only`；
- 未知模型不加任何负面标记，交由供应商实际裁决。
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ProviderMeta:
    """供应商的静态元数据（不包含密钥或用户配置）。"""

    # 供应商标识。
    id: str
    # 界面展示名。
    label: str
    # 使用的适配器类型。
    adapter: str
    # 内置默认端点；为空表示必须由用户填写。
    default_base_url: str | None
    # 是否必须配置密钥（本地服务为 False）。
    requires_key: bool = True


# 所有内置供应商；键与主进程/前端的 providerId 保持一致。
PROVIDERS: dict[str, ProviderMeta] = {
    "openai": ProviderMeta(
        id="openai",
        label="OpenAI",
        adapter="openai",
        default_base_url="https://api.openai.com/v1",
    ),
    "anthropic": ProviderMeta(
        id="anthropic",
        label="Anthropic",
        adapter="anthropic",
        default_base_url="https://api.anthropic.com/v1",
    ),
    "gemini": ProviderMeta(
        id="gemini",
        label="Google Gemini",
        adapter="gemini",
        default_base_url="https://generativelanguage.googleapis.com/v1beta",
    ),
    "deepseek": ProviderMeta(
        id="deepseek",
        label="DeepSeek",
        adapter="openai-compatible",
        default_base_url="https://api.deepseek.com/v1",
    ),
    "qwen": ProviderMeta(
        id="qwen",
        label="通义千问（DashScope）",
        adapter="openai-compatible",
        default_base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
    ),
    "moonshot": ProviderMeta(
        id="moonshot",
        label="Moonshot / Kimi",
        adapter="openai-compatible",
        default_base_url="https://api.moonshot.cn/v1",
    ),
    "zhipu": ProviderMeta(
        id="zhipu",
        label="智谱 GLM",
        adapter="openai-compatible",
        default_base_url="https://open.bigmodel.cn/api/paas/v4",
    ),
    "openrouter": ProviderMeta(
        id="openrouter",
        label="OpenRouter",
        adapter="openai-compatible",
        default_base_url="https://openrouter.ai/api/v1",
    ),
    "ollama": ProviderMeta(
        id="ollama",
        label="Ollama（本地）",
        adapter="openai-compatible",
        default_base_url="http://127.0.0.1:11434/v1",
        requires_key=False,
    ),
    "custom": ProviderMeta(
        id="custom",
        label="自定义（OpenAI 兼容）",
        adapter="openai-compatible",
        default_base_url=None,
    ),
}

# 明确的纯文本模型特征（嵌入、语音、审核、纯对话模型等）。
_TEXT_ONLY_MARKERS = (
    "embed",
    "whisper",
    "tts",
    "moderation",
    "deepseek-coder",
    "deepseek-chat",
    "deepseek-reasoner",
    "text-",
)

# 图片生成模型特征。
_IMAGE_GENERATION_MARKERS = (
    "dall-e",
    "gpt-image",
    "imagen",
    "seedream",
    "cogview",
    "flux",
    "stable-diffusion",
    "sdxl",
    "kolors",
    "wanx",
    "qwen-image",
    "image-preview",
)

# 视频生成模型特征。
_VIDEO_GENERATION_MARKERS = (
    "sora",
    "veo",
    "seedance",
    "kling",
    "hailuo",
    "minimax-video",
    "pika",
    "runway",
    "t2v",
    "i2v",
)

# 视觉输入模型特征。
_VISION_MARKERS = (
    "gpt-4o",
    "gpt-4.1",
    "gpt-5",
    "o1",
    "o3",
    "o4",
    "vision",
    "vl",
    "glm-4v",
    "llava",
    "pixtral",
    "internvl",
    "minicpm-v",
    "grok-2-vision",
    "grok-3",
    "grok-4",
    "glm-4.5v",
    "glm-4.6v",
    "kimi-vl",
    "qvq",
    "step-1v",
    "llama-4",
    "gemma-3",
    "minicpm-o",
    # 中转服务（OpenRouter / 自定义网关）会用原生 ID 暴露 Anthropic 与
    # Gemini 模型，因此这两个系列也要匹配。
    "claude-",
    "gemini-",
)

# 推理模型特征。
_REASONING_MARKERS = (
    "reasoner",
    "reasoning",
    "thinking",
    "r1",
    "qwq",
    "qvq",
    "glm-z1",
    "kimi-k2-thinking",
    "o1",
    "o3",
    "o4",
    "gpt-5",
    "gemini-2.5",
    "gemini-3",
    "claude-opus-4",
    "claude-sonnet-4",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-haiku-5",
    "claude-fable-5",
)


def infer_capabilities(provider_id: str, model_id: str) -> list[str]:
    """根据供应商与模型 ID 推断能力列表。

    规则要点：
    1. 命中纯文本特征时，最多只能得到 `text` + `text-only`；
    2. 只做生成的模型（Imagen/Veo 等）直接返回生成能力，不参与聊天；
    3. Gemini 的 `gemini-*-image` 同时能读图与生成图片，属于多模态模型；
    4. 能力列表按字母序返回，保证输出稳定。
    """
    # Gemini 的 /models 会返回 `models/gemini-...`；统一去掉前缀后再匹配特征，
    # 否则同一模型会因来源不同得到不同能力。
    model = model_id.lower().removeprefix("models/")
    text_only = any(marker in model for marker in _TEXT_ONLY_MARKERS)

    generation: set[str] = set()
    if any(marker in model for marker in _IMAGE_GENERATION_MARKERS):
        generation.add("image-gen")
    if provider_id == "gemini" and "gemini" in model and "image" in model:
        # Gemini 原生图片模型（gemini-*-image）既能读图也能生成图片。
        generation.add("image-gen")
    if any(marker in model for marker in _VIDEO_GENERATION_MARKERS):
        generation.add("video-gen")

    # Gemini 的 `gemini-*-image` 同时理解与生成图片；而 Imagen/Veo
    # 只提供生成端点，不能用于聊天。
    multimodal_generation = (
        provider_id == "gemini" and "gemini" in model and "image" in model
    )
    if generation and not multimodal_generation:
        return sorted(generation)

    capabilities = {"text"}
    vision = False if text_only else (
        any(marker in model for marker in _VISION_MARKERS)
        or provider_id in ("anthropic", "gemini")
    )
    if vision:
        capabilities.add("vision")
    if provider_id == "gemini" and "gemini" in model and not text_only:
        capabilities.add("video-native")
    if vision:
        # 有视觉能力的模型通常也能通过抽帧理解视频。
        capabilities.add("video-frames")
    if any(marker in model for marker in _REASONING_MARKERS):
        capabilities.add("reasoning")
    if not text_only:
        capabilities.add("tools")
    if text_only:
        # 只有明确特征才能证明模型是纯文本；缺少视觉/视频标签的模型
        # 可能只是尚未识别（新发布、自定义 ID），不能据此判为“不支持”。
        # 不变量：text-only 与 vision/video/tools 互斥。
        capabilities.add("text-only")
    capabilities |= generation
    return sorted(capabilities)


def get_meta(provider_id: str) -> ProviderMeta:
    """按 ID 取出供应商元数据；未知 ID 抛出 `KeyError`。"""
    meta = PROVIDERS.get(provider_id)
    if meta is None:
        raise KeyError(provider_id)
    return meta
