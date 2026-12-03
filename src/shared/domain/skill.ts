/**
 * AI 技能的领域类型。
 *
 * 技能是「可复用的系统指令 + 工具开关」：启用后指令拼接到系统提示词，
 * 勾选工具则限制本次请求可用的内置工具。技能定义存主进程数据库，
 * 由设置页/技能页/对话技能条共同管理。
 */

/** 技能可声明的内置工具。 */
export type SkillTool = 'image' | 'vision'

/** 全部合法工具（用于校验与界面渲染）。 */
export const SKILL_TOOLS: readonly SkillTool[] = ['image', 'vision']

/** 一个技能。 */
export interface Skill {
  id: string
  /** 展示名，1..60。 */
  name: string
  /** 一句话说明，≤300。 */
  description: string
  /** 系统指令正文，1..20000。 */
  instructions: string
  /** 勾选后本次请求只启用这些工具。 */
  tools: SkillTool[]
  /** 新会话/未显式选择时默认启用。 */
  enabledByDefault: boolean
  createdAt: string
  updatedAt: string
}

/** 保存技能的输入（id 存在即更新）。 */
export interface SkillSaveInput {
  id?: string
  name: string
  description?: string
  instructions: string
  tools?: SkillTool[]
  enabledByDefault?: boolean
}

/** 技能变更来源。 */
export type SkillChangeSource = 'ai' | 'manual'

/** 主进程向渲染层推送的技能变更。 */
export interface SkillChangedPush {
  skill: Skill
  source: SkillChangeSource
}

/** 技能校验/业务错误。 */
export class SkillError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** 同名冲突时携带现有技能 ID。 */
    readonly existingId?: string
  ) {
    super(message)
    this.name = 'SkillError'
  }
}
