/**
 * 通用按钮：统一视觉风格、尺寸与禁用态。
 *
 * 原生属性（onClick、disabled、aria-* 等）全部透传，便于按场景使用。
 */
import type { ButtonHTMLAttributes, JSX } from 'react'
import { cn } from '../../lib/format'

/** 视觉变体。 */
type Variant = 'primary' | 'ghost' | 'danger' | 'subtle'
/** 尺寸变体；`icon` 用于纯图标按钮。 */
type Size = 'sm' | 'md' | 'icon'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** 视觉变体，默认 ghost。 */
  variant?: Variant
  /** 尺寸，默认 md。 */
  size?: Size
}

/** 各变体对应的 Tailwind 类。 */
const VARIANTS: Record<Variant, string> = {
  primary:
    'bg-gradient-to-r from-primary/95 to-accent/85 text-white shadow-[0_0_26px_-12px_rgba(102,221,255,0.8)] hover:from-primary hover:to-accent hover:shadow-[0_0_30px_-10px_rgba(102,221,255,0.7)]',
  ghost:
    'border border-primary/20 bg-surface-2/60 text-text-secondary hover:border-primary/40 hover:bg-surface-2 hover:text-text-primary',
  danger: 'border border-danger/30 bg-danger/10 text-danger hover:bg-danger/20',
  subtle: 'text-text-secondary hover:bg-surface-2 hover:text-text-primary'
}

/** 各尺寸对应的 Tailwind 类。 */
const SIZES: Record<Size, string> = {
  sm: 'h-8 px-2.5 text-xs',
  md: 'h-10 px-4 text-sm',
  icon: 'size-9'
}

/** 按钮组件；默认 `type="button"`，避免在表单中意外提交。 */
export function Button({
  variant = 'ghost',
  size = 'md',
  className,
  type = 'button',
  ...rest
}: ButtonProps): JSX.Element {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex shrink-0 items-center justify-center gap-2 rounded-lg font-medium transition-all duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-cyan/70 disabled:opacity-40 disabled:shadow-none',
        VARIANTS[variant],
        SIZES[size],
        className
      )}
      {...rest}
    />
  )
}
