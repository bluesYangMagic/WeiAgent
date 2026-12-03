/**
 * 全局提示条宿主：固定在右下角，展示 app store 中的当前 toast。
 *
 * 容器本身不拦截鼠标，只有提示卡可交互；没有提示时不渲染任何节点。
 */
import type { JSX } from 'react'
import { useAppStore } from '../store/app.store'
import { cn } from '../lib/format'
import { Icon } from './ui/Icon'

/** 各提示类型的边框与文字配色。 */
const TONES = {
  error: 'border-danger/40 bg-surface-1/95 text-danger',
  success: 'border-success/35 bg-surface-1/95 text-success',
  info: 'border-primary/35 bg-surface-1/95 text-primary'
} as const

/** 提示条组件。 */
export function ToastHost(): JSX.Element | null {
  const toast = useAppStore((state) => state.toast)
  const dismiss = useAppStore((state) => state.dismissToast)
  if (!toast) return null

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 max-w-[calc(100vw-2rem)] sm:bottom-6 sm:right-6 sm:max-w-sm">
      <div
        role="status"
        className={cn(
          'pointer-events-auto flex min-w-0 items-start gap-2.5 rounded-xl border px-4 py-3 shadow-neon backdrop-blur-xl animate-rise-in',
          TONES[toast.kind]
        )}
      >
        <Icon
          name={toast.kind === 'error' ? 'alert' : toast.kind === 'success' ? 'check' : 'sparkle'}
          className="mt-0.5 size-4 shrink-0"
        />
        <p className="min-w-0 flex-1 break-words text-xs leading-relaxed text-text-primary">
          {toast.message}
        </p>
        <button
          type="button"
          onClick={dismiss}
          className="rounded p-0.5 text-text-muted transition-colors hover:text-text-primary"
          aria-label="关闭提示"
        >
          <Icon name="close" className="size-3.5" />
        </button>
      </div>
    </div>
  )
}
