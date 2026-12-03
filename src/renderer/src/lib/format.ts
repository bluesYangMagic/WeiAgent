/**
 * 渲染进程的通用格式化与错误文案工具。
 *
 * 只包含纯函数，不依赖 React 或 store，便于在组件与 store 中复用。
 */
import { twMerge } from 'tailwind-merge'

/**
 * 拼接 className，过滤掉 false/null/undefined，并用 tailwind-merge 去重。
 *
 * 很多组件用 `cn(基础类, 覆盖类)`；纯字符串拼接时最终效果取决于生成的 CSS
 * 顺序，而不是调用顺序。tailwind-merge 让后传入的覆盖类（如 `w-[148px]`、
 * `py-0`）稳定地替换基础类。
 */
export function cn(...values: Array<string | false | null | undefined>): string {
  return twMerge(values.filter(Boolean).join(' '))
}

/** 把字节数格式化为易读字符串（B/KB/MB/GB），数值越大保留的小数位越少。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const value = bytes / 1024 ** exponent
  const digits = value >= 100 || exponent === 0 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(digits)} ${units[exponent]}`
}

/** 把 ISO 时间格式化为“时:分”；无效输入返回空字符串。 */
export function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit'
  }).format(date)
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前，更早则显示月日。 */
export function formatRelative(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const diff = Date.now() - date.getTime()
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(date)
}

/** 提取可展示的错误文本，并去掉 Electron IPC 包装前缀。 */
export function errorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '操作失败，请稍后重试'
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/, '')
    .replace(/^Error:\s*/, '')
    .trim()
}

/** 超过长度时截断并追加省略号。 */
export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
