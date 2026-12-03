/**
 * 玻璃拟态容器：只提供圆角与背景样式，内容与事件全部透传。
 */
import type { HTMLAttributes, JSX } from 'react'
import { cn } from '../../lib/format'

/** 通用面板容器。 */
export function GlassPanel({
  className,
  ...rest
}: HTMLAttributes<HTMLDivElement>): JSX.Element {
  return <div className={cn('glass-panel rounded-2xl', className)} {...rest} />
}
