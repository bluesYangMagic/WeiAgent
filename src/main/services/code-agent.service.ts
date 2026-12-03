/**
 * 代码助手：与画布助手完全独立的代码对话。
 *
 * 只读文件/搜索/提交改动提案；绝不直接写盘。用户应用 Diff 后才会通过
 * 渲染层的 `code.write` 落盘。工具调用协议复用侧车的 clientTools 交接。
 */
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { looksLikeEditRequest } from '@shared/lib/edit-intent'
import { isReasoningModelId } from '@shared/lib/model'
import { composeSkillPrompt } from '@shared/lib/skill-prompt'
import type { Skill } from '@shared/domain/skill'
import type {
  CodeChatSendInput,
  CodeChatStreamEvent,
  CodeChatStreamPush,
  CodeFileNode,
  CodePlan,
  GeneratedFile,
  WorkspaceMessage,
  WorkspaceMode,
  WorkspaceToolRun
} from '@shared/domain/workspace'
import { ApiError, type ApiProxy } from './api-proxy'
import type { SettingsRepository } from '../repositories/settings.repo'
import type { WorkspaceRepository } from '../repositories/workspace.repo'
import {
  CodeToolError,
  codeToolDefinitions,
  executeCodeTool,
  summarizeCodeToolCall
} from './code-tools'
import { resolveChatOptions } from './chat-options'
import type { SkillService } from './skill.service'
import type { WorkspaceFilesService } from './workspace-files'

export const AUTO_MAX_ROUNDS = 16
export const AUTO_MAX_TOOL_CALLS = 48
export const PLAN_MAX_ROUNDS = 10
export const PLAN_MAX_TOOL_CALLS = 24
const PLAN_RESERVE_ROUNDS = 2
const PLAN_RESERVE_TOOL_CALLS = 4
const MAX_TURN_MS = 8 * 60_000
const HISTORY_LIMIT = 20
const DEFAULT_MAX_TOKENS = 8192
const REASONING_MAX_TOKENS = 32768
/** 工作台代码系统提示上限。 */
const CODE_SYSTEM_PROMPT_LIMIT = 48_000
const SKILL_MIN_BUDGET = 4_000
const ACTIVE_FILE_CHAR_LIMIT = 30_000
const TREE_LINE_LIMIT = 300
const TREE_CHAR_LIMIT = 6_000

const CODE_FALLBACK = '本轮没有产生可用的代码建议，项目文件未修改。'
const CODE_PLAN_FALLBACK = '已生成执行计划，请逐步确认后再切换到自动模式执行。'
const CODE_PLAN_EMPTY_FALLBACK = '本轮没有生成可执行计划，请补充需求后重试。'
const CODE_PLAN_NUDGE =
  '请基于已读取的真实代码调用 code_propose_plan 提交可执行的分步计划；计划模式不能提交文件改动。'
const CODE_PLAN_RESERVE_NUDGE =
  '轮次/工具预算即将用尽。请立即停止读取文件，调用 code_propose_plan 提交当前计划；不要继续 code_read_file/code_search。'
const CODE_EDIT_NUDGE =
  '本轮没有提交提案。请基于已读取的真实代码，在同一次 code_propose_edits 中提交所有相关文件的完整内容；不要只给文字说明。'

const CODE_ASSISTANT_PROMPT = [
  '你是 WeiAgent 的代码助手，工作在当前工作区的代码项目里。',
  '你与画布助手是两条独立的对话：不要调用 canvas_* 工具，也不要修改画布。',
  '规则：',
  '1. 只使用相对工作区根目录的路径；禁止绝对路径、..、~ 或任何越界路径；不要触碰 .git/node_modules/dist/out。',
  '2. 修改前先用 code_list_files / code_read_file / code_search 查看真实代码；不要臆造文件或内容。',
  '3. 所有修改通过 code_propose_edits 提交完整文件内容；该工具只生成提案，不会写盘。不要声称已写入文件，必须等待用户在 Diff 中应用。',
  '4. 不要执行 shell 命令；不要删除或重写无关文件；保持现有风格与行为，避免无关重构。',
  '5. 提案时说明每个文件的用途与关键改动；信息不足时先读取更多文件或向用户提问。',
  '6. 如果用户只是询问，不要提交提案；直接基于真实代码回答。',
  '7. 如果用户已确认多步计划：在同一次 code_propose_edits 调用中提交全部步骤涉及的完整文件（单次最多 20 个），不要只提交第一步；若超出上限，先提交最关键的文件并在 summary 说明剩余步骤，提示用户发送「继续」。'
].join('\n')

const CODE_PLAN_PROMPT = [
  '你是 WeiAgent 的代码计划助手，工作在当前工作区的代码项目里。',
  '你与画布助手是两条独立的对话：不要调用 canvas_* 工具，也不要修改画布。',
  '计划模式规则：',
  '1. 只使用相对工作区根目录的路径；禁止绝对路径、..、~ 或越界路径；不要触碰 .git/node_modules/dist/out。',
  '2. 先用 code_list_files / code_read_file / code_search 查看真实代码，不要臆造文件或内容。',
  '3. 只通过 code_propose_plan 提交分步计划；禁止调用 code_propose_edits，禁止声称已写入文件。',
  '4. 计划按执行顺序排列；每一步给出 title、description、涉及文件（相对路径）与 risk（low/medium/high）。',
  '5. 计划提交后本轮立即结束，等待用户逐步确认；全部确认后才会切换到自动模式执行。',
  '6. 如果用户只是询问，不要提交计划；直接基于真实代码回答。'
].join('\n')

function flattenTree(
  nodes: CodeFileNode[],
  depth = 0,
  out: string[] = []
): string[] {
  for (const node of nodes) {
    out.push(`${'  '.repeat(depth)}- ${node.path}${node.kind === 'directory' ? '/' : ''}`)
    if (node.children && node.children.length > 0) {
      flattenTree(node.children, depth + 1, out)
    }
  }
  return out
}

function buildProjectTree(nodes: CodeFileNode[]): string {
  const lines = flattenTree(nodes)
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    if (kept.length >= TREE_LINE_LIMIT || used + line.length + 1 > TREE_CHAR_LIMIT) {
      kept.push('（项目树已截断，可用 code_list_files 查看子目录）')
      break
    }
    kept.push(line)
    used += line.length + 1
  }
  return kept.join('\n')
}

interface WireToolCall {
  id?: string
  name: string
  arguments: string
}

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  toolCalls?: WireToolCall[]
  toolCallId?: string
}

interface TurnResult {
  assistantText: string
  calls: WireToolCall[]
  internalResults: { callId: string; name: string; content: string }[]
  error?: { code: string; message: string; retryable?: boolean }
}

type StopReason =
  | 'natural'
  | 'rounds'
  | 'tools'
  | 'time'
  | 'error'
  | 'cancelled'

interface RunState {
  runId: string
  workspaceId: string
  providerId: string
  model: string
  mode: WorkspaceMode
  request: string
  rootLabel: string
  projectTree: string
  activePath?: string
  activeContent?: string
  skills: Skill[]
  messages: WireMessage[]
  tools: WorkspaceToolRun[]
  proposal?: { files: GeneratedFile[]; summary?: string }
  plan?: CodePlan
  totalInput: number
  totalOutput: number
  cancelled: boolean
  timedOut: boolean
  rounds: number
  toolCalls: number
  controller: AbortController
  deadline: number
  timer: ReturnType<typeof setTimeout> | null
  lastError?: string
  defaultedMaxTokens: boolean
  maxTokensDropped: boolean
  /** 循环退出原因；用于区分自然结束与预算耗尽。 */
  stopReason?: StopReason
}

/** 代码助手服务。 */
export class CodeAgentService {
  private readonly runs = new Map<string, RunState>()

  constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly settings: SettingsRepository,
    private readonly api: ApiProxy,
    private readonly files: WorkspaceFilesService,
    private readonly skills: SkillService | undefined,
    private readonly broadcast: (push: CodeChatStreamPush) => void
  ) {}

  /** 发起一轮代码对话。 */
  send(input: CodeChatSendInput): { runId: string } {
    const workspace = this.workspaces.get(input.workspaceId)
    if (!workspace) throw new Error('工作区不存在')
    if (workspace.kind !== 'code') throw new Error('当前不是代码工作区')
    if (!workspace.rootPath) throw new Error('请先选择工作区目录')
    const settings = this.settings.get()
    const providerId = workspace.providerId ?? settings.defaultProviderId
    const model = workspace.model ?? settings.defaultModel
    if (!providerId || !model) throw new Error('请先选择工作区使用的模型')

    const content = input.content.trim()
    if (!content) throw new Error('请输入内容')
    const mode: WorkspaceMode = input.mode ?? workspace.codeMode ?? 'auto'
    if (input.mode && workspace.codeMode !== input.mode) {
      this.workspaces.setCodeMode(input.workspaceId, input.mode)
    }

    let activePath: string | undefined
    let activeContent: string | undefined
    if (input.activePath) {
      activePath = this.files.assertWritableRelative(
        input.workspaceId,
        input.activePath
      )
      try {
        activeContent = this.files
          .read(input.workspaceId, activePath)
          .content.slice(0, ACTIVE_FILE_CHAR_LIMIT)
      } catch {
        // 未保存的新文件或不可读文件：仅作为路径上下文。
        activeContent = undefined
      }
    }

    const activeSkills =
      this.skills?.resolveActive(workspace.skillIds) ?? []
    const projectTree = buildProjectTree(this.files.tree(input.workspaceId))

    this.workspaces.addMessage(
      input.workspaceId,
      'user',
      content,
      undefined,
      mode,
      undefined,
      undefined,
      'code'
    )

    const state: RunState = {
      runId: randomUUID(),
      workspaceId: input.workspaceId,
      providerId,
      model,
      mode,
      request: content,
      rootLabel: basename(workspace.rootPath),
      projectTree,
      ...(activePath ? { activePath } : {}),
      ...(activeContent !== undefined ? { activeContent } : {}),
      skills: activeSkills,
      messages: [],
      tools: [],
      totalInput: 0,
      totalOutput: 0,
      cancelled: false,
      timedOut: false,
      rounds: 0,
      toolCalls: 0,
      controller: new AbortController(),
      deadline: Date.now() + MAX_TURN_MS,
      timer: null,
      defaultedMaxTokens: false,
      maxTokensDropped: false
    }
    this.runs.set(state.runId, state)
    void this.execute(state)
    return { runId: state.runId }
  }

  /** 取消一轮代码对话。 */
  cancel(runId: string): void {
    const state = this.runs.get(runId)
    if (!state) return
    state.cancelled = true
    state.controller.abort()
  }

  /** 取消指定工作区的运行（删除工作区时使用）。 */
  cancelForWorkspace(workspaceId: string): void {
    for (const [runId, state] of this.runs) {
      if (state.workspaceId !== workspaceId) continue
      state.cancelled = true
      state.controller.abort()
      this.runs.delete(runId)
    }
  }

  /** 退出时取消全部运行。 */
  cancelAll(): void {
    for (const state of this.runs.values()) {
      state.cancelled = true
      state.controller.abort()
    }
  }

  /** 代码对话历史（scope=code）。 */
  messages(workspaceId: string): WorkspaceMessage[] {
    return this.workspaces.listMessages(workspaceId, 'code')
  }

  private emit(state: RunState, event: CodeChatStreamEvent): void {
    this.broadcast({
      workspaceId: state.workspaceId,
      runId: state.runId,
      event
    })
  }

  private async execute(state: RunState): Promise<void> {
    let finalText = ''
    state.timer = setTimeout(() => {
      if (this.runs.get(state.runId) !== state) return
      state.timedOut = true
      state.controller.abort()
    }, MAX_TURN_MS)

    try {
      this.emit(state, {
        type: 'status',
        status: state.mode === 'plan' ? 'planning' : 'thinking'
      })
      state.messages = this.buildMessages(state)
      finalText =
        state.mode === 'plan'
          ? await this.runPlan(state)
          : await this.runAuto(state)

      if (state.lastError) {
        finalText = finalText
          ? `${finalText}\n\n> 错误：${state.lastError}`
          : `处理失败：${state.lastError}`
      }
      if (!finalText.trim()) {
        finalText =
          state.mode === 'plan'
            ? state.plan
              ? CODE_PLAN_FALLBACK
              : CODE_PLAN_EMPTY_FALLBACK
            : this.summarizeTools(state) || CODE_FALLBACK
      }
      if (state.proposal) {
        finalText = [
          finalText,
          `已生成 ${state.proposal.files.length} 个文件的改动建议，请在 Diff 中确认后应用（AI 不会直接写入）。`
        ]
          .filter(Boolean)
          .join('\n\n')
      }
      // 预算耗尽：计划未提交时优先说明计划状态。
      if (
        (state.stopReason === 'rounds' || state.stopReason === 'tools') &&
        !state.lastError &&
        !state.cancelled &&
        !state.timedOut
      ) {
        if (state.mode === 'plan' && !state.plan) {
          const note =
            '本轮已到达执行上限，计划尚未提交；请发送「继续」让模型基于已读代码提交计划。'
          finalText = finalText ? `${note}\n\n---\n\n${finalText}` : note
        } else if (!state.proposal) {
          const note =
            '已达到本轮执行上限，任务可能未完成；请发送「继续」接着执行。'
          finalText = finalText ? `${note}\n\n${finalText}` : note
        }
        this.emit(state, {
          type: 'status',
          status: state.mode === 'plan' ? 'planning' : 'thinking',
          message: '已达到本轮执行上限'
        })
      }

      if (state.totalInput || state.totalOutput) {
        this.emit(state, {
          type: 'status',
          status: state.mode === 'plan' ? 'planning' : 'thinking',
          message: `输入 ${state.totalInput} / 输出 ${state.totalOutput} tokens`
        })
      }
      this.workspaces.addMessage(
        state.workspaceId,
        'assistant',
        finalText,
        state.tools,
        state.mode,
        undefined,
        undefined,
        'code',
        state.plan
      )
    } catch (error) {
      const cancelled = state.cancelled
      const message = cancelled
        ? '已停止本轮。'
        : state.timedOut
          ? `本轮已超过 ${Math.round(MAX_TURN_MS / 60_000)} 分钟，已停止。`
          : (error as Error).message || '代码助手处理失败'
      if (cancelled) {
        try {
          this.workspaces.addMessage(
            state.workspaceId,
            'assistant',
            message,
            state.tools,
            state.mode,
            undefined,
            undefined,
            'code'
          )
        } catch {
          // 落库失败不改变终态。
        }
      } else {
        state.lastError = message
        this.emit(state, { type: 'error', code: 'code_failed', message })
        try {
          this.workspaces.addMessage(
            state.workspaceId,
            'assistant',
            `处理失败：${message}`,
            state.tools,
            state.mode,
            undefined,
            undefined,
            'code'
          )
        } catch {
          // 落库失败不改变终态。
        }
      }
    } finally {
      if (state.timer) clearTimeout(state.timer)
      state.timer = null
      this.runs.delete(state.runId)
      this.emit(state, { type: 'done' })
    }
  }

  private expired(state: RunState): boolean {
    return Date.now() >= state.deadline
  }

  private summarizeTools(state: RunState): string {
    if (state.tools.length === 0) return ''
    const failed = state.tools.filter((tool) => tool.status === 'failed')
    if (failed.length > 0) {
      return [
        '本轮没有完成的代码改动：',
        ...failed.map(
          (tool) => `- ${tool.summary ?? tool.name}：${tool.error ?? '失败'}`
        )
      ].join('\n')
    }
    return [
      '本轮执行了以下代码操作：',
      ...state.tools.map((tool) => `- ${tool.summary ?? tool.name}`)
    ].join('\n')
  }

  private buildMessages(state: RunState): WireMessage[] {
    return this.workspaces
      .listMessages(state.workspaceId, 'code')
      .slice(-HISTORY_LIMIT)
      .map((message): WireMessage => ({
        role: message.role,
        content: message.content
      }))
  }

  private buildPayload(state: RunState): Record<string, unknown> {
    const settings = this.settings.get()
    const options = resolveChatOptions(settings, undefined)
    if (options.maxTokens === undefined && !state.maxTokensDropped) {
      options.maxTokens = isReasoningModelId(state.model)
        ? REASONING_MAX_TOKENS
        : DEFAULT_MAX_TOKENS
      state.defaultedMaxTokens = true
    }

    const assistantPrompt =
      state.mode === 'plan' ? CODE_PLAN_PROMPT : CODE_ASSISTANT_PROMPT
    const treePrompt = state.projectTree
      ? `项目树（相对根目录）：\n${state.projectTree}`
      : ''
    const activePrompt =
      state.activePath && state.activeContent
        ? `当前打开文件 ${state.activePath}：\n${state.activeContent}`
        : state.activePath
          ? `当前打开文件：${state.activePath}（内容未读取）`
          : ''
    const corePrompt = [options.systemPrompt, assistantPrompt, treePrompt, activePrompt]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join('\n\n')
    const skillBudget = Math.max(
      SKILL_MIN_BUDGET,
      CODE_SYSTEM_PROMPT_LIMIT - corePrompt.length - 64
    )
    const composedSkills = composeSkillPrompt(state.skills, skillBudget).text
    const skillPrompt = composedSkills
      ? `【技能生效】用户已在当前工作区启用以下技能，必须遵循其指令；不要声称无法加载技能。\n${composedSkills}`
      : ''

    const systemPrompt = [
      options.systemPrompt,
      assistantPrompt,
      `项目根目录：${state.rootLabel}`,
      skillPrompt,
      treePrompt,
      activePrompt
    ]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join('\n\n')

    return {
      conversationId: `workspace-code-chat:${state.workspaceId}`,
      providerId: state.providerId,
      model: state.model,
      messages: state.messages,
      options: { ...options, systemPrompt },
      clientTools: codeToolDefinitions(state.mode).map(
        (definition) => definition.function
      )
    }
  }

  private async runAuto(state: RunState): Promise<string> {
    const parts: string[] = []
    let editNudged = false
    while (state.rounds < AUTO_MAX_ROUNDS) {
      if (this.expired(state)) {
        state.timedOut = true
        state.stopReason = 'time'
        break
      }
      const turn = await this.callSidecar(state)
      const text = turn.assistantText.trim()
      if (text) parts.push(text)
      if (turn.error) {
        state.lastError = turn.error.message
        state.stopReason = 'error'
        this.emit(state, {
          type: 'error',
          code: turn.error.code,
          message: turn.error.message,
          retryable: turn.error.retryable
        })
        break
      }
      if (turn.calls.length > 0) {
        if (state.toolCalls + turn.calls.length > AUTO_MAX_TOOL_CALLS) {
          state.stopReason = 'tools'
          break
        }
        state.messages.push({
          role: 'assistant',
          content: turn.assistantText,
          toolCalls: turn.calls
        })
        this.emit(state, { type: 'status', status: 'tools' })
        const ok = await this.executeCalls(state, turn)
        if (!ok) {
          state.stopReason = state.cancelled
            ? 'cancelled'
            : state.timedOut
              ? 'time'
              : 'error'
          break
        }
        // 提交提案后结束本轮，等待用户应用 Diff。
        if (state.proposal) {
          state.stopReason = 'natural'
          break
        }
        continue
      }
      const wantsEdits =
        looksLikeEditRequest(state.request) ||
        state.request.includes('```code-plan')
      if (
        !state.proposal &&
        !editNudged &&
        wantsEdits &&
        state.rounds < AUTO_MAX_ROUNDS
      ) {
        editNudged = true
        state.messages.push({ role: 'assistant', content: turn.assistantText })
        state.messages.push({ role: 'user', content: CODE_EDIT_NUDGE })
        this.emit(state, {
          type: 'status',
          status: 'thinking',
          message: '已要求模型提交完整文件改动提案'
        })
        continue
      }
      state.stopReason = 'natural'
      break
    }

    if (!state.stopReason) state.stopReason = 'rounds'
    if (state.timedOut && !state.lastError) {
      state.lastError = `本轮已超过 ${Math.round(
        MAX_TURN_MS / 60_000
      )} 分钟，已停止。已生成的提案不会丢失。`
    }
    return parts.join('\n\n')
  }

  /** 计划模式：只读工具 + 计划工具；提交计划后结束。 */
  private async runPlan(state: RunState): Promise<string> {
    const parts: string[] = []
    let nudged = false
    let reserveNudged = false
    while (state.rounds < PLAN_MAX_ROUNDS) {
      if (this.expired(state)) {
        state.timedOut = true
        state.stopReason = 'time'
        break
      }
      const turn = await this.callSidecar(state)
      const text = turn.assistantText.trim()
      if (text) parts.push(text)
      if (turn.error) {
        state.lastError = turn.error.message
        state.stopReason = 'error'
        this.emit(state, {
          type: 'error',
          code: turn.error.code,
          message: turn.error.message,
          retryable: turn.error.retryable
        })
        break
      }
      if (turn.calls.length > 0) {
        if (state.toolCalls + turn.calls.length > PLAN_MAX_TOOL_CALLS) {
          state.stopReason = 'tools'
          break
        }
        state.messages.push({
          role: 'assistant',
          content: turn.assistantText,
          toolCalls: turn.calls
        })
        this.emit(state, { type: 'status', status: 'tools' })
        const ok = await this.executeCalls(state, turn)
        if (!ok) {
          state.stopReason = state.cancelled
            ? 'cancelled'
            : state.timedOut
              ? 'time'
              : 'error'
          break
        }
        if (state.plan) {
          state.stopReason = 'natural'
          break
        }
        // 预算即将用尽时，强制模型停止读取并提交计划。
        const nearRound =
          PLAN_MAX_ROUNDS - state.rounds <= PLAN_RESERVE_ROUNDS
        const nearTool =
          state.toolCalls >= PLAN_MAX_TOOL_CALLS - PLAN_RESERVE_TOOL_CALLS
        if (!reserveNudged && (nearRound || nearTool)) {
          reserveNudged = true
          state.messages.push({ role: 'user', content: CODE_PLAN_RESERVE_NUDGE })
          this.emit(state, {
            type: 'status',
            status: 'planning',
            message: '预算即将用尽，已要求模型立即提交计划'
          })
          continue
        }
        continue
      }
      // 没有提交计划时纠偏一次。
      if (!nudged && !state.plan && state.rounds < PLAN_MAX_ROUNDS) {
        nudged = true
        state.messages.push({ role: 'assistant', content: turn.assistantText })
        state.messages.push({ role: 'user', content: CODE_PLAN_NUDGE })
        this.emit(state, {
          type: 'status',
          status: 'planning',
          message: '已要求模型提交分步计划'
        })
        continue
      }
      state.stopReason = 'natural'
      break
    }
    if (!state.stopReason) state.stopReason = 'rounds'
    if (state.timedOut && !state.lastError) {
      state.lastError = `本轮已超过 ${Math.round(
        MAX_TURN_MS / 60_000
      )} 分钟，已停止。`
    }
    return parts.join('\n\n')
  }

  private async executeCalls(
    state: RunState,
    turn: TurnResult
  ): Promise<boolean> {
    for (const call of turn.calls) {
      if (state.cancelled || state.timedOut) return false
      if (this.expired(state)) {
        state.timedOut = true
        state.controller.abort()
        return false
      }
      state.toolCalls += 1
      const internal = turn.internalResults.find(
        (result) => result.callId === call.id
      )
      if (internal) {
        // 代码助手未声明内置工具；出现内部结果只回填并标记失败。
        state.messages.push({
          role: 'tool',
          content: internal.content,
          toolCallId: call.id
        })
        this.recordTool(
          state,
          call,
          false,
          summarizeCodeToolCall(call.name, {}),
          '代码助手不支持该内置工具'
        )
        continue
      }
      try {
        const execution = executeCodeTool(call.name, call.arguments, {
          workspaceId: state.workspaceId,
          files: this.files,
          mode: state.mode,
          propose: (files, summary) => {
            state.proposal = { files, ...(summary ? { summary } : {}) }
            this.emit(state, {
              type: 'proposal',
              files,
              ...(summary ? { summary } : {})
            })
          },
          plan: (plan) => {
            state.plan = plan
          }
        })
        const summary = summarizeCodeToolCall(call.name, execution.data)
        this.recordTool(state, call, true, summary)
        state.messages.push({
          role: 'tool',
          content: JSON.stringify({ ok: true, ...execution.data }),
          toolCallId: call.id
        })
      } catch (error) {
        const toolError =
          error instanceof CodeToolError
            ? error
            : new CodeToolError('tool_failed', (error as Error).message)
        this.recordTool(
          state,
          call,
          false,
          `${summarizeCodeToolCall(call.name, {})}失败`,
          toolError.message
        )
        state.messages.push({
          role: 'tool',
          content: JSON.stringify({
            ok: false,
            error: { code: toolError.code, message: toolError.message }
          }),
          toolCallId: call.id
        })
      }
    }
    return true
  }

  private recordTool(
    state: RunState,
    call: WireToolCall,
    ok: boolean,
    summary: string,
    error?: string
  ): void {
    const run: WorkspaceToolRun = {
      callId: call.id,
      name: call.name,
      status: ok ? 'succeeded' : 'failed',
      summary,
      ...(error ? { error } : {})
    }
    state.tools.push(run)
    this.emit(state, {
      type: 'tool-result',
      ...(call.id ? { callId: call.id } : {}),
      name: call.name,
      ok,
      summary,
      ...(error ? { error } : {})
    })
  }

  private async callSidecar(state: RunState): Promise<TurnResult> {
    state.rounds += 1
    const first = await this.streamTurn(state)
    const tokenIssue =
      first.error !== undefined &&
      !first.error.retryable &&
      (first.error.code === 'invalid_request' ||
        /max[_ ]?tokens|maximum.*token/i.test(first.error.message))
    if (
      tokenIssue &&
      state.defaultedMaxTokens &&
      !state.maxTokensDropped
    ) {
      state.maxTokensDropped = true
      state.rounds += 1
      const retry = await this.streamTurn(state)
      return {
        ...retry,
        assistantText: [first.assistantText, retry.assistantText]
          .filter((text) => text.trim())
          .join('\n\n')
      }
    }
    return first
  }

  private async streamTurn(state: RunState): Promise<TurnResult> {
    const textParts: string[] = []
    const collected: WireToolCall[] = []
    const emittedIds: string[] = []
    let handoff:
      | {
          calls: WireToolCall[]
          assistantText: string
          results: { callId: string; name: string; content: string }[]
        }
      | undefined
    let error: TurnResult['error']

    try {
      await this.api.streamSSE('/v1/chat/completions', {
        method: 'POST',
        body: this.buildPayload(state),
        providerId: state.providerId,
        signal: state.controller.signal,
        onEvent: (event) => {
          switch (event.type) {
            case 'text-delta':
              textParts.push(event.text)
              this.emit(state, { type: 'text-delta', text: event.text })
              break
            case 'reasoning-delta':
              this.emit(state, { type: 'reasoning-delta', text: event.text })
              break
            case 'tool-call': {
              const id = event.call.id ?? `code_${collected.length}`
              collected.push({
                id,
                name: event.call.name,
                arguments: event.call.arguments
              })
              emittedIds.push(id)
              this.emit(state, {
                type: 'tool-call',
                callId: id,
                name: event.call.name,
                arguments: event.call.arguments
              })
              break
            }
            case 'tool-handoff':
              handoff = {
                calls: event.calls.map((call, index) => ({
                  id: emittedIds[index] ?? call.id ?? `code_${index}`,
                  name: call.name,
                  arguments: call.arguments
                })),
                assistantText: event.assistantText,
                results: event.results
              }
              break
            case 'usage':
              state.totalInput += event.inputTokens
              state.totalOutput += event.outputTokens
              break
            case 'error':
              error = {
                code: event.code,
                message: event.message,
                retryable: Boolean(event.retryable)
              }
              break
            default:
              break
          }
        }
      })
    } catch (caught) {
      if (state.cancelled || state.timedOut) throw caught
      const mapped =
        caught instanceof ApiError
          ? this.mapApiError(caught)
          : {
              code: 'code_failed',
              message: (caught as Error).message || '代码助手处理失败',
              retryable: false
            }
      return {
        calls: [],
        assistantText: textParts.join(''),
        internalResults: [],
        error: mapped
      }
    }

    if (error) error = this.mapFriendlyError(error)
    if (handoff) {
      return {
        calls: handoff.calls,
        assistantText: handoff.assistantText || textParts.join(''),
        internalResults: handoff.results,
        ...(error ? { error } : {})
      }
    }
    return {
      calls: collected,
      assistantText: textParts.join(''),
      internalResults: [],
      ...(error ? { error } : {})
    }
  }

  private mapApiError(
    error: ApiError
  ): NonNullable<TurnResult['error']> {
    return {
      code: error.code || 'code_failed',
      message: error.message || '代码助手请求失败',
      retryable: error.retryable
    }
  }

  private mapFriendlyError(
    error: NonNullable<TurnResult['error']>
  ): NonNullable<TurnResult['error']> {
    const toolIssue =
      error.code === 'tools_not_supported' ||
      ((error.code === 'invalid_request' || error.code === 'http_400') &&
        /tool|function/i.test(error.message))
    if (!toolIssue) return error
    return {
      code: error.code,
      message: `当前模型可能不支持工具调用。请改用 OpenAI 或 OpenAI 兼容模型（如 GPT-4o / DeepSeek Chat）。供应商原始信息：${error.message}`,
      retryable: false
    }
  }
}
