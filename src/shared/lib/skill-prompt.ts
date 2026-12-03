/**
 * 技能提示词与对话围栏的纯函数。
 *
 * - 已启用技能的指令按预算拼成系统提示片段；
 * - AI 通过 ```skill 围栏返回技能草稿，主进程解析后保存；
 * - 所有函数不依赖 Electron/Node，便于单测。
 */
import type { Skill, SkillSaveInput, SkillTool } from '../domain/skill'
import { SKILL_TOOLS } from '../domain/skill'

/** 技能目录最多展示的条数。 */
const MAX_CATALOG_ITEMS = 30
/** 单条目录行的硬上限。 */
const MAX_CATALOG_LINE = 200
/** 判断用户是否在要求配置技能。 */
const SKILL_INTENT_RE = /(技能|skill)/i
/** ```skill 围栏；同时兼容围栏后直接跟 JSON 的单行写法。 */
const SKILL_FENCE_RE = /```skill\s*([\s\S]*?)```/gi

/** 拼装「现有技能」目录，供 AI 判断更新还是新建。 */
export function composeSkillCatalog(skills: Skill[], budget = 2000): string {
  if (skills.length === 0 || budget <= 0) return ''
  const lines: string[] = []
  let used = 0
  for (const skill of skills.slice(0, MAX_CATALOG_ITEMS)) {
    const description = skill.description.trim()
    const line = `- ${skill.id} ${skill.name}${description ? ` — ${description}` : ''}`
      .replace(/\s+/g, ' ')
      .slice(0, MAX_CATALOG_LINE)
    if (used + line.length + 1 > budget) break
    lines.push(line)
    used += line.length + 1
  }
  return lines.join('\n')
}

/** 技能提示拼装结果。 */
export interface SkillPromptResult {
  text: string
  usedSkillIds: string[]
  truncated: boolean
}

/**
 * 把启用技能拼成系统提示片段。
 *
 * 超出预算时停止；第一个技能本身超预算时截断其指令（仍保留技能名），
 * 避免整段技能完全失效。
 */
export function composeSkillPrompt(
  skills: Skill[],
  budget = 12_000
): SkillPromptResult {
  if (skills.length === 0 || budget <= 0) {
    return { text: '', usedSkillIds: [], truncated: false }
  }
  const header = '【已启用技能】'
  const usedSkillIds: string[] = []
  const blocks: string[] = []
  let used = header.length + 1
  let truncated = false

  for (const skill of skills) {
    const prefix = `## 技能：${skill.name}（id: ${skill.id}）\n`
    const body = skill.instructions.trim()
    const block = `${prefix}${body}\n`
    if (used + block.length <= budget) {
      blocks.push(block)
      usedSkillIds.push(skill.id)
      used += block.length
      continue
    }

    // 第一个技能就放不下：尽量保留前缀 + 部分指令。
    if (blocks.length === 0) {
      const remaining = budget - used - prefix.length - 16
      if (remaining > 200) {
        blocks.push(`${prefix}${body.slice(0, remaining)}\n（指令已截断）\n`)
        usedSkillIds.push(skill.id)
      }
    }
    truncated = true
    break
  }

  if (blocks.length === 0) {
    return { text: '', usedSkillIds, truncated: true }
  }
  const tail = truncated ? '（其余技能因长度限制未加载）\n' : ''
  return {
    text: `${header}\n${blocks.join('')}${tail}`,
    usedSkillIds,
    truncated
  }
}

/** 用户是否在要求创建/修改技能（决定注入创建指令并解析围栏）。 */
export function shouldWriteSkill(content: string): boolean {
  return SKILL_INTENT_RE.test(content)
}

/** 技能草稿解析结果。 */
export interface SkillDraftResult {
  draft: SkillSaveInput
  /** 移除围栏后的正文。 */
  stripped: string
}

function toToolList(value: unknown): SkillTool[] {
  if (!Array.isArray(value)) return []
  const result: SkillTool[] = []
  for (const item of value) {
    if (
      typeof item === 'string' &&
      (SKILL_TOOLS as readonly string[]).includes(item) &&
      !result.includes(item as SkillTool)
    ) {
      result.push(item as SkillTool)
    }
  }
  return result
}

function parseDraft(raw: string): SkillSaveInput | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim())
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const value = parsed as Record<string, unknown>
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const instructions =
    typeof value.instructions === 'string' ? value.instructions.trim() : ''
  if (!name || !instructions) return null
  return {
    ...(typeof value.id === 'string' && value.id.trim()
      ? { id: value.id.trim() }
      : {}),
    name,
    ...(typeof value.description === 'string'
      ? { description: value.description.trim() }
      : {}),
    instructions,
    tools: toToolList(value.tools),
    enabledByDefault: value.enabledByDefault === true
  }
}

/**
 * 解析回答中的 ```skill 围栏。
 *
 * 只取最后一个可解析的块；返回移除所有 skill 围栏后的正文。
 */
export function extractSkillDraft(content: string): SkillDraftResult | null {
  const matches = [...content.matchAll(SKILL_FENCE_RE)]
  if (matches.length === 0) return null

  let draft: SkillSaveInput | null = null
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const raw = matches[index]?.[1]
    if (!raw) continue
    draft = parseDraft(raw)
    if (draft) break
  }

  const stripped = content
    .replace(SKILL_FENCE_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return draft ? { draft, stripped } : null
}
