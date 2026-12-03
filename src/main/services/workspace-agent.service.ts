/**
 * 工作区智能体：主进程驱动的多轮工具循环。
 *
 * 侧车只负责声明工具并把调用交接回来；画布工具的校验与执行、画布落库、
 * 撤销快照的边界、以及最终的视觉自检都在这里完成。
 */
import { randomUUID } from 'node:crypto'
import { LIMITS } from '@shared/constants/limits'
import type { CanvasAsset, CanvasDocument } from '@shared/domain/canvas'
import type { ProviderInfo } from '@shared/domain/provider'
import type { Skill } from '@shared/domain/skill'
import { looksLikeEditRequest } from '@shared/lib/edit-intent'
import { isReasoningModelId } from '@shared/lib/model'
import { composeSkillPrompt } from '@shared/lib/skill-prompt'
import {
  resolveVisionTarget,
  type VisionResolution,
  type VisionTarget
} from '@shared/lib/vision-target'
import {
  addAsset,
  selectionBounds,
  summarizeAsText,
  worldRect
} from '@shared/lib/canvas-ops'
import type {
  WorkspaceCanvasPush,
  WorkspaceMode,
  WorkspaceStreamEvent,
  WorkspaceStreamPush,
  WorkspaceToolRun
} from '@shared/domain/workspace'
import { ApiError, type ApiProxy } from './api-proxy'
import type { SettingsRepository } from '../repositories/settings.repo'
import type { WorkspaceRepository } from '../repositories/workspace.repo'
import type { InpaintOutcome } from './canvas-tools'
import {
  CANVAS_TOOL_DEFINITIONS,
  CanvasToolError,
  executeCanvasTool,
  summarizeToolCall
} from './canvas-tools'
import { resolveChatOptions } from './chat-options'
import type { UploadMetaWire } from './generation.service'
import type { PreviewService } from './preview.service'
import { dataUrlToBuffer } from './preview.service'
import type { SkillService } from './skill.service'
import type { WorkspaceService } from './workspace.service'

export { looksLikeEditRequest } from '@shared/lib/edit-intent'

/** 单次用户请求最多调用的模型轮次（含纠偏、校验与收尾）。 */
export const MAX_ROUNDS = 20
/** 单次请求最多执行的工具调用数。 */
export const MAX_TOOL_CALLS = 60
/** 单次请求的总时长上限；超时后中止并保留已完成部分。 */
export const MAX_TURN_MS = 10 * 60_000
/** 自检 + 修复 + 核对 + 核对修复需要预留的轮次。 */
const SELF_CHECK_RESERVE = 4
/** 核对 + 一次修复需要预留的轮次。 */
const VERIFY_RESERVE = 2
/** 发给模型的历史消息上限（画布摘要每轮重新注入，不依赖历史）。 */
const HISTORY_LIMIT = 20
/** 工作台系统提示上限；画布摘要远大于对话的 20k 上限。 */
const WORKSPACE_SYSTEM_PROMPT_LIMIT = 48_000
/** 注入提示词的画布摘要上限；超出部分由 canvas_state 按需获取。 */
const CANVAS_SUMMARY_LIMIT = 16_000
/** 图层数达到该阈值时使用紧凑摘要，保留全部图层而不是截断。 */
const COMPACT_CANVAS_LAYER_THRESHOLD = 64
/** 技能最低预算，避免再次被画布摘要挤成 0。 */
const MIN_SKILL_BUDGET = 8_000
/** 未显式设置最大输出时的默认值；推理模型思考 token 也计入输出。 */
const DEFAULT_MAX_TOKENS = 8192
const REASONING_MAX_TOKENS = 32768
/** 局部重绘请求的目标尺寸。 */
const INPAINT_SIDE = 1024

/**
 * 限制注入提示词的画布摘要长度。
 *
 * 保留头部（画布尺寸/选区/图层数）与尾部图层（绘制顺序中更靠上、通常更新），
 * 中间超出的行省略，并提示模型用 canvas_state 获取完整信息。
 */
export function limitCanvasSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const lines = text.split('\n')
  const headerCount = Math.min(3, lines.length)
  const header = lines.slice(0, headerCount)
  const rest = lines.slice(headerCount)
  const note = '（画布较大，已省略 {omitted} 行；完整图层信息请调用 canvas_state。）'
  const budget = Math.max(
    0,
    maxChars - header.join('\n').length - note.length - 2
  )
  const kept: string[] = []
  let used = 0
  // 从末尾向前保留：顶层/最近的图层优先。
  for (let index = rest.length - 1; index >= 0; index -= 1) {
    const line = rest[index] ?? ''
    const cost = line.length + 1
    if (used + cost > budget) break
    kept.unshift(line)
    used += cost
  }
  const omitted = rest.length - kept.length
  return [
    ...header,
    ...(omitted > 0 ? [note.replace('{omitted}', String(omitted))] : []),
    ...kept
  ].join('\n')
}

/** 只读工具；它们成功不代表画布被修改。 */
const READ_ONLY_TOOL_NAMES = new Set(['canvas_state', 'canvas_describe_asset'])

/** 模型声称完成的措辞；未修改时需要加提示。 */
const COMPLETION_CLAIM =
  /已完成|已修改|已调整|已修复|已对齐|已更新|已生成|修改完成|处理完成|完成了/

/** 给未修改却声称完成的回答加一条醒目提示。 */
function noteUnmodifiedTurn(text: string): string {
  const note = '注意：本轮没有检测到任何画布修改，以下内容不代表已完成修改。'
  if (!text.trim()) return note
  return COMPLETION_CLAIM.test(text) ? `${note}\n\n${text}` : text
}

interface ParsedInternalResult {
  ok: boolean
  attachmentId?: string
  error?: string
}

/** 解析侧车内置工具的 JSON 结果；非 JSON 返回 null（由调用方按工具决定默认值）。 */
function parseInternalResult(content: string): ParsedInternalResult | null {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>
    const rawError = parsed.error
    const error =
      typeof rawError === 'string'
        ? rawError
        : rawError &&
            typeof rawError === 'object' &&
            typeof (rawError as { message?: unknown }).message === 'string'
          ? String((rawError as { message: string }).message)
          : undefined
    return {
      ok: parsed.ok !== false,
      ...(typeof parsed.attachmentId === 'string' && parsed.attachmentId
        ? { attachmentId: parsed.attachmentId }
        : {}),
      ...(error ? { error } : {})
    }
  } catch {
    return null
  }
}

const PLAN_FALLBACK =
  '模型没有返回计划。请补充更具体的需求后重试，或切换到「自动」模式直接生成。'
const AUTO_FALLBACK = '本轮没有产生可展示的回答，画布未修改。'

const AUTO_PROMPT = [
  '你是 WeiAgent 的设计与编码助手，正在一个三栏工作台里工作。',
  '你可以通过 canvas_* 工具直接修改左侧的分层画布，也可以读取用户在画布上的多选。',
  '工作流：',
  '1. 修改已有画布前先调用 canvas_state，读取图层、选区与样式；不要臆造图层 ID。',
  '2. 小范围调整只改选中图层：先看画布摘要里的「当前选中」，用 canvas_update_layer 或 canvas_batch_update，不要重建整页。',
  '3. 完整页面/海报用 canvas_compose 一次列出所有区块（背景、导航、标题、正文、按钮、卡片、页脚）；全新的整页设计传 replace:true，文案必须来自用户需求，禁止占位文案或空卡片。',
  '4. 先确定设计令牌：一组 palette（背景/表面/主色/强调/文字/弱化）与字号层级，所有区块复用完全相同的值；不要每个区块随手换颜色或字号。',
  '5. 统一改版用 canvas_batch_update（where 可按 type/nameContains 筛选），例如把所有卡片改成同一圆角/填充；不要逐层重复调用。',
  '6. 布局问题用 canvas_align / canvas_distribute / canvas_group；改画布尺寸或背景用 canvas_resize。',
  '7. 坐标基于画布尺寸（默认 1280×800）；区块之间不要重叠遮挡。用户要求优化布局/间隙/间距/填充时：先调用 canvas_state，读取 layoutIssues（同层重叠）与 offCanvas（越界）定位具体图层，再用 canvas_update_layer / canvas_batch_update / canvas_align / canvas_distribute 实际修改；只读取 canvas_state 不算修复。',
  '8. 画布或参考图里有图片时，系统会在上文提供「参考图分析」/「画布图片内容」，或以「本轮视觉事实」声明已读取；直接基于这些内容工作。只有某项明确标注识别失败时才说明未读取；不要声称看不到图片或没有视觉模型，也不要重复识别已提供的图片（未提供的图片可用 canvas_describe_asset）。',
  '9. 改完再调用 canvas_state 核对图层与文案是否齐全，最后用简短列表总结；没有实际调用修改工具就绝不能声称已修改（读取 canvas_state 不算修改）。',
  '规则：画布坐标原点在左上角，rootOrder 是绘制顺序（底 → 顶）；分组内坐标相对组盒子；只有在已有选区时才调用 canvas_inpaint_selection。',
  '画面默认白底：除非用户明确要求深色主题，否则背景使用白色或浅色，文字颜色必须与背景有足够对比度，不要在页面外再包一层暗色容器。'
].join('\n')

const PLAN_PROMPT = [
  '你是 WeiAgent 的设计助手，现在处于「计划」模式。',
  '你的任务是把用户需求整理成一份可直接执行的画布设计计划，绝对不能修改画布，也不要调用任何工具。',
  '输出要求：',
  '1. 用简短中文说明目标受众、页面结构与视觉方向；',
  '2. 逐项列出每个区块：角色、确切文案（来自用户需求，不要占位）、坐标与尺寸、字号与颜色；',
  '3. 说明配色（背景、主色、文字色）与字体层级；',
  '4. 最后输出一个 ```design-spec 围栏，内容是一个 JSON 对象：',
  '   {"canvas":{"width":1280,"height":800,"background":"#ffffff"},',
  '    "palette":["#..."],"sections":[',
  '      {"type":"text","role":"hero-title","text":"确切标题","x":80,"y":160,"width":1120,"height":120,"fontSize":64,"fontWeight":700,"color":"#0f172a"}',
  '    ]}',
  '   sections 的字段与 canvas_compose 的 layers 一致（type/name/x/y/width/height 以及该类型的文案与样式字段）。',
  '5. design-spec 之后不要再写其他内容。',
  '6. 画面默认白底：除非用户明确要求深色主题，否则 background 用 #ffffff 或浅色，文字颜色与背景保持足够对比度。',
  '注意：你不是在修改画布，只是制定计划；不要声称已完成修改。'
].join('\n')

const REFERENCE_INSTRUCTION = [
  '你是一名资深 UI/视觉设计师，同时做精确 OCR。请完整读取这张图片，按以下顺序输出：',
  '1) 图片类型与整体场景（界面稿/海报/照片/插画/截图等）；',
  '2) 所有可见文字：逐字转录，保留原文语言、大小写与换行；读不清的片段标注「[不清晰]」，不要编造；',
  '3) 版面结构：按从上到下、从左到右列出区块，说明对齐、分栏、栅格、间距与相对位置；',
  '4) 关键组件与状态：按钮、输入框、导航、卡片、图标、图表、人物/物体等；',
  '5) 配色：背景、表面、主色、强调色、文字色、弱化色，尽量给出 HEX（不确定时标注为近似值）；',
  '6) 字体与字号层级：标题/正文/按钮的相对字号、字重、行高（估计即可）；',
  '7) 图形、插画、照片内容与风格。',
  '如果图片是 UI/海报设计稿，再追加一个 ```design-spec 围栏，内容为 JSON：',
  '{"canvas":{"width":1280,"height":800},"palette":{...},"typography":[...],"spacing":{...},"sections":[...],"components":[...]}',
  '字段与 canvas_compose 的 layers 对应；坐标基于图片所示画布比例。不是设计稿时跳过 design-spec，并说明图片类型。',
  '约束：只描述图中确实可见的内容；无法确认的标注不确定；禁止臆造；不要声称无法查看图片。'
].join('\n')

const CANVAS_IMAGE_INSTRUCTION = [
  '请完整读取这张画布图片：图片类型与场景；逐字转录所有可见文字；',
  '描述关键组件、布局与相对位置；配色与视觉风格。',
  '只描述可见内容；无法确认的标注不确定；不要编造。'
].join('\n')

const REVIEW_INSTRUCTION = [
  '只列出严重问题：缺失区块、明显错位或重叠、文字溢出/被遮挡、对比度过低。',
  '不要评价风格偏好。若没有严重问题，只回复「无严重问题」。'
].join('\n')

/** 视觉调用失败时统一追加的可操作建议。 */
const VISION_FAILURE_HINT =
  '若该模型不支持图片输入，请改用 OpenAI / Gemini / Qwen-VL / GLM-4V 等支持视觉的模型，或在供应商页换用支持图片的中转地址。'

/** 本轮确实读到图片时注入，阻止模型复读历史里的“看不到图片”。 */
const VISION_FACT_DIRECTIVE =
  '【本轮视觉事实】系统已在本轮开始前读取了用户提供的图片，分析结果见上文的「参考图分析」/「画布图片内容」。必须基于这些分析回答和修改画布：不要声称你看不到图片、不具备视觉能力、没有可用的视觉模型；不要要求用户重新上传图片，也不要引用历史中此前的识别失败。若某项分析明确标注失败或未识别，才说明该项未读取，不要编造。'

const VISION_REFUSAL_PATTERNS: RegExp[] = [
  /^\s*(?:我|本模型|作为(?:一个)?AI)?\s*(?:无法|不能|没办法|看不到|读取不了|无法读取|无法查看|无法识别).{0,8}(?:这张|该|参考|上传的)?(?:图片|图像|图|画面)(?=[，。；,.!?！？\s]|$)/,
  /^\s*(?:我|本模型)?\s*(?:没有|未)(?:收到|提供|接入|获取).{0,8}(?:图片|图像)(?=[，。；,.!?！？\s]|$)/,
  /^\s*(?:I|As an AI)\b.{0,24}(?:can'?t|cannot|can not|am unable to|don'?t).{0,16}(?:see|view|read|access).{0,16}(?:image|picture|photo)/i,
  /^\s*(?:no|without) (?:image|picture|photo) (?:was|is) (?:provided|attached)/i
]

/** 识别结果是否是“拒绝读图”或空壳内容。 */
export function isUsableVisionText(text: string): boolean {
  const value = text.trim()
  if (!value) return false
  if (/^[\[\]{}()<>.,;:!?。，；：！？\s-]*$/.test(value)) return false
  // 只有短文本才可能是“看不到图片”之类拒绝；长描述里出现“无法识别”是正常表述。
  if (value.length <= 600 && VISION_REFUSAL_PATTERNS.some((re) => re.test(value))) {
    return false
  }
  return true
}

/** 历史助手消息里的旧识别失败结论；本轮已成功读图时过滤，避免模型复读。 */
const STALE_VISION_CLAIM =
  /未找到可用视觉模型|没有可用(?:的)?视觉模型|无可用视觉模型|参考图(?:分析|识别)失败|参考图未识别|画布图片未识别|无法读取图片内容|无法(?:查看|读取)(?:这张|该|参考)?图片(?=[，。；,.!?！？\s]|$)|无法识别(?:这张|该|参考)?图片(?=[，。；,.!?！？\s]|$)|看不到(?:这张|该|参考)?图片(?=[，。；,.!?！？\s]|$)|没有视觉输入|没有视觉能力|不支持图片(?:输入|识别)|请配置支持视觉的模型/

function isStaleVisionClaim(content: string): boolean {
  const value = content.trim()
  // 带 design-spec 的消息通常还有可复用设计，不要误删。
  if (value.includes('```design-spec')) return false
  const head = value.slice(0, 120)
  return STALE_VISION_CLAIM.test(head) || (value.length <= 600 && STALE_VISION_CLAIM.test(value))
}

/** 参考图装载结果（主进程负责读文件并转 PNG）。 */
export interface ReferenceImage {
  id: string
  png: Buffer
  width: number
  height: number
  name: string
}

/** 参考图装载函数；测试可注入。 */
export type ReferenceLoader = (assetId: string) => Promise<ReferenceImage | null>

const NUDGE_PROMPT =
  '你还没有调用任何画布工具。请直接调用 canvas_compose 或 canvas_update_layer 完成修改，不要只给文字说明。'
const EDIT_NUDGE_PROMPT =
  '用户要求实际修改画布，但本轮尚未修改任何内容。读取 canvas_state 只用于定位问题，不能算作修复。请现在直接调用画布修改工具（canvas_update_layer、canvas_batch_update、canvas_align、canvas_distribute、canvas_group、canvas_resize 或 canvas_compose）真正改动画布；没有实际调用修改工具之前，禁止声称已完成。'
const VERIFY_PROMPT =
  '请对照用户最初的诉求逐项核对：每个要求的区块、文案与关键样式是否都已在画布摘要中？不要调用工具。若全部齐全，只回复「核对通过」；若有缺失，用简短列表指出缺失项。'

interface WireToolCall {
  id: string
  name: string
  arguments: string
}

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /** 普通图片附件；由侧车按 ID 展开为多模态内容或视觉转写。 */
  attachmentIds?: string[]
  toolCalls?: WireToolCall[]
  toolCallId?: string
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
  /** 本轮模式；在 send 时快照，运行中切换模式不影响本次。 */
  mode: WorkspaceMode
  /** 本轮用户原始诉求；自检与核对都以它为准。 */
  request: string
  referenceAssetId?: string
  /** 用户本轮上传的普通图片附件；走真实多模态 / 视觉转写。 */
  attachmentIds: string[]
  /** 本轮启用的技能快照；send 时解析，运行中修改配置不影响本轮。 */
  skills: Skill[]
  referenceSpec?: string
  referenceNote?: string
  referencePng?: Buffer
  /** 本轮解析出的视觉模型；undefined 表示尚未解析，null 表示没有。 */
  visionResolution?: VisionResolution
  /** /v1/providers 目录，每轮最多请求一次。 */
  visionProviders?: ProviderInfo[]
  /** 本轮已识别的画布图片描述，按 assetId 缓存。 */
  assetDescriptions: Map<string, string>
  /** 注入提示词的画布图片描述行。 */
  canvasImageNotes: string[]
  /** 本轮是否确实读到了至少一张图片（参考图或画布图片）。 */
  imageAnalysisReady: boolean
  /** 只有画布内容工具会置位；仅登记生成图片不算。 */
  canvasMutated: boolean
  visualReviewed: boolean
  controller: AbortController
  messages: WireMessage[]
  doc: CanvasDocument
  revision: number
  tools: WorkspaceToolRun[]
  totalInput: number
  totalOutput: number
  cancelled: boolean
  timedOut: boolean
  /** 模型轮次计数（每次 callSidecar +1）。 */
  rounds: number
  /** 工具调用计数。 */
  toolCalls: number
  /** 只有内容类工具会置位；只读工具不算修改。 */
  mutated: boolean
  saveFailed: boolean
  /** maxTokens 是默认值而非用户显式设置；供应商拒绝时可回退重试。 */
  defaultedMaxTokens: boolean
  maxTokensDropped: boolean
  deadline: number
  timer: ReturnType<typeof setTimeout> | null
  /** 循环退出原因；用于区分自然结束与预算耗尽。 */
  stopReason?: StopReason
  lastError?: string
}

interface TurnResult {
  calls: WireToolCall[]
  assistantText: string
  internalResults: { callId: string; name: string; content: string }[]
  error?: { code: string; message: string; retryable: boolean }
}

/** 工作区智能体。 */
export class WorkspaceAgentService {
  private readonly runs = new Map<string, RunState>()
  /**
   * 图片描述的服务级缓存：资产内容不可变，按 assetId 复用，
   * 避免每轮重复给同一张画布图片计费。
   */
  private readonly descriptionCache = new Map<string, string>()

  constructor(
    private readonly workspaces: WorkspaceRepository,
    private readonly workspaceService: WorkspaceService,
    private readonly settings: SettingsRepository,
    private readonly api: ApiProxy,
    private readonly previews: PreviewService,
    private readonly broadcastStream: (push: WorkspaceStreamPush) => void,
    private readonly broadcastCanvas: (push: WorkspaceCanvasPush) => void,
    /** 参考图装载；未注入时参考图不可用（测试/旧装配）。 */
    private readonly loadReference?: ReferenceLoader,
    /** 技能服务；未注入时不应用技能（测试/旧装配）。 */
    private readonly skills?: SkillService
  ) {}

  /** 发起一轮工作区对话。 */
  send(input: {
    workspaceId: string
    content: string
    baseRevision: number
    mode?: WorkspaceMode
    referenceAssetId?: string | null
    attachmentIds?: string[]
  }): { runId: string } {
    const workspace = this.workspaces.get(input.workspaceId)
    if (!workspace) throw new Error('工作区不存在')
    if (workspace.kind !== 'canvas') throw new Error('当前不是画布工作区')
    const settings = this.settings.get()
    const providerId = workspace.providerId ?? settings.defaultProviderId
    const model = workspace.model ?? settings.defaultModel
    // 技能在选择后已落库；null/undefined 表示使用默认启用技能。
    const activeSkills = this.skills?.resolveActive(workspace.skillIds) ?? []
    if (!providerId || !model) throw new Error('请先选择工作区使用的模型')
    if (workspace.revision !== input.baseRevision) {
      throw new Error('画布已更新，请刷新后重试')
    }

    const referenceAssetId = input.referenceAssetId ?? undefined
    if (
      referenceAssetId &&
      !this.workspaces.hasAssetForWorkspace(input.workspaceId, referenceAssetId)
    ) {
      throw new Error('参考图不存在或不属于该工作区')
    }
    // 去重后逐个校验归属，避免跨工作区引用他人上传的图片。
    const attachmentIds = Array.from(
      new Set((input.attachmentIds ?? []).filter(Boolean))
    ).slice(0, LIMITS.maxAttachmentsPerMessage)
    for (const attachmentId of attachmentIds) {
      if (!this.workspaces.hasAssetForWorkspace(input.workspaceId, attachmentId)) {
        throw new Error('图片附件不存在或不属于该工作区')
      }
    }
    const content =
      input.content.trim() ||
      (referenceAssetId
        ? '请根据这张参考图生成对应的界面。'
        : attachmentIds.length > 0
          ? '请查看我上传的图片并据此完成任务。'
          : '')
    if (!content) throw new Error('请输入内容、选择参考图或添加图片')

    const mode: WorkspaceMode = input.mode ?? workspace.mode
    if (workspace.mode !== mode) this.workspaces.setMode(input.workspaceId, mode)
    this.workspaces.addMessage(
      input.workspaceId,
      'user',
      content,
      undefined,
      undefined,
      referenceAssetId,
      attachmentIds
    )
    const state: RunState = {
      runId: randomUUID(),
      workspaceId: input.workspaceId,
      providerId,
      model,
      mode,
      request: content,
      ...(referenceAssetId ? { referenceAssetId } : {}),
      attachmentIds,
      skills: activeSkills,
      assetDescriptions: new Map(),
      canvasImageNotes: [],
      imageAnalysisReady: false,
      canvasMutated: false,
      visualReviewed: false,
      controller: new AbortController(),
      messages: [],
      doc: workspace.canvas,
      revision: workspace.revision,
      tools: [],
      totalInput: 0,
      totalOutput: 0,
      cancelled: false,
      timedOut: false,
      rounds: 0,
      toolCalls: 0,
      mutated: false,
      saveFailed: false,
      defaultedMaxTokens: false,
      maxTokensDropped: false,
      deadline: Date.now() + MAX_TURN_MS,
      timer: null
    }
    this.runs.set(state.runId, state)
    void this.execute(state)
    return { runId: state.runId }
  }

  /** 取消一轮对话。 */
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
    this.runs.clear()
  }

  private emit(state: RunState, event: WorkspaceStreamEvent): void {
    this.broadcastStream({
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
      // 参考图与画布图片都先转成文字描述，Plan 与 Auto 都需要。
      await this.prepareReference(state)
      await this.prepareCanvasImages(state)
      // 普通图片附件由侧车处理多模态；纯文本模型需要先解析出视觉工具。
      if (state.attachmentIds.length > 0 && !state.visionResolution) {
        await this.resolveVision(state)
      }
      // 视觉分析完成后再组装历史，才能过滤掉旧的“看不到图片”结论。
      state.messages = this.buildMessages(state)

      if (state.mode === 'plan') {
        finalText = await this.runPlan(state)
      } else {
        finalText = await this.runAuto(state)
      }

      if (state.lastError) {
        finalText = finalText
          ? `${finalText}\n\n> 错误：${state.lastError}`
          : `处理失败：${state.lastError}`
      }
      if (!finalText.trim()) {
        finalText =
          state.mode === 'plan' ? PLAN_FALLBACK : this.summarizeTools(state) || AUTO_FALLBACK
      }
      // 编辑请求但未修改时，避免把“已完成”写进历史。
      if (
        state.mode === 'auto' &&
        !state.mutated &&
        looksLikeEditRequest(state.request)
      ) {
        finalText = noteUnmodifiedTurn(finalText)
      }
      // 轮次/工具预算耗尽：明确提示，避免半截回答被当成完成。
      if (
        (state.stopReason === 'rounds' || state.stopReason === 'tools') &&
        !state.lastError &&
        !state.cancelled &&
        !state.timedOut
      ) {
        const note =
          '> 已达到本轮执行上限，任务可能未完成；请发送「继续」接着执行。'
        finalText = finalText ? `${note}\n\n${finalText}` : note
        this.emit(state, {
          type: 'status',
          status: state.mode === 'plan' ? 'planning' : 'thinking',
          message: '已达到本轮执行上限'
        })
      }

      if (state.totalInput || state.totalOutput) {
        this.emit(state, {
          type: 'usage',
          inputTokens: state.totalInput,
          outputTokens: state.totalOutput
        })
      }
      this.workspaces.addMessage(
        state.workspaceId,
        'assistant',
        finalText,
        state.tools,
        state.mode
      )
      this.emit(state, { type: 'done' })
    } catch (error) {
      if (state.timedOut) {
        const message = `本轮已超过 ${Math.round(
          MAX_TURN_MS / 60_000
        )} 分钟，已停止。画布中已完成的修改不会丢失。`
        this.emit(state, {
          type: 'error',
          code: 'workspace_timeout',
          message,
          retryable: true
        })
        this.workspaces.addMessage(
          state.workspaceId,
          'assistant',
          finalText ? `${finalText}\n\n> ${message}` : message,
          state.tools,
          state.mode
        )
      } else if (state.cancelled) {
        this.workspaces.addMessage(
          state.workspaceId,
          'assistant',
          finalText || '已取消',
          state.tools,
          state.mode
        )
      } else {
        const message = (error as Error).message || '工作区处理失败'
        this.emit(state, {
          type: 'error',
          code: 'workspace_failed',
          message,
          retryable: true
        })
        this.workspaces.addMessage(
          state.workspaceId,
          'assistant',
          finalText ? `${finalText}\n\n> 错误：${message}` : `处理失败：${message}`,
          state.tools,
          state.mode
        )
      }
      this.emit(state, { type: 'done' })
    } finally {
      if (state.timer) clearTimeout(state.timer)
      state.timer = null
      this.runs.delete(state.runId)
    }
  }

  /** 解析一次视觉目标并缓存在本轮；目录不可用时不猜测。 */
  private async resolveVision(state: RunState): Promise<VisionResolution> {
    if (state.visionResolution) return state.visionResolution
    let catalogFailed = false
    if (!state.visionProviders) {
      // 侧车可能仍在启动；重试一次，避免把瞬时失败当成“没有视觉模型”。
      for (let attempt = 0; attempt < 2 && !state.visionProviders; attempt += 1) {
        try {
          state.visionProviders = await this.api.requestJson<ProviderInfo[]>(
            '/v1/providers'
          )
          catalogFailed = false
        } catch {
          catalogFailed = true
        }
      }
      state.visionProviders ??= []
    }
    const resolution = resolveVisionTarget(
      state.visionProviders,
      this.settings.get(),
      { providerId: state.providerId, model: state.model }
    )
    state.visionResolution =
      !resolution.target && catalogFailed
        ? {
            ...resolution,
            message:
              '无法读取供应商目录（本地服务可能尚未就绪）。请稍后重试，或在设置中手动指定识图工具。'
          }
        : resolution
    return state.visionResolution
  }

  /** 把已读取的 PNG 交给指定视觉模型描述。 */
  private async describeImageWithTarget(
    state: RunState,
    image: ReferenceImage,
    target: VisionTarget,
    instruction: string
  ): Promise<string> {
    const form = new FormData()
    form.append(
      'image',
      new Blob([new Uint8Array(image.png)], { type: 'image/png' }),
      'image.png'
    )
    form.append('provider_id', target.providerId)
    form.append('model', target.model)
    form.append('instruction', instruction)
    const result = await this.api.upload<{ text: string }>(
      '/v1/vision/describe',
      form,
      state.controller.signal,
      target.providerId
    )
    const text = result.text.trim()
    if (!text) throw new Error('视觉模型没有返回描述')
    return text
  }

  /**
   * 用解析出的目标描述图片；拒绝读图/调用失败时回退到候选模型。
   * 拒绝文本（“我无法查看图片”）不会被当成成功结果注入提示词。
   */
  private async describeWithFallback(
    state: RunState,
    image: ReferenceImage,
    instruction: string
  ): Promise<{
    text: string
    target: VisionTarget
    usedFallback: boolean
    primarySource: VisionTarget['source']
  }> {
    const resolution = await this.resolveVision(state)
    const target = resolution.target
    if (!target) {
      throw new Error(resolution.message ?? '未找到可用视觉模型')
    }

    const attempt = async (used: VisionTarget): Promise<string> => {
      const text = await this.describeImageWithTarget(
        state,
        image,
        used,
        instruction
      )
      if (!isUsableVisionText(text)) {
        throw new Error(`视觉模型拒绝读取图片：${text.trim().slice(0, 200)}`)
      }
      return text
    }

    let primaryError: unknown
    try {
      const text = await attempt(target)
      return { text, target, usedFallback: false, primarySource: target.source }
    } catch (error) {
      primaryError = error
    }
    const fallback = resolution.fallback
    if (fallback) {
      try {
        const text = await attempt(fallback)
        return {
          text,
          target: fallback,
          usedFallback: true,
          primarySource: target.source
        }
      } catch (error) {
        const primary = (primaryError as Error).message || '识别失败'
        const secondary = (error as Error).message || '未知错误'
        throw new Error(`${primary}；备用模型也失败：${secondary}`)
      }
    }
    throw primaryError instanceof Error ? primaryError : new Error('识别失败')
  }

  /** 读取资产 PNG 并描述；返回文本、图像与实际使用的视觉目标。 */
  private async describeAsset(
    state: RunState,
    assetId: string,
    instruction: string
  ): Promise<{
    text: string
    image: ReferenceImage
    target: VisionTarget
    usedFallback: boolean
    primarySource: VisionTarget['source']
  }> {
    if (!this.loadReference) throw new Error('未配置参考图读取能力')
    const image = await this.loadReference(assetId)
    if (!image) throw new Error('图片文件无法读取')
    const result = await this.describeWithFallback(state, image, instruction)
    return { ...result, image }
  }

  /** 画布工具：按需描述某个图片资产。 */
  private async describeCanvasAsset(
    state: RunState,
    input: { assetId: string; instruction?: string }
  ): Promise<{ text: string }> {
    const extra = input.instruction?.trim().slice(0, 2000)
    // 默认描述可以复用；带自定义问题时不使用缓存，避免答非所问。
    if (!extra) {
      const cached =
        state.assetDescriptions.get(input.assetId) ??
        this.descriptionCache.get(input.assetId)
      if (cached && isUsableVisionText(cached)) return { text: cached }
      // 旧缓存里可能存过“我无法查看图片”这类拒绝文本，丢弃后重新识别。
      if (cached) {
        state.assetDescriptions.delete(input.assetId)
        this.descriptionCache.delete(input.assetId)
      }
    }
    const asset = state.doc.assets[input.assetId]
    if (!asset) {
      throw new CanvasToolError('asset_not_found', `素材不存在：${input.assetId}`)
    }
    if (asset.kind !== 'image') {
      throw new CanvasToolError(
        'asset_not_image',
        `素材不是图片：${input.assetId}`
      )
    }
    if (!this.workspaces.hasAssetForWorkspace(state.workspaceId, input.assetId)) {
      throw new CanvasToolError(
        'asset_not_found',
        `素材不属于当前工作区：${input.assetId}`
      )
    }
    const resolution = await this.resolveVision(state)
    if (!resolution.target) {
      throw new CanvasToolError(
        'vision_unavailable',
        resolution.message ?? '未找到可用视觉模型'
      )
    }
    const instruction = extra
      ? `${CANVAS_IMAGE_INSTRUCTION}\n补充要求：${extra}`
      : CANVAS_IMAGE_INSTRUCTION
    try {
      const { text } = await this.describeAsset(
        state,
        input.assetId,
        instruction
      )
      if (!extra) {
        state.assetDescriptions.set(input.assetId, text)
        this.descriptionCache.set(input.assetId, text)
      }
      return { text }
    } catch (error) {
      throw new CanvasToolError(
        'vision_failed',
        (error as Error).message || '图片识别失败'
      )
    }
  }

  /** 参考图：转 PNG 后交给视觉模型生成结构化设计说明。 */
  private async prepareReference(state: RunState): Promise<void> {
    if (!state.referenceAssetId) return
    this.emit(state, {
      type: 'vision-status',
      scope: 'reference',
      status: 'analyzing',
      message: '解析参考图'
    })

    // 先读取并登记资产：即使识别失败，参考图仍可用作画布图片图层。
    let image: ReferenceImage | null = null
    if (this.loadReference) {
      image = await this.loadReference(state.referenceAssetId).catch(() => null)
      if (image) {
        state.referencePng = image.png
        const asset: CanvasAsset = {
          id: image.id,
          ...(image.name ? { name: image.name } : {}),
          kind: 'image',
          uri: `weiagent-media://media/${image.id}`,
          width: image.width,
          height: image.height,
          mime: 'image/png',
          createdAt: new Date().toISOString()
        }
        state.doc = addAsset(state.doc, asset)
      }
    }

    const resolution = await this.resolveVision(state)
    const target = resolution.target
    if (!target) {
      const message = resolution.message ?? '未找到可用视觉模型'
      state.referenceNote = `${message}（因此无法读取参考图内容，请不要臆造图片内容）`
      this.emit(state, {
        type: 'vision-status',
        scope: 'reference',
        status: 'unavailable',
        message
      })
      return
    }
    if (!image) {
      state.referenceNote =
        '参考图文件无法读取；无法读取图片内容，请不要臆造。'
      this.emit(state, {
        type: 'vision-status',
        scope: 'reference',
        status: 'failed',
        message: state.referenceNote
      })
      return
    }

    try {
      const result = await this.describeWithFallback(
        state,
        image,
        REFERENCE_INSTRUCTION
      )
      state.referenceSpec = result.text.slice(0, 8000)
      state.imageAnalysisReady = true
      // 参考图也可能被工具按 assetId 再次识别，缓存一次避免重复计费。
      this.descriptionCache.set(image.id, result.text)
      const note = result.usedFallback
        ? result.primarySource === 'setting'
          ? '手动识图模型调用失败，已自动切换。'
          : '识图模型调用失败，已自动切换备用模型。'
        : resolution.warning
      this.emit(state, {
        type: 'vision-status',
        scope: 'reference',
        status: 'ok',
        providerId: result.target.providerId,
        model: result.target.model,
        source: result.target.source,
        ...(note ? { message: note } : {})
      })
    } catch (error) {
      const reason = (error as Error).message || '未知错误'
      const extra = resolution.warning ? ` ${resolution.warning}` : ''
      state.referenceNote = `参考图分析失败（${target.providerId} / ${target.model}）：${reason}。无法读取图片内容，请不要臆造。${VISION_FAILURE_HINT}${extra}`
      this.emit(state, {
        type: 'vision-status',
        scope: 'reference',
        status: 'failed',
        message: state.referenceNote,
        providerId: target.providerId,
        model: target.model,
        source: target.source
      })
    }
  }

  /**
   * 自动识别画布里的 image 图层（最多 3 张/轮），把描述注入提示词。
   * 其余图片可由 AI 按需调用 canvas_describe_asset。
   */
  private async prepareCanvasImages(state: RunState): Promise<void> {
    // 按绘制顺序收集可见图片：隐藏分组内的图片跳过，面积大的优先。
    const candidates: Array<{ assetId: string; area: number }> = []
    const walk = (ids: string[], parentVisible: boolean): void => {
      for (const id of ids) {
        const layer = state.doc.layers[id]
        if (!layer) continue
        const visible = parentVisible && layer.visible
        if (layer.type === 'image' && visible) {
          const rect = worldRect(state.doc, layer)
          candidates.push({
            assetId: layer.assetId,
            area: Math.max(0, rect.width * rect.height)
          })
        } else if (layer.type === 'group') {
          walk(state.doc.children[id] ?? [], visible)
        }
      }
    }
    walk(state.doc.rootOrder, true)
    candidates.sort((a, b) => b.area - a.area)
    const assetIds = [...new Set(candidates.map((entry) => entry.assetId))]

    const known = new Map<string, string>()
    for (const assetId of assetIds) {
      const text =
        state.assetDescriptions.get(assetId) ??
        this.descriptionCache.get(assetId)
      if (text && isUsableVisionText(text)) {
        known.set(assetId, text)
      } else if (text) {
        state.assetDescriptions.delete(assetId)
        this.descriptionCache.delete(assetId)
      }
    }
    const pending = assetIds
      .filter((id) => !known.has(id))
      .slice(0, 3)

    const notesOf = (extra: Map<string, string>): string[] =>
      assetIds
        .map((assetId) => {
          const text = extra.get(assetId) ?? known.get(assetId)
          if (!text) return ''
          const asset = state.doc.assets[assetId]
          const label = asset?.name ? `${assetId} ${asset.name}` : assetId
          return `- ${label}：${text.slice(0, 2000)}`
        })
        .filter(Boolean)

    if (pending.length === 0) {
      if (known.size > 0) {
        state.canvasImageNotes = notesOf(known)
        state.imageAnalysisReady = true
      }
      return
    }

    const resolution = await this.resolveVision(state)
    const target = resolution.target
    if (!target) {
      const message = resolution.message ?? '未找到可用视觉模型'
      state.canvasImageNotes = [
        ...notesOf(known),
        `- 画布图片未识别：${message}`
      ]
      state.imageAnalysisReady = state.imageAnalysisReady || known.size > 0
      this.emit(state, {
        type: 'vision-status',
        scope: 'canvas',
        status: 'unavailable',
        message
      })
      return
    }

    const results: Array<{
      assetId: string
      text?: string
      error?: string
      target?: VisionTarget
      usedFallback?: boolean
    }> = []
    // 顺序识别，避免同时打满视觉模型的限流。
    for (const assetId of pending) {
      if (state.cancelled || state.timedOut || this.expired(state)) break
      try {
        const result = await this.describeAsset(
          state,
          assetId,
          CANVAS_IMAGE_INSTRUCTION
        )
        state.assetDescriptions.set(assetId, result.text)
        this.descriptionCache.set(assetId, result.text)
        results.push({
          assetId,
          text: result.text,
          target: result.target,
          usedFallback: result.usedFallback
        })
      } catch (error) {
        results.push({
          assetId,
          error: (error as Error).message || '识别失败'
        })
      }
    }
    if (results.length === 0) {
      state.imageAnalysisReady = state.imageAnalysisReady || known.size > 0
      return
    }

    const described = new Map(known)
    for (const result of results) {
      if (result.text) described.set(result.assetId, result.text)
    }
    const failures = results.filter((result) => Boolean(result.error))
    state.canvasImageNotes = [
      ...notesOf(described),
      ...failures.map((result) => {
        const asset = state.doc.assets[result.assetId]
        const label = asset?.name
          ? `${result.assetId} ${asset.name}`
          : result.assetId
        return `- ${label}：识别失败（${result.error}）`
      })
    ]
    state.imageAnalysisReady = state.imageAnalysisReady || described.size > 0

    const used = results.find((result) => result.target)?.target ?? target
    const fallbackUsed = results.some((result) => result.usedFallback)
    const notes = [
      ...(failures.length > 0
        ? [
            `${failures.length} 张画布图片识别失败`,
            ...(resolution.warning ? [resolution.warning] : []),
            VISION_FAILURE_HINT
          ]
        : []),
      ...(fallbackUsed
        ? [
            target.source === 'setting'
              ? '手动识图模型调用失败，已自动切换。'
              : '识图模型调用失败，已自动切换备用模型。'
          ]
        : [])
    ]
    this.emit(state, {
      type: 'vision-status',
      scope: 'canvas',
      status: failures.length > 0 ? 'failed' : 'ok',
      ...(notes.length > 0 ? { message: notes.join('；') } : {}),
      providerId: used.providerId,
      model: used.model,
      source: used.source
    })
  }

  /** 计划模式：单次调用、无工具、不做自检。 */
  private async runPlan(state: RunState): Promise<string> {
    const turn = await this.callSidecar(state, false)
    if (turn.error) {
      state.lastError = turn.error.message
      this.emit(state, {
        type: 'error',
        code: turn.error.code,
        message: turn.error.message,
        retryable: turn.error.retryable
      })
    }
    return turn.assistantText.trim()
  }

  /** 自动模式：工具循环 + 一次纠偏 + 一次核对。 */
  private async runAuto(state: RunState): Promise<string> {
    const parts: string[] = []
    let nudged = false
    let editNudged = false
    let verified = false

    while (state.rounds < MAX_ROUNDS) {
      if (this.expired(state)) {
        state.timedOut = true
        state.stopReason = 'time'
        break
      }
      const turn = await this.callSidecar(state, true)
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
        if (state.toolCalls + turn.calls.length > MAX_TOOL_CALLS) {
          state.stopReason = 'tools'
          break
        }
        // 先补齐 assistant 的 tool_calls，再逐条回填 tool 消息。
        state.messages.push({
          role: 'assistant',
          content: turn.assistantText,
          toolCalls: turn.calls
        })
        this.emit(state, { type: 'status', status: 'tools' })
        const applied = await this.executeCalls(state, turn)
        if (!applied) {
          state.stopReason = state.cancelled
            ? 'cancelled'
            : state.timedOut
              ? 'time'
              : 'error'
          break
        }
        continue
      }

      // 未修改时纠偏一次：编辑意图即使已经读过画布也要强推实际修改。
      if (!state.mutated) {
        const editIntent = looksLikeEditRequest(state.request)
        if (editIntent && !editNudged && state.rounds < MAX_ROUNDS) {
          editNudged = true
          nudged = true
          state.messages.push({ role: 'assistant', content: turn.assistantText })
          state.messages.push({
            role: 'user',
            content:
              state.tools.length === 0
                ? `${NUDGE_PROMPT}\n${EDIT_NUDGE_PROMPT}`
                : EDIT_NUDGE_PROMPT
          })
          this.emit(state, {
            type: 'status',
            status: 'thinking',
            message: '已要求模型实际修改画布'
          })
          continue
        }
        // 完全没尝试工具：保留原有 generic 纠偏。
        // 已经调用过但失败的不纠偏（工具结果已在上下文里，模型会解释原因）。
        if (state.tools.length === 0 && !nudged && state.rounds < MAX_ROUNDS) {
          nudged = true
          state.messages.push({ role: 'assistant', content: turn.assistantText })
          state.messages.push({ role: 'user', content: NUDGE_PROMPT })
          this.emit(state, {
            type: 'status',
            status: 'thinking',
            message: '已要求模型直接修改画布'
          })
          continue
        }
        state.stopReason = 'natural'
        break
      }

      // 改过画布后先让视觉模型检查一次；有严重问题就再修一轮（每轮最多一次）。
      if (
        state.canvasMutated &&
        !state.visualReviewed &&
        MAX_ROUNDS - state.rounds >= SELF_CHECK_RESERVE &&
        !state.saveFailed &&
        !state.timedOut
      ) {
        state.visualReviewed = true
        this.emit(state, { type: 'status', status: 'self-check' })
        const review = await this.runVisualReview(state)
        if (review && !review.includes('无严重问题')) {
          state.messages.push({ role: 'assistant', content: turn.assistantText })
          state.messages.push({
            role: 'user',
            content: `视觉检查发现：${review}\n请只修正这些问题，不要重做整页。`
          })
          continue
        }
      }

      // 已经改过画布：追加一次无工具核对；发现缺失项时再补一轮修复。
      if (
        state.mutated &&
        !verified &&
        MAX_ROUNDS - state.rounds >= VERIFY_RESERVE
      ) {
        verified = true
        state.messages.push({ role: 'assistant', content: turn.assistantText })
        state.messages.push({ role: 'user', content: VERIFY_PROMPT })
        this.emit(state, { type: 'status', status: 'thinking' })
        const check = await this.callSidecar(state, false)
        const checkText = check.assistantText.trim()
        const clean = !checkText || /^核对通过[。！!]?$/.test(checkText)
        // 「核对通过」不入正文，避免每轮都多一段重复总结；只保留缺失项。
        if (check.error) {
          state.lastError = check.error.message
          state.stopReason = 'error'
        } else if (!clean) {
          parts.push(`核对：${checkText}`)
          if (!state.saveFailed && MAX_ROUNDS - state.rounds >= 1) {
            state.messages.push({ role: 'assistant', content: check.assistantText })
            state.messages.push({
              role: 'user',
              content: `核对发现以下问题：${checkText}\n请只补齐这些缺失项，不要重做整页。`
            })
            this.emit(state, {
              type: 'status',
              status: 'thinking',
              message: '已要求模型补齐核对发现的缺失项'
            })
            continue
          }
        }
      }
      if (!state.stopReason) state.stopReason = 'natural'
      break
    }

    if (!state.stopReason) state.stopReason = 'rounds'
    if (state.timedOut && !state.lastError) {
      state.lastError = `本轮已超过 ${Math.round(
        MAX_TURN_MS / 60_000
      )} 分钟，已停止。画布中已完成的修改不会丢失。`
    }
    return parts.join('\n\n')
  }

  /**
   * 视觉检查：有参考图时比对参考图与当前画布，否则只检查画布。
   * 失败时返回 null，不影响已经完成的修改。
   */
  private async runVisualReview(state: RunState): Promise<string | null> {
    const resolution = await this.resolveVision(state)
    const target = resolution.target
    if (!target) return null
    try {
      const shot = await this.previews.captureCanvas(state.doc, {
        maxWidth: 1024,
        maxHeight: 1024
      })
      const canvasPng = dataUrlToBuffer(shot.image)
      const instruction = `用户诉求：${state.request}\n${REVIEW_INSTRUCTION}`

      const perform = async (used: VisionTarget): Promise<string | null> => {
        const form = new FormData()
        if (state.referencePng) {
          form.append(
            'image_a',
            new Blob([new Uint8Array(state.referencePng)], {
              type: 'image/png'
            }),
            'reference.png'
          )
          form.append(
            'image_b',
            new Blob([new Uint8Array(canvasPng)], { type: 'image/png' }),
            'canvas.png'
          )
        } else {
          form.append(
            'image',
            new Blob([new Uint8Array(canvasPng)], { type: 'image/png' }),
            'canvas.png'
          )
        }
        form.append('provider_id', used.providerId)
        form.append('model', used.model)
        form.append('instruction', instruction)
        const result = await this.api.upload<{ text: string }>(
          state.referencePng ? '/v1/vision/compare' : '/v1/vision/describe',
          form,
          state.controller.signal,
          used.providerId
        )
        const text = result.text.trim()
        if (!isUsableVisionText(text)) {
          throw new Error(`视觉模型拒绝读取图片：${text.slice(0, 200)}`)
        }
        return text
      }

      try {
        return await perform(target)
      } catch (error) {
        if (resolution.fallback) {
          return await perform(resolution.fallback)
        }
        throw error
      }
    } catch (error) {
      const message = `视觉自检失败：${(error as Error).message || '未知错误'}`
      console.warn('workspace visual review failed:', message)
      if (!state.cancelled && !state.timedOut) {
        this.emit(state, {
          type: 'vision-status',
          scope: 'canvas',
          status: 'failed',
          message,
          providerId: target.providerId,
          model: target.model,
          source: target.source
        })
      }
      return null
    }
  }

  /** 达到轮次/时长上限时停止继续调用。 */
  private expired(state: RunState): boolean {
    return Date.now() >= state.deadline
  }

  /** 没有模型文本时，用工具结果拼一个确定性总结。 */
  private summarizeTools(state: RunState): string {
    const done = state.tools.filter((tool) => tool.status === 'succeeded')
    const failed = state.tools.filter((tool) => tool.status === 'failed')
    if (!state.mutated) {
      if (failed.length > 0) {
        return [
          '本轮没有成功修改画布：',
          ...failed.map(
            (tool) => `- ${tool.summary ?? tool.name}：${tool.error ?? '失败'}`
          )
        ].join('\n')
      }
      if (done.length > 0) {
        return [
          '本轮只读取了画布，未修改内容：',
          ...done.map((tool) => `- ${tool.summary ?? tool.name}`)
        ].join('\n')
      }
      return ''
    }
    const mutations = done.filter((tool) => !READ_ONLY_TOOL_NAMES.has(tool.name))
    const listed = mutations.length > 0 ? mutations : done
    return [
      '已完成以下画布操作：',
      ...listed.map((tool) => `- ${tool.summary ?? tool.name}`)
    ].join('\n')
  }

  private buildMessages(state: RunState): WireMessage[] {
    // 系统提示通过 options.systemPrompt 下发；这里只保留最近的历史，
    // 避免长会话把上下文撑爆（画布摘要每轮都会重新注入）。
    return this.workspaces
      .listMessages(state.workspaceId)
      .slice(-HISTORY_LIMIT)
      .filter((message) => {
        if (!state.imageAnalysisReady || message.role !== 'assistant') {
          return true
        }
        // 已有工具产物的消息通常还有可复用设计，不因一句旧失败就删掉。
        if (message.tools?.some((tool) => tool.status === 'succeeded')) {
          return true
        }
        return !isStaleVisionClaim(message.content)
      })
      .map(
        (message): WireMessage => ({
          role: message.role,
          content: message.content,
          ...(message.attachmentIds && message.attachmentIds.length > 0
            ? { attachmentIds: message.attachmentIds }
            : {})
        })
      )
  }

  private buildPayload(state: RunState, allowTools = true): Record<string, unknown> {
    const settings = this.settings.get()
    const options = resolveChatOptions(settings, undefined)
    // 用户没有显式设置时才补默认预算；显式设置（哪怕偏小）保持原样。
    if (options.maxTokens === undefined && !state.maxTokensDropped) {
      options.maxTokens = isReasoningModelId(state.model)
        ? REASONING_MAX_TOKENS
        : DEFAULT_MAX_TOKENS
      state.defaultedMaxTokens = true
    }
    const modePrompt = state.mode === 'plan' ? PLAN_PROMPT : AUTO_PROMPT
    const referencePrompt = state.referenceSpec
      ? `参考图分析（视觉模型对本轮上传图片的真实转写，请以此为准）：\n${state.referenceSpec}`
      : state.referenceNote
        ? `参考图：${state.referenceNote}`
        : ''
    const canvasImagePrompt =
      state.canvasImageNotes.length > 0
        ? `【画布图片内容】\n${state.canvasImageNotes.join('\n')}`
        : ''
    const visionFactPrompt = state.imageAnalysisReady ? VISION_FACT_DIRECTIVE : ''
    const attachmentPrompt =
      state.attachmentIds.length > 0
        ? '用户本轮上传了图片。图片会作为多模态内容或图片转写文本提供，请直接据此回答，不要声称看不到图片。'
        : ''
    const canvasLayerCount = Object.keys(state.doc.layers).length
    const canvasSummaryPrompt = `当前画布：\n${limitCanvasSummary(
      summarizeAsText(state.doc, {
        compact: canvasLayerCount >= COMPACT_CANVAS_LAYER_THRESHOLD
      }),
      CANVAS_SUMMARY_LIMIT
    )}`
    // 技能只占剩余预算；不截断最终提示词，避免切掉画布摘要或参考图分析。
    const corePrompt = [
      options.systemPrompt,
      modePrompt,
      referencePrompt,
      canvasImagePrompt,
      visionFactPrompt,
      attachmentPrompt,
      canvasSummaryPrompt
    ]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join('\n\n')
    // 画布很大时也必须给技能留出预算，否则技能会被静默丢弃。
    const skillBudget = Math.max(
      MIN_SKILL_BUDGET,
      WORKSPACE_SYSTEM_PROMPT_LIMIT - corePrompt.length - 64
    )
    const composedSkills = composeSkillPrompt(state.skills, skillBudget).text
    const skillPrompt = composedSkills
      ? `【技能生效】用户已在当前工作区启用以下技能，必须遵循其指令；不要声称无法加载技能。\n${composedSkills}`
      : ''
    // 保留 resolveChatOptions 合成的内置/用户提示，而不是整体覆盖。
    const systemPrompt = [
      options.systemPrompt,
      modePrompt,
      skillPrompt,
      referencePrompt,
      canvasImagePrompt,
      visionFactPrompt,
      attachmentPrompt,
      canvasSummaryPrompt
    ]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join('\n\n')

    const payload: Record<string, unknown> = {
      conversationId: `workspace:${state.workspaceId}`,
      providerId: state.providerId,
      model: state.model,
      messages: state.messages,
      options: { ...options, systemPrompt }
    }
    // 使用本轮解析出的视觉目标；解析结果为空时不要广播无效的手动配置。
    const resolvedVision = state.visionResolution?.target
    const visionTool = resolvedVision
      ? { providerId: resolvedVision.providerId, model: resolvedVision.model }
      : state.visionResolution
        ? null
        : settings.visionToolProviderId && settings.visionToolModel
          ? {
              providerId: settings.visionToolProviderId,
              model: settings.visionToolModel
            }
          : null

    if (!allowTools) {
      // Plan / 核对轮不开放任何客户端工具，但仍允许纯文本模型通过
      // 图片识别工具“看到”画布截图之外的用户附件。
      if (visionTool) payload.visionTool = visionTool
      return payload
    }
    payload.clientTools = CANVAS_TOOL_DEFINITIONS.map(
      (definition) => definition.function
    )
    if (settings.imageToolProviderId && settings.imageToolModel) {
      payload.imageTool = {
        providerId: settings.imageToolProviderId,
        model: settings.imageToolModel
      }
    }
    if (visionTool) payload.visionTool = visionTool
    return payload
  }

  private async callSidecar(state: RunState, allowTools = true): Promise<TurnResult> {
    state.rounds += 1
    const first = await this.streamTurn(state, allowTools)
    // 中转/旧模型可能拒绝我们补的默认上限；用原始设置重试一次。
    const tokenLimitIssue =
      first.error !== undefined &&
      !first.error.retryable &&
      (first.error.code === 'invalid_request' ||
        /max[_ ]?tokens|maximum.*token/i.test(first.error.message))
    if (
      tokenLimitIssue &&
      state.defaultedMaxTokens &&
      !state.maxTokensDropped
    ) {
      state.maxTokensDropped = true
      state.rounds += 1
      const retry = await this.streamTurn(state, allowTools)
      return {
        ...retry,
        assistantText: [first.assistantText, retry.assistantText]
          .filter((text) => text.trim())
          .join('\n\n')
      }
    }
    return first
  }

  private async streamTurn(state: RunState, allowTools: boolean): Promise<TurnResult> {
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
        body: this.buildPayload(state, allowTools),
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
              const id = event.call.id ?? `ws_${collected.length}`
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
                  id: emittedIds[index] ?? call.id ?? `ws_${index}`,
                  name: call.name,
                  arguments: call.arguments
                })),
                assistantText: event.assistantText,
                results: event.results
              }
              break
            case 'vision-status':
              this.emit(state, {
                type: 'vision-status',
                scope: 'attachment',
                status:
                  event.status === 'describing'
                    ? 'analyzing'
                    : event.status === 'done'
                      ? 'ok'
                      : 'failed',
                ...(event.message ? { message: event.message } : {})
              })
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
          ? this.mapApiError(caught, allowTools)
          : {
              code: 'workspace_failed',
              message: (caught as Error).message || '工作区处理失败',
              retryable: false
            }
      return {
        calls: [],
        assistantText: textParts.join(''),
        internalResults: [],
        error: mapped
      }
    }

    if (error && allowTools) error = this.mapFriendlyError(error)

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
    error: ApiError,
    allowTools: boolean
  ): NonNullable<TurnResult['error']> {
    const mapped = {
      code: error.code,
      message: error.message,
      retryable: error.retryable
    }
    return allowTools ? this.mapFriendlyError(mapped) : mapped
  }

  /**
   * 工具不支持时给出可操作提示，而不是把供应商原文直接抛给用户。
   * 仍然保留原始信息，便于排查中转差异。
   */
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
      message: `当前模型可能不支持工具调用。请切换到「计划」模式，或换用支持 function calling 的模型（如 DeepSeek Chat / GPT-4o）。供应商原始信息：${error.message}`,
      retryable: false
    }
  }

  private async executeCalls(state: RunState, turn: TurnResult): Promise<boolean> {
    // 硬门禁：Plan 模式下任何路径都不得写画布。
    if (state.mode === 'plan') return false
    let changed = false
    for (const call of turn.calls) {
      if (state.cancelled || state.timedOut) return false
      if (this.expired(state)) {
        state.timedOut = true
        state.controller.abort()
        return false
      }
      state.toolCalls += 1
      const internal = turn.internalResults.find((result) => result.callId === call.id)
      let content: string
      if (internal) {
        content = internal.content
        const parsed = parseInternalResult(internal.content)
        const isImage = internal.name === 'generate_image'
        let ok = parsed ? parsed.ok : !isImage
        let error: string | undefined = parsed?.error
        if (isImage) {
          if (!parsed || !parsed.attachmentId) {
            ok = false
            error =
              error ??
              (parsed?.ok
                ? '图片生成完成但没有返回可用附件'
                : '图片生成失败')
          } else if (ok) {
            // 内置生图产物是第二条写入路径，同样只允许在 Auto 下登记。
            if (this.registerGeneratedAsset(state, internal)) {
              changed = true
              state.mutated = true
            } else {
              ok = false
              error = '图片已生成，但未能登记为工作区资产'
            }
          }
        }
        const summary = ok
          ? summarizeToolCall(internal.name, {
              attachmentId: parsed?.attachmentId
            })
          : `${summarizeToolCall(internal.name, {})}失败`
        this.recordTool(state, call, ok, summary, error)
      } else {
        try {
          const execution = await executeCanvasTool(call.name, call.arguments, {
            workspaceId: state.workspaceId,
            doc: state.doc,
            inpaint: (input) => this.inpaintSelection(state, input),
            describeAsset: (input) => this.describeCanvasAsset(state, input)
          })
          state.doc = execution.doc
          if (execution.mutated) {
            changed = true
            state.mutated = true
            state.canvasMutated = true
          }
          const summary = summarizeToolCall(call.name, execution.data)
          state.tools.push({
            callId: call.id,
            name: call.name,
            status: 'succeeded',
            summary
          })
          content = JSON.stringify({
            ok: true,
            affected: execution.affected,
            ...execution.data
          })
          this.emit(state, {
            type: 'tool-result',
            callId: call.id,
            name: call.name,
            ok: true,
            summary
          })
        } catch (error) {
          const toolError =
            error instanceof CanvasToolError
              ? error
              : new CanvasToolError('tool_failed', (error as Error).message)
          state.tools.push({
            callId: call.id,
            name: call.name,
            status: 'failed',
            error: toolError.message
          })
          content = JSON.stringify({
            ok: false,
            error: { code: toolError.code, message: toolError.message }
          })
          this.emit(state, {
            type: 'tool-result',
            callId: call.id,
            name: call.name,
            ok: false,
            error: toolError.message
          })
        }
      }
      state.messages.push({ role: 'tool', content, toolCallId: call.id })
    }

    if (!changed) return true
    try {
      const saved = this.workspaceService.saveCanvas(
        state.workspaceId,
        state.doc,
        state.revision
      )
      state.revision = saved.revision
      this.broadcastCanvas({
        workspaceId: state.workspaceId,
        canvas: saved.canvas,
        revision: saved.revision,
        source: 'ai',
        runId: state.runId
      })
      return true
    } catch (error) {
      state.saveFailed = true
      state.lastError = `画布保存失败：${(error as Error).message}`
      state.stopReason = 'error'
      this.emit(state, {
        type: 'error',
        code: 'canvas_save_failed',
        message: (error as Error).message,
        retryable: false
      })
      return false
    }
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
      callId: call.id,
      name: call.name,
      ok,
      summary,
      ...(error ? { error } : {})
    })
  }

  /** 把内置 generate_image 的产物登记为工作区资产。 */
  private registerGeneratedAsset(
    state: RunState,
    result: { callId: string; name: string; content: string }
  ): boolean {
    if (state.mode === 'plan') return false
    if (result.name !== 'generate_image') return false
    try {
      const parsed = JSON.parse(result.content) as Record<string, unknown>
      if (parsed.ok === false || typeof parsed.attachmentId !== 'string') return false
      const meta: UploadMetaWire = {
        id: parsed.attachmentId,
        name: typeof parsed.name === 'string' ? parsed.name : 'generated.png',
        mime: typeof parsed.mime === 'string' ? parsed.mime : 'image/png',
        size: typeof parsed.size === 'number' ? parsed.size : 0,
        kind: 'image',
        createdAt: new Date().toISOString()
      }
      const asset = this.workspaceService.registerAsset(state.workspaceId, meta, 0, 0)
      state.doc = addAsset(state.doc, asset)
      return true
    } catch {
      // 解析失败只影响资产登记，不影响工具结果回填。
      return false
    }
  }

  /** 基于当前选区做真·蒙版局部重绘。 */
  private async inpaintSelection(
    state: RunState,
    input: { prompt: string; layerId?: string; feather?: number }
  ): Promise<InpaintOutcome> {
    const settings = this.settings.get()
    const providerId = settings.imageToolProviderId
    const model = settings.imageToolModel
    if (!providerId || !model) {
      throw new CanvasToolError(
        'inpaint_unavailable',
        '未配置图像生成工具，无法执行局部重绘'
      )
    }
    const bounds = selectionBounds(state.doc.selection)
    if (!bounds) throw new CanvasToolError('no_selection', '请先设置选区')

    const feather = Math.max(0, input.feather ?? state.doc.selection.feather ?? 0)
    const pad = feather * 2
    let width = Math.max(64, bounds.width + pad * 2)
    let height = Math.max(64, bounds.height + pad * 2)
    const side = Math.max(width, height)
    const centerX = bounds.x + bounds.width / 2
    const centerY = bounds.y + bounds.height / 2
    let x = centerX - side / 2
    let y = centerY - side / 2
    width = side
    height = side
    x = Math.max(0, Math.min(state.doc.meta.width - side, x))
    y = Math.max(0, Math.min(state.doc.meta.height - side, y))
    const scale = INPAINT_SIDE / side

    const base = await this.previews.captureRegion(state.doc, {
      width: INPAINT_SIDE,
      height: INPAINT_SIDE,
      offsetX: x,
      offsetY: y,
      scale
    })
    const mask = await this.previews.captureMask(state.doc, {
      width: INPAINT_SIDE,
      height: INPAINT_SIDE,
      offsetX: x,
      offsetY: y,
      scale,
      feather: feather * scale,
      invert: false
    })

    const form = new FormData()
    form.append(
      'image',
      new Blob([new Uint8Array(dataUrlToBuffer(base.image))], { type: 'image/png' }),
      'image.png'
    )
    form.append(
      'mask',
      new Blob([new Uint8Array(dataUrlToBuffer(mask.image))], { type: 'image/png' }),
      'mask.png'
    )
    form.append('prompt', input.prompt)
    form.append('provider_id', providerId)
    form.append('model', model)
    form.append('conversation_id', `workspace:${state.workspaceId}`)
    form.append('size', `${INPAINT_SIDE}x${INPAINT_SIDE}`)
    form.append('out_width', String(Math.round(side)))
    form.append('out_height', String(Math.round(side)))

    const meta = await this.api.upload<UploadMetaWire>(
      '/v1/generation/inpaint',
      form,
      state.controller.signal,
      providerId
    )
    const asset = this.workspaceService.registerAsset(
      state.workspaceId,
      meta,
      Math.round(side),
      Math.round(side)
    )
    return {
      asset,
      bounds: { x, y, width: side, height: side }
    }
  }
}
