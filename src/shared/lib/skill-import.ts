/**
 * 技能文件导入的纯逻辑。
 *
 * 支持 `.md`（最小 frontmatter）、`.json`（单个/数组/`{skills:[]}`）与 `.txt`。
 * 本模块不依赖 DOM：文件读取与编码检测放在渲染层，这里只接收字符串，
 * 便于单测，也不会污染主进程的 TS 编译目标。
 */
import { SKILL_LIMITS } from '../constants/limits'
import type { Skill, SkillSaveInput, SkillTool } from '../domain/skill'
import { SKILL_TOOLS } from '../domain/skill'

const SUPPORTED_EXTENSIONS = ['.md', '.markdown', '.json', '.txt'] as const
const GENERIC_NAMES = new Set(['skill', 'skills', 'index', 'readme', 'untitled'])
const TRUE_VALUES = new Set(['true', 'yes', '1', 'on'])
const FALSE_VALUES = new Set(['false', 'no', '0', 'off'])

/** 一个从文件解析出的技能草稿。 */
export interface ParsedSkillItem {
  sourceFile: string
  /** 预览中展示的来源（文件 / 文件第 N 项）。 */
  label: string
  /** 已 trim 的指令正文。 */
  instructions: string
  /** 文件显式提供的名称；更新时缺席则保留原名称。 */
  name?: string
  /** 文件显式提供的说明；缺席时更新保留原值。 */
  description?: string
  /** 文件显式提供的工具；缺席时更新保留原值，显式 [] 表示清空。 */
  tools?: SkillTool[]
  /** 文件显式提供的默认启用；缺席时更新保留原值。 */
  enabledByDefault?: boolean
  /** JSON 中携带的 id；本地不存在时会在规划阶段丢弃。 */
  explicitId?: string
  /** 文件名推导出的兜底名称。 */
  fallbackName: string
  warnings: string[]
}

/** 单个文件的解析结果。 */
export interface SkillFileParse {
  items: ParsedSkillItem[]
  errors: string[]
}

/** 导入动作。 */
export type ImportAction = 'create' | 'update' | 'copy' | 'skip'

/** 规划后的单项。 */
export interface ImportPlanItem {
  index: number
  item: ParsedSkillItem
  /** 匹配到的本地技能；null 表示新建。 */
  match: Skill | null
  defaultAction: 'create' | 'update' | 'skip'
  /** 展示/最终使用的名称（副本的最终名称由 buildImportInputs 计算）。 */
  resolvedName: string
  warnings: string[]
  blockedReason?: string
}

/** 最终构建出的可导入项。 */
export interface BuiltImportItem {
  index: number
  action: 'create' | 'update' | 'copy'
  name: string
  input: SkillSaveInput
}

/** 被阻止的项（冲突/上限）。 */
export interface BlockedImportItem {
  index: number
  name: string
  reason: string
}

/** 最终构建结果。 */
export interface ImportBuildResult {
  items: BuiltImportItem[]
  blocked: BlockedImportItem[]
  /** 导入后默认启用技能总数，用于 >MAX_ACTIVE 的提示。 */
  defaultEnabledCount: number
}

function normalizeText(raw: string): string {
  return raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/** 文件名去掉扩展名与目录，作为兜底名称。 */
export function skillFileBaseName(fileName: string): string {
  const base = (fileName.split(/[\\/]/).pop() ?? fileName)
    .replace(/\.(md|markdown|json|txt)$/i, '')
    .trim()
  return base || '未命名技能'
}

/** 是否支持导入的扩展名。 */
export function isSkillFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  return SUPPORTED_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function extensionOf(fileName: string): string {
  const lower = fileName.toLowerCase()
  return SUPPORTED_EXTENSIONS.find((extension) => lower.endsWith(extension)) ?? ''
}

function parseBoolean(value: string): boolean | undefined {
  const lower = value.trim().toLowerCase()
  if (TRUE_VALUES.has(lower)) return true
  if (FALSE_VALUES.has(lower)) return false
  return undefined
}

function filterTools(value: unknown, warnings: string[]): SkillTool[] | undefined {
  if (!Array.isArray(value)) {
    warnings.push('tools 不是数组，已忽略')
    return undefined
  }
  const seen = new Set<SkillTool>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const tool = item.trim().toLowerCase()
    if ((SKILL_TOOLS as readonly string[]).includes(tool)) {
      seen.add(tool as SkillTool)
    } else if (tool) {
      warnings.push(`忽略未知工具：${tool}`)
    }
  }
  return [...seen]
}

/** 解析 tools 的标量/内联数组写法。 */
function parseToolsScalar(value: string, warnings: string[]): SkillTool[] {
  let raw = value.trim()
  if (raw.startsWith('[') && raw.endsWith(']')) raw = raw.slice(1, -1)
  const parts = raw
    .split(/[,\s]+/)
    .map((part) => unquote(part).toLowerCase())
    .filter(Boolean)
  return filterTools(parts, warnings) ?? []
}

/** 取正文第一个 H1；跳过代码围栏。 */
function firstHeading(body: string): string | null {
  let fence: string | null = null
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const marker = trimmed.slice(0, 3)
      if (fence === marker) fence = null
      else if (!fence) fence = marker
      continue
    }
    if (fence) continue
    const match = /^#\s+(.+?)\s*#*\s*$/.exec(trimmed)
    if (match?.[1]?.trim()) return match[1].trim()
  }
  return null
}

interface FrontmatterData {
  name?: string
  description?: string
  tools?: SkillTool[]
  enabledByDefault?: boolean
  id?: string
  warnings: string[]
}

/** 最小 YAML 子集：key: value、tools 列表、> / | 基本多行。 */
function parseFrontmatter(header: string): FrontmatterData {
  const data: FrontmatterData = { warnings: [] }
  const lines = header.split('\n')

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) {
      data.warnings.push(`无法解析的 frontmatter 行：${trimmed.slice(0, 60)}`)
      continue
    }
    const key = (match[1] ?? '').toLowerCase()
    let value = (match[2] ?? '').trim()

    // 收集缩进续行：tools 列表或 > / | 多行。
    const continuation: string[] = []
    let cursor = index + 1
    while (cursor < lines.length && /^\s+/.test(lines[cursor] ?? '')) {
      const item = (lines[cursor] ?? '').trim()
      if (item) continuation.push(item)
      cursor += 1
    }
    const isBlockScalar = /^[>|][+-]?$/.test(value)
    if (isBlockScalar) {
      value = value.startsWith('>') ? continuation.join(' ') : continuation.join('\n')
    } else if (key === 'tools' && continuation.length > 0) {
      const items = continuation
        .map((item) => /^-\s*(.+)$/.exec(item)?.[1]?.trim() ?? '')
        .filter(Boolean)
      if (items.length > 0) {
        value = value ? `${value}, ${items.join(', ')}` : items.join(', ')
      }
    }
    // 续行已被本键消费（或属于未知嵌套结构），跳过它们，避免再次按 key 解析。
    if (continuation.length > 0) index = cursor - 1

    switch (key) {
      case 'name':
        data.name = unquote(value)
        break
      case 'description':
        data.description = unquote(value)
        break
      case 'tools':
        if (value) data.tools = parseToolsScalar(value, data.warnings)
        break
      case 'enabledbydefault':
      case 'enabled_by_default':
      case 'enabled':
      case 'default': {
        const parsed = parseBoolean(value)
        if (parsed === undefined) {
          data.warnings.push(`无法识别 enabledByDefault 值：${value}`)
        } else {
          data.enabledByDefault = parsed
        }
        break
      }
      case 'id':
        data.id = unquote(value)
        break
      default:
        // 未知字段忽略，避免把示例/注释字段当成错误。
        break
    }
  }
  return data
}

function markdownItem(
  fileName: string,
  content: string
): SkillFileParse {
  const normalized = normalizeText(content)
  let data: FrontmatterData = { warnings: [] }
  let body = normalized

  if (normalized.startsWith('---\n')) {
    const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized)
    if (!match) {
      return {
        items: [],
        errors: [`${fileName}：frontmatter 缺少结束的 ---`]
      }
    }
    data = parseFrontmatter(match[1] ?? '')
    body = normalized.slice(match[0].length)
  }

  const instructions = body.trim()
  if (!instructions) {
    return { items: [], errors: [`${fileName}：指令为空`] }
  }

  const base = skillFileBaseName(fileName)
  const heading = firstHeading(body)
  const explicitName = data.name?.trim() || heading || ''
  const errors: string[] = []
  const warnings = [...data.warnings]

  let name = explicitName
  if (!name) {
    if (GENERIC_NAMES.has(base.toLowerCase())) {
      return {
        items: [],
        errors: [
          `${fileName}：缺少技能名称（请在 frontmatter 或 # 标题中提供名称）`
        ]
      }
    }
    name = base
  }
  name = collapse(name)
  if (name.length > SKILL_LIMITS.nameChars) {
    return {
      items: [],
      errors: [`${fileName}：技能名称超过 ${SKILL_LIMITS.nameChars} 个字符`]
    }
  }

  let description = data.description?.trim()
  if (description && description.length > SKILL_LIMITS.descriptionChars) {
    description = description.slice(0, SKILL_LIMITS.descriptionChars)
    warnings.push('说明超过 300 字，已截断')
  }

  return {
    items: [
      {
        sourceFile: fileName,
        label: fileName,
        instructions,
        ...(explicitName ? { name } : {}),
        // 显式空说明也要保留（更新时用于清空）。
        ...(data.description !== undefined ? { description: description ?? '' } : {}),
        ...(data.tools !== undefined ? { tools: data.tools } : {}),
        ...(data.enabledByDefault !== undefined
          ? { enabledByDefault: data.enabledByDefault }
          : {}),
        ...(data.id ? { explicitId: data.id } : {}),
        fallbackName: base,
        warnings
      }
    ],
    errors
  }
}

function jsonItem(
  entry: unknown,
  index: number,
  fileName: string,
  single: boolean
): ParsedSkillItem | string {
  const label = single ? fileName : `${fileName} 第 ${index + 1} 项`
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return `${label}：必须是对象`
  }
  const value = entry as Record<string, unknown>
  const warnings: string[] = []
  const base = skillFileBaseName(fileName)

  const rawName = typeof value.name === 'string' ? value.name.trim() : ''
  let name = rawName ? collapse(rawName) : ''
  if (!name) {
    if (!single) return `${label}：缺少 name`
    if (GENERIC_NAMES.has(base.toLowerCase())) {
      return `${label}：缺少 name（文件名过于通用）`
    }
    name = base
  }
  if (name.length > SKILL_LIMITS.nameChars) {
    return `${label}：技能名称超过 ${SKILL_LIMITS.nameChars} 个字符`
  }

  const rawInstructions =
    typeof value.instructions === 'string'
      ? value.instructions
      : typeof value.content === 'string'
        ? value.content
        : ''
  const instructions = rawInstructions.trim()
  if (!instructions) return `${label}：缺少 instructions`
  if (instructions.length > SKILL_LIMITS.instructionsChars) {
    return `${label}：指令超过 ${SKILL_LIMITS.instructionsChars} 个字符`
  }

  let description: string | undefined
  if ('description' in value) {
    if (typeof value.description === 'string') {
      description = value.description.trim()
      if (description.length > SKILL_LIMITS.descriptionChars) {
        description = description.slice(0, SKILL_LIMITS.descriptionChars)
        warnings.push('说明超过 300 字，已截断')
      }
    } else if (value.description !== null) {
      warnings.push('description 不是字符串，已忽略')
    }
  }

  const tools =
    'tools' in value ? filterTools(value.tools, warnings) : undefined

  let enabledByDefault: boolean | undefined
  const rawEnabled =
    'enabledByDefault' in value
      ? value.enabledByDefault
      : 'enabled' in value
        ? value.enabled
        : undefined
  if (rawEnabled !== undefined) {
    if (typeof rawEnabled === 'boolean') enabledByDefault = rawEnabled
    else warnings.push('enabledByDefault 不是布尔值，已忽略')
  }

  const explicitId = typeof value.id === 'string' ? value.id.trim() : undefined

  return {
    sourceFile: fileName,
    label,
    instructions,
    ...(rawName ? { name } : {}),
    ...('description' in value && typeof value.description === 'string'
      ? { description: description ?? '' }
      : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(enabledByDefault !== undefined ? { enabledByDefault } : {}),
    ...(explicitId ? { explicitId } : {}),
    fallbackName: base,
    warnings
  }
}

function jsonParse(fileName: string, content: string): SkillFileParse {
  const raw = normalizeText(content).trim()
  if (!raw) return { items: [], errors: [`${fileName}：文件为空`] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      items: [],
      errors: [`${fileName}：JSON 解析失败（${(error as Error).message}）`]
    }
  }

  let list: unknown[]
  let single = false
  if (Array.isArray(parsed)) {
    list = parsed
  } else if (parsed && typeof parsed === 'object') {
    const object = parsed as Record<string, unknown>
    if (Array.isArray(object.skills)) {
      list = object.skills
    } else if (object.skill !== undefined) {
      list = [object.skill]
      single = true
    } else {
      list = [parsed]
      single = true
    }
  } else {
    return { items: [], errors: [`${fileName}：JSON 顶层必须是对象或数组`] }
  }

  if (list.length === 0) {
    return { items: [], errors: [`${fileName}：没有可导入的技能`] }
  }

  const items: ParsedSkillItem[] = []
  const errors: string[] = []
  list.forEach((entry, index) => {
    const result = jsonItem(entry, index, fileName, single && list.length === 1)
    if (typeof result === 'string') errors.push(result)
    else items.push(result)
  })
  return { items, errors }
}

function textParse(fileName: string, content: string): SkillFileParse {
  const instructions = normalizeText(content).trim()
  if (!instructions) return { items: [], errors: [`${fileName}：指令为空`] }
  if (instructions.length > SKILL_LIMITS.instructionsChars) {
    return {
      items: [],
      errors: [`${fileName}：指令超过 ${SKILL_LIMITS.instructionsChars} 个字符`]
    }
  }
  const base = skillFileBaseName(fileName)
  if (GENERIC_NAMES.has(base.toLowerCase())) {
    return {
      items: [],
      errors: [`${fileName}：缺少技能名称（文件名过于通用）`]
    }
  }
  return {
    items: [
      {
        sourceFile: fileName,
        label: fileName,
        instructions,
        fallbackName: base,
        warnings: []
      }
    ],
    errors: []
  }
}

/** 解析单个技能文件；不读磁盘。 */
export function parseSkillFile(fileName: string, content: string): SkillFileParse {
  const extension = extensionOf(fileName)
  if (!extension) {
    return {
      items: [],
      errors: [`${fileName}：不支持的文件类型（仅 .md/.json/.txt）`]
    }
  }
  if (extension === '.json') return jsonParse(fileName, content)
  if (extension === '.txt') return textParse(fileName, content)
  return markdownItem(fileName, content)
}

/** 按 id/名称匹配本地技能并去重、计算默认动作与上限。 */
export function planSkillImport(
  items: ParsedSkillItem[],
  existing: Skill[],
  room = Math.max(0, SKILL_LIMITS.maxSkills - existing.length)
): ImportPlanItem[] {
  const seenMatchIds = new Set<string>()
  const seenCreateNames = new Set<string>()
  let remaining = room

  return items.map((item, index) => {
    const warnings = [...item.warnings]
    let match: Skill | null = null

    if (item.explicitId) {
      match = existing.find((skill) => skill.id === item.explicitId) ?? null
      if (!match) warnings.push('文件中的技能 ID 不存在，已改为按名称匹配')
    }
    if (!match) {
      const candidateName = item.name ?? item.fallbackName
      match = existing.find((skill) => skill.name === candidateName) ?? null
    }

    const resolvedName = item.name ?? match?.name ?? item.fallbackName
    let defaultAction: ImportPlanItem['defaultAction'] = match
      ? 'update'
      : 'create'
    let blockedReason: string | undefined

    if (match && seenMatchIds.has(match.id)) {
      defaultAction = 'skip'
      warnings.push('同一技能在本次导入中出现多次，保留第一项')
    } else if (!match && seenCreateNames.has(resolvedName)) {
      defaultAction = 'skip'
      warnings.push('批次内出现同名新技能，保留第一项')
    } else if (!match) {
      if (remaining <= 0) {
        defaultAction = 'skip'
        blockedReason = `超过 ${SKILL_LIMITS.maxSkills} 个技能上限`
      } else {
        remaining -= 1
      }
    }

    if (match) seenMatchIds.add(match.id)
    else seenCreateNames.add(resolvedName)

    return {
      index,
      item,
      match,
      defaultAction,
      resolvedName,
      warnings,
      ...(blockedReason ? { blockedReason } : {})
    }
  })
}

/** 名称去重：`名称 (2)`、`名称 (3)`，并保证不超过 60 字符。 */
export function uniqueSkillName(
  base: string,
  taken: ReadonlySet<string>,
  max = SKILL_LIMITS.nameChars
): string {
  const clean = collapse(base) || '未命名技能'
  const trimmed = clean.slice(0, max).trim()
  if (!taken.has(trimmed)) return trimmed
  for (let index = 2; index < 1000; index += 1) {
    const suffix = ` (${index})`
    const prefix = clean.slice(0, Math.max(1, max - suffix.length)).trimEnd()
    const candidate = `${prefix}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  return trimmed
}

/**
 * 根据用户动作生成最终保存输入。
 *
 * 更新时缺席字段从匹配到的现有技能补齐，避免文件未写 tools/default 就清空。
 * UI 展示最终名称、上限与默认启用数量都应以本函数结果为准。
 */
export function buildImportInputs(
  plan: ImportPlanItem[],
  actions: Record<number, ImportAction>,
  existing: Skill[]
): ImportBuildResult {
  const taken = new Set(existing.map((skill) => skill.name))
  let remaining = Math.max(0, SKILL_LIMITS.maxSkills - existing.length)
  let defaultEnabledCount = existing.filter((skill) => skill.enabledByDefault).length

  const items: BuiltImportItem[] = []
  const blocked: BlockedImportItem[] = []

  for (const entry of plan) {
    const action = actions[entry.index] ?? entry.defaultAction
    if (action === 'skip') continue
    if (entry.blockedReason) {
      blocked.push({
        index: entry.index,
        name: entry.resolvedName,
        reason: entry.blockedReason
      })
      continue
    }

    const item = entry.item
    const match = entry.match

    if (action === 'update') {
      if (!match) {
        blocked.push({
          index: entry.index,
          name: entry.resolvedName,
          reason: '要更新的技能不存在'
        })
        continue
      }
      const name = collapse(item.name ?? match.name)
      if (name.length > SKILL_LIMITS.nameChars) {
        blocked.push({
          index: entry.index,
          name,
          reason: `名称超过 ${SKILL_LIMITS.nameChars} 个字符`
        })
        continue
      }
      if (name !== match.name && taken.has(name)) {
        blocked.push({
          index: entry.index,
          name,
          reason: '新名称与其他技能重复'
        })
        continue
      }
      const enabledByDefault = item.enabledByDefault ?? match.enabledByDefault
      if (match.enabledByDefault && !enabledByDefault) defaultEnabledCount -= 1
      if (!match.enabledByDefault && enabledByDefault) defaultEnabledCount += 1
      if (name !== match.name) {
        taken.delete(match.name)
        taken.add(name)
      }
      items.push({
        index: entry.index,
        action: 'update',
        name,
        input: {
          id: match.id,
          name,
          description: item.description ?? match.description,
          instructions: item.instructions,
          tools: item.tools ?? match.tools,
          enabledByDefault
        }
      })
      continue
    }

    // create / copy 都消耗技能数量上限。
    if (remaining <= 0) {
      blocked.push({
        index: entry.index,
        name: entry.resolvedName,
        reason: `超过 ${SKILL_LIMITS.maxSkills} 个技能上限`
      })
      continue
    }
    const base = collapse(item.name ?? match?.name ?? item.fallbackName)
    const name =
      action === 'copy' || taken.has(base)
        ? uniqueSkillName(base, taken)
        : base
    if (name.length > SKILL_LIMITS.nameChars) {
      blocked.push({
        index: entry.index,
        name,
        reason: `名称超过 ${SKILL_LIMITS.nameChars} 个字符`
      })
      continue
    }
    const enabledByDefault =
      item.enabledByDefault ?? match?.enabledByDefault ?? false
    if (enabledByDefault) defaultEnabledCount += 1
    taken.add(name)
    remaining -= 1
    items.push({
      index: entry.index,
      action: action === 'copy' ? 'copy' : 'create',
      name,
      input: {
        name,
        description: item.description ?? match?.description ?? '',
        instructions: item.instructions,
        tools: item.tools ?? match?.tools ?? [],
        enabledByDefault
      }
    })
  }

  return { items, blocked, defaultEnabledCount }
}
