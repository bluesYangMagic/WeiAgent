/**
 * 工作台推送的稳定订阅点。
 *
 * 与聊天/生成相同：监听器放在不可热替换的模块中，store 只负责注册 handler，
 * 并使用独立通道，避免影响现有聊天流。
 */
import type {
  CodeChatStreamPush,
  WorkspaceCanvasPush,
  WorkspaceStreamPush
} from '@shared/domain/workspace'

type StreamHandler = (push: WorkspaceStreamPush) => void
type CanvasHandler = (push: WorkspaceCanvasPush) => void
type CodeHandler = (push: CodeChatStreamPush) => void

let streamHandler: StreamHandler | null = null
let canvasHandler: CanvasHandler | null = null
let codeHandler: CodeHandler | null = null

if (typeof window !== 'undefined' && window.api?.workspace) {
  window.api.workspace.onStream((push) => streamHandler?.(push))
  window.api.workspace.onCanvas((push) => canvasHandler?.(push))
}
if (typeof window !== 'undefined' && window.api?.code) {
  window.api.code.onChatStream((push) => codeHandler?.(push))
}

/** 替换流事件 handler。 */
export function setWorkspaceStreamHandler(next: StreamHandler | null): void {
  streamHandler = next
}

/** 替换画布更新 handler。 */
export function setWorkspaceCanvasHandler(next: CanvasHandler | null): void {
  canvasHandler = next
}

/** 替换代码助手流 handler。 */
export function setCodeStreamHandler(next: CodeHandler | null): void {
  codeHandler = next
}
