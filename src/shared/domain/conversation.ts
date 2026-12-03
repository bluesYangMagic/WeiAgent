/**
 * 会话的领域类型。
 *
 * 会话固定绑定一个供应商与模型；切换模型需显式调用 `conversation:set-model`。
 */

/** 一次对话会话的元数据。 */
export interface Conversation {
  /** 会话 ID。 */
  id: string
  /** 侧边栏展示的标题。 */
  title: string
  /** 当前绑定的供应商 ID。 */
  providerId: string
  /** 当前绑定的模型 ID。 */
  model: string
  /**
   * 本会话显式启用的技能 ID。
   * `null`/缺省 = 未显式选择，使用默认启用技能；空数组 = 明确一个都不用。
   */
  skillIds?: string[] | null
  /** 创建时间的 ISO 8601 字符串。 */
  createdAt: string
  /** 最近更新时间的 ISO 8601 字符串。 */
  updatedAt: string
}
