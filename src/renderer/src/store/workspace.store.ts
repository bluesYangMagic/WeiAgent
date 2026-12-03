/**
 * 工作台 UI 状态。
 *
 * 画布文档、AI 回合、代码标签与终端输出都在这里；对话传输由主进程完成，
 * store 只消费独立的 `workspace:*` 推送，不与聊天 store 共享状态。
 */
import { create } from 'zustand'
import { LIMITS } from '@shared/constants/limits'
import type { AttachmentMeta } from '@shared/domain/attachment'
import type {
  CanvasAdjustments,
  CanvasAsset,
  CanvasDocument,
  CanvasMask,
  CanvasRect,
  CanvasShadow
} from '@shared/domain/canvas'
import type {
  CodeChatStreamPush,
  CodeFileNode,
  CodeOutputPush,
  CodePlan,
  GeneratedCode,
  GeneratedFile,
  PreviewResult,
  WorkspaceCanvasPush,
  WorkspaceExportInput,
  WorkspaceKind,
  WorkspaceMessage,
  WorkspaceMode,
  WorkspaceRecord,
  WorkspaceStreamPush,
  WorkspaceSummary,
  WorkspaceToolRun
} from '@shared/domain/workspace'
import { classifyPastedMedia } from '@shared/lib/attachment'
import { unsupportedAttachmentKinds } from '@shared/lib/capabilities'
import type { SnapGuide } from '@shared/lib/canvas-snap'
import { buildCodePlanInstruction } from '@shared/lib/code-plan'
import { resolveVisionTarget } from '@shared/lib/vision-target'
import {
  type AlignMode,
  type LayerClipboard,
  addAsset,
  addLayer,
  adjustLayer,
  alignLayers,
  applyMask,
  copyLayers,
  createImageLayer,
  createShapeLayer,
  createTextLayer,
  distributeLayers,
  duplicateLayers,
  groupLayers,
  isEffectivelyLocked,
  moveLayer,
  newId,
  pasteLayers,
  readableTextColor,
  removeLayer,
  resizeCanvas as resizeCanvasDoc,
  selectableRootIds,
  rootSelectedIds,
  selectedLayerIds,
  setSelection,
  ungroupLayer,
  updateLayer,
  updateLayerProps
} from '@shared/lib/canvas-ops'
import { errorMessage } from '../lib/format'
import { useAppStore } from './app.store'
import {
  setCodeStreamHandler,
  setWorkspaceCanvasHandler,
  setWorkspaceStreamHandler
} from './workspace.stream'

/** 打开的代码标签。 */
export interface CodeTab {
  path: string
  name: string
  content: string
  original: string
  dirty: boolean
}

/** 工作区流状态。 */
export interface WorkspaceStreamState {
  runId: string
  content: string
  reasoning: string
  tools: WorkspaceToolRun[]
  status: 'thinking' | 'planning' | 'tools' | 'self-check' | null
  /** 主进程附加的状态说明，例如“已要求模型直接修改画布”。 */
  statusMessage?: string
  error?: string
  usage?: { inputTokens: number; outputTokens: number }
}

/** 参考图 / 画布图片的识别状态；失败状态在 done 后保留。 */
export interface WorkspaceVisionStatus {
  scope: 'reference' | 'canvas' | 'attachment'
  status: 'analyzing' | 'ok' | 'unavailable' | 'failed'
  message?: string
  providerId?: string
  model?: string
  source?: 'setting' | 'auto'
}

/** 终端状态。 */
export interface TerminalState {
  lines: string[]
  running: boolean
  runId: string | null
}

interface WorkspaceState {
  initialized: boolean
  list: WorkspaceSummary[]
  /** 当前可见的 kind；画布与代码各自有独立的工作区列表与选中项。 */
  activeKind: WorkspaceKind
  /** 画布 context 的选中工作区。 */
  activeId: string | null
  record: WorkspaceRecord | null
  /** 代码 context 的选中工作区。 */
  codeActiveId: string | null
  codeRecord: WorkspaceRecord | null
  doc: CanvasDocument | null
  revision: number
  messages: WorkspaceMessage[]
  stream: WorkspaceStreamState | null
  /** 参考图 / 画布图片 / 普通附件的视觉识别状态；按来源分开。 */
  visionStatuses: Partial<
    Record<'reference' | 'canvas' | 'attachment', WorkspaceVisionStatus>
  >

  /** 本轮待发送的参考图（不一定是画布图层）。 */
  referenceAsset: CanvasAsset | null
  /** 本轮待发送的普通图片附件。 */
  tray: AttachmentMeta[]
  pending: boolean
  undo: CanvasDocument[]
  redo: CanvasDocument[]
  /** 属性编辑正在 400ms 合并窗口内；用于按钮可用状态。 */
  historyPending: boolean
  /** 当前 AI 回合的 runId；同一回合只产生一个撤销步骤。 */
  lastAiRunId: string | null
  /** 拖拽/缩放开始时的快照；结束时压入撤销栈。 */
  interactionSnapshot: CanvasDocument | null
  /** 拖动时显示的吸附参考线（世界坐标）。 */
  snapGuides: SnapGuide[]
  zoom: number
  panX: number
  panY: number
  /** 递增后画布执行一次「适应视口」。 */
  fitToken: number
  rootPath: string | null
  tree: CodeFileNode[]
  tabs: CodeTab[]
  activeFile: string | null
  proposal: GeneratedCode | null
  /** 提案来源：从画布生成或代码助手。 */
  proposalSource: 'generate' | 'chat' | null
  preview: PreviewResult | null
  comparison: { text: string; design: string; preview: string } | null
  terminal: TerminalState
  /** 代码助手对话（与画布对话完全分离）。 */
  codeMessages: WorkspaceMessage[]
  codeStream: WorkspaceStreamState | null
  codePending: boolean
  /** 计划消息的步骤确认状态：messageId → 已确认的 step id。 */
  codePlanConfirmations: Record<string, string[]>
  /** 已执行过的计划消息，避免重复触发；仅在整个计划所有步骤都执行完后写入。 */
  executedCodePlans: string[]
  /** 步骤级执行记录：messageId → 已执行的 stepId，用于部分执行后保留剩余步骤。 */
  executedCodePlanSteps: Record<string, string[]>

  initialize: () => Promise<void>
  /** 选择画布工作区（不重置代码 context）。 */
  select: (id: string) => Promise<void>
  /** 选择代码工作区（不重置画布 context）。 */
  selectCode: (id: string) => Promise<void>
  /** 确保当前代码 kind 有一个工作区；没有则自动新建。 */
  ensureCodeWorkspace: () => Promise<void>
  /** 切换画布/代码 kind，持久化偏好并确保对应工作区。 */
  setActiveKind: (kind: WorkspaceKind) => Promise<void>
  reload: () => Promise<void>
  reloadCode: () => Promise<void>
  create: (kind?: WorkspaceKind) => Promise<void>
  rename: (kind: WorkspaceKind, id: string, title: string) => Promise<void>
  remove: (kind: WorkspaceKind, id: string) => Promise<void>
  setModel: (
    kind: WorkspaceKind,
    providerId: string | null,
    model: string | null
  ) => Promise<void>
  /** 切换 Plan / Auto；按工作区持久化并乐观更新。 */
  setMode: (mode: WorkspaceMode) => Promise<void>
  /** 设置工作区启用的技能；按工作区持久化并串行落库。 */
  setSkills: (skillIds: string[] | null) => Promise<void>
  /** 执行某条计划消息：切到 Auto 并带上它的 design-spec。 */
  executePlan: (messageId: string) => Promise<void>
  /** 已执行过的计划消息 ID，避免重复触发。 */
  executedPlans: string[]
  applyDoc: (
    next: CanvasDocument,
    options?: { history?: boolean; coalesce?: boolean; persist?: boolean }
  ) => void
  undoDoc: () => void
  redoDoc: () => void
  /** 多选：传入完整 ID 列表。 */
  setLayerSelection: (
    ids: string[],
    options?: { preserveRect?: boolean }
  ) => void
  /** Shift/Cmd 点击：加选或减选。 */
  toggleLayerSelection: (id: string) => void
  /** 只清空图层选择，保留区域选区。 */
  clearLayerSelection: () => void
  /** 全选：顶层、可见且未锁定的图层。 */
  selectAllLayers: () => void
  /** 设置局部重绘的区域选区（保留图层选择）。 */
  setRegionRect: (rect: CanvasRect | null) => void
  alignSelection: (mode: AlignMode, anchor: 'canvas' | 'selection') => void
  distributeSelection: (axis: 'horizontal' | 'vertical') => void
  groupSelection: () => void
  ungroupSelection: () => void
  duplicateSelection: () => void
  copySelection: () => void
  pasteSelection: () => void
  nudgeSelection: (dx: number, dy: number) => void
  setSelectionOpacity: (opacity: number) => void
  replaceImageAsset: (id: string) => Promise<void>
  resizeCanvas: (input: { width: number; height: number; background?: string }) => void
  updateLayerShadow: (id: string, shadow: CanvasShadow | null) => void
  liveUpdateLayers: (
    patches: Array<{ id: string; patch: Parameters<typeof updateLayer>[2] }>
  ) => void
  setSnapGuides: (guides: SnapGuide[]) => void
  exportCanvas: (input: Omit<WorkspaceExportInput, 'workspaceId'>) => Promise<void>
  /** 立即提交合并窗口内的属性编辑快照。 */
  flushHistory: () => void
  beginInteraction: () => void
  endInteraction: () => void
  liveUpdateLayer: (id: string, patch: Parameters<typeof updateLayer>[2]) => void
  /** 立即保存；返回是否成功（导出/发送前用于中止）。 */
  saveNow: () => Promise<boolean>
  addShape: (kind: 'rect' | 'ellipse') => void
  addText: () => void
  addImage: () => Promise<void>
  deleteSelected: () => void
  updateLayerPatch: (id: string, patch: Parameters<typeof updateLayer>[2]) => void
  adjustLayerValues: (id: string, patch: Partial<CanvasAdjustments>, reset?: boolean) => void
  applyLayerMask: (id: string, mask: Partial<CanvasMask> | null) => void
  updateLayerOwnProps: (
    id: string,
    props: Parameters<typeof updateLayerProps>[2]
  ) => void
  reorderLayer: (id: string, direction: 'up' | 'down') => void
  selectLayer: (id: string | null) => void
  setSelectionRect: (rect: CanvasRect | null) => void
  setSelectionFeather: (feather: number) => void
  setZoom: (zoom: number) => void
  setPan: (x: number, y: number) => void
  send: (
    content: string,
    mode?: WorkspaceMode,
    referenceAssetId?: string,
    attachmentIds?: string[]
  ) => Promise<void>
  pickReference: () => Promise<void>
  clearReference: () => void
  /** 选择图片附件（多选）。 */
  pickAttachments: () => Promise<void>
  /** 粘贴/拖拽图片；仅接受图片。 */
  pasteAttachments: (files: File[]) => Promise<void>
  removeAttachment: (id: string) => void
  clearVisionStatus: () => void
  cancel: () => Promise<void>
  handleStream: (push: WorkspaceStreamPush) => void
  handleCanvas: (push: WorkspaceCanvasPush) => void
  pickRoot: () => Promise<void>
  loadTree: (path?: string) => Promise<void>
  openFile: (path: string) => Promise<void>
  closeTab: (path: string) => void
  setActiveFile: (path: string) => void
  updateDraft: (content: string) => void
  saveFile: () => Promise<void>
  generateCode: (instructions: string) => Promise<void>
  clearProposal: () => void
  applyProposalFile: (path: string) => Promise<void>
  previewCode: (path: string) => Promise<void>
  compareCode: (path: string) => Promise<void>
  runCommand: (command: string) => Promise<void>
  cancelRun: () => Promise<void>
  handleOutput: (push: CodeOutputPush) => void
  /** 发起代码助手对话。 */
  /** 切换代码助手的计划/自动模式。 */
  setCodeMode: (mode: WorkspaceMode) => Promise<void>
  sendCode: (
    content: string,
    activePath?: string,
    mode?: WorkspaceMode
  ) => Promise<void>
  cancelCode: () => Promise<void>
  loadCodeMessages: () => Promise<void>
  handleCodeStream: (push: CodeChatStreamPush) => void
  /** 切换计划步骤的确认状态。 */
  toggleCodePlanStep: (messageId: string, stepId: string) => void
  /** 确认计划的所有步骤。 */
  confirmAllCodePlanSteps: (messageId: string) => void
  /** 全部确认后切到自动模式并执行计划。 */
  executeCodePlan: (messageId: string) => Promise<void>
  /** 应用提案中的全部文件；失败的文件留在提案里。 */
  applyAllProposalFiles: () => Promise<void>
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
let saveChain: Promise<void> = Promise.resolve()
/** 技能选择写入链；发送前等待它落库，避免主进程读到旧选择。 */
let skillWriteTail: Promise<void> = Promise.resolve()
let historyTimer: ReturnType<typeof setTimeout> | null = null
let pendingHistorySnapshot: CanvasDocument | null = null
/** 应用内剪贴板；切换工作区时清空。 */
let layerClipboard: LayerClipboard | null = null
/** 属性编辑合并窗口：连续输入/拖动滑杆只产生一个撤销步骤。 */
const HISTORY_COALESCE_MS = 400

/** 取消尚未提交的合并快照（切换工作区时丢弃）。 */
function discardPendingHistory(): void {
  if (historyTimer) clearTimeout(historyTimer)
  historyTimer = null
  pendingHistorySnapshot = null
}

/**
 * 切换画布工作区前立即落盘尚未提交的防抖保存。
 *
 * 防抖 timer 是模块级的；不先 flush，新画布的编辑会覆盖 timer，旧画布最后一段修改会丢失。
 */
async function flushCanvasSave(get: () => WorkspaceState): Promise<void> {
  if (!saveTimer) return
  clearTimeout(saveTimer)
  saveTimer = null
  const { activeId, doc, revision } = get()
  if (!activeId || !doc) return
  try {
    await window.api.workspace.saveCanvas({
      workspaceId: activeId,
      canvas: doc,
      baseRevision: revision
    })
  } catch {
    // 冲突时由下一次显式读取恢复；这里不打断工作区切换。
  }
}

/** 500ms 防抖保存；串行执行，避免并发覆盖。 */
function scheduleSave(get: () => WorkspaceState): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveChain = saveChain
      .then(() => get().saveNow())
      .then(() => undefined)
      .catch(() => undefined)
  }, 500)
}

function notifyError(error: unknown): void {
  useAppStore.getState().notify('error', errorMessage(error))
}

/**
 * 从计划消息中提取 design-spec JSON。
 *
 * 优先读取 ```design-spec / ```json 围栏；模型偶尔会直接输出裸 JSON，
 * 此时退化为首尾大括号之间的内容。解析失败返回 null（走文字计划回退）。
 */
export function extractDesignSpec(content: string): string | null {
  const fenced = /```(?:design-spec|json)\s*\n([\s\S]*?)```/i.exec(content)
  const candidates = [fenced?.[1]?.trim()]
  const start = content.indexOf('{')
  const end = content.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(content.slice(start, end + 1))
  for (const candidate of candidates) {
    if (!candidate || !candidate.startsWith('{')) continue
    try {
      JSON.parse(candidate)
      return candidate
    } catch {
      // 继续尝试下一个候选
    }
  }
  return null
}

function toTab(path: string, content: string): CodeTab {
  return {
    path,
    name: path.split('/').pop() ?? path,
    content,
    original: content,
    dirty: false
  }
}

/** 工作台 store。 */
export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  initialized: false,
  list: [],
  activeKind: 'canvas',
  activeId: null,
  record: null,
  codeActiveId: null,
  codeRecord: null,
  doc: null,
  revision: 0,
  messages: [],
  stream: null,
  visionStatuses: {},
  referenceAsset: null,
  tray: [],
  pending: false,
  undo: [],
  redo: [],
  historyPending: false,
  lastAiRunId: null,
  interactionSnapshot: null,
  snapGuides: [],
  zoom: 1,
  panX: 0,
  panY: 0,
  fitToken: 0,
  rootPath: null,
  tree: [],
  tabs: [],
  activeFile: null,
  proposal: null,
  proposalSource: null,
  preview: null,
  comparison: null,
  terminal: { lines: [], running: false, runId: null },
  codeMessages: [],
  codeStream: null,
  codePending: false,
  codePlanConfirmations: {},
  executedCodePlans: [],
  executedCodePlanSteps: {},
  executedPlans: [],

  initialize: async () => {
    if (get().initialized) return
    set({ initialized: true })
    try {
      let list = await window.api.workspace.list()
      if (!list.some((item) => item.kind === 'canvas')) {
        await window.api.workspace.create({ kind: 'canvas' })
        list = await window.api.workspace.list()
      }
      const activeKind = useAppStore.getState().settings.workspacePane
      set({ list, activeKind })
      const firstCanvas = list.find((item) => item.kind === 'canvas')
      if (firstCanvas) await get().select(firstCanvas.id)
      if (activeKind === 'code') await get().ensureCodeWorkspace()
    } catch (error) {
      notifyError(error)
    }
  },

  select: async (id) => {
    try {
      await flushCanvasSave(get)
      const record = await window.api.workspace.get({ workspaceId: id })
      if (!record || record.kind !== 'canvas') return
      const messages = await window.api.workspace.messages({ workspaceId: id })
      // 切换画布工作区时丢弃尚未提交的合并快照与剪贴板。
      discardPendingHistory()
      layerClipboard = null
      set({
        activeId: id,
        record,
        doc: record.canvas,
        revision: record.revision,
        messages,
        pending: false,
        stream: null,
        referenceAsset: null,
        tray: [],
        visionStatuses: {},
        undo: [],
        redo: [],
        historyPending: false,
        lastAiRunId: null,
        snapGuides: [],
        executedPlans: [],
        // 切换工作区后让画布重新适应视口。
        fitToken: get().fitToken + 1
      })
    } catch (error) {
      notifyError(error)
    }
  },

  selectCode: async (id) => {
    try {
      const record = await window.api.workspace.get({ workspaceId: id })
      if (!record || record.kind !== 'code') return
      const messages = await window.api.code.chatMessages({ workspaceId: id })
      set({
        codeActiveId: id,
        codeRecord: record,
        codeMessages: messages,
        codePending: false,
        codeStream: null,
        codePlanConfirmations: {},
        executedCodePlans: [],
        executedCodePlanSteps: {},
        rootPath: record.rootPath,
        tree: [],
        tabs: [],
        activeFile: null,
        proposal: null,
        proposalSource: null,
        preview: null,
        comparison: null,
        terminal: { lines: [], running: false, runId: null }
      })
      if (record.rootPath) await get().loadTree()
    } catch (error) {
      notifyError(error)
    }
  },

  ensureCodeWorkspace: async () => {
    if (get().codeActiveId && get().codeRecord) return
    const code = get().list.filter((item) => item.kind === 'code')
    if (code[0]) {
      await get().selectCode(code[0].id)
      return
    }
    await get().create('code')
  },

  setActiveKind: async (kind) => {
    set({ activeKind: kind })
    void useAppStore.getState().saveSettings({ workspacePane: kind })
    if (kind === 'code') {
      await get().ensureCodeWorkspace()
      return
    }
    if (!get().activeId) {
      const canvas = get().list.find((item) => item.kind === 'canvas')
      if (canvas) await get().select(canvas.id)
      else await get().create('canvas')
    }
  },

  reload: async () => {
    const id = get().activeId
    if (!id) return
    try {
      const messages = await window.api.workspace.messages({ workspaceId: id })
      set({ messages })
    } catch {
      // 刷新失败不打断界面
    }
  },

  reloadCode: async () => {
    const id = get().codeActiveId
    if (!id) return
    try {
      const messages = await window.api.code.chatMessages({ workspaceId: id })
      set({ codeMessages: messages })
    } catch {
      // 刷新失败不打断界面
    }
  },

  create: async (kind = get().activeKind) => {
    try {
      const created = await window.api.workspace.create({ kind })
      set({ list: await window.api.workspace.list() })
      if (kind === 'canvas') await get().select(created.id)
      else await get().selectCode(created.id)
    } catch (error) {
      notifyError(error)
    }
  },

  rename: async (kind, id, title) => {
    try {
      await window.api.workspace.rename({ workspaceId: id, title })
      set({ list: await window.api.workspace.list() })
      if (kind === 'canvas' && get().activeId === id) {
        const record = get().record
        if (record) set({ record: { ...record, title } })
      } else if (kind === 'code' && get().codeActiveId === id) {
        const record = get().codeRecord
        if (record) set({ codeRecord: { ...record, title } })
      }
    } catch (error) {
      notifyError(error)
    }
  },

  remove: async (kind, id) => {
    try {
      await window.api.workspace.remove({ workspaceId: id })
      const list = await window.api.workspace.list()
      set({ list })
      if (kind === 'canvas' && get().activeId === id) {
        set({
          activeId: null,
          record: null,
          doc: null,
          revision: 0,
          messages: [],
          pending: false,
          stream: null
        })
        const next = list.find((item) => item.kind === 'canvas')
        if (next) await get().select(next.id)
        else await get().create('canvas')
      } else if (kind === 'code' && get().codeActiveId === id) {
        set({
          codeActiveId: null,
          codeRecord: null,
          codeMessages: [],
          codeStream: null,
          codePending: false,
          codePlanConfirmations: {},
          executedCodePlans: [],
          executedCodePlanSteps: {},
          rootPath: null,
          tree: [],
          tabs: [],
          activeFile: null,
          proposal: null,
          proposalSource: null,
          preview: null,
          comparison: null,
          terminal: { lines: [], running: false, runId: null }
        })
        const next = list.find((item) => item.kind === 'code')
        if (next) await get().selectCode(next.id)
        else await get().create('code')
      }
    } catch (error) {
      notifyError(error)
    }
  },

  setModel: async (kind, providerId, model) => {
    const id = kind === 'canvas' ? get().activeId : get().codeActiveId
    if (!id) return
    try {
      await window.api.workspace.setModel({ workspaceId: id, providerId, model })
      if (kind === 'canvas') {
        const record = get().record
        if (record) set({ record: { ...record, providerId, model } })
      } else {
        const record = get().codeRecord
        if (record) set({ codeRecord: { ...record, providerId, model } })
      }
    } catch (error) {
      notifyError(error)
    }
  },

  setMode: async (mode) => {
    const id = get().activeId
    if (!id) return
    const record = get().record
    const previous = record?.mode
    // 乐观更新：切换立即反映在界面上；失败时回滚。
    if (record) set({ record: { ...record, mode } })
    try {
      await window.api.workspace.setMode({ workspaceId: id, mode })
    } catch (error) {
      if (record && previous) set({ record: { ...record, mode: previous } })
      notifyError(error)
    }
  },

  setCodeMode: async (mode) => {
    const id = get().codeActiveId
    const record = get().codeRecord
    if (!id || !record) return
    const previous = record.codeMode ?? 'auto'
    // 乐观更新：代码助手的模式切换与画布 mode 互不影响。
    set({ codeRecord: { ...record, codeMode: mode } })
    try {
      await window.api.code.chatSetMode({ workspaceId: id, mode })
    } catch (error) {
      if (get().codeActiveId === id) {
        set({ codeRecord: { ...record, codeMode: previous } })
      }
      notifyError(error)
    }
  },

  // 设置工作区启用的技能；乐观更新并串行落库，发送前会等待该链。
  setSkills: async (skillIds) => {
    const id = get().activeId
    if (!id) return
    const record = get().record
    const previous = record?.skillIds ?? null
    if (record) set({ record: { ...record, skillIds } })
    skillWriteTail = skillWriteTail
      .then(async () => {
        try {
          await window.api.workspace.setSkills({ workspaceId: id, skillIds })
        } catch (error) {
          // 只回滚当前工作区，避免旧写入失败覆盖已切换的记录。
          if (get().activeId === id) {
            const current = get().record
            if (current) set({ record: { ...current, skillIds: previous } })
          }
          notifyError(error)
        }
      })
      .catch(() => undefined)
    await skillWriteTail
  },

  executePlan: async (messageId) => {
    const state = get()
    if (state.pending || state.executedPlans.includes(messageId)) return
    const message = state.messages.find((item) => item.id === messageId)
    if (!message || message.role !== 'assistant' || message.mode !== 'plan') return
    const spec = extractDesignSpec(message.content)
    const instruction = spec
      ? [
          '请严格按下面的 design-spec 调用 canvas_compose 一次完成，不要改写任何文案。',
          '如果需要补充细节，可以在此基础上继续调用 canvas_update_layer。',
          '```design-spec',
          spec,
          '```'
        ].join('\n')
      : '请按上一条计划执行，必要时补齐细节。'
    // 计划可能来自带参考图/图片附件的一轮；执行时把它们一起带上。
    const index = state.messages.findIndex((item) => item.id === messageId)
    const origin =
      index > 0
        ? [...state.messages.slice(0, index)]
            .reverse()
            .find((item) => item.role === 'user')
        : undefined
    const referenceAssetId = origin?.referenceAssetId
    const attachmentIds = origin?.attachmentIds
    set({ executedPlans: [...state.executedPlans, messageId] })
    await get().setMode('auto')
    await get().send(instruction, 'auto', referenceAssetId, attachmentIds)
  },

  applyDoc: (next, options = {}) => {
    const state = get()
    if (!state.doc) return
    const withHistory = options.history !== false && !state.pending

    if (!withHistory) {
      set({ doc: next })
      if (!state.pending && options.persist !== false) scheduleSave(get)
      return
    }

    if (options.coalesce === false) {
      // 结构操作（增删/排序）立即成一个步骤。
      get().flushHistory()
      const current = get()
      if (!current.doc) return
      set({
        doc: next,
        undo: [...current.undo.slice(-99), current.doc],
        redo: [],
        historyPending: false
      })
      if (options.persist !== false) scheduleSave(get)
      return
    }

    // 连续输入/滑杆：保留最早快照，400ms 后只提交一个步骤。
    if (!state.historyPending) {
      pendingHistorySnapshot = state.doc
      set({ historyPending: true, redo: [] })
    }
    if (historyTimer) clearTimeout(historyTimer)
    historyTimer = setTimeout(() => {
      historyTimer = null
      const snapshot = pendingHistorySnapshot
      pendingHistorySnapshot = null
      if (!snapshot) {
        set({ historyPending: false })
        return
      }
      const current = get()
      set({
        undo: [...current.undo.slice(-99), snapshot],
        historyPending: false
      })
    }, HISTORY_COALESCE_MS)
    set({ doc: next })
    if (options.persist !== false) scheduleSave(get)
  },

  flushHistory: () => {
    if (historyTimer) {
      clearTimeout(historyTimer)
      historyTimer = null
    }
    const snapshot = pendingHistorySnapshot
    pendingHistorySnapshot = null
    if (!snapshot) {
      if (get().historyPending) set({ historyPending: false })
      return
    }
    const state = get()
    set({
      undo: [...state.undo.slice(-99), snapshot],
      historyPending: false
    })
  },

  undoDoc: () => {
    get().flushHistory()
    const state = get()
    const previous = state.undo[state.undo.length - 1]
    if (!previous || !state.doc) return
    const sizeChanged =
      previous.meta.width !== state.doc.meta.width ||
      previous.meta.height !== state.doc.meta.height
    set({
      doc: previous,
      undo: state.undo.slice(0, -1),
      redo: [...state.redo, state.doc],
      ...(sizeChanged ? { fitToken: state.fitToken + 1 } : {})
    })
    scheduleSave(get)
  },

  redoDoc: () => {
    get().flushHistory()
    const state = get()
    const next = state.redo[state.redo.length - 1]
    if (!next || !state.doc) return
    const sizeChanged =
      next.meta.width !== state.doc.meta.width ||
      next.meta.height !== state.doc.meta.height
    set({
      doc: next,
      redo: state.redo.slice(0, -1),
      undo: [...state.undo, state.doc],
      ...(sizeChanged ? { fitToken: state.fitToken + 1 } : {})
    })
    scheduleSave(get)
  },

  beginInteraction: () => {
    // 先把尚未提交的属性编辑落成一步，再记录拖拽前的快照。
    get().flushHistory()
    set({ interactionSnapshot: get().doc })
  },

  endInteraction: () => {
    const state = get()
    const snapshot = state.interactionSnapshot
    if (!snapshot) return
    if (!state.doc) {
      set({ interactionSnapshot: null })
      return
    }
    // 点击图层选中也会走 begin/end；没有实际变化时不产生空步骤。
    if (JSON.stringify(state.doc) === JSON.stringify(snapshot)) {
      set({ interactionSnapshot: null })
      return
    }
    set({
      undo: [...state.undo.slice(-99), snapshot],
      redo: [],
      interactionSnapshot: null
    })
    scheduleSave(get)
  },

  liveUpdateLayer: (id, patch) => {
    const doc = get().doc
    if (!doc) return
    try {
      get().applyDoc(updateLayer(doc, id, patch), { history: false })
    } catch {
      // 拖拽中的非法值直接忽略
    }
  },

  saveNow: async () => {
    const { activeId, doc, revision, pending } = get()
    if (!activeId || !doc) return false
    try {
      const saved = await window.api.workspace.saveCanvas({
        workspaceId: activeId,
        canvas: doc,
        baseRevision: revision
      })
      set({ revision: saved.revision })
      return true
    } catch (error) {
      // 冲突时重新拉取，避免用旧画布覆盖 AI 的修改。
      notifyError(error)
      if (!pending) await get().select(activeId)
      return false
    }
  },

  addShape: (kind) => {
    const doc = get().doc
    if (!doc) return
    const width = 320
    const height = 180
    const layer = createShapeLayer(newId('shape'), kind, {
      name: kind === 'ellipse' ? '椭圆' : '矩形',
      transform: {
        x: Math.round(doc.meta.width / 2 - width / 2),
        y: Math.round(doc.meta.height / 2 - height / 2),
        width,
        height
      },
      fill: '#f97316',
      radius: kind === 'rect' ? 16 : 0
    })
    const next = addLayer(doc, layer)
    get().applyDoc(setSelection(next, { layerId: layer.id }), { coalesce: false })
  },

  addText: () => {
    const doc = get().doc
    if (!doc) return
    const layer = createTextLayer(newId('text'), '双击左侧属性面板编辑文字', {
      name: '文本',
      transform: {
        x: Math.round(doc.meta.width * 0.1),
        y: Math.round(doc.meta.height * 0.4),
        width: Math.round(doc.meta.width * 0.6),
        height: 120
      },
      fontSize: 40,
      color: readableTextColor(doc.meta.background)
    })
    const next = addLayer(doc, layer)
    get().applyDoc(setSelection(next, { layerId: layer.id }), { coalesce: false })
  },

  addImage: async () => {
    const id = get().activeId
    const doc = get().doc
    if (!id || !doc) return
    try {
      const assets = await window.api.workspace.uploadAsset({ workspaceId: id })
      if (assets.length === 0) return
      let next = doc
      for (const asset of assets) {
        next = addAsset(next, asset)
        next = addLayer(
          next,
          createImageLayer(newId('img'), asset.id, {
            name: '图片',
            transform: {
              x: Math.round(next.meta.width * 0.1),
              y: Math.round(next.meta.height * 0.1),
              width: Math.round(next.meta.width * 0.5),
              height: Math.round(next.meta.height * 0.5)
            }
          })
        )
      }
      get().applyDoc(next, { coalesce: false })
    } catch (error) {
      notifyError(error)
    }
  },

  deleteSelected: () => {
    const doc = get().doc
    if (!doc) return
    const ids = rootSelectedIds(doc, selectedLayerIds(doc))
    if (ids.length === 0) return
    let next = doc
    for (const id of ids) next = removeLayer(next, id)
    get().applyDoc(next, { coalesce: false })
  },

  updateLayerPatch: (id, patch) => {
    const doc = get().doc
    if (!doc) return
    try {
      get().applyDoc(updateLayer(doc, id, patch))
    } catch (error) {
      notifyError(error)
    }
  },

  adjustLayerValues: (id, patch, reset = false) => {
    const doc = get().doc
    if (!doc) return
    try {
      get().applyDoc(adjustLayer(doc, id, patch, reset))
    } catch (error) {
      notifyError(error)
    }
  },

  applyLayerMask: (id, mask) => {
    const doc = get().doc
    if (!doc) return
    try {
      get().applyDoc(applyMask(doc, id, mask))
    } catch (error) {
      notifyError(error)
    }
  },

  updateLayerOwnProps: (id, props) => {
    const doc = get().doc
    if (!doc) return
    try {
      get().applyDoc(updateLayerProps(doc, id, props))
    } catch (error) {
      notifyError(error)
    }
  },

  reorderLayer: (id, direction) => {
    const doc = get().doc
    const layer = doc?.layers[id]
    if (!doc || !layer) return
    const order =
      layer.parentId === null ? doc.rootOrder : (doc.children[layer.parentId] ?? [])
    const index = order.indexOf(id)
    if (index < 0) return
    const target = direction === 'up' ? index + 1 : index - 1
    if (target < 0 || target >= order.length) return
    get().applyDoc(moveLayer(doc, id, { index: target }), { coalesce: false })
  },

  setLayerSelection: (ids, options = {}) => {
    const doc = get().doc
    if (!doc) return
    const next = setSelection(doc, { layerIds: ids })
    if (options.preserveRect === false) {
      delete next.selection.rect
      delete next.selection.polygon
    }
    // 选择只是视图状态：不发防抖保存；发送/导出前统一 saveNow。
    get().applyDoc(next, { history: false, persist: false })
  },

  toggleLayerSelection: (id) => {
    const doc = get().doc
    if (!doc || !doc.layers[id]) return
    const ids = selectedLayerIds(doc)
    get().setLayerSelection(
      ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]
    )
  },

  clearLayerSelection: () => get().setLayerSelection([]),

  selectAllLayers: () => {
    const doc = get().doc
    if (!doc) return
    get().setLayerSelection(selectableRootIds(doc))
  },

  setRegionRect: (rect) => {
    const doc = get().doc
    if (!doc) return
    const next = setSelection(doc, rect ? { rect } : {})
    if (!rect) {
      delete next.selection.rect
      delete next.selection.polygon
    }
    get().applyDoc(next, { history: false, persist: false })
  },

  alignSelection: (mode, anchor) => {
    const doc = get().doc
    if (!doc) return
    const ids = selectedLayerIds(doc)
    if (ids.length === 0) return
    try {
      get().applyDoc(alignLayers(doc, ids, mode, anchor), { coalesce: false })
    } catch (error) {
      notifyError(error)
    }
  },

  distributeSelection: (axis) => {
    const doc = get().doc
    if (!doc) return
    const ids = selectedLayerIds(doc)
    if (ids.length < 3) return
    try {
      get().applyDoc(distributeLayers(doc, ids, axis), { coalesce: false })
    } catch (error) {
      notifyError(error)
    }
  },

  groupSelection: () => {
    const doc = get().doc
    if (!doc) return
    const ids = selectedLayerIds(doc)
    if (ids.length < 2) return
    try {
      const result = groupLayers(doc, ids, { idFactory: newId })
      get().applyDoc(setSelection(result.doc, { layerIds: [result.groupId] }), {
        coalesce: false
      })
    } catch (error) {
      notifyError(error)
    }
  },

  ungroupSelection: () => {
    const doc = get().doc
    if (!doc) return
    const groups = selectedLayerIds(doc).filter(
      (id) => doc.layers[id]?.type === 'group'
    )
    if (groups.length === 0) return
    try {
      let next = doc
      const affected: string[] = []
      for (const groupId of groups) {
        const result = ungroupLayer(next, groupId)
        next = result.doc
        affected.push(...result.affected)
      }
      get().applyDoc(setSelection(next, { layerIds: affected }), { coalesce: false })
    } catch (error) {
      notifyError(error)
    }
  },

  duplicateSelection: () => {
    const doc = get().doc
    if (!doc) return
    const ids = selectedLayerIds(doc)
    if (ids.length === 0) return
    const result = duplicateLayers(doc, ids, {
      idFactory: newId,
      offsetX: 16,
      offsetY: 16
    })
    get().applyDoc(setSelection(result.doc, { layerIds: result.affected }), {
      coalesce: false
    })
  },

  copySelection: () => {
    const doc = get().doc
    if (!doc) return
    const snapshot = copyLayers(doc, selectedLayerIds(doc))
    if (!snapshot) return
    layerClipboard = snapshot
    useAppStore.getState().notify('success', `已复制 ${snapshot.roots.length} 个图层`)
  },

  pasteSelection: () => {
    const doc = get().doc
    if (!doc || !layerClipboard) return
    const result = pasteLayers(doc, layerClipboard, { idFactory: newId })
    if (result.affected.length === 0) return
    get().applyDoc(setSelection(result.doc, { layerIds: result.affected }), {
      coalesce: false
    })
  },

  nudgeSelection: (dx, dy) => {
    const doc = get().doc
    if (!doc) return
    const ids = rootSelectedIds(doc, selectedLayerIds(doc)).filter(
      (id) => !isEffectivelyLocked(doc, id)
    )
    if (ids.length === 0) return
    let next = doc
    for (const id of ids) {
      const layer = next.layers[id]
      if (!layer) continue
      next = updateLayer(next, id, {
        transform: {
          x: layer.transform.x + dx,
          y: layer.transform.y + dy
        }
      })
    }
    get().applyDoc(next)
  },

  setSelectionOpacity: (opacity) => {
    const doc = get().doc
    if (!doc) return
    const ids = rootSelectedIds(doc, selectedLayerIds(doc))
    if (ids.length === 0) return
    let next = doc
    for (const id of ids) next = updateLayer(next, id, { opacity })
    get().applyDoc(next)
  },

  replaceImageAsset: async (id) => {
    const activeId = get().activeId
    const doc = get().doc
    if (!activeId || !doc) return
    try {
      const assets = await window.api.workspace.uploadAsset({ workspaceId: activeId })
      const asset = assets[0]
      if (!asset) return
      let next = addAsset(doc, asset)
      next = updateLayerProps(next, id, { assetId: asset.id })
      get().applyDoc(next, { coalesce: false })
    } catch (error) {
      notifyError(error)
    }
  },

  resizeCanvas: (input) => {
    const doc = get().doc
    if (!doc) return
    const sizeChanged =
      doc.meta.width !== input.width || doc.meta.height !== input.height
    // 合并输入过程中的连续修改，撤销时算一步。
    get().applyDoc(resizeCanvasDoc(doc, input))
    if (sizeChanged) set({ fitToken: get().fitToken + 1 })
  },

  updateLayerShadow: (id, shadow) => {
    get().updateLayerPatch(id, { shadow })
  },

  liveUpdateLayers: (patches) => {
    const doc = get().doc
    if (!doc) return
    let next = doc
    for (const entry of patches) {
      try {
        next = updateLayer(next, entry.id, entry.patch)
      } catch {
        // 拖拽中的非法值直接忽略
      }
    }
    get().applyDoc(next, { history: false, persist: false })
  },

  setSnapGuides: (guides) => set({ snapGuides: guides }),

  exportCanvas: async (input) => {
    const { activeId, pending } = get()
    if (!activeId || pending) return
    const saved = await get().saveNow()
    if (!saved) return
    try {
      const result = await window.api.workspace.exportCanvas({
        workspaceId: activeId,
        ...input
      })
      if (result.saved) {
        useAppStore
          .getState()
          .notify(
            'success',
            `已导出 ${result.width ?? 0}×${result.height ?? 0}（${(
              (result.scale ?? 1) * 100
            ).toFixed(0)}%）`
          )
      }
    } catch (error) {
      notifyError(error)
    }
  },

  selectLayer: (id) => {
    get().setLayerSelection(id ? [id] : [])
  },

  setSelectionRect: (rect) => get().setRegionRect(rect),

  setSelectionFeather: (feather) => {
    const doc = get().doc
    if (!doc) return
    get().applyDoc(setSelection(doc, { feather }), {
      history: false,
      persist: false
    })
  },

  setZoom: (zoom) => set({ zoom: Math.min(4, Math.max(0.05, zoom)) }),
  setPan: (x, y) => set({ panX: x, panY: y }),

  send: async (content, mode, referenceAssetId, attachmentIds) => {
    const { activeId, pending, doc, record, referenceAsset, tray } = get()
    if (!activeId || !doc || pending) return
    const referenceId = referenceAssetId ?? referenceAsset?.id
    const ids = attachmentIds ?? tray.map((item) => item.id)
    if (!content.trim() && !referenceId && ids.length === 0) return

    // 与主对话一致：能力不足时在发送前拦截，侧车还会再校验一次。
    const app = useAppStore.getState()
    const providerId = record?.providerId ?? app.settings.defaultProviderId ?? ''
    const modelId = record?.model ?? app.settings.defaultModel ?? ''
    const provider = app.providers.find((item) => item.id === providerId)
    const model = provider?.models.find((item) => item.id === modelId)
    const vision = resolveVisionTarget(app.providers, app.settings, {
      providerId,
      model: modelId
    })
    const staged = tray.filter((item) => ids.includes(item.id))
    const blocked = unsupportedAttachmentKinds(staged, model?.capabilities, {
      imageFallback: Boolean(vision.target)
    })
    if (blocked.length > 0) {
      app.notify(
        'error',
        `当前模型 ${modelId} 不支持图片输入，请先切换支持视觉的模型，或在设置中配置「图片识别工具」`
      )
      return
    }

    const targetMode: WorkspaceMode = mode ?? record?.mode ?? 'auto'
    set({
      pending: true,
      visionStatuses: {},
      stream: {
        runId: '',
        content: '',
        reasoning: '',
        tools: [],
        status: 'thinking'
      }
    })
    try {
      const saved = await get().saveNow()
      if (!saved) {
        set({ pending: false, stream: null })
        return
      }
      // 技能选择要先落库：主进程从工作区记录解析本轮生效技能。
      await skillWriteTail
      const result = await window.api.workspace.send({
        workspaceId: activeId,
        content,
        baseRevision: get().revision,
        mode: targetMode,
        ...(referenceId ? { referenceAssetId: referenceId } : {}),
        ...(ids.length > 0 ? { attachmentIds: ids } : {})
      })
      // 参考图与附件只对本次发送生效；执行计划时用的是消息上记录的。
      if (!referenceAssetId) set({ referenceAsset: null })
      set({ tray: [] })
      const stream = get().stream
      if (stream) set({ stream: { ...stream, runId: result.runId } })
      await get().reload()
    } catch (error) {
      notifyError(error)
      set({ pending: false, stream: null })
    }
  },

  pickReference: async () => {
    const id = get().activeId
    if (!id) return
    try {
      const asset = await window.api.workspace.pickReference({ workspaceId: id })
      // 对话框期间切换工作区时，资产属于旧工作区，不能当作新工作区参考图。
      if (get().activeId !== id) {
        if (asset) notifyError(new Error('工作区已切换，参考图未应用'))
        return
      }
      if (asset) set({ referenceAsset: asset, visionStatuses: {} })
    } catch (error) {
      notifyError(error)
    }
  },

  pickAttachments: async () => {
    const id = get().activeId
    if (!id) return
    try {
      const metas = await window.api.workspace.pickAttachments({ workspaceId: id })
      if (get().activeId !== id) {
        if (metas.length > 0) notifyError(new Error('工作区已切换，图片未添加'))
        return
      }
      if (metas.length === 0) return
      const room = LIMITS.maxAttachmentsPerMessage - get().tray.length
      if (room <= 0) {
        useAppStore
          .getState()
          .notify('info', `每条消息最多 ${LIMITS.maxAttachmentsPerMessage} 张图片`)
        return
      }
      if (metas.length > room) {
        useAppStore
          .getState()
          .notify(
            'info',
            `每条消息最多 ${LIMITS.maxAttachmentsPerMessage} 张图片，已忽略多出的 ${metas.length - room} 张`
          )
      }
      set((state) => ({ tray: [...state.tray, ...metas.slice(0, room)] }))
    } catch (error) {
      notifyError(error)
    }
  },

  pasteAttachments: async (files) => {
    const id = get().activeId
    if (!id || files.length === 0) return
    if (get().pending) return
    const app = useAppStore.getState()
    const notices: string[] = []
    const errors: string[] = []
    const candidates: Array<{
      file: File
      media: NonNullable<ReturnType<typeof classifyPastedMedia>>
    }> = []
    let unsupported = 0
    for (const file of files) {
      const media = classifyPastedMedia(file.name, file.type)
      if (!media || media.kind !== 'image') {
        unsupported += 1
        continue
      }
      candidates.push({ file, media })
    }
    if (unsupported > 0) notices.push(`已忽略 ${unsupported} 个非图片文件`)
    if (candidates.length === 0) {
      app.notify('info', notices.join('；') || '剪贴板中没有可用的图片')
      return
    }
    const room = LIMITS.maxAttachmentsPerMessage - get().tray.length
    if (room <= 0) {
      app.notify('info', `每条消息最多 ${LIMITS.maxAttachmentsPerMessage} 张图片`)
      return
    }
    const selected = candidates.slice(0, room)
    if (candidates.length > room) {
      notices.push(`已忽略多出的 ${candidates.length - room} 张图片`)
    }
    for (const { file, media } of selected) {
      if (file.size === 0) {
        errors.push(`文件「${media.name}」为空`)
        continue
      }
      if (file.size > LIMITS.maxImageBytes) {
        errors.push(
          `文件「${media.name}」超过 ${Math.round(LIMITS.maxImageBytes / (1024 * 1024))}MB 上限`
        )
        continue
      }
      try {
        const data = await file.arrayBuffer()
        const meta = await window.api.workspace.uploadAttachment({
          workspaceId: id,
          name: media.name,
          mime: media.mime,
          data
        })
        if (get().activeId !== id) {
          errors.push(`文件「${media.name}」上传时工作区已切换`)
          continue
        }
        set((state) => ({ tray: [...state.tray, meta] }))
      } catch (error) {
        errors.push(`文件「${media.name}」上传失败：${errorMessage(error)}`)
      }
    }
    if (errors.length > 0) {
      app.notify('error', [...errors, ...notices].join('；'))
    } else if (notices.length > 0) {
      app.notify('info', notices.join('；'))
    }
  },

  removeAttachment: (id) =>
    set((state) => ({ tray: state.tray.filter((item) => item.id !== id) })),

  clearReference: () => set({ referenceAsset: null, visionStatuses: {} }),

  clearVisionStatus: () => set({ visionStatuses: {} }),

  cancel: async () => {
    const runId = get().stream?.runId
    if (runId) {
      try {
        await window.api.workspace.cancel({ runId })
      } catch {
        // 主进程可能已结束该轮
      }
    }
  },

  handleStream: (push) => {
    if (push.workspaceId !== get().activeId) return
    const stream = get().stream
    if (!stream) return
    if (stream.runId && stream.runId !== push.runId) return
    const event = push.event
    const runId = stream.runId || push.runId
    switch (event.type) {
      case 'text-delta':
        set({ stream: { ...stream, runId, content: stream.content + event.text } })
        break
      case 'reasoning-delta':
        set({ stream: { ...stream, runId, reasoning: stream.reasoning + event.text } })
        break
      case 'tool-call': {
        const existing = stream.tools.find((tool) => tool.callId === event.callId)
        if (existing) break
        set({
          stream: {
            ...stream,
            runId,
            tools: [
              ...stream.tools,
              {
                ...(event.callId ? { callId: event.callId } : {}),
                name: event.name,
                status: 'running',
                summary: event.name
              }
            ]
          }
        })
        break
      }
      case 'tool-result': {
        const tools = stream.tools.map((tool) =>
          tool.callId === event.callId
            ? {
                ...tool,
                status: event.ok ? ('succeeded' as const) : ('failed' as const),
                ...(event.summary ? { summary: event.summary } : {}),
                ...(event.error ? { error: event.error } : {})
              }
            : tool
        )
        set({ stream: { ...stream, runId, tools } })
        break
      }
      case 'status':
        set({
          stream: {
            ...stream,
            runId,
            status: event.status,
            statusMessage: event.message
          }
        })
        break
      case 'vision-status':
        set((state) => ({
          visionStatuses: {
            ...state.visionStatuses,
            [event.scope]: {
              scope: event.scope,
              status: event.status,
              ...(event.message ? { message: event.message } : {}),
              ...(event.providerId ? { providerId: event.providerId } : {}),
              ...(event.model ? { model: event.model } : {}),
              ...(event.source ? { source: event.source } : {})
            }
          }
        }))
        break
      case 'usage':
        set({
          stream: {
            ...stream,
            runId,
            usage: { inputTokens: event.inputTokens, outputTokens: event.outputTokens }
          }
        })
        break
      case 'error':
        set({ stream: { ...stream, runId, error: event.message } })
        break
      case 'done':
        set({ stream: null, pending: false })
        void get().reload()
        break
      default:
        break
    }
  },

  handleCanvas: (push) => {
    if (push.workspaceId !== get().activeId) return
    if (push.revision <= get().revision) return
    // AI 回合开始前先把属性编辑的合并快照落账，保证撤销顺序。
    if (push.source === 'ai') get().flushHistory()
    const state = get()
    if (push.revision <= state.revision) return

    const runKey = push.runId ?? `rev:${push.revision}`
    // 同一轮 AI 的多次画布推送只产生一个撤销步骤。
    const newRun = push.source === 'ai' && state.lastAiRunId !== runKey
    const withHistory = newRun && state.doc !== null
    const sizeChanged =
      state.doc !== null &&
      (state.doc.meta.width !== push.canvas.meta.width ||
        state.doc.meta.height !== push.canvas.meta.height)

    set({
      doc: push.canvas,
      revision: push.revision,
      undo: withHistory ? [...state.undo.slice(-99), state.doc!] : state.undo,
      redo: withHistory ? [] : state.redo,
      ...(push.source === 'ai' ? { lastAiRunId: runKey } : {}),
      ...(sizeChanged ? { fitToken: state.fitToken + 1 } : {})
    })
  },

  pickRoot: async () => {
    const id = get().codeActiveId
    if (!id) return
    try {
      const result = await window.api.code.pickRoot({ workspaceId: id })
      if (result.rootPath) {
        set({ rootPath: result.rootPath })
        await get().loadTree()
      }
    } catch (error) {
      notifyError(error)
    }
  },

  loadTree: async (path = '') => {
    const id = get().codeActiveId
    if (!id) return
    try {
      const tree = await window.api.code.tree({ workspaceId: id, path })
      set({ tree })
    } catch (error) {
      notifyError(error)
    }
  },

  openFile: async (path) => {
    const id = get().codeActiveId
    if (!id) return
    const existing = get().tabs.find((tab) => tab.path === path)
    if (existing) {
      set({ activeFile: path })
      return
    }
    try {
      const file = await window.api.code.read({ workspaceId: id, path })
      set({ tabs: [...get().tabs, toTab(path, file.content)], activeFile: path })
    } catch (error) {
      notifyError(error)
    }
  },

  closeTab: (path) => {
    const tabs = get().tabs.filter((tab) => tab.path !== path)
    const activeFile =
      get().activeFile === path ? (tabs[tabs.length - 1]?.path ?? null) : get().activeFile
    set({ tabs, activeFile })
  },

  setActiveFile: (path) => set({ activeFile: path }),

  updateDraft: (content) => {
    const active = get().activeFile
    if (!active) return
    set({
      tabs: get().tabs.map((tab) =>
        tab.path === active ? { ...tab, content, dirty: content !== tab.original } : tab
      )
    })
  },

  saveFile: async () => {
    const id = get().codeActiveId
    const active = get().activeFile
    const tab = get().tabs.find((item) => item.path === active)
    if (!id || !tab) return
    try {
      await window.api.code.write({
        workspaceId: id,
        path: tab.path,
        content: tab.content
      })
      set({
        tabs: get().tabs.map((item) =>
          item.path === tab.path
            ? { ...item, original: item.content, dirty: false }
            : item
        )
      })
      useAppStore.getState().notify('success', `已保存 ${tab.name}`)
    } catch (error) {
      notifyError(error)
    }
  },

  generateCode: async (instructions) => {
    const id = get().codeActiveId
    if (!id) return
    try {
      const proposal = await window.api.code.generate({
        workspaceId: id,
        instructions,
        ...(get().activeId ? { sourceWorkspaceId: get().activeId! } : {})
      })
      set({ proposal, proposalSource: 'generate' })
    } catch (error) {
      notifyError(error)
    }
  },

  clearProposal: () => set({ proposal: null, proposalSource: null }),

  applyProposalFile: async (path) => {
    const id = get().codeActiveId
    const file = get().proposal?.files.find((item) => item.path === path)
    if (!id || !file) return
    try {
      await window.api.code.write({
        workspaceId: id,
        path: file.path,
        content: file.content
      })
      const remaining =
        get().proposal?.files.filter((item) => item.path !== file.path) ?? []
      set({
        tabs: [
          ...get().tabs.filter((tab) => tab.path !== file.path),
          toTab(file.path, file.content)
        ],
        activeFile: file.path,
        proposal: { files: remaining },
        proposalSource: remaining.length > 0 ? get().proposalSource : null
      })
      useAppStore.getState().notify('success', `已写入 ${file.path}`)
      // 新文件需要重新读取目录树，才能出现在树中并被高亮定位。
      if (get().rootPath) await get().loadTree()
    } catch (error) {
      notifyError(error)
    }
  },

  previewCode: async (path) => {
    const id = get().codeActiveId
    if (!id) return
    try {
      const preview = await window.api.code.preview({ workspaceId: id, path })
      set({ preview })
    } catch (error) {
      notifyError(error)
    }
  },

  compareCode: async (path) => {
    const id = get().codeActiveId
    if (!id) return
    try {
      const comparison = await window.api.code.compare({
        workspaceId: id,
        path,
        ...(get().activeId ? { sourceWorkspaceId: get().activeId! } : {})
      })
      set({ comparison })
    } catch (error) {
      notifyError(error)
    }
  },

  runCommand: async (command) => {
    const id = get().codeActiveId
    if (!id) return
    try {
      const result = await window.api.code.run({ workspaceId: id, command })
      if ('cancelled' in result) return
      set({
        terminal: {
          lines: [...get().terminal.lines, `$ ${command}`],
          running: true,
          runId: result.runId
        }
      })
    } catch (error) {
      notifyError(error)
    }
  },

  cancelRun: async () => {
    const runId = get().terminal.runId
    if (!runId) return
    try {
      await window.api.code.cancelRun({ runId })
    } catch {
      // 已结束
    }
  },

  handleOutput: (push) => {
    if (push.workspaceId !== get().codeActiveId) return
    const terminal = get().terminal
    if (push.kind === 'exit') {
      if (terminal.runId && terminal.runId !== push.runId) return
      set({
        terminal: {
          ...terminal,
          running: false,
          lines: [
            ...terminal.lines,
            `[退出码 ${push.exitCode ?? 'null'}${push.timedOut ? ' · 超时' : ''}${
              push.truncated ? ' · 输出截断' : ''
            }]`
          ]
        }
      })
      return
    }
    if (terminal.runId && terminal.runId !== push.runId) return
    const prefix = push.stream === 'stderr' ? '! ' : push.stream === 'system' ? '· ' : ''
    set({ terminal: { ...terminal, lines: [...terminal.lines, prefix + push.text] } })
  },

  sendCode: async (content, activePath, mode) => {
    const { codeActiveId, codeRecord, codePending, rootPath } = get()
    const text = content.trim()
    if (!codeActiveId || codePending || !text) return
    if (!rootPath) {
      useAppStore.getState().notify('error', '请先在代码区选择项目目录')
      return
    }
    const targetMode: WorkspaceMode = mode ?? codeRecord?.codeMode ?? 'auto'
    // 先保存当前标签的未保存编辑，避免代码助手读到旧内容。
    const active = get().activeFile
    const tab = active
      ? get().tabs.find((item) => item.path === active)
      : undefined
    if (tab?.dirty) await get().saveFile()
    set({
      codePending: true,
      codeStream: {
        runId: '',
        content: '',
        reasoning: '',
        tools: [],
        status: targetMode === 'plan' ? 'planning' : 'thinking'
      }
    })
    try {
      const result = await window.api.code.chatSend({
        workspaceId: codeActiveId,
        content: text,
        ...(activePath ? { activePath } : {}),
        mode: targetMode
      })
      const stream = get().codeStream
      if (stream) set({ codeStream: { ...stream, runId: result.runId } })
    } catch (error) {
      notifyError(error)
      set({ codePending: false, codeStream: null })
    }
  },

  cancelCode: async () => {
    const runId = get().codeStream?.runId
    if (!runId) return
    try {
      await window.api.code.chatCancel({ runId })
    } catch {
      // 已结束
    }
  },

  loadCodeMessages: async () => {
    const id = get().codeActiveId
    if (!id) return
    try {
      const messages = await window.api.code.chatMessages({ workspaceId: id })
      if (get().codeActiveId === id) set({ codeMessages: messages })
    } catch {
      // 刷新失败不打断界面
    }
  },

  handleCodeStream: (push) => {
    if (push.workspaceId !== get().codeActiveId) return
    const stream = get().codeStream
    if (!stream) return
    if (stream.runId && push.runId && stream.runId !== push.runId) return
    const event = push.event
    const runId = stream.runId || push.runId
    switch (event.type) {
      case 'text-delta':
        set({
          codeStream: { ...stream, runId, content: stream.content + event.text }
        })
        break
      case 'reasoning-delta':
        set({
          codeStream: {
            ...stream,
            runId,
            reasoning: stream.reasoning + event.text
          }
        })
        break
      case 'tool-call': {
        const existing = stream.tools.find((tool) => tool.callId === event.callId)
        if (existing) break
        set({
          codeStream: {
            ...stream,
            runId,
            tools: [
              ...stream.tools,
              {
                ...(event.callId ? { callId: event.callId } : {}),
                name: event.name,
                status: 'running',
                summary: event.name
              }
            ]
          }
        })
        break
      }
      case 'tool-result': {
        const tools = stream.tools.map((tool) =>
          tool.callId === event.callId
            ? {
                ...tool,
                status: event.ok ? ('succeeded' as const) : ('failed' as const),
                ...(event.summary ? { summary: event.summary } : {}),
                ...(event.error ? { error: event.error } : {})
              }
            : tool
        )
        set({ codeStream: { ...stream, runId, tools } })
        break
      }
      case 'status':
        set({
          codeStream: {
            ...stream,
            runId,
            status: event.status === 'proposing' ? 'tools' : event.status,
            statusMessage: event.message
          }
        })
        break
      case 'proposal':
        set({ proposal: { files: event.files }, proposalSource: 'chat' })
        break
      case 'error':
        set({ codeStream: { ...stream, runId, error: event.message } })
        break
      case 'done':
        set({ codeStream: null, codePending: false })
        void get().reloadCode()
        break
      default:
        break
    }
  },

  toggleCodePlanStep: (messageId, stepId) => {
    set((state) => {
      const current = state.codePlanConfirmations[messageId] ?? []
      const next = current.includes(stepId)
        ? current.filter((id) => id !== stepId)
        : [...current, stepId]
      return {
        codePlanConfirmations: {
          ...state.codePlanConfirmations,
          [messageId]: next
        }
      }
    })
  },

  confirmAllCodePlanSteps: (messageId) => {
    const message = get().codeMessages.find((item) => item.id === messageId)
    const steps = message?.plan?.steps ?? []
    if (steps.length === 0) return
    set((state) => ({
      codePlanConfirmations: {
        ...state.codePlanConfirmations,
        [messageId]: steps.map((step) => step.id)
      }
    }))
  },

  executeCodePlan: async (messageId) => {
    const state = get()
    if (state.codePending || state.executedCodePlans.includes(messageId)) return
    const message = state.codeMessages.find((item) => item.id === messageId)
    const plan = message?.plan
    if (message?.role !== 'assistant' || !plan || plan.steps.length === 0) {
      return
    }
    const confirmed = new Set(state.codePlanConfirmations[messageId] ?? [])
    const executedBefore = new Set(
      state.executedCodePlanSteps[messageId] ?? []
    )
    const selected = plan.steps.filter(
      (step) => confirmed.has(step.id) && !executedBefore.has(step.id)
    )
    if (selected.length === 0) {
      useAppStore.getState().notify('error', '请至少选择一个未执行的步骤')
      return
    }
    const selectedPlan: CodePlan = {
      ...(plan.summary ? { summary: plan.summary } : {}),
      steps: selected
    }
    const nextExecuted = [...executedBefore, ...selected.map((step) => step.id)]
    const allDone = plan.steps.every((step) => nextExecuted.includes(step.id))
    // 先标记本次步骤，避免重复点击；未执行步骤保留可继续执行。
    set({
      executedCodePlanSteps: {
        ...state.executedCodePlanSteps,
        [messageId]: nextExecuted
      },
      ...(allDone
        ? { executedCodePlans: [...state.executedCodePlans, messageId] }
        : {})
    })
    const instruction = buildCodePlanInstruction(selectedPlan)
    await get().setCodeMode('auto')
    await get().sendCode(instruction, undefined, 'auto')
  },

  applyAllProposalFiles: async () => {
    const id = get().codeActiveId
    const proposal = get().proposal
    if (!id || !proposal || proposal.files.length === 0) return
    const failed: GeneratedFile[] = []
    const written: GeneratedFile[] = []
    for (const file of proposal.files) {
      try {
        await window.api.code.write({
          workspaceId: id,
          path: file.path,
          content: file.content
        })
        written.push(file)
      } catch (error) {
        failed.push(file)
        notifyError(error)
      }
    }
    if (written.length === 0) return
    const tabs = [...get().tabs]
    for (const file of written) {
      const index = tabs.findIndex((tab) => tab.path === file.path)
      if (index >= 0) tabs.splice(index, 1)
      tabs.push(toTab(file.path, file.content))
    }
    set({
      tabs,
      activeFile: written[written.length - 1]?.path ?? get().activeFile,
      proposal: failed.length > 0 ? { files: failed } : null,
      proposalSource: failed.length > 0 ? get().proposalSource : null
    })
    useAppStore.getState().notify('success', `已写入 ${written.length} 个文件`)
    if (get().rootPath) await get().loadTree()
  }
}))

setWorkspaceStreamHandler((push) => useWorkspaceStore.getState().handleStream(push))
setWorkspaceCanvasHandler((push) => useWorkspaceStore.getState().handleCanvas(push))
setCodeStreamHandler((push) => useWorkspaceStore.getState().handleCodeStream(push))
