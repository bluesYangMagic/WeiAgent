/**
 * 视觉识别目标解析。
 *
 * 顺序：手动配置的识图工具 → 自动挑选已配置且可能读图的模型。
 * 能力语义与聊天侧车一致：只有显式 `text-only` 才是权威的“不能读图”；
 * 缺少 `vision` 标签只代表尚未识别，按原样发送图片交给供应商裁决。
 */
import type { AdapterKind, ModelInfo, ProviderInfo } from '../domain/provider'
import type { AppSettings } from '../domain/settings'
import { attachmentSupport } from './capabilities'
import { isChatModel, scoreDefaultModel } from './model'
import { isOfficialDeepSeekEndpoint } from './url'

/** 侧车 /v1/vision/* 支持的适配器。 */
export const VISION_ADAPTERS: readonly AdapterKind[] = [
  'openai',
  'openai-compatible',
  'anthropic',
  'gemini'
]

/** 选中的视觉模型。 */
export interface VisionTarget {
  providerId: string
  model: string
  source: 'setting' | 'auto'
}

/** 解析结果。 */
export interface VisionResolution {
  target: VisionTarget | null
  /**
   * 主目标调用失败时可重试的候选；两者相同时省略。
   * 手动目标失败会回退到自动候选；自动的视觉模型失败也可能回退到聊天模型。
   */
  fallback?: VisionTarget
  /** 手动配置无效或自动切换时的提示；有 target 时也可存在。 */
  warning?: string
  /** 没有可用目标时的可操作说明。 */
  message?: string
}

export const NO_VISION_MESSAGE =
  '未找到可用视觉模型。请切换到支持图片输入的聊天模型，或在设置 → 图片识别工具中配置 OpenAI / Gemini / Qwen-VL / GLM-4V 等支持读图的模型与 API Key，并在供应商页刷新模型列表。'

function canUse(provider: ProviderInfo): boolean {
  return (
    (provider.hasKey || !provider.requiresKey) &&
    VISION_ADAPTERS.includes(provider.adapter)
  )
}

/**
 * 按模型 ID 或展示名（label）匹配，返回真实模型 ID。
 * 设置页允许用户填写展示名，实际请求必须使用 ID。
 */
export function matchModelId(
  provider: ProviderInfo | undefined,
  value: string
): string | undefined {
  const target = value.trim().toLowerCase()
  if (!provider || !target) return undefined
  const model = provider.models.find(
    (item) =>
      item.id.toLowerCase() === target ||
      item.label?.trim().toLowerCase() === target
  )
  return model?.id
}

/** 模型是否显式声明了视觉能力。 */
export function declaresVision(model: ModelInfo): boolean {
  return model.capabilities.includes('vision')
}

/** 模型是否被显式标记为纯文本（唯一权威的“不能读图”信号）。 */
export function isTextOnlyModel(model: ModelInfo): boolean {
  return model.capabilities.includes('text-only')
}

/** 模型是否可能接收图片；缺 `vision` 标签按未知/放行处理。 */
export function modelMayReadImages(model: ModelInfo): boolean {
  return attachmentSupport(model.capabilities).images
}

interface Candidate {
  providerId: string
  model: string
  score: number
  order: number
  officialDeepSeek: boolean
  vision: boolean
}

function byScore(a: Candidate, b: Candidate): number {
  return b.score - a.score || a.order - b.order
}

/**
 * 解析本次请求使用的视觉模型。
 *
 * `providers` 为空通常表示供应商目录不可用：此时只信任成对的手动配置，
 * 不猜测；手动配置也缺失则返回 null。
 */
export function resolveVisionTarget(
  providers: ProviderInfo[],
  settings: AppSettings,
  chat: { providerId: string; model: string }
): VisionResolution {
  const configuredProvider = settings.visionToolProviderId?.trim() ?? ''
  const configuredModel = settings.visionToolModel?.trim() ?? ''
  let warning: string | undefined

  const candidates: Candidate[] = []
  let order = 0
  if (providers.length > 0) {
    for (const provider of providers) {
      if (!canUse(provider)) continue
      const preferred =
        (provider.id === chat.providerId ? 1000 : 0) +
        // 用户显式选择的供应商优先。
        (provider.id === configuredProvider ? 1200 : 0)
      // 验证过的 Key 更可靠；hasKey 只代表存在记录。
      const validated = provider.lastValidatedAt ? 60 : 0
      const officialDeepSeek = isOfficialDeepSeekEndpoint(provider)
      for (const model of provider.models) {
        if (!isChatModel(model) || !modelMayReadImages(model)) continue
        const chatModelBonus =
          provider.id === chat.providerId && model.id === chat.model ? 500 : 0
        candidates.push({
          providerId: provider.id,
          model: model.id,
          score:
            scoreDefaultModel(model) + preferred + validated + chatModelBonus,
          order,
          officialDeepSeek,
          vision: declaresVision(model)
        })
        order += 1
      }
    }
  }

  // 第一层：声明了 vision 的模型；只要存在其它视觉供应商，就不优先官方 DeepSeek。
  // 第二层：未声明 vision 但未被标为 text-only 的聊天模型（能力未知，按放行处理）。
  const visionPool = candidates.filter((item) => item.vision)
  const unknownPool = candidates.filter((item) => !item.vision)
  const nonDeepSeek = visionPool.filter((item) => !item.officialDeepSeek)
  const visionBest = [...(nonDeepSeek.length > 0 ? nonDeepSeek : visionPool)].sort(
    byScore
  )[0]
  const unknownBest = [...unknownPool].sort(byScore)[0]

  let autoTarget: VisionTarget | null = null
  let autoFallback: VisionTarget | undefined
  if (visionBest) {
    autoTarget = {
      providerId: visionBest.providerId,
      model: visionBest.model,
      source: 'auto'
    }
    if (
      unknownBest &&
      (unknownBest.providerId !== visionBest.providerId ||
        unknownBest.model !== visionBest.model)
    ) {
      autoFallback = {
        providerId: unknownBest.providerId,
        model: unknownBest.model,
        source: 'auto'
      }
    }
  } else if (unknownBest) {
    autoTarget = {
      providerId: unknownBest.providerId,
      model: unknownBest.model,
      source: 'auto'
    }
  }

  let manualTarget: VisionTarget | null = null
  if (configuredProvider || configuredModel) {
    if (configuredProvider && configuredModel) {
      if (providers.length === 0) {
        // 目录不可用时接受手动配置，由侧车做最终校验。
        manualTarget = {
          providerId: configuredProvider,
          model: configuredModel,
          source: 'setting'
        }
      } else {
        const provider = providers.find((item) => item.id === configuredProvider)
        if (provider && canUse(provider)) {
          const matchedId = matchModelId(provider, configuredModel)
          if (matchedId) {
            const model = provider.models.find((item) => item.id === matchedId)
            // 已知模型：只要不是显式 text-only 且能参与聊天就接受。
            if (model && isChatModel(model) && modelMayReadImages(model)) {
              manualTarget = {
                providerId: configuredProvider,
                // 设置里的展示名归一成真实模型 ID。
                model: matchedId,
                source: 'setting'
              }
            }
          } else {
            // 未知模型（自定义/中转）放行交给侧车。
            manualTarget = {
              providerId: configuredProvider,
              model: configuredModel,
              source: 'setting'
            }
          }
        }
        if (!manualTarget) {
          warning =
            '手动配置的识图模型不可用（缺少 Key、适配器不支持、被标记为纯文本或不是聊天模型），已尝试自动选择。'
        }
      }
    } else {
      warning = '识图工具的供应商与模型需要成对配置，已尝试自动选择。'
    }
  }

  // 目录已加载但完全没有候选时，当前聊天模型若不是显式纯文本，就直接尝试它。
  // 这正是“对话能识图、工作台不能”的场景；目录为空（侧车未就绪）时不猜测。
  if (!manualTarget && !autoTarget && providers.length > 0) {
    const provider = providers.find((item) => item.id === chat.providerId)
    if (provider && canUse(provider)) {
      const model = provider.models.find((item) => item.id === chat.model)
      if (!model || (isChatModel(model) && modelMayReadImages(model))) {
        autoTarget = {
          providerId: chat.providerId,
          model: chat.model,
          source: 'auto'
        }
        autoFallback = undefined
      }
    }
  }

  if (manualTarget) {
    const fallback =
      autoTarget &&
      (autoTarget.providerId !== manualTarget.providerId ||
        autoTarget.model !== manualTarget.model)
        ? autoTarget
        : undefined
    return {
      target: manualTarget,
      ...(fallback ? { fallback } : {}),
      ...(warning ? { warning } : {})
    }
  }
  if (autoTarget) {
    return {
      target: autoTarget,
      ...(autoFallback ? { fallback: autoFallback } : {}),
      ...(warning ? { warning } : {})
    }
  }
  return {
    target: null,
    ...(warning ? { warning } : {}),
    message: NO_VISION_MESSAGE
  }
}
