/**
 * 统一样式的下拉选择器。
 *
 * 在外层容器中叠放一个自绘箭头，原生 `<select>` 只负责交互与可访问性。
 */
import type { JSX, SelectHTMLAttributes } from 'react'
import { cn } from '../../lib/format'
import { Icon } from './Icon'

/** 选择器组件；所有原生 select 属性透传。 */
export function CyberSelect({
  className,
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement>): JSX.Element {
  return (
    <div className="relative min-w-0">
      <select
        className={cn(
          'w-full appearance-none rounded-lg border border-border-strong bg-field py-2 pl-3 pr-9 text-sm text-text-primary transition-colors hover:border-primary/35 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/50 disabled:opacity-50',
          className
        )}
        {...rest}
      >
        {children}
      </select>
      {/* 箭头纯装饰，点击穿透到 select */}
      <Icon
        name="chevron-down"
        className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-text-muted"
      />
    </div>
  )
}
