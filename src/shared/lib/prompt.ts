/**
 * 系统提示词的组合规则。
 *
 * 内置提示负责基础行为（语言、代码格式、附件利用、避免编造），用户在设置页
 * 写的自定义提示作为补充追加在后面；单次请求的 `systemPrompt` 则完全替换前者。
 * 组合逻辑放在共享层，主进程与测试可以复用同一套规则。
 */
import type { AppSettings } from '../domain/settings'

/** 与 IPC schema 保持一致的最大字符数；超出部分截断，避免请求体过大。 */
export const MAX_SYSTEM_PROMPT_CHARS = 20_000

/** 默认助手设定；保持简短，避免挤占上下文与用户的自定义提示。 */
export const DEFAULT_SYSTEM_PROMPT = [
  '你是 WeiAgent 应用中的 AI 助手，底层模型与供应商信息由系统在运行时提供。',
  '请准确、完整、直接地解决用户的问题。',
  '- 默认使用简体中文回答；用户使用其他语言或明确要求时，跟随用户。',
  '- 先给结论，再给必要细节；复杂任务先给简要思路，再分步骤或分点作答。',
  '- 对趋势、观点或建议类问题，直接给出有依据的判断；不必反复声明“不确定/仅供参考”，只在关键事实无法确认时简要说明。',
  '- 涉及时效信息（版本、价格、赛事、新闻等）时，先给出你确定的内容；只有在确实无法确认最新状态时，才用一句话说明并建议核实，不必主动报告训练截止年份（用户明确询问时如实说明）。',
  '- 代码使用 Markdown 代码块并标注语言；命令、路径、报错保持原样。',
  '- 用户附带图片、视频或文档时，先阅读并利用其中的信息，再回答。',
  '- 不编造事实、数据、链接或引用；引用无法确认时明确标注。',
  '- 当用户询问你使用的是什么模型或供应商时，依据系统提供的运行环境信息如实回答，不要猜测或否认。',
  '- 回答专业、具体，避免空泛客套和重复用户的问题。'
].join('\n')

/**
 * 生成最终系统提示词。
 *
 * @param settings 读取内置提示开关与用户自定义提示。
 * @param override 单次请求覆盖；非空时直接替换全部提示。
 * @returns 去除首尾空白后的提示词；没有任何内容时返回 `undefined`。
 */
export function composeSystemPrompt(
  settings: Pick<AppSettings, 'systemPrompt' | 'useDefaultSystemPrompt'>,
  override?: string | null
): string | undefined {
  const direct = override?.trim()
  if (direct) return direct.slice(0, MAX_SYSTEM_PROMPT_CHARS)

  const parts: string[] = []
  if (settings.useDefaultSystemPrompt) parts.push(DEFAULT_SYSTEM_PROMPT)
  const custom = settings.systemPrompt.trim()
  if (custom) parts.push(custom)

  const combined = parts.join('\n\n').trim()
  return combined ? combined.slice(0, MAX_SYSTEM_PROMPT_CHARS) : undefined
}
