/**
 * 对话参数的解析与合并。
 *
 * 优先级从高到低：单次请求覆盖 → 设置页默认值 → 供应商默认值。
 * `null` 在设置里表示“未指定”，因此与 `undefined` 一样被跳过；
 * 只有真实数值才会进入请求，避免把 `null` 当成 0 发送。
 */
import type { ChatOptions } from '@shared/domain/chat'
import type { AppSettings } from '@shared/domain/settings'
import { composeSystemPrompt } from '@shared/lib/prompt'

/**
 * 把设置默认值与单次覆盖合并为侧车可消费的参数。
 *
 * 返回值只包含有值的字段；空对象表示全部交给供应商默认。
 */
export function resolveChatOptions(
  settings: AppSettings,
  override?: ChatOptions
): ChatOptions {
  const options: ChatOptions = {}

  const systemPrompt = composeSystemPrompt(settings, override?.systemPrompt)
  if (systemPrompt) options.systemPrompt = systemPrompt

  // 使用 `??` 而不是 `||`：温度 0 是合法值，不能被当成“未设置”。
  const temperature = override?.temperature ?? settings.temperature ?? undefined
  if (temperature !== undefined) options.temperature = temperature

  const maxTokens = override?.maxTokens ?? settings.maxTokens ?? undefined
  if (maxTokens !== undefined) options.maxTokens = maxTokens

  const reasoningEffort =
    override?.reasoningEffort ?? settings.reasoningEffort ?? undefined
  if (reasoningEffort !== undefined) options.reasoningEffort = reasoningEffort

  return options
}
