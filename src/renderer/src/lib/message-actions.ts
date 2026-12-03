/**
 * 消息操作相关的纯函数：分享文本与反馈状态切换。
 */
import type { MessageFeedback } from '@shared/domain/message'

/** 生成分享文本；内容为空时返回空字符串，表示不提供分享。 */
export function buildShareText(content: string): string {
  const body = content.trim()
  if (!body) return ''
  return `${body}\n\n— 来自 WeiAgent`
}

/** 点击反馈按钮时切换状态：再次点击同一个按钮取消反馈。 */
export function toggleFeedback(
  current: MessageFeedback | null | undefined,
  clicked: MessageFeedback
): MessageFeedback | null {
  return current === clicked ? null : clicked
}
