/**
 * AI 技能服务：校验、同名检测、默认启用与按会话解析。
 *
 * 技能正文会进入系统提示词，因此在这里统一做长度上限与工具白名单，
 * 避免 AI 或 IPC 写入超长/非法的技能体。
 */
import type {
  Skill,
  SkillChangeSource,
  SkillChangedPush,
  SkillSaveInput,
  SkillTool
} from '@shared/domain/skill'
import { SKILL_TOOLS, SkillError } from '@shared/domain/skill'
import { SKILL_LIMITS } from '@shared/constants/limits'
import type {
  SkillRepository,
  SkillWriteInput
} from '../repositories/skill.repo'

/** 技能数量上限；超过后拒绝新建（更新不受限）。 */
export const MAX_SKILLS = SKILL_LIMITS.maxSkills
export const SKILL_NAME_MAX = SKILL_LIMITS.nameChars
export const SKILL_DESCRIPTION_MAX = SKILL_LIMITS.descriptionChars
export const SKILL_INSTRUCTIONS_MAX = SKILL_LIMITS.instructionsChars
/** 单次请求最多拼接的技能数。 */
export const MAX_ACTIVE_SKILLS = SKILL_LIMITS.maxActive

function isSkillTool(value: unknown): value is SkillTool {
  return typeof value === 'string' && (SKILL_TOOLS as readonly string[]).includes(value)
}

/** 技能服务。 */
export class SkillService {
  constructor(
    private readonly repo: SkillRepository,
    private readonly broadcast?: (push: SkillChangedPush) => void
  ) {}

  list(): Skill[] {
    return this.repo.list()
  }

  defaults(): Skill[] {
    return this.repo.listDefaults()
  }

  /** 保存（id 存在即更新）；手动与 AI 共用。 */
  save(input: SkillSaveInput, source: SkillChangeSource = 'manual'): Skill {
    const normalized = this.normalize(input)

    if (input.id) {
      const existing = this.repo.get(input.id)
      if (!existing) {
        throw new SkillError('skill_not_found', `技能不存在：${input.id}`)
      }
      const sameName = this.repo.findByName(normalized.name)
      if (sameName && sameName.id !== input.id) {
        throw new SkillError(
          'skill_name_exists',
          `同名技能已存在：${sameName.name}`,
          sameName.id
        )
      }
      const updated = this.repo.update(input.id, normalized)
      if (!updated) throw new SkillError('skill_not_found', '技能更新失败')
      this.emit(updated, source)
      return updated
    }

    const sameName = this.repo.findByName(normalized.name)
    if (sameName) {
      throw new SkillError(
        'skill_name_exists',
        `同名技能已存在：${sameName.name}；如需修改请带上 id`,
        sameName.id
      )
    }
    if (this.repo.count() >= MAX_SKILLS) {
      throw new SkillError('skill_limit', `技能数量已达上限（${MAX_SKILLS}）`)
    }
    const created = this.repo.create(normalized)
    this.emit(created, source)
    return created
  }

  remove(id: string): void {
    this.repo.delete(id)
  }

  setDefault(id: string, enabled: boolean): Skill {
    const updated = this.repo.setDefault(id, enabled)
    if (!updated) throw new SkillError('skill_not_found', `技能不存在：${id}`)
    this.emit(updated, 'manual')
    return updated
  }

  /**
   * 解析本次请求生效的技能。
   *
   * - 显式数组：按顺序取存在的技能，空数组表示一个都不用；
   * - `null`/缺省：使用默认启用技能。
   */
  resolveActive(
    skillIds: string[] | null | undefined,
    limit = MAX_ACTIVE_SKILLS
  ): Skill[] {
    if (skillIds === null || skillIds === undefined) {
      return this.repo.listDefaults().slice(0, limit)
    }
    const result: Skill[] = []
    for (const id of new Set(skillIds)) {
      if (result.length >= limit) break
      const skill = this.repo.get(id)
      if (skill) result.push(skill)
    }
    return result
  }

  private normalize(input: SkillSaveInput): SkillWriteInput {
    const name = input.name.replace(/\s+/g, ' ').trim()
    if (!name) throw new SkillError('invalid_name', '技能名称不能为空')
    if (name.length > SKILL_NAME_MAX) {
      throw new SkillError(
        'invalid_name',
        `技能名称不能超过 ${SKILL_NAME_MAX} 个字符`
      )
    }
    const description = (input.description ?? '').trim().slice(0, SKILL_DESCRIPTION_MAX)
    const instructions = input.instructions.trim()
    if (!instructions) {
      throw new SkillError('invalid_instructions', '技能指令不能为空')
    }
    if (instructions.length > SKILL_INSTRUCTIONS_MAX) {
      throw new SkillError(
        'invalid_instructions',
        `技能指令不能超过 ${SKILL_INSTRUCTIONS_MAX} 个字符`
      )
    }
    const tools = [...new Set((input.tools ?? []).filter(isSkillTool))]
    return {
      name,
      description,
      instructions,
      tools,
      enabledByDefault: input.enabledByDefault === true
    }
  }

  private emit(skill: Skill, source: SkillChangeSource): void {
    this.broadcast?.({ skill, source })
  }
}
