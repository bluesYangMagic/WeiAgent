/**
 * `chat:stream` 的稳定订阅点。
 *
 * 这个模块刻意保持极小且不依赖任何 store：整个渲染进程只在这里注册一次
 * IPC 监听，再通过可替换的 handler 把事件转交给当前 store。
 *
 * 原因：Vite 热更新会替换 `chat.store.ts`（普通模块，位于 React Fast Refresh
 * 边界内），从而产生第二个 store 实例。若监听器写在 store 里，旧 store 会
 * 继续接收推送，而新 store 什么也收不到。监听器留在这里、只替换 handler，
 * 热更新后的 store 就能重新接入，既不泄漏也不丢事件。
 */
import type { StreamPush } from '@shared/domain/stream'

type StreamHandler = (push: StreamPush) => void

/** 当前接收事件的 handler；未注册时事件被丢弃。 */
let handler: StreamHandler | null = null

if (typeof window !== 'undefined' && window.api?.chat) {
  window.api.chat.onStream((push) => handler?.(push))
}

/** 替换 handler；传入 null 可解除绑定（用于清理或测试）。 */
export function setStreamHandler(next: StreamHandler | null): void {
  handler = next
}
