/**
 * 侧车状态指示灯。
 *
 * 颜色与动画随状态变化（启动中闪烁、就绪时发光），并提供可访问的名称。
 */
import type { JSX } from 'react'
import type { SidecarStatus } from '@shared/domain/stream'
import { cn } from '../../lib/format'

/** 各状态对应的文字颜色。 */
const COLORS: Record<SidecarStatus, string> = {
  ready: 'text-success',
  starting: 'text-warning',
  error: 'text-danger',
  stopped: 'text-text-muted'
}

/** 各状态的默认无障碍文案。 */
const LABELS: Record<SidecarStatus, string> = {
  ready: '本地服务就绪',
  starting: '本地服务启动中',
  error: '本地服务异常',
  stopped: '本地服务已停止'
}

interface StatusLedProps {
  /** 当前侧车状态。 */
  status: SidecarStatus
  /** 指示灯旁的可选文字；不传则只显示圆点。 */
  label?: string
  /** 额外样式。 */
  className?: string
}

/** 状态指示灯。 */
export function StatusLed({ status, label, className }: StatusLedProps): JSX.Element {
  return (
    <span
      className={cn('inline-flex items-center gap-2', className)}
      role="status"
      aria-label={LABELS[status]}
      title={LABELS[status]}
    >
      <span
        className={cn(
          'size-2 rounded-full bg-current',
          COLORS[status],
          status === 'starting' && 'animate-[led-pulse_1.4s_ease-in-out_infinite]'
        )}
      />
      {label ? <span className="text-xs text-text-secondary">{label}</span> : null}
    </span>
  )
}
