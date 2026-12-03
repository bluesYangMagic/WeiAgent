/**
 * 预加载脚本的类型声明：把 `window.api` 标注为 `WeiAgentApi`，
 * 使主进程侧的类型检查也能识别这个全局对象。
 */
import type { WeiAgentApi } from '../shared/ipc/api'

declare global {
  interface Window {
    /** 由 preload 通过 contextBridge 注入的 IPC 封装。 */
    api: WeiAgentApi
  }
}

export {}
