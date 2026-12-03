/**
 * 图片/视频生成进度卡片，展示在消息列表末尾。
 *
 * 进度与阶段文案来自侧车推送；终态到达后由 store 清空，本组件随之卸载。
 */
import type { JSX } from 'react'
import type { GenerationState } from '../../store/chat.store'
import { cn } from '../../lib/format'
import { Button } from '../../components/ui/Button'
import { Icon } from '../../components/ui/Icon'

/** 生成进度卡片属性。 */
interface GenerationProgressProps {
  /** 当前生成任务状态。 */
  generation: GenerationState
  /** 停止任务。 */
  onCancel: () => void
}

/** 生成进度卡片。 */
export function GenerationProgress({
  generation,
  onCancel
}: GenerationProgressProps): JSX.Element {
  /** 把进度限制在 0–100，避免侧车异常值撑破布局。 */
  const progress = Math.max(0, Math.min(100, generation.progress))
  const label =
    generation.status === 'queued'
      ? '排队中'
      : generation.message || (generation.kind === 'image' ? '生成图片中' : '生成视频中')

  return (
    <article className="animate-rise-in">
      <div className="rounded-xl border border-primary/20 bg-surface-1/70 px-4 py-3.5">
        <div className="mb-3 flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.16em]">
          <span className="text-primary">WeiAgent</span>
          <span className="inline-flex items-center gap-1.5 text-cyan/80">
            <span className="size-1.5 rounded-full bg-cyan animate-[led-pulse_1.4s_ease-in-out_infinite]" />
            {generation.kind === 'image' ? '图片生成' : '视频生成'}
          </span>
        </div>

        <div className="flex items-center justify-between gap-3 text-xs text-text-secondary">
          <span>{label}</span>
          <span className="font-mono text-[10px] text-text-muted">{progress}%</span>
        </div>
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-2">
          <div
            className={cn(
              'h-full rounded-full bg-primary transition-[width] duration-500',
              generation.status === 'queued' && 'animate-pulse'
            )}
            style={{ width: `${progress}%` }}
          />
        </div>

        <div className="mt-3 flex items-center justify-between gap-3">
          <p className="text-[10px] leading-relaxed text-text-muted">
            {generation.kind === 'video'
              ? '视频通常需要 1–5 分钟；生成由供应商执行，可能产生费用。'
              : '生成由供应商执行，可能产生费用。'}
          </p>
          <Button
            variant="danger"
            size="sm"
            onClick={onCancel}
            className="shrink-0"
          >
            <Icon name="stop" className="size-3.5" />
            停止
          </Button>
        </div>
      </div>
    </article>
  )
}
