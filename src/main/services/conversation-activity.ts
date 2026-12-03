/**
 * 会话级互斥锁。
 *
 * 同一会话同时只允许一个长任务：聊天流式与图片/视频生成共用这把锁，
 * 防止两条链路交错写入占位消息，或用半完成的回复重建历史。
 */
export class ConversationActivity {
  /** 会话 ID → 当前占用者的请求 ID。 */
  private readonly active = new Map<string, string>()

  /** 占用会话；已被占用时抛出可直接展示的中文错误。 */
  acquire(conversationId: string, ownerId: string): void {
    if (this.active.has(conversationId)) {
      throw new Error('该会话正在生成内容，请稍候')
    }
    this.active.set(conversationId, ownerId)
  }

  /** 释放会话；只有持有者本人才能释放，避免误清他人的锁。 */
  release(conversationId: string, ownerId: string): void {
    if (this.active.get(conversationId) === ownerId) {
      this.active.delete(conversationId)
    }
  }

  /** 会话是否被占用。 */
  isBusy(conversationId: string): boolean {
    return this.active.has(conversationId)
  }

  /** 清空全部锁；退出或测试时使用。 */
  clear(): void {
    this.active.clear()
  }
}
