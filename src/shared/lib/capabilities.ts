/**
 * 能力判断与模型推荐的纯函数集合。
 *
 * 渲染进程用它决定附件是否可发送、生成模式是否可用、以及在被能力拦截时
 * 推荐哪些可用的模型。判断遵循三态语义：能力未知时放行，交给供应商决定。
 */
import type { AttachmentKind, AttachmentMeta } from '../domain/attachment'
import type {
  AdapterKind,
  Capability,
  ModelInfo,
  ProviderInfo
} from '../domain/provider'
import type { GenerationKind } from '../domain/generation'
import { scoreDefaultModel } from './model'
import { isOfficialDeepSeekEndpoint } from './url'

/** 一个可切换的模型建议，附带所属供应商信息。 */
export interface ModelSuggestion {
  /** 供应商 ID。 */
  providerId: string
  /** 供应商展示名。 */
  providerLabel: string
  /** 候选模型。 */
  model: ModelInfo
}

/** 附件输入能力判断结果。 */
export interface AttachmentSupport {
  /** 是否可接收图片。 */
  images: boolean
  /** 是否可接收视频。 */
  videos: boolean
  /** 模型不在供应商列表中，模态未知；此时按放行处理。 */
  unknown: boolean
}

/** 生成能力判断结果。 */
export interface GenerationSupport {
  /** 是否可生成该类媒体。 */
  ok: boolean
  /** 能力未知（模型不在列表中），交由供应商决定。 */
  unknown: boolean
}

/**
 * 适配器是否声明并交接客户端工具。
 *
 * 与侧车 `CLIENT_TOOL_ADAPTERS` 保持一致：目前只有 OpenAI 与 OpenAI 兼容
 * 适配器支持。用于在 Auto 模式下提前提示，而不是等请求失败。
 */
export function providerSupportsClientTools(
  adapter: AdapterKind | undefined
): boolean {
  return adapter === 'openai' || adapter === 'openai-compatible'
}

/** 能力列表是否包含有效信息；空数组与 undefined 都视为未知。 */
function isKnown(capabilities: readonly Capability[] | undefined): boolean {
  return Array.isArray(capabilities) && capabilities.length > 0
}

/**
 * 附件输入模态判断。
 *
 * 能力标签的语义是“已知支持什么”，不是“已知不支持什么”：
 * - 只有显式 `text-only` 才是权威否定，直接拦截；
 * - `vision` / `video-*` 是正向证据；
 * - 其余情况（包括 `text,tools`）表示模态尚未识别，放行并标记 `unknown`，
 *   由供应商或适配器做最终裁决。
 */
export function attachmentSupport(
  capabilities: readonly Capability[] | undefined
): AttachmentSupport {
  if (!isKnown(capabilities)) {
    return { images: true, videos: true, unknown: true }
  }
  const tags = capabilities ?? []
  if (tags.includes('text-only')) {
    return { images: false, videos: false, unknown: false }
  }
  const imageKnown = tags.includes('vision')
  const videoKnown =
    tags.includes('video-native') || tags.includes('video-frames')
  return {
    images: true,
    videos: true,
    unknown: !imageKnown || !videoKnown
  }
}

/**
 * 按附件类别判断是否可发送。
 *
 * 文档始终放行，因为侧车总会把它转成文本；媒体则沿用与 `attachmentSupport`
 * 一致的三态规则：未知放行，显式 `text-only` 拦截，其余交给供应商裁决。
 */
export function attachmentKindSupported(
  kind: AttachmentKind,
  capabilities: readonly Capability[] | undefined,
  options: { imageFallback?: boolean } = {}
): boolean {
  if (kind === 'document') return true
  if (!isKnown(capabilities)) return true
  const tags = capabilities ?? []
  if (!tags.includes('text-only')) return true
  // 配置了图片识别工具时，纯文本模型也能通过转写"看到"图片；视频仍然拦截。
  return kind === 'image' && options.imageFallback === true
}

/**
 * 生成“能力尚未识别”的提示；已经明确支持或明确仅文本时返回 null。
 *
 * 这类提示只用于告知用户“会直接发送、失败请切换模型”，不阻止发送：
 * 自定义端点与中转服务经常暴露注册表尚未收录的视觉模型。
 */
export function unknownCapabilityWarning(
  kind: AttachmentKind,
  capabilities: readonly Capability[] | undefined
): string | null {
  if (kind === 'document') return null
  if (!isKnown(capabilities)) return null
  const tags = capabilities ?? []
  if (tags.includes('text-only')) return null

  const known =
    kind === 'image'
      ? tags.includes('vision')
      : tags.includes('video-native') || tags.includes('video-frames')
  if (known) return null

  const label = kind === 'image' ? '图片' : '视频'
  return `未识别该模型的${label}能力，将直接发送；若失败请切换模型或在供应商页标记能力`
}

/** 返回附件区中模型无法消化的类别（去重、按展示顺序）。 */
export function unsupportedAttachmentKinds(
  attachments: readonly Pick<AttachmentMeta, 'kind'>[],
  capabilities: readonly Capability[] | undefined,
  options: { imageFallback?: boolean } = {}
): AttachmentKind[] {
  const order: AttachmentKind[] = ['image', 'video', 'document']
  return order.filter(
    (kind) =>
      attachments.some((attachment) => attachment.kind === kind) &&
      !attachmentKindSupported(kind, capabilities, options)
  )
}

/**
 * 针对被拦截的媒体类别，跨供应商推荐可用模型。
 *
 * 只考虑已配置 Key 的供应商，保证每个建议点选后即可直接切换；
 * 结果按默认模型得分排序，优先推荐能力更强的主流模型。
 */
export function suggestModelsAcross(
  providers: readonly ProviderInfo[],
  kind: 'image' | 'video',
  limit = 4
): ModelSuggestion[] {
  const result: ModelSuggestion[] = []
  for (const provider of providers) {
    if (!provider.hasKey) continue
    for (const model of provider.models) {
      const matches =
        kind === 'image'
          ? model.capabilities.includes('vision')
          : model.capabilities.includes('video-native') ||
            model.capabilities.includes('video-frames')
      if (!matches) continue
      result.push({ providerId: provider.id, providerLabel: provider.label, model })
    }
  }
  // 稳定排序：同分时保留供应商/模型列表的原始顺序。
  result.sort((a, b) => scoreDefaultModel(b.model) - scoreDefaultModel(a.model))
  return result.slice(0, limit)
}

/** 判断模型是否具备某类生成能力；能力未知时放行。 */
export function generationSupport(
  capabilities: readonly Capability[] | undefined,
  kind: GenerationKind
): GenerationSupport {
  if (!isKnown(capabilities)) return { ok: true, unknown: true }
  const tag = kind === 'image' ? 'image-gen' : 'video-gen'
  return { ok: (capabilities ?? []).includes(tag), unknown: false }
}

/** 在当前供应商内推荐支持指定生成类别的模型。 */
export function suggestModelsFor(
  provider: ProviderInfo | undefined,
  kind: GenerationKind,
  limit = 4
): ModelInfo[] {
  const tag = kind === 'image' ? 'image-gen' : 'video-gen'
  return (provider?.models ?? [])
    .filter((model) => model.capabilities.includes(tag))
    .slice(0, limit)
}

/**
 * 跨供应商推荐支持指定生成类别的模型。
 *
 * 只考虑已配置 Key 的供应商，并排除 DeepSeek 官方端点——它没有生成接口。
 * 自定义中转（其他 host）即使供应商 ID 是 deepseek 仍可被推荐。
 */
export function suggestGenerationModelsAcross(
  providers: readonly ProviderInfo[],
  kind: GenerationKind,
  limit = 4
): ModelSuggestion[] {
  const tag = kind === 'image' ? 'image-gen' : 'video-gen'
  const result: ModelSuggestion[] = []
  for (const provider of providers) {
    if (!provider.hasKey || isOfficialDeepSeekEndpoint(provider)) continue
    for (const model of provider.models) {
      if (!model.capabilities.includes(tag)) continue
      result.push({ providerId: provider.id, providerLabel: provider.label, model })
    }
  }
  // 聊天+生成的通用模型排在前；纯生成模型分数为 -1000，保持原列表顺序。
  result.sort((a, b) => scoreDefaultModel(b.model) - scoreDefaultModel(a.model))
  return result.slice(0, limit)
}

/** 在当前供应商内推荐支持视觉的模型（用于附件不兼容提示）。 */
export function visionModels(provider: ProviderInfo | undefined, limit = 4): ModelInfo[] {
  return (provider?.models ?? [])
    .filter((model) => model.capabilities.includes('vision'))
    .slice(0, limit)
}

/** 能力标签的中文展示名；`text` 等无需展示的标签返回 null。 */
export function capabilityLabel(tag: Capability): string | null {
  switch (tag) {
    case 'vision':
      return '视觉'
    case 'video-native':
      return '原生视频'
    case 'video-frames':
      return '视频帧'
    case 'image-gen':
      return '图片生成'
    case 'video-gen':
      return '视频生成'
    case 'text-only':
      return '仅文本'
    case 'pdf':
      return 'PDF'
    case 'reasoning':
      return '推理'
    case 'tools':
      return '工具'
    default:
      return null
  }
}
