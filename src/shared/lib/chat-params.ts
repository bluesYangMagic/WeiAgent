/**
 * 对话生成参数（温度 / 推理强度 / 最大输出）的选项与文案。
 *
 * 渲染进程两处 UI 共用这些常量：输入区的临时覆盖与设置页的全局默认值；
 * 侧车适配器只负责把这些值翻译成各供应商的请求字段。
 */
import type { ReasoningEffort } from '../domain/chat'
import type { ProviderInfo } from '../domain/provider'

/** 一个可选参数项：`null` 统一表示“自动 / 跟随设置”。 */
export interface ParamOption<T extends string | number> {
  /** 参数值；字符串形式便于直接绑定 `<select>`。 */
  value: T
  /** 展示文案。 */
  label: string
  /** 简短说明，用于设置页的辅助文字。 */
  hint?: string
}

/** 温度档位；0 更确定，越高越发散。 */
export const TEMPERATURE_OPTIONS: ReadonlyArray<ParamOption<number>> = [
  { value: 0, label: '0 · 精确', hint: '同一问题尽量得到稳定答案' },
  { value: 0.3, label: '0.3 · 严谨', hint: '偏确定，适合代码与事实问答' },
  { value: 0.7, label: '0.7 · 平衡', hint: '大多数对话的推荐值' },
  { value: 1, label: '1.0 · 灵活', hint: '表达更多样，适合写作' },
  { value: 1.5, label: '1.5 · 发散', hint: '创意发散，事实准确性可能下降' }
]

/** 推理强度档位；越高思考越深、耗时与用量越大。 */
export const REASONING_OPTIONS: ReadonlyArray<ParamOption<ReasoningEffort>> = [
  { value: 'low', label: '低', hint: '快速响应，适合简单问答' },
  { value: 'medium', label: '中', hint: '默认强度，兼顾速度与质量' },
  { value: 'high', label: '高', hint: '复杂推理、代码与长文分析' },
  { value: 'max', label: '最高', hint: '最深的思考，耗时与用量最大' }
]

/** 最大输出 token 档位。 */
export const MAX_OUTPUT_OPTIONS: ReadonlyArray<ParamOption<number>> = [
  { value: 2048, label: '2K' },
  { value: 4096, label: '4K' },
  { value: 8192, label: '8K' },
  { value: 16384, label: '16K' },
  { value: 32768, label: '32K' },
  { value: 65536, label: '64K' }
]

/** 把 token 数格式化为紧凑文案（2048 → 2K，1500 → 1500）。 */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}K`
  return String(tokens)
}

/** 温度的展示文案；`null` / `undefined` 表示自动。 */
export function temperatureLabel(value: number | null | undefined): string {
  if (value === null || value === undefined) return '自动'
  const option = TEMPERATURE_OPTIONS.find((item) => item.value === value)
  return option ? option.label : String(value)
}

/** 推理强度的展示文案；`null` / `undefined` 表示自动。 */
export function reasoningLabel(
  value: ReasoningEffort | null | undefined
): string {
  if (value === null || value === undefined) return '自动'
  return REASONING_OPTIONS.find((item) => item.value === value)?.label ?? value
}

/** 最大输出的展示文案；`null` / `undefined` 表示自动。 */
export function maxTokensLabel(value: number | null | undefined): string {
  if (value === null || value === undefined) return '自动'
  return formatTokenCount(value)
}

/** 输入区“跟随设置”选项的文案，附带当前全局默认值。 */
export function followSettingsLabel(label: string): string {
  return `跟随设置（${label}）`
}

/** 参数在请求体中的行为：会发送、被忽略（不发送）或无法判断。 */
export type ParamWireBehavior = 'sent' | 'ignored' | 'unknown'

/** 当前供应商/模型对生成参数的支持矩阵。 */
export interface GenerationParamSupport {
  /** 温度是否会被发送。 */
  temperature: ParamWireBehavior
  /** 推理强度是否会被发送。 */
  reasoningEffort: ParamWireBehavior
  /** Anthropic 的 max_tokens 为必填，始终会发送。 */
  maxTokensAlwaysSent: boolean
}

// 以下正则必须与 sidecar 的 server/app/providers/params.py 保持一致；
// 修改任何一侧时同步更新另一侧与 tests/unit/chat-params.test.ts。
const OPENAI_REASONING = /^(?:o[134]|gpt-5)(?:-|$|\.)/
const OPENAI_CHAT_VARIANT = /-chat(?:-|$)/
const DEEPSEEK_THINKING =
  /^deepseek-(?:v4(?:[.\-]|$)|flash(?:[.\-]|$)|pro(?:[.\-]|$)|reasoner(?:[.\-]|$))/
const DEEPSEEK_EFFORT = /^deepseek-(?:v4(?:[.\-]|$)|flash(?:[.\-]|$)|pro(?:[.\-]|$))/
const ANTHROPIC_KNOWN =
  /^claude-(?:(?:fable|opus|sonnet|haiku)-[345]|3)(?:-|$)/

/** 取模型 ID 最后一段并转小写，兼容 `models/` 与 OpenRouter 的 `vendor/model`。 */
function modelTail(modelId: string): string {
  return (
    modelId
      .trim()
      .toLowerCase()
      .replace(/^models\//, '')
      .split('/')
      .pop() ?? ''
  )
}

/** 判断是否为 OpenAI 推理模型（排除 `-chat` 变体）。 */
function isOpenAIReasoning(modelId: string): boolean {
  const key = modelTail(modelId)
  return OPENAI_REASONING.test(key) && !OPENAI_CHAT_VARIANT.test(key)
}

/**
 * 返回供应商/模型对温度、推理强度的支持情况。
 *
 * 渲染进程不能用能力标签判断：DeepSeek V4 未被标记 `reasoning`，但侧车
 * 已经会为它发送 `reasoning_effort`。这里直接复刻侧车的模型家族规则。
 */
export function generationParamSupport(
  provider: Pick<ProviderInfo, 'id' | 'adapter'> | null | undefined,
  modelId: string | null | undefined
): GenerationParamSupport {
  if (!provider || !modelId) {
    return {
      temperature: 'unknown',
      reasoningEffort: 'unknown',
      maxTokensAlwaysSent: false
    }
  }

  const key = modelTail(modelId)

  if (provider.adapter === 'anthropic') {
    return {
      temperature: 'ignored',
      reasoningEffort: ANTHROPIC_KNOWN.test(key) ? 'sent' : 'ignored',
      maxTokensAlwaysSent: true
    }
  }

  if (provider.adapter === 'gemini') {
    return {
      temperature: 'sent',
      reasoningEffort:
        key.includes('gemini-2.5') || key.includes('gemini-3') ? 'sent' : 'ignored',
      maxTokensAlwaysSent: false
    }
  }

  if (provider.id === 'deepseek') {
    return {
      temperature: DEEPSEEK_THINKING.test(key) ? 'ignored' : 'sent',
      reasoningEffort: DEEPSEEK_EFFORT.test(key) ? 'sent' : 'ignored',
      maxTokensAlwaysSent: false
    }
  }

  const openaiReasoning = isOpenAIReasoning(key)
  if (provider.id === 'openai' || provider.id === 'openrouter') {
    return {
      temperature: openaiReasoning ? 'ignored' : 'sent',
      reasoningEffort: openaiReasoning ? 'sent' : 'ignored',
      maxTokensAlwaysSent: false
    }
  }

  // 其他 OpenAI 兼容端点：侧车发送温度，但不发送 reasoning_effort。
  return {
    temperature: openaiReasoning ? 'ignored' : 'sent',
    reasoningEffort: 'ignored',
    maxTokensAlwaysSent: false
  }
}

/**
 * 返回一句面向用户的参数说明；没有可用的供应商/模型时返回 null。
 *
 * 只描述“会不会发送/是否被忽略”，具体数值由输入区与设置页的标签展示。
 */
export function describeGenerationParams(
  provider: Pick<ProviderInfo, 'id' | 'adapter'> | null | undefined,
  modelId: string | null | undefined
): string | null {
  if (!provider || !modelId) return null

  const support = generationParamSupport(provider, modelId)

  if (provider.adapter === 'anthropic') {
    return support.reasoningEffort === 'sent'
      ? 'Anthropic 不发送温度；推理强度会转换为思考配置；最大输出为必填，会发送模型默认上限。'
      : 'Anthropic 不发送温度；该模型不使用推理强度；最大输出为必填，会发送模型默认上限。'
  }

  if (provider.adapter === 'gemini') {
    return support.reasoningEffort === 'sent'
      ? '温度会发送；推理强度会转换为 Gemini 的思考配置。'
      : '温度会发送；该 Gemini 模型没有可靠的思考参数，推理强度不会发送。'
  }

  if (provider.id === 'deepseek') {
    if (support.temperature === 'ignored' && support.reasoningEffort === 'sent') {
      return 'DeepSeek 思考模式不使用温度；推理强度会作为 reasoning_effort 发送；最大输出自动表示不发送上限。'
    }
    if (support.temperature === 'ignored') {
      return 'DeepSeek 思考模式不使用温度；该模型不发送推理强度。'
    }
    return '温度会发送；该 DeepSeek 模型不发送推理强度。'
  }

  if (provider.id === 'openai' || provider.id === 'openrouter') {
    return support.reasoningEffort === 'sent'
      ? '推理模型不发送温度；推理强度会发送（最高档映射为 high）。'
      : '温度会发送；当前模型不发送推理强度。'
  }

  if (support.temperature === 'ignored') {
    return '该推理模型不发送温度；当前供应商不发送推理强度。'
  }
  return '温度会发送；当前供应商不发送推理强度。'
}
