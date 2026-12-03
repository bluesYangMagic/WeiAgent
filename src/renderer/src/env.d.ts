/**
 * 渲染进程的全局类型声明：`window.api` 由 preload 注入，类型定义在共享层。
 */
import type { WeiAgentApi } from '@shared/ipc/api'

declare global {
  interface Window {
    /** preload 暴露的唯一跨进程入口。 */
    api: WeiAgentApi
  }
}

export {}
