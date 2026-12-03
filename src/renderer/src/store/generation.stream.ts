/**
 * `generation:stream` 的稳定订阅点。
 *
 * 与 `chat.stream.ts` 相同：监听器放在不可热替换的模块中，store 只负责
 * 注册/替换 handler，避免 HMR 后旧 store 独占事件。
 */
import type { GenerationProgressPush } from '@shared/domain/generation'

type GenerationHandler = (push: GenerationProgressPush) => void

/** 当前接收进度事件的 handler。 */
let handler: GenerationHandler | null = null

if (typeof window !== 'undefined' && window.api?.generation) {
  window.api.generation.onProgress((push) => handler?.(push))
}

/** 替换 handler；传入 null 可解除绑定。 */
export function setGenerationHandler(next: GenerationHandler | null): void {
  handler = next
}
