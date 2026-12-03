/**
 * 空会话引导页：品牌文案、示例提示词与供应商配置入口。
 *
 * 点击示例只会把文本填进输入框，不会自动发送。
 */
import type { JSX } from 'react'
import { Button } from '../../components/ui/Button'
import { GlitchDivider } from '../../components/ui/GlitchDivider'
import { Icon } from '../../components/ui/Icon'

/** 预设示例提示词；`prompt` 会被填入输入框。 */
const SUGGESTIONS = [
  {
    title: '解释一段代码',
    prompt: '请逐行解释下面这段代码的作用，并指出潜在问题：\n'
  },
  {
    title: '总结文档要点',
    prompt: '请把这份文档总结成 5 条要点，并给出一个行动建议。'
  },
  {
    title: '拆解一个想法',
    prompt: '我想做一个面向独立开发者的产品，请帮我拆解目标用户、核心价值和最小可行版本。'
  },
  {
    title: '分析一张图片',
    prompt: '请分析这张图片的内容、构图与可能的改进方向。'
  }
] as const

/** 空会话引导页属性。 */
interface EmptyStateProps {
  /** 是否已有可用供应商；否则展示配置引导。 */
  hasProviders: boolean
  /** 点击“配置供应商”。 */
  onConfigure: () => void
  /** 选择示例提示词。 */
  onSuggestion: (text: string) => void
}

/** 空会话引导页。 */
export function EmptyState({
  hasProviders,
  onConfigure,
  onSuggestion
}: EmptyStateProps): JSX.Element {
  return (
    <div className="flex h-full min-h-[320px] flex-col items-center justify-center text-center">
      <span className="rounded-full border border-primary/20 bg-primary/[0.06] px-3 py-1 font-mono text-[9px] uppercase tracking-[0.24em] text-primary">
        Local · Private · Multi-model
      </span>
      <h2 className="mt-5 max-w-md bg-gradient-to-r from-text-primary via-text-secondary to-primary/70 bg-clip-text text-2xl font-semibold tracking-tight text-transparent @2xl:text-[28px]">
        让想法，直接跑起来。
      </h2>
      <p className="mt-3 max-w-md text-[13px] leading-relaxed text-text-secondary">
        WeiAgent 在本机连接你选择的 AI 供应商。文字、图片、文档与视频，都从这里开始。
      </p>

      <GlitchDivider className="mt-6" />

      {hasProviders ? (
        <div className="mt-7 grid w-full max-w-lg grid-cols-1 gap-2 @xl:grid-cols-2">
          {SUGGESTIONS.map((item) => (
            <button
              key={item.title}
              type="button"
              onClick={() => onSuggestion(item.prompt)}
              className="group rounded-xl border border-border bg-surface-1/70 p-3 text-left transition-colors hover:border-primary/25 hover:bg-surface-1/75"
            >
              <p className="flex items-center gap-1.5 text-xs text-text-primary">
                <Icon
                  name="sparkle"
                  className="size-3.5 text-primary transition-colors group-hover:text-cyan"
                />
                {item.title}
              </p>
              <p className="mt-1 truncate text-[11px] text-text-muted">{item.prompt}</p>
            </button>
          ))}
        </div>
      ) : (
        <div className="mt-7 w-full max-w-md rounded-xl border border-primary/20 bg-primary/[0.05] p-4">
          <p className="text-xs leading-relaxed text-text-secondary">
            还没有可用的供应商。完成供应商配置后，就能选择模型开始对话。
          </p>
          <Button variant="primary" size="sm" className="mt-3" onClick={onConfigure}>
            <Icon name="key" className="size-3.5" />
            配置供应商
          </Button>
        </div>
      )}

      <p className="mt-6 font-mono text-[10px] text-text-muted">
        Enter 发送 · Shift + Enter 换行
      </p>
    </div>
  )
}
