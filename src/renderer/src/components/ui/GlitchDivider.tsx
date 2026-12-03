/**
 * 装饰性分隔线：三条错位的渐隐横线，营造“故障”质感。
 */
import type { JSX } from 'react'
import { cn } from '../../lib/format'

/** 分隔线组件；`aria-hidden` 表示对辅助技术不可见。 */
export function GlitchDivider({ className }: { className?: string }): JSX.Element {
  return (
    <div className={cn('relative h-3 w-48', className)} aria-hidden="true">
      <div className="absolute inset-x-0 top-1.5 h-px bg-gradient-to-r from-transparent via-primary/35 to-transparent" />
      <div className="absolute left-5 top-2.5 h-px w-12 bg-cyan/25" />
      <div className="absolute right-3 top-0.5 h-px w-7 bg-accent/25" />
    </div>
  )
}
