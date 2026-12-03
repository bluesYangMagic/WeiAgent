/**
 * 模型 ID 的解析、相似度匹配与错误识别。
 *
 * 用户在供应商页可以手动输入模型 ID；这些函数用于把输入对齐到真实 ID、
 * 在请求失败时给出候选替换，并判断错误是否属于“模型不存在”一类。
 */
import type { MessageError } from '../domain/message'
import type { Capability, ModelInfo, ProviderInfo } from '../domain/provider'

/** 匹配方式：按 ID 精确/忽略大小写命中、按展示名命中，或未命中。 */
export type ModelMatch = 'id' | 'label' | 'none'

/** 解析结果：最终使用的 ID 与匹配方式。 */
export interface ModelResolution {
  /** 归一化后应发送的模型 ID；未命中时保留用户原始输入。 */
  id: string
  /** 命中方式。 */
  matched: ModelMatch
}

/**
 * 把手动输入的模型名对齐到已知 ID。
 *
 * 未知值原样返回：自定义/中转端点完全可能暴露 `/models` 中不存在的 ID，
 * 因此这里不做猜测，只做安全的规范化。
 */
export function resolveModelId(raw: string, models: readonly ModelInfo[]): ModelResolution {
  const value = raw.trim()
  if (!value) return { id: '', matched: 'none' }

  const exact = models.find((model) => model.id === value)
  if (exact) return { id: exact.id, matched: 'id' }

  const lower = value.toLowerCase()
  const byId = models.find((model) => model.id.toLowerCase() === lower)
  if (byId) return { id: byId.id, matched: 'id' }

  const byLabel = models.find((model) => {
    const label = model.label?.trim().toLowerCase()
    return Boolean(label) && label === lower
  })
  if (byLabel) return { id: byLabel.id, matched: 'label' }

  return { id: value, matched: 'none' }
}

/** 生成用于相似度比较的键：NFKC 归一、转小写、只保留字母与数字，使中文与标点变体可比。 */
export function normalizeModelKey(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/** 标准 Levenshtein 编辑距离，滚动一维数组以节省内存。 */
function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (!a) return b.length
  if (!b) return a.length

  let previous: number[] = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i += 1) {
    const current: number[] = [i]
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
      const insertion = (current[j - 1] ?? 0) + 1
      const deletion = (previous[j] ?? 0) + 1
      current[j] = Math.min(substitution, insertion, deletion)
    }
    previous = current
  }
  return previous[b.length] ?? 0
}

/** 归一化后的相似度，取值 0–1，1 表示完全相同。 */
function similarity(target: string, candidate: string): number {
  if (!target || !candidate) return 0
  return 1 - editDistance(target, candidate) / Math.max(target.length, candidate.length)
}

/** 判断 `id` 是否以完整词元出现在 `haystack` 中（`flash` 不会匹配 `flasher`）。 */
function mentionsModelId(haystack: string, id: string): boolean {
  const token = id.toLowerCase()
  if (token.length < 3) return false

  let from = 0
  while (from <= haystack.length - token.length) {
    const index = haystack.indexOf(token, from)
    if (index === -1) return false
    const before = index > 0 ? (haystack[index - 1] ?? '') : ''
    const after = index + token.length < haystack.length ? (haystack[index + token.length] ?? '') : ''
    const boundary = (char: string): boolean => !char || !/[\p{L}\p{N}]/u.test(char)
    if (boundary(before) && boundary(after)) return true
    from = index + 1
  }
  return false
}

/** 模型建议的排序参数。 */
export interface SuggestModelOptions {
  /** 最多返回几个候选，默认 3。 */
  limit?: number
  /** 供应商的错误文本；其中逐字提到的 ID 最可信。 */
  errorText?: string
  /** 模糊匹配的最低相似度（0–1），默认 0.6。 */
  threshold?: number
}

/**
 * 为失败的请求排序候选模型 ID。
 *
 * 供应商在错误信息里点名的 ID 排在最前（DeepSeek/OpenAI 通常会列出可用模型）；
 * 只有相似度足够高的模糊匹配才会追加，避免自定义 ID 产生无关建议。
 */
export function suggestModelIds(
  raw: string,
  models: readonly ModelInfo[],
  options: SuggestModelOptions = {}
): string[] {
  if (models.length === 0) return []

  const limit = Math.max(1, options.limit ?? 3)
  const threshold = options.threshold ?? 0.6
  const trimmed = raw.trim()
  const excluded = new Set<string>(trimmed ? [trimmed.toLowerCase()] : [])
  const picked: string[] = []

  // 去重、去自指、不超过 limit 的统一入口。
  const push = (id: string): void => {
    if (!id || picked.length >= limit) return
    const key = id.toLowerCase()
    if (excluded.has(key)) return
    if (picked.some((item) => item.toLowerCase() === key)) return
    picked.push(id)
  }

  if (options.errorText) {
    const haystack = options.errorText.toLowerCase()
    for (const model of models) {
      if (mentionsModelId(haystack, model.id)) push(model.id)
    }
  }

  const target = normalizeModelKey(trimmed)
  if (target) {
    const ranked = models
      .map((model) => ({
        id: model.id,
        score: Math.max(
          similarity(target, normalizeModelKey(model.id)),
          similarity(target, normalizeModelKey(model.label ?? ''))
        )
      }))
      .filter((entry) => entry.score >= threshold)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    for (const entry of ranked) push(entry.id)
  }

  return picked
}

/** 明确不是聊天模型的 ID 特征：嵌入、语音、审核与生成模型。 */
const NON_CHAT_MARKERS = [
  'embed',
  'whisper',
  'tts',
  'moderation',
  'rerank',
  'dall-e',
  'gpt-image',
  'imagen',
  'seedream',
  'cogview',
  'flux',
  'stable-diffusion',
  'sdxl',
  'kolors',
  'wanx',
  'qwen-image',
  'image-preview',
  'sora',
  'veo',
  'seedance',
  'kling',
  'hailuo',
  'minimax-video',
  'pika',
  'runway',
  't2v',
  'i2v'
]

/** 主流通用模型家族；命中说明模型适合作为默认对话模型。 */
const GENERAL_MARKERS = [
  'gpt-4',
  'gpt-5',
  'claude',
  'gemini',
  'deepseek',
  'qwen',
  'kimi',
  'glm',
  'llama',
  'mistral',
  'grok',
  'doubao',
  'ernie',
  'hunyuan',
  'minimax'
]

/** 同一家族中偏“高能力”的命名；只做小幅加分，避免默认选中超贵型号。 */
const CAPABLE_MARKERS = ['pro', 'opus', 'sonnet', 'max', 'plus', 'ultra']

/** 同一家族中偏“轻量/快速”的命名，作为默认模型时降权。 */
const SMALL_MARKERS = ['mini', 'lite', 'flash', 'nano', 'small', 'tiny', 'haiku']

/** 预览/实验版本不适合作为默认模型。 */
const UNSTABLE_MARKERS = ['preview', 'experimental', 'beta', 'deprecated', 'nightly', 'alpha']

/**
 * 判断模型能否参与聊天。
 *
 * 生成/嵌入/语音模型通常也能出现在 `/models` 里，但把它们设为默认对话模型
 * 会直接失败；这里按 ID 特征与能力标签双重过滤。能力为空的模型视为未知，
 * 保留为候选，避免误杀自定义端点。
 */
export function isChatModel(model: ModelInfo): boolean {
  const id = model.id.toLowerCase()
  if (NON_CHAT_MARKERS.some((marker) => id.includes(marker))) return false

  const tags = model.capabilities ?? []
  // 只声明生成能力、没有 text 的模型不参与对话；Gemini 图片模型同时有 text，
  // 会保留为候选。
  if (
    tags.length > 0 &&
    !tags.includes('text') &&
    (tags.includes('image-gen') || tags.includes('video-gen'))
  ) {
    return false
  }
  return true
}

/**
 * 为默认模型打分；分数越高越适合作为“开箱即用”的对话模型。
 *
 * 顺序偏好：多模态 > 主流家族 > 推理能力 > 高能力命名；
 * 轻量版本、生成模型、预览版本降权。同分时保留供应商原始顺序。
 */
export function scoreDefaultModel(model: ModelInfo): number {
  if (!isChatModel(model)) return -1000

  const id = model.id.toLowerCase()
  const tags = model.capabilities ?? []
  let score = 0
  if (tags.includes('vision')) score += 50
  if (GENERAL_MARKERS.some((marker) => id.includes(marker))) score += 40
  if (tags.includes('reasoning')) score += 10
  if (CAPABLE_MARKERS.some((marker) => id.includes(marker))) score += 10
  if (SMALL_MARKERS.some((marker) => id.includes(marker))) score -= 20
  if (tags.includes('image-gen') || tags.includes('video-gen')) score -= 25
  if (UNSTABLE_MARKERS.some((marker) => id.includes(marker))) score -= 30
  return score
}

/**
 * 在供应商的模型列表里挑选默认模型。
 *
 * 只返回聊天模型；全部都是生成模型时返回 null，让调用方回退到手动选择。
 */
export function pickDefaultModel(
  provider: Pick<ProviderInfo, 'models'>
): ModelInfo | null {
  let best: ModelInfo | null = null
  let bestScore = -Infinity
  for (const model of provider.models) {
    const score = scoreDefaultModel(model)
    // 严格大于：同分时保留列表里靠前的模型，排序保持稳定。
    if (score > bestScore) {
      best = model
      bestScore = score
    }
  }
  return bestScore > -1000 ? best : null
}

/**
 * 从模型显示名（优先）或 ID 中解析版本号。
 *
 * 只接受 1–2 位的 major / minor，返回 `major + minor / 100` 以便直接比较：
 * `4.1` → 4.01、`4` → 4。无法判断（规格数字、日期编号、无版本）返回 null。
 */
export function modelVersion(model: Pick<ModelInfo, 'id' | 'label'>): number | null {
  const text = (model.label?.trim() || model.id).toLowerCase()
  const match = text.match(/(?:^|[^0-9])v?(\d{1,2})(?:[.-](\d{1,2}))?(?=[^0-9]|$)/)
  if (!match) return null

  const major = Number(match[1])
  // 24、2024 这类数字通常是日期/编号，不是模型版本。
  if (major > 12) return null

  // 72b、32k、405m 是参数量/上下文规格，不是版本号。
  const tail = text.slice((match.index ?? 0) + match[0].length)
  if (/^[bkm]/i.test(tail)) return null

  const minor = match[2] ? Number(match[2]) : 0
  return major + minor / 100
}

/** 解析参数规模（如 `70b` / `405B`）；无法判断返回 null。 */
export function modelSize(model: Pick<ModelInfo, 'id' | 'label'>): number | null {
  const text = `${model.id} ${model.label ?? ''}`.toLowerCase()
  const match = text.match(/(\d{1,4})\s*b(?![a-z0-9])/)
  if (!match) return null
  const size = Number(match[1])
  return Number.isFinite(size) ? size : null
}

/**
 * 把模型归并到同一家族，用于限制版本升级范围。
 *
 * `gpt-5` / `gpt-4o` → `gpt`，`deepseek-*` → `deepseek`；
 * 未知模型返回 null，绝不跨家族比较版本。
 */
export function modelFamily(model: Pick<ModelInfo, 'id' | 'label'>): string | null {
  const key = (model.id.toLowerCase().replace(/^models\//, '').split('/').pop() ?? '').trim()
  const haystack = `${key} ${(model.label ?? '').toLowerCase()}`
  for (const marker of GENERAL_MARKERS) {
    if (!haystack.includes(marker)) continue
    return marker.replace(/[-_]?\d.*$/, '')
  }
  if (/^o\d/.test(key)) return 'o'
  return null
}

/** 自动升级不能静默丢失的关键能力；与文字能力不同，这些能力是用户明确依赖的。 */
const PROTECTED_CAPABILITIES: readonly Capability[] = [
  'vision',
  'pdf',
  'image-gen',
  'video-gen'
]

/**
 * 判断候选模型是否覆盖当前模型的关键能力。
 *
 * 手动标记的能力同样受保护：自动升级不应把用户显式配置的视觉/生成能力
 * 静默换成另一个模型。若候选无法覆盖，调用方应保留当前模型，而不是把
 * 标记复制到候选上（复制会谎称候选也支持）。
 */
function coversCapabilities(current: ModelInfo, candidate: ModelInfo): boolean {
  // 只要求候选覆盖当前模型确实具备的能力；未知能力不强行要求。
  const required: Capability[] = (['text', 'tools'] as const).filter((tag) =>
    current.capabilities.includes(tag)
  )
  for (const tag of PROTECTED_CAPABILITIES) {
    if (current.capabilities.includes(tag)) required.push(tag)
  }

  // 视频能力是两种读取模式的 OR 关系；任一满足即可。
  const currentHasVideo = current.capabilities.some(
    (tag) => tag === 'video-native' || tag === 'video-frames'
  )
  const candidateHasVideo = candidate.capabilities.some(
    (tag) => tag === 'video-native' || tag === 'video-frames'
  )
  if (currentHasVideo && !candidateHasVideo) return false

  return required.every((tag) => candidate.capabilities.includes(tag))
}

/**
 * 判断候选是否属于“高能力档位 → 轻量档位”的降级。
 *
 * 仅阻止 Pro/Opus/Max… 被 Flash/Mini/Haiku… 自动替换；高能力 → 普通、
 * 普通 → 轻量、轻量 → 轻量仍允许，避免把整个自动升级功能变死。
 */
function isTierDowngrade(currentName: string, candidateName: string): boolean {
  const currentCapable = CAPABLE_MARKERS.some((marker) => currentName.includes(marker))
  const currentSmall = SMALL_MARKERS.some((marker) => currentName.includes(marker))
  const candidateCapable = CAPABLE_MARKERS.some((marker) => candidateName.includes(marker))
  const candidateSmall = SMALL_MARKERS.some((marker) => candidateName.includes(marker))
  return currentCapable && !currentSmall && candidateSmall && !candidateCapable
}

/**
 * 判断能否从 `current` 安全升级到 `candidate`。
 *
 * 自动升级只在同家族、版本更高、非预览版、档位不降且能力不降级时发生；
 * 这是为了避免“版本号更大但更小/更弱”的模型被误选。
 */
function safeUpgrade(
  current: ModelInfo | null,
  candidate: ModelInfo | null
): ModelInfo | null {
  if (!current || !candidate || current.id === candidate.id) return null
  if (!isChatModel(candidate)) return null

  // 预览版/实验版/代码专用模型不作为普通聊天模型的自动升级目标；
  // 若当前模型本身就属于同一路线（例如 coder → 新 coder），则允许。
  const name = `${candidate.id} ${candidate.label ?? ''}`.toLowerCase()
  const currentName = `${current.id} ${current.label ?? ''}`.toLowerCase()
  const blockedMarkers = [...UNSTABLE_MARKERS, 'coder']
  if (
    blockedMarkers.some((marker) => name.includes(marker)) &&
    !blockedMarkers.some((marker) => currentName.includes(marker))
  ) {
    return null
  }

  const currentFamily = modelFamily(current)
  const candidateFamily = modelFamily(candidate)
  if (!currentFamily || !candidateFamily || currentFamily !== candidateFamily) return null

  const currentVersion = modelVersion(current)
  const candidateVersion = modelVersion(candidate)
  if (
    currentVersion === null ||
    candidateVersion === null ||
    candidateVersion <= currentVersion
  ) {
    return null
  }

  // 参数规模更小的版本（如 llama-3.1-405b → llama-3.3-70b）不作为默认升级目标。
  const currentSize = modelSize(current)
  const candidateSize = modelSize(candidate)
  if (
    currentSize !== null &&
    candidateSize !== null &&
    candidateSize < currentSize
  ) {
    return null
  }

  // 版本更高但档位更低（DeepSeek V4 Pro → V4.1 Flash）不是安全升级：
  // 用户显式选择的高能力模型会被静默换掉。
  if (isTierDowngrade(currentName, name)) return null

  if (!coversCapabilities(current, candidate)) return null
  return candidate
}

/**
 * 在模型列表里找当前模型的安全升级目标。
 *
 * 优先考虑供应商列表中的第一个聊天模型（通常是最新/推荐项），再按列表
 * 顺序检查其余聊天模型；每个候选仍需通过同家族、版本、稳定性与能力守卫。
 */
function findSafeUpgrade(models: ModelInfo[], current: ModelInfo | null): ModelInfo | null {
  if (!current) return null
  const firstChat = models.find((model) => isChatModel(model))
  const ordered = firstChat
    ? [firstChat, ...models.filter((model) => model.id !== firstChat.id)]
    : models
  for (const candidate of ordered) {
    const upgraded = safeUpgrade(current, candidate)
    if (upgraded) return upgraded
  }
  return null
}

/**
 * 选择实际要用的模型：优先保留用户保存的选择，必要时升级到更新版本。
 *
 * 升级候选优先取供应商列表第一项，再按顺序回退，但必须通过同家族、版本、
 * 稳定性与能力守卫，避免跨家族或能力降级。`autoLatest` 为 false 时完全
 * 沿用保存值/原有打分。
 */
export function pickPreferredModelId(
  provider: Pick<ProviderInfo, 'models'>,
  savedModelId: string | null | undefined,
  autoLatest = true
): string | null {
  const models = provider.models
  const best = pickDefaultModel(provider)
  const raw = savedModelId?.trim()

  if (!raw) {
    const target = best
    const upgraded = autoLatest ? findSafeUpgrade(models, target) : null
    return (upgraded ?? target)?.id ?? null
  }

  const resolved = resolveModelId(raw, models)
  // 手动输入/中转提供的自定义 ID 不在列表中：原样保留，不猜测。
  if (resolved.matched === 'none') return resolved.id

  const saved = models.find((model) => model.id === resolved.id) ?? null
  if (!saved) {
    const upgraded = autoLatest ? findSafeUpgrade(models, best) : null
    return (upgraded ?? best)?.id ?? null
  }

  if (!isChatModel(saved)) {
    const upgraded = autoLatest ? findSafeUpgrade(models, best) : null
    return (upgraded ?? best)?.id ?? null
  }

  const upgraded = autoLatest ? findSafeUpgrade(models, saved) : null
  return (upgraded ?? saved).id
}

/** 当前模型是否有同家族、可安全升级的新版本；用于旧会话的切换提示。 */
export function newerModelFor(
  provider: Pick<ProviderInfo, 'models'>,
  currentModelId: string
): ModelInfo | null {
  const current = provider.models.find((model) => model.id === currentModelId)
  if (!current) return null
  return findSafeUpgrade(provider.models, current)
}

/** 判断错误信息是否在描述“模型不存在/不可用”。 */
const MODEL_ERROR_PATTERNS = [
  /supported (?:api )?model names/i,
  /(?:unknown|invalid|unsupported|not found|does not exist|no such)\s+model/i,
  /\bmodel\b[^\n]{0,80}(?:not found|not exist|does not exist|invalid|unsupported|unknown|not available)/i,
  /(?:模型|model id)[^\n]{0,40}(?:不存在|无效|不支持|未知|错误)/i
]

/**
 * 收窄“模型识别失败”的判定。
 *
 * 刻意排除上下文超长等同样含 “model” 字样的 `invalid_request` 错误，
 * 避免对无关失败弹出模型候选。
 */
export function isModelError(error: MessageError | null | undefined): boolean {
  if (!error) return false
  if (error.code === 'model_not_found') return true
  if (error.code !== 'invalid_request' && error.code !== 'provider_error') return false
  return MODEL_ERROR_PATTERNS.some((pattern) => pattern.test(error.message))
}

/**
 * 模型是否默认使用思考/推理输出。
 *
 * 与 sidecar `server/app/providers/params.py` 对齐：思考 token 计入
 * `max_tokens`，调用方需要给更高的输出预算，否则会出现空回答或截断的工具 JSON。
 */
export function isReasoningModelId(raw: string): boolean {
  const tail =
    raw
      .trim()
      .toLowerCase()
      .replace(/^models\//, '')
      .split('/')
      .pop() ?? ''
  if (!tail) return false
  // o1–o9（含 o1-mini / o3 / o4-mini 等变体）。
  if (/^o[1-9](?:[.\-]|$)/.test(tail)) return true
  // gpt-5 系列除 -chat 变体外都是推理模型。
  if (/^gpt-5(?:[.\-]|$)/.test(tail) && !/-chat(?:[.\-]|$)/.test(tail)) {
    return true
  }
  // DeepSeek V4 / flash / pro / reasoner 默认开启思考模式。
  if (
    /^deepseek-(?:v4(?:[.\-]|$)|flash(?:[.\-]|$)|pro(?:[.\-]|$)|reasoner(?:[.\-]|$))/.test(
      tail
    )
  ) {
    return true
  }
  return /reasoner|thinking/.test(tail)
}
