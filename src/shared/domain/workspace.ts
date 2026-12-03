/**
 * AI 设计与编码工作台的领域类型。
 *
 * 工作区把画布文档、代码目录与对话记录绑定在一起；画布与消息由主进程
 * 持久化，渲染层只持有工作副本与撤销栈。
 */
import type { CanvasDocument } from './canvas'

/**
 * 工作台对话模式。
 *
 * - `plan` 只输出计划（含 design-spec），绝不修改画布；
 * - `auto` 调用画布工具直接执行。
 */
export type WorkspaceMode = 'plan' | 'auto'

/** 工作区消息作用域：画布对话 / 代码对话。 */
export type WorkspaceScope = 'canvas' | 'code'

/** 工作区类型：画布工作区 / 代码工作区，各自拥有独立列表、标题与数据。 */
export type WorkspaceKind = 'canvas' | 'code'

/** 代码改造计划的一步。 */
export interface CodePlanStep {
  /** 稳定 ID（由计划工具生成，如 step_1）。 */
  id: string
  title: string
  description: string
  /** 涉及的项目相对路径。 */
  files: string[]
  risk?: 'low' | 'medium' | 'high'
}

/** 代码改造计划书。 */
export interface CodePlan {
  summary?: string
  steps: CodePlanStep[]
}

/** 工作区列表项。 */
export interface WorkspaceSummary {
  id: string
  title: string
  kind: WorkspaceKind
  updatedAt: string
}

/** 工作区完整记录。 */
export interface WorkspaceRecord extends WorkspaceSummary {
  canvas: CanvasDocument
  /** 乐观锁版本；每次落库递增。 */
  revision: number
  /** 代码工作区根目录（用户选定）。 */
  rootPath: string | null
  /** 工作区使用的聊天供应商。 */
  providerId: string | null
  /** 工作区使用的聊天模型。 */
  model: string | null
  /** 对话模式；按工作区持久化。 */
  mode: WorkspaceMode
  /** 代码助手的模式；与画布 mode 独立，默认 auto。 */
  codeMode?: WorkspaceMode
  /** 显式启用的技能；null/undefined = 使用默认启用技能。 */
  skillIds?: string[] | null
  createdAt: string
}

/** 一次 AI 工具执行的展示信息。 */
export interface WorkspaceToolRun {
  callId?: string
  name: string
  status: 'running' | 'succeeded' | 'failed'
  /** 面向用户的简述。 */
  summary?: string
  /** 失败原因。 */
  error?: string
}

/** 工作区对话消息。 */
export interface WorkspaceMessage {
  id: string
  workspaceId: string
  role: 'user' | 'assistant'
  content: string
  tools?: WorkspaceToolRun[]
  /** 生成这条助手消息时的模式；用户消息为 null。 */
  mode?: WorkspaceMode
  /** 用户消息附带的参考图资产 ID。 */
  referenceAssetId?: string
  /** 用户消息附带的普通图片附件 ID（多模态内容 / 视觉转写）。 */
  attachmentIds?: string[]
  /** 消息所属对话：画布或代码；旧数据按 canvas 处理。 */
  scope?: WorkspaceScope
  /** 计划模式下生成的代码改造计划书。 */
  plan?: CodePlan
  createdAt: string
}

/** 工作区流事件（主进程 → 渲染层）。 */
export type WorkspaceStreamEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call'; callId?: string; name: string; arguments: string }
  | {
      type: 'tool-result'
      callId?: string
      name: string
      ok: boolean
      summary?: string
      error?: string
    }
  | {
      type: 'status'
      status: 'thinking' | 'planning' | 'tools' | 'self-check'
      message?: string
    }
  | {
      /** 参考图 / 画布图片 / 用户附件的视觉识别状态。 */
      type: 'vision-status'
      scope: 'reference' | 'canvas' | 'attachment'
      status: 'analyzing' | 'ok' | 'unavailable' | 'failed'
      message?: string
      providerId?: string
      model?: string
      source?: 'setting' | 'auto'
    }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'error'; code: string; message: string; retryable?: boolean }
  | { type: 'done' }

/** 流事件推送包裹。 */
export interface WorkspaceStreamPush {
  workspaceId: string
  runId: string
  event: WorkspaceStreamEvent
}

/** 画布更新推送。 */
export interface WorkspaceCanvasPush {
  workspaceId: string
  canvas: CanvasDocument
  revision: number
  /** ai：由智能体工具写入（界面应记录撤销快照）；manual：本地编辑回显。 */
  source: 'ai' | 'manual'
  /** 产生本次画布更新的 AI 回合 ID；同一回合只算一个撤销步骤。 */
  runId?: string
}

/** 发起一次工作区对话。 */
export interface WorkspaceSendInput {
  workspaceId: string
  content: string
  /** 渲染层已保存的画布版本；与主进程不一致时拒绝。 */
  baseRevision: number
  /** 本轮模式；省略时沿用工作区保存的模式。 */
  mode?: WorkspaceMode
  /** 参考图资产 ID；与 content 至少提供一项。 */
  referenceAssetId?: string | null
  /** 普通图片附件 ID；与 content/参考图至少提供一项。 */
  attachmentIds?: string[]
}

/** 发起一次代码助手对话。 */
export interface CodeChatSendInput {
  workspaceId: string
  content: string
  /** 当前打开的文件（相对根目录）；作为上下文。 */
  activePath?: string
  /** 本轮模式；省略时沿用工作区保存的代码模式。 */
  mode?: WorkspaceMode
}

/** 代码对话流事件（主进程 → 渲染层）。 */
export type CodeChatStreamEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call'; callId?: string; name: string; arguments: string }
  | {
      type: 'tool-result'
      callId?: string
      name: string
      ok: boolean
      summary?: string
      error?: string
    }
  | {
      type: 'status'
      status: 'thinking' | 'planning' | 'tools' | 'proposing'
      message?: string
    }
  | {
      /** 生成的完整文件改动提案；等待用户应用。 */
      type: 'proposal'
      files: GeneratedFile[]
      summary?: string
    }
  | { type: 'error'; code: string; message: string; retryable?: boolean }
  | { type: 'done' }

/** 代码对话流推送。 */
export interface CodeChatStreamPush {
  workspaceId: string
  runId: string
  event: CodeChatStreamEvent
}

/** 画布导出请求。 */
export interface WorkspaceExportInput {
  workspaceId: string
  format: 'png' | 'jpeg'
  /** 期望倍率；超过 4096 上限会自动降低。 */
  scale: number
  /** JPG 质量 1..100。 */
  quality?: number
  /** 仅 PNG 生效。 */
  transparent?: boolean
  /** 导出选中图层/区域，而不是整页。 */
  selectionOnly?: boolean
  /** 建议文件名（不含扩展名）。 */
  fileName?: string
}

/** 画布导出结果；取消保存时只有 saved=false。 */
export interface WorkspaceExportResult {
  saved: boolean
  path?: string
  width?: number
  height?: number
  scale?: number
}

/** 代码文件树节点。 */
export interface CodeFileNode {
  /** 相对工作区根目录的路径。 */
  path: string
  name: string
  kind: 'file' | 'directory'
  /** 目录是否已展开（仅 UI 使用）。 */
  children?: CodeFileNode[]
}

/** 终端运行结果（终态摘要；流式输出另行推送）。 */
export interface CodeRunResult {
  runId: string
  exitCode: number | null
  timedOut: boolean
  truncated: boolean
}

/** 终端输出推送；`exit` 为终态摘要。 */
export type CodeOutputPush =
  | {
      workspaceId: string
      runId: string
      kind: 'output'
      stream: 'stdout' | 'stderr' | 'system'
      text: string
    }
  | {
      workspaceId: string
      runId: string
      kind: 'exit'
      exitCode: number | null
      timedOut: boolean
      truncated: boolean
    }

/** 预览截图结果。 */
export interface PreviewResult {
  /** PNG data URL。 */
  image: string
  width: number
  height: number
}

/** 画布生成代码的文件。 */
export interface GeneratedFile {
  path: string
  content: string
}

/** 设计稿转代码结果。 */
export interface GeneratedCode {
  files: GeneratedFile[]
}
