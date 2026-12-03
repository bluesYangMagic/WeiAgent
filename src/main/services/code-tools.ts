/**
 * 代码助手的客户端工具。
 *
 * 所有工具都在主进程执行：列目录、读文件、搜索、提交改动提案。
 * `code_propose_edits` 只把完整文件内容交给上层生成 Diff，绝不直接写盘。
 */
import type {
  CodeFileNode,
  CodePlan,
  CodePlanStep,
  GeneratedFile,
  WorkspaceMode
} from '@shared/domain/workspace'
import { LIMITS } from '@shared/constants/limits'
import type { ToolDefinition } from './canvas-tools'
import type { WorkspaceFilesService } from './workspace-files'

const MAX_PROPOSAL_FILES = LIMITS.maxProposalFiles
const MAX_PROPOSAL_CHARS = 200_000
const MAX_PROPOSAL_BYTES = 1_000_000
const MAX_READ_CHARS = 40_000
const TREE_LINE_LIMIT = 200
const TREE_CHAR_LIMIT = 6_000
const MAX_PLAN_STEPS = 12
const MAX_PLAN_SUMMARY_CHARS = 2_000
const MAX_PLAN_TITLE_CHARS = 200
const MAX_PLAN_DESCRIPTION_CHARS = 1_200
const MAX_PLAN_FILES = 20
const PLAN_RISKS = new Set(['low', 'medium', 'high'])

/** 工具执行失败；调用方会把它转成 `ok:false` 的工具结果。 */
export class CodeToolError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

/** 代码工具执行上下文。 */
export interface CodeToolContext {
  workspaceId: string
  files: WorkspaceFilesService
  /** 当前模式；计划模式下不能提交文件改动。 */
  mode?: WorkspaceMode
  /** 保存提案；由上层写入 run 并向渲染层广播。 */
  propose: (files: GeneratedFile[], summary?: string) => void
  /** 保存计划书；仅计划模式。 */
  plan?: (plan: CodePlan) => void
}

/** 执行结果：数据会作为工具结果回填给模型。 */
export interface CodeToolExecution {
  data: Record<string, unknown>
}

function fn(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = []
): ToolDefinition {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties, required }
    }
  }
}

/** 只读工具：计划与自动模式都可使用。 */
const CODE_READ_ONLY_TOOL_DEFINITIONS: ToolDefinition[] = [
  fn(
    'code_list_files',
    '列出工作区项目树（相对路径），可传目录路径查看子目录。node_modules/.git/dist/out 与 .next/.nuxt 等构建缓存目录已被隐藏；输出过多时会截断，可用 path 查看子目录。',
    {
      path: {
        type: 'string',
        description: '相对项目根目录的目录路径；省略表示根目录'
      }
    }
  ),
  fn(
    'code_read_file',
    '读取项目内的文本文件。可用 startLine/endLine 读取指定行范围；内容过长会被截断。',
    {
      path: { type: 'string', description: '相对项目根目录的文件路径' },
      startLine: { type: 'number', description: '起始行（从 1 开始，可选）' },
      endLine: { type: 'number', description: '结束行（含，可选）' }
    },
    ['path']
  ),
  fn(
    'code_search',
    '在项目内递归搜索文本（大小写不敏感），返回文件路径、行号与行内容。最多 50 条。',
    {
      query: { type: 'string', description: '要搜索的文本' },
      path: { type: 'string', description: '起始相对目录（可选）' },
      maxResults: { type: 'number', description: '最多返回条数（默认 20，上限 50）' }
    },
    ['query']
  )
]

/** 自动模式：提交完整文件改动提案。 */
const CODE_PROPOSE_EDITS_DEFINITION = fn(
  'code_propose_edits',
  `提交完整文件内容作为改动提案；不会写盘，用户会在 Diff 中审查并应用。单次最多 ${LIMITS.maxProposalFiles} 个文件。路径必须是项目内的相对路径。`,
  {
    summary: { type: 'string', description: '本次改动的一句话说明（可选）' },
    files: {
      type: 'array',
      description: '要写入/修改的文件列表；每项提供完整内容',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对项目根目录的文件路径' },
          content: { type: 'string', description: '完整文件内容' }
        },
        required: ['path', 'content']
      }
    }
  },
  ['files']
)

/** 计划模式：提交结构化分步计划；不写盘。 */
const CODE_PROPOSE_PLAN_DEFINITION = fn(
  'code_propose_plan',
  '提交代码改造计划（只读，不写盘）。只在计划模式可用；每步说明要改什么、涉及文件与风险。提交后本轮结束，等待用户逐项确认。',
  {
    summary: { type: 'string', description: '计划的一句话摘要（可选）' },
    steps: {
      type: 'array',
      description: '按执行顺序排列的改造步骤（1-12 步）',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '步骤标题' },
          description: { type: 'string', description: '具体改动说明' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: '涉及的项目相对路径（可选）'
          },
          risk: {
            type: 'string',
            enum: ['low', 'medium', 'high'],
            description: '风险等级（可选）'
          }
        },
        required: ['title', 'description']
      }
    }
  },
  ['steps']
)

/** 按模式返回可用的代码工具。 */
export function codeToolDefinitions(
  mode: WorkspaceMode = 'auto'
): ToolDefinition[] {
  return mode === 'plan'
    ? [...CODE_READ_ONLY_TOOL_DEFINITIONS, CODE_PROPOSE_PLAN_DEFINITION]
    : [...CODE_READ_ONLY_TOOL_DEFINITIONS, CODE_PROPOSE_EDITS_DEFINITION]
}

/** 自动模式工具集（兼容旧导入）。 */
export const CODE_TOOL_DEFINITIONS = codeToolDefinitions('auto')

function parseArgs(raw: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new CodeToolError('invalid_json', '工具参数不是合法 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CodeToolError('invalid_args', '工具参数必须是对象')
  }
  return parsed as Record<string, unknown>
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new CodeToolError('invalid_args', `缺少参数 ${key}`)
  }
  return value.trim()
}

function optionalString(
  args: Record<string, unknown>,
  key: string
): string | undefined {
  const value = args[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function optionalNumber(
  args: Record<string, unknown>,
  key: string
): number | undefined {
  const value = args[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function flattenTree(
  nodes: CodeFileNode[],
  depth = 0,
  out: string[] = []
): string[] {
  for (const node of nodes) {
    out.push(
      `${'  '.repeat(depth)}- ${node.path}${node.kind === 'directory' ? '/' : ''}`
    )
    if (node.children && node.children.length > 0) {
      flattenTree(node.children, depth + 1, out)
    }
  }
  return out
}

/** 执行一个代码工具。 */
export function executeCodeTool(
  name: string,
  rawArgs: string,
  ctx: CodeToolContext
): CodeToolExecution {
  const args = parseArgs(rawArgs)
  const mode = ctx.mode ?? 'auto'

  switch (name) {
    case 'code_list_files': {
      const path = optionalString(args, 'path')
      const lines = flattenTree(ctx.files.tree(ctx.workspaceId, path ?? ''))
      const kept: string[] = []
      let used = 0
      let truncated = false
      for (const line of lines) {
        if (kept.length >= TREE_LINE_LIMIT || used + line.length + 1 > TREE_CHAR_LIMIT) {
          truncated = true
          break
        }
        kept.push(line)
        used += line.length + 1
      }
      return {
        data: {
          tree: truncated
            ? `${kept.join('\n')}\n（已截断，仅显示前 ${kept.length} 项；可用 path 查看子目录）`
            : kept.join('\n'),
          count: kept.length,
          truncated
        }
      }
    }

    case 'code_read_file': {
      const path = requiredString(args, 'path')
      const file = ctx.files.read(ctx.workspaceId, path)
      const lines = file.content.split('\n')
      const totalLines = lines.length
      const start = Math.max(1, Math.round(optionalNumber(args, 'startLine') ?? 1))
      const end = Math.min(
        totalLines,
        Math.round(optionalNumber(args, 'endLine') ?? totalLines)
      )
      const slice = lines.slice(start - 1, end).join('\n')
      const truncated = slice.length > MAX_READ_CHARS
      return {
        data: {
          path: file.path,
          startLine: start,
          endLine: end,
          totalLines,
          content: truncated
            ? `${slice.slice(0, MAX_READ_CHARS)}\n（内容已截断，请用行范围继续读取）`
            : slice,
          truncated: truncated || start > 1 || end < totalLines
        }
      }
    }

    case 'code_search': {
      const query = requiredString(args, 'query')
      const path = optionalString(args, 'path')
      const maxResults = optionalNumber(args, 'maxResults')
      const matches = ctx.files.search(ctx.workspaceId, query, {
        ...(path ? { path } : {}),
        ...(maxResults !== undefined ? { maxResults } : {})
      })
      return { data: { matches, count: matches.length } }
    }

    case 'code_propose_edits': {
      if (mode === 'plan') {
        throw new CodeToolError(
          'plan_mode',
          '计划模式只允许提交计划，不能提交文件改动'
        )
      }
      const rawFiles = args.files
      if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
        throw new CodeToolError('invalid_args', 'files 至少需要一个文件')
      }
      if (rawFiles.length > MAX_PROPOSAL_FILES) {
        throw new CodeToolError(
          'limit_exceeded',
          `单次最多提交 ${MAX_PROPOSAL_FILES} 个文件`
        )
      }
      const seen = new Set<string>()
      const files: GeneratedFile[] = []
      for (const item of rawFiles) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new CodeToolError('invalid_args', 'files 的每一项必须是对象')
        }
        const record = item as Record<string, unknown>
        const rawPath = record.path
        const rawContent = record.content
        if (typeof rawPath !== 'string' || !rawPath.trim()) {
          throw new CodeToolError('invalid_args', '文件缺少 path')
        }
        if (typeof rawContent !== 'string') {
          throw new CodeToolError('invalid_args', `文件 ${rawPath} 缺少 content`)
        }
        if (rawContent.length > MAX_PROPOSAL_CHARS) {
          throw new CodeToolError(
            'too_large',
            `文件 ${rawPath} 超过 ${MAX_PROPOSAL_CHARS} 字符上限`
          )
        }
        if (Buffer.byteLength(rawContent, 'utf8') > MAX_PROPOSAL_BYTES) {
          throw new CodeToolError('too_large', `文件 ${rawPath} 超过 1MB 上限`)
        }
        const path = ctx.files.assertWritableRelative(ctx.workspaceId, rawPath)
        if (seen.has(path)) {
          throw new CodeToolError('duplicate_path', `重复的文件路径：${path}`)
        }
        seen.add(path)
        files.push({ path, content: rawContent })
      }
      ctx.propose(files, optionalString(args, 'summary'))
      return {
        data: {
          ok: true,
          count: files.length,
          files: files.map((file) => ({
            path: file.path,
            bytes: Buffer.byteLength(file.content, 'utf8')
          })),
          note: '提案已生成，等待用户在 Diff 中应用；本轮结束。'
        }
      }
    }

    case 'code_propose_plan': {
      if (mode !== 'plan') {
        throw new CodeToolError('plan_mode', '当前不是计划模式')
      }
      if (!ctx.plan) {
        throw new CodeToolError('unavailable', '计划回调不可用')
      }
      const rawSteps = args.steps
      if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
        throw new CodeToolError('invalid_args', 'steps 至少需要一步')
      }
      if (rawSteps.length > MAX_PLAN_STEPS) {
        throw new CodeToolError(
          'limit_exceeded',
          `计划最多 ${MAX_PLAN_STEPS} 步`
        )
      }
      const summary = optionalString(args, 'summary')
      if (summary && summary.length > MAX_PLAN_SUMMARY_CHARS) {
        throw new CodeToolError(
          'too_large',
          `计划摘要超过 ${MAX_PLAN_SUMMARY_CHARS} 字符上限`
        )
      }
      const steps: CodePlanStep[] = rawSteps.map((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new CodeToolError('invalid_args', 'steps 的每一项必须是对象')
        }
        const record = item as Record<string, unknown>
        const title =
          typeof record.title === 'string' ? record.title.trim() : ''
        const description =
          typeof record.description === 'string'
            ? record.description.trim()
            : ''
        if (!title) throw new CodeToolError('invalid_args', '步骤缺少 title')
        if (!description) {
          throw new CodeToolError('invalid_args', `步骤 ${title} 缺少 description`)
        }
        if (title.length > MAX_PLAN_TITLE_CHARS) {
          throw new CodeToolError('too_large', `步骤标题超过 ${MAX_PLAN_TITLE_CHARS} 字符`)
        }
        if (description.length > MAX_PLAN_DESCRIPTION_CHARS) {
          throw new CodeToolError(
            'too_large',
            `步骤说明超过 ${MAX_PLAN_DESCRIPTION_CHARS} 字符`
          )
        }
        const files: string[] = []
        if (record.files !== undefined) {
          if (!Array.isArray(record.files)) {
            throw new CodeToolError('invalid_args', `步骤 ${title} 的 files 必须是数组`)
          }
          if (record.files.length > MAX_PLAN_FILES) {
            throw new CodeToolError(
              'limit_exceeded',
              `每个步骤最多 ${MAX_PLAN_FILES} 个文件`
            )
          }
          const seen = new Set<string>()
          for (const rawPath of record.files) {
            if (typeof rawPath !== 'string' || !rawPath.trim()) {
              throw new CodeToolError('invalid_args', `步骤 ${title} 的文件路径无效`)
            }
            const path = ctx.files.assertWritableRelative(
              ctx.workspaceId,
              rawPath
            )
            if (!seen.has(path)) {
              seen.add(path)
              files.push(path)
            }
          }
        }
        let risk: CodePlanStep['risk']
        if (record.risk !== undefined && record.risk !== null) {
          if (
            typeof record.risk !== 'string' ||
            !PLAN_RISKS.has(record.risk)
          ) {
            throw new CodeToolError(
              'invalid_args',
              `步骤 ${title} 的 risk 必须是 low/medium/high`
            )
          }
          risk = record.risk as CodePlanStep['risk']
        }
        return {
          id: `step_${index + 1}`,
          title,
          description,
          files,
          ...(risk ? { risk } : {})
        }
      })
      const plan: CodePlan = {
        ...(summary ? { summary } : {}),
        steps
      }
      ctx.plan(plan)
      return {
        data: {
          ok: true,
          count: steps.length,
          note: '计划已提交，等待用户逐项确认；本轮结束。'
        }
      }
    }

    default:
      throw new CodeToolError('unknown_tool', `未知工具：${name}`)
  }
}

/** 工具结果的中文摘要。 */
export function summarizeCodeToolCall(
  name: string,
  data: Record<string, unknown>
): string {
  if (name === 'code_list_files') {
    return `列出项目文件（${String(data.count ?? 0)} 项）`
  }
  if (name === 'code_read_file') {
    return `读取 ${String(data.path ?? '文件')}`
  }
  if (name === 'code_search') {
    return `搜索（${String(data.count ?? 0)} 处匹配）`
  }
  if (name === 'code_propose_edits') {
    return `生成 ${String(data.count ?? 0)} 个文件的改动建议`
  }
  if (name === 'code_propose_plan') {
    return `生成 ${String(data.count ?? 0)} 步执行计划`
  }
  return name
}
