/**
 * 聊天与生成的核心 store。
 *
 * 维护会话列表、当前会话消息、聊天流式状态、图片/视频生成进度、输入框草稿与
 * 附件托盘，并把所有远端操作封装成 action。两条常驻的“对账”轮询用于兜底：
 * 当 IPC 推送丢失（热更新、侧车退出、进程卡顿）时，按主进程已落库的终态
 * 结束前端的 pending 状态。
 */
import { create } from 'zustand'
import type { AttachmentKind, AttachmentMeta } from '@shared/domain/attachment'
import type { ChatOptions } from '@shared/domain/chat'
import type { Conversation } from '@shared/domain/conversation'
import type {
  GenerationKind,
  GenerationProgressPush,
  GenerationStatus
} from '@shared/domain/generation'
import type {
  Message,
  MessageError,
  MessageFeedback,
  TokenUsage
} from '@shared/domain/message'
import type { ProviderInfo } from '@shared/domain/provider'
import type { StreamPush } from '@shared/domain/stream'
import { LIMITS } from '@shared/constants/limits'
import { classifyPastedMedia } from '@shared/lib/attachment'
import { unsupportedAttachmentKinds } from '@shared/lib/capabilities'
import { isChatModel, pickPreferredModelId } from '@shared/lib/model'
import { errorMessage } from '../lib/format'
import { toggleFeedback } from '../lib/message-actions'
import { useAppStore } from './app.store'
import { setStreamHandler } from './chat.stream'
import { setGenerationHandler } from './generation.stream'
import { useSpeechStore } from './speech.store'

/** 流内一次工具调用的本地状态。 */
export interface ToolRun {
  /** 供应商返回的调用 ID；部分供应商不提供。 */
  callId?: string
  /** 工具名称。 */
  name: string
  /** 原始 JSON 参数。 */
  arguments: string
  /** 当前阶段；非内置工具只会停在 `running`。 */
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  /** 进度百分比，0–100。 */
  progress: number
  /** 阶段说明。 */
  message?: string
  /** 成功时的产物。 */
  attachment?: AttachmentMeta
  /** 失败时的文案。 */
  error?: string
}

/** 当前聊天流的本地累积状态；流结束后清空。 */
export interface StreamState {
  /** 本次请求 ID，用于过滤推送。 */
  requestId: string
  /** 流所属会话；切走后仍可能接收推送。 */
  conversationId: string
  /** `chat.send` 返回后写入，用于与持久化状态对账。 */
  assistantMessageId?: string
  /** 已累积的正文。 */
  content: string
  /** 已累积的推理内容。 */
  reasoning: string
  /** 已收到的工具调用及其执行状态。 */
  toolRuns: ToolRun[]
  /** 图片识别工具的状态；仅在 text-only 聊天模型 + 已配置视觉工具时出现。 */
  vision?: {
    status: 'describing' | 'done' | 'failed'
    completed: number
    total: number
    message?: string
  }
  /** token 用量。 */
  usage?: TokenUsage
  /** 流内错误文案；存在时界面显示错误样式。 */
  error?: string
}

/**
 * 按调用 ID 更新一条工具运行状态；供应商未提供 ID 时回退到最后一条生图调用。
 *
 * 进度事件可能先于 `tool-call` 之外的任何事件到达，找不到时保持原状即可。
 */
function updateToolRun(
  runs: ToolRun[],
  callId: string | undefined,
  update: (run: ToolRun) => ToolRun
): ToolRun[] {
  let index = callId ? runs.findIndex((run) => run.callId === callId) : -1
  if (index < 0) {
    for (let position = runs.length - 1; position >= 0; position -= 1) {
      if (runs[position]?.name === 'generate_image') {
        index = position
        break
      }
    }
  }
  if (index < 0) return runs
  return runs.map((run, position) => (position === index ? update(run) : run))
}

/** 输入区模式：普通对话、图片生成或视频生成。 */
export type ComposerMode = 'chat' | 'image' | 'video'

/** 当前生成任务的本地状态。 */
export interface GenerationState {
  /** 本次请求 ID。 */
  requestId: string
  /** 所属会话。 */
  conversationId: string
  /** 主进程返回后写入，用于对账。 */
  assistantMessageId?: string
  /** 生成类别。 */
  kind: GenerationKind
  /** 当前状态。 */
  status: GenerationStatus
  /** 进度百分比，0–100。 */
  progress: number
  /** 阶段说明。 */
  message?: string
  /** 失败详情。 */
  error?: MessageError
}

/** 发起生成时可选的参数。 */
export interface GenerationOptions {
  /** 图片/视频尺寸。 */
  size?: string
  /** 视频时长（秒）；图片模式忽略。 */
  durationSeconds?: number
}

/**
 * 输入区参数覆盖的增量补丁。
 *
 * 值为 `undefined` 表示“删除该覆盖、回到跟随设置”，因此不能用普通的
 * `Partial<ChatOptions>`（它无法区分“不改”和“清除”）。
 */
export type ComposerOptionsPatch = {
  [K in keyof ChatOptions]?: ChatOptions[K] | undefined
}

interface ChatState {
  /** 会话列表是否已加载过一次。 */
  initialized: boolean
  /** 会话列表，按最近更新排序（由主进程决定）。 */
  conversations: Conversation[]
  /** 当前打开的会话 ID；null 表示没有选中项。 */
  activeId: string | null
  /** 当前会话的已持久化消息（不含流式占位）。 */
  messages: Message[]
  /** 进行中的聊天流；null 表示没有流。 */
  stream: StreamState | null
  /** 是否有长任务进行中（聊天或生成），用于禁用发送/切换等操作。 */
  pending: boolean
  /** 是否正在加载当前会话的消息。 */
  loadingMessages: boolean
  /** 是否正在打开文件选择器或上传粘贴内容。 */
  picking: boolean
  /** 待发送的附件（输入框上方托盘）。 */
  tray: AttachmentMeta[]
  /** 输入框草稿。 */
  draft: string
  /** 输入区模式。 */
  composerMode: ComposerMode
  /** 输入区本次会话的参数覆盖；空对象表示全部跟随设置。 */
  composerOptions: ChatOptions
  /** 进行中的生成任务；null 表示没有任务。 */
  generation: GenerationState | null
  /** 首次加载会话列表并选中第一条。 */
  initialize: () => Promise<void>
  /** 更新草稿。 */
  setDraft: (text: string) => void
  /** 切换输入区模式。 */
  setComposerMode: (mode: ComposerMode) => void
  /** 更新输入区参数；传 `undefined` 清除单项覆盖。 */
  setComposerOptions: (patch: ComposerOptionsPatch) => void
  /** 切换会话；切换时重置输入区模式与附件托盘。 */
  selectConversation: (id: string) => Promise<void>
  /** 新建会话；未配置供应商时跳转到供应商页并返回 null。 */
  createConversation: () => Promise<Conversation | null>
  /** 返回当前会话，没有则新建。 */
  ensureConversation: () => Promise<Conversation | null>
  /** 删除会话；若其上有进行中的任务会先取消。 */
  deleteConversation: (id: string) => Promise<void>
  /** 重命名会话。 */
  renameConversation: (id: string, title: string) => Promise<void>
  /** 切换会话模型，并把选择记为默认值；返回是否成功。 */
  setModel: (providerId: string, model: string, conversationId?: string) => Promise<boolean>
  /** 设置会话启用的技能；null 表示恢复默认。 */
  setConversationSkills: (
    conversationId: string,
    skillIds: string[] | null
  ) => Promise<void>
  /** 发送消息（文本 + 附件 ID），并开始流式接收。 */
  send: (content: string, attachmentIds?: string[]) => Promise<void>
  /** 重试失败消息：重放其对应的用户消息。 */
  retry: (message: Message) => Promise<void>
  /** 从模型修复建议中切换模型后重试。 */
  retryWithModel: (message: Message, modelId: string) => Promise<void>
  /** 原地重新生成最后一条助手回复。 */
  regenerate: (message: Message) => Promise<void>
  /** 切换点赞/点踩（乐观更新，失败回滚）。 */
  setFeedback: (message: Message, feedback: MessageFeedback) => Promise<void>
  /** 取消当前聊天请求。 */
  cancel: () => Promise<void>
  /** 发起图片/视频生成。 */
  startGeneration: (prompt: string, options?: GenerationOptions) => Promise<void>
  /** 重试失败的生成任务。 */
  retryGeneration: (message: Message) => Promise<void>
  /** 取消当前生成任务。 */
  cancelGeneration: () => Promise<void>
  /** 处理生成进度推送。 */
  handleGenerationPush: (push: GenerationProgressPush) => void
  /** 打开原生文件选择器并上传。 */
  pickAttachment: (kind: AttachmentKind) => Promise<void>
  /** 上传粘贴/拖拽的文件。 */
  pasteAttachments: (files: File[]) => Promise<void>
  /** 从托盘移除附件（不会删除已上传文件）。 */
  removeAttachment: (id: string) => void
  /** 处理聊天流推送。 */
  handlePush: (push: StreamPush) => void
  /** 重新读取当前会话消息。 */
  reloadMessages: () => Promise<void>
  /** 重新读取会话列表。 */
  refreshConversations: () => Promise<void>
}

// 初始化只执行一次；React 严格模式或重复调用都共享同一个 Promise。
let initPromise: Promise<void> | null = null

/** 已落库的终态；对账时据此判断主进程是否已经结束该消息。 */
const TERMINAL_STATUSES = new Set<Message['status']>(['complete', 'error', 'cancelled'])
/** 对账轮询间隔。 */
const RECONCILE_INTERVAL_MS = 2_000
// 只有流安静下来才需要轮询；正常流式输出期间不会触发。
const STREAM_IDLE_MS = 4_000

/** 聊天对账定时器。 */
let reconcileTimer: ReturnType<typeof setInterval> | null = null
/** 防止上一轮对账尚未返回时重入。 */
let reconcileInFlight = false
/** 最近一次收到聊天事件的时间，用于判断流是否“安静”。 */
let lastStreamEventAt = 0
/** 生成对账定时器。 */
let generationReconcileTimer: ReturnType<typeof setInterval> | null = null
/** 防止生成对账重入。 */
let generationReconcileInFlight = false
/** 最近一次收到生成进度的时间。 */
let lastGenerationEventAt = 0
// 在 `send` 把 pending 置真之前，拦住同一 tick 内的双击。
let modelRetryInFlight = false
// 每条消息的反馈序号：较慢失败的旧请求不能回滚用户之后的新选择。
const feedbackSeq = new Map<string, number>()
// 每个会话的模型写入序号：旧写入晚失败时不能覆盖用户之后的新选择。
const modelWriteSeq = new Map<string, number>()
// 模型写入队列尾：持久化串行执行，保证 DB 最终值与最后一次选择一致。
let modelWriteTail: Promise<unknown> = Promise.resolve()
/** 会话技能写入链；发送前等待，保证主进程读到最新选择。 */
let skillWriteTail: Promise<void> = Promise.resolve()
// 最新一次模型写入的结果；`awaitModelWrite` 等待它（含排队中的前序写入）。
let latestModelWrite: Promise<boolean> = Promise.resolve(true)
// 在等待模型落库/创建会话期间拦住双击，避免 `pending` 置真前重复发请求。
let turnStartInFlight = false

/** 把模型写入排到队尾；返回本次写入是否成功。 */
function queueModelWrite(run: () => Promise<boolean>): Promise<boolean> {
  const task = modelWriteTail.then(run, run)
  modelWriteTail = task.then(
    () => undefined,
    () => undefined
  )
  latestModelWrite = task
  // 完成后清空，避免之后误判“仍在写入”；失败结果由调用方自己消费。
  void task.then(
    () => {
      if (latestModelWrite === task) latestModelWrite = Promise.resolve(true)
    },
    () => {
      if (latestModelWrite === task) latestModelWrite = Promise.resolve(true)
    }
  )
  return task
}

/** 等待最新一次模型写入；没有待完成的写入时返回 true，最新写入失败返回 false。 */
async function awaitModelWrite(): Promise<boolean> {
  return latestModelWrite.catch(() => false)
}

/** 返回带指定反馈（或移除反馈）的消息副本。 */
function withFeedback(message: Message, feedback: MessageFeedback | null): Message {
  const next = { ...message }
  if (feedback) next.feedback = feedback
  else delete next.feedback
  return next
}

/** 停止聊天对账。 */
function stopReconcile(): void {
  if (reconcileTimer !== null) {
    clearInterval(reconcileTimer)
    reconcileTimer = null
  }
}

/** 启动聊天对账，并重置“安静”计时。 */
function startReconcile(): void {
  stopReconcile()
  lastStreamEventAt = Date.now()
  reconcileTimer = setInterval(() => void reconcileStream(), RECONCILE_INTERVAL_MS)
}

/**
 * 丢失推送事件时的兜底（热更新、IPC 抖动、侧车退出）。
 *
 * 主进程一定会把终态写库，因此即使 `error`/`done` 从未到达，
 * 渲染进程也能通过轮询消息状态结束本地流。
 */
async function reconcileStream(): Promise<void> {
  if (reconcileInFlight) return
  const snapshot = useChatStore.getState()
  const stream = snapshot.stream
  if (!stream || !snapshot.pending) {
    stopReconcile()
    return
  }
  if (!stream.assistantMessageId) return
  if (Date.now() - lastStreamEventAt < STREAM_IDLE_MS) return
  lastStreamEventAt = Date.now()

  const { requestId, conversationId, assistantMessageId } = stream
  reconcileInFlight = true
  try {
    const messages = await window.api.conversations.messages(conversationId)
    const current = useChatStore.getState()
    if (current.stream?.requestId !== requestId) {
      // 本轮请求期间流已结束或被新请求替换，丢弃这次旧结果。
      if (!current.stream) stopReconcile()
      return
    }

    const assistant = messages.find((message) => message.id === assistantMessageId)
    if (!assistant) {
      // 会话已在流进行中被删除，直接清理本地状态。
      stopReconcile()
      useChatStore.setState({ stream: null, pending: false })
      void current.refreshConversations()
      return
    }
    if (!TERMINAL_STATUSES.has(assistant.status)) return

    stopReconcile()
    const visible = messages.filter((message) => message.status !== 'streaming')
    useChatStore.setState(
      current.activeId === conversationId
        ? { messages: visible, stream: null, pending: false }
        : { stream: null, pending: false }
    )
    void current.refreshConversations()
  } catch {
    // IPC 短暂失败：只要仍处于 pending 就继续观察。
  } finally {
    reconcileInFlight = false
  }
}

/** 停止生成对账。 */
function stopGenerationReconcile(): void {
  if (generationReconcileTimer !== null) {
    clearInterval(generationReconcileTimer)
    generationReconcileTimer = null
  }
}

/** 启动生成对账，并重置“安静”计时。 */
function startGenerationReconcile(): void {
  stopGenerationReconcile()
  lastGenerationEventAt = Date.now()
  generationReconcileTimer = setInterval(
    () => void reconcileGeneration(),
    RECONCILE_INTERVAL_MS
  )
}

/**
 * 与聊天相同的兜底机制，以助手占位消息的落库状态为准。
 *
 * 生成任务在侧车异步执行，进度推送同样可能丢失。
 */
async function reconcileGeneration(): Promise<void> {
  if (generationReconcileInFlight) return
  const snapshot = useChatStore.getState()
  const generation = snapshot.generation
  if (!generation || !snapshot.pending) {
    stopGenerationReconcile()
    return
  }
  if (!generation.assistantMessageId) return
  if (Date.now() - lastGenerationEventAt < STREAM_IDLE_MS) return
  lastGenerationEventAt = Date.now()

  const { requestId, conversationId, assistantMessageId } = generation
  generationReconcileInFlight = true
  try {
    const messages = await window.api.conversations.messages(conversationId)
    const current = useChatStore.getState()
    if (current.generation?.requestId !== requestId) {
      if (!current.generation) stopGenerationReconcile()
      return
    }
    const assistant = messages.find((message) => message.id === assistantMessageId)
    if (!assistant) {
      stopGenerationReconcile()
      useChatStore.setState({ generation: null, pending: false })
      void current.refreshConversations()
      return
    }
    if (!TERMINAL_STATUSES.has(assistant.status)) return

    stopGenerationReconcile()
    const visible = messages.filter((message) => message.status !== 'streaming')
    useChatStore.setState(
      current.activeId === conversationId
        ? { messages: visible, generation: null, pending: false }
        : { generation: null, pending: false }
    )
    void current.refreshConversations()
  } catch {
    // IPC 短暂失败：任务仍在 pending 时继续等待。
  } finally {
    generationReconcileInFlight = false
  }
}

/**
 * 选择当前可用的供应商。
 *
 * 优先级：用户指定的供应商（有聊天模型或尚未拉取列表）→ 第一个有聊天模型的
 * 供应商 → 用户指定的供应商 → 第一个仅有密钥的供应商。这样可以避免默认落到
 * 只提供生成/嵌入模型的供应商上。
 */
function pickProvider(
  providers: ProviderInfo[],
  preferredId: string | null
): ProviderInfo | null {
  const preferred = providers.find((provider) => provider.id === preferredId && provider.hasKey)
  const hasChatModel = (provider: ProviderInfo): boolean =>
    provider.models.some((model) => isChatModel(model))

  if (preferred && (preferred.models.length === 0 || hasChatModel(preferred))) {
    return preferred
  }
  return (
    providers.find((provider) => provider.hasKey && hasChatModel(provider)) ??
    preferred ??
    providers.find((provider) => provider.hasKey) ??
    null
  )
}

/** 附件类型的中文名，用于错误提示。 */
const ATTACHMENT_KIND_LABEL: Record<AttachmentKind, string> = {
  image: '图片',
  document: '文档',
  video: '视频'
}

/** 生成“当前模型不支持某类附件”的提示文案。 */
function incompatibleAttachmentMessage(
  kinds: AttachmentKind[],
  model: string | undefined
): string {
  const label = kinds.map((kind) => ATTACHMENT_KIND_LABEL[kind]).join('和')
  return `当前模型 ${model ?? ''} 不支持${label}输入，请先切换支持该能力的模型`
}

/**
 * 为供应商挑选模型。
 *
 * 保留用户保存的选择；开启 `autoLatestModel` 时，在安全条件满足的情况下
 * 升级到供应商列表中的更新版本。自定义 ID 不在列表中时原样保留，因为
 * 中转服务经常提供 `/models` 未收录的模型。
 */
function pickModel(provider: ProviderInfo, preferredId: string | null): string | null {
  const app = useAppStore.getState()
  const saved =
    provider.id === preferredId && app.settings.defaultProviderId === provider.id
      ? app.settings.defaultModel
      : null
  return (
    pickPreferredModelId(provider, saved, app.settings.autoLatestModel) ??
    provider.models.find((model) => isChatModel(model))?.id ??
    null
  )
}

export const useChatStore = create<ChatState>()((set, get) => ({
  initialized: false,
  conversations: [],
  activeId: null,
  messages: [],
  stream: null,
  pending: false,
  loadingMessages: false,
  picking: false,
  tray: [],
  draft: '',
  composerMode: 'chat',
  composerOptions: {},
  generation: null,

  // 首次进入时加载会话列表并自动打开最近一个会话；重复调用共享同一 Promise。
  initialize: () => {
    initPromise ??= (async () => {
      try {
        const conversations = await window.api.conversations.list()
        set({ conversations })
        const first = conversations[0]
        if (first) await get().selectConversation(first.id)
      } catch (error) {
        useAppStore.getState().notify('error', errorMessage(error))
      } finally {
        set({ initialized: true })
      }
    })()
    return initPromise
  },

  // 更新输入框草稿（受控组件）。
  setDraft: (text) => set({ draft: text }),

  // 切换输入区模式：对话 / 图片生成 / 视频生成。
  setComposerMode: (mode) => set({ composerMode: mode }),

  // 更新本次会话的参数覆盖；undefined 表示清除该项并回到“跟随设置”。
  setComposerOptions: (patch) => {
    set((state) => {
      const next: ChatOptions = { ...state.composerOptions }
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) {
          delete next[key as keyof ChatOptions]
        } else {
          // 逐键写入，避免把不同字段的联合类型收窄成 never。
          ;(next as Record<string, unknown>)[key] = value
        }
      }
      return { composerOptions: next }
    })
  },

  // 打开会话并加载其消息；切换会话时清空生成模式与待发送附件。
  selectConversation: async (id) => {
    // 附件属于会话，且生成模式下不显示附件栏；切换会话时一并重置，
    // 避免留下无法继续使用的输入区。
    const changed = get().activeId !== id
    set({
      activeId: id,
      messages: [],
      loadingMessages: true,
      ...(changed ? { composerMode: 'chat' as ComposerMode, tray: [] } : {})
    })
    try {
      const messages = await window.api.conversations.messages(id)
      if (get().activeId !== id) return
      set({ messages: messages.filter((message) => message.status !== 'streaming') })
    } catch (error) {
      useAppStore.getState().notify('error', errorMessage(error))
    } finally {
      if (get().activeId === id) set({ loadingMessages: false })
    }
  },

  // 用当前首选供应商/模型新建会话；无可用配置时提示并跳转供应商页。
  createConversation: async () => {
    const app = useAppStore.getState()
    const provider = pickProvider(app.providers, app.settings.defaultProviderId)
    if (!provider) {
      app.notify('error', '请先在「供应商」中完成配置并选择模型')
      app.setView('providers')
      return null
    }
    const model = pickModel(provider, app.settings.defaultProviderId)
    if (!model) {
      app.notify('error', `请先在「供应商」中完成 ${provider.label} 的配置并指定模型 ID`)
      app.setView('providers')
      return null
    }
    try {
      const conversation = await window.api.conversations.create({
        providerId: provider.id,
        model
      })
      set((state) => ({
        conversations: [conversation, ...state.conversations],
        activeId: conversation.id,
        messages: [],
        composerMode: 'chat',
        tray: []
      }))
      void app.saveSettings({ defaultProviderId: provider.id, defaultModel: model })
      return conversation
    } catch (error) {
      app.notify('error', errorMessage(error))
      return null
    }
  },

  // 返回当前会话；没有打开任何会话时按需新建一个。
  ensureConversation: async () => {
    const { activeId, conversations } = get()
    const active = conversations.find((conversation) => conversation.id === activeId)
    if (active) return active
    return get().createConversation()
  },

  // 删除会话：先取消该会话上仍在进行的流/生成，再删除并切到下一个会话。
  deleteConversation: async (id) => {
    const app = useAppStore.getState()
    try {
      const stream = get().stream
      if (stream?.conversationId === id) {
        stopReconcile()
        await window.api.chat.cancel(stream.requestId).catch(() => undefined)
      }
      const generation = get().generation
      if (generation?.conversationId === id) {
        stopGenerationReconcile()
        await window.api.generation.cancel(generation.requestId).catch(() => undefined)
      }
      await window.api.conversations.remove(id)
      const remaining = get().conversations.filter((conversation) => conversation.id !== id)
      set({ conversations: remaining })
      if (
        stream?.conversationId === id &&
        get().stream?.requestId === stream.requestId
      ) {
        // 数据行已被级联删除：即使被删会话不是当前可见会话，
        // 也要停止等待这条流。
        set({ stream: null, pending: false })
      }
      if (generation?.conversationId === id && get().generation?.requestId === generation.requestId) {
        set({ generation: null, pending: false })
      }
      if (get().activeId === id) {
        set({
          activeId: null,
          messages: [],
          stream: null,
          generation: null,
          pending: false
        })
        const next = remaining[0]
        if (next) await get().selectConversation(next.id)
      }
    } catch (error) {
      app.notify('error', errorMessage(error))
    }
  },

  // 重命名会话；空白标题视为取消，不发起请求。
  renameConversation: async (id, title) => {
    const clean = title.trim()
    if (!clean) return
    const app = useAppStore.getState()
    try {
      await window.api.conversations.rename({ id, title: clean })
      set((state) => ({
        conversations: state.conversations.map((conversation) =>
          conversation.id === id ? { ...conversation, title: clean } : conversation
        )
      }))
    } catch (error) {
      app.notify('error', errorMessage(error))
    }
  },

  // 切换会话使用的供应商与模型，并把选择写回全局默认设置。
  setModel: async (providerId, model, conversationId) => {
    const id = conversationId ?? get().activeId
    const trimmed = model.trim()
    if (!id || !trimmed) return false
    const app = useAppStore.getState()
    const previous = get().conversations.find((conversation) => conversation.id === id)
    if (!previous) {
      // 会话尚未进入本地列表（极少见）：仍然落库，但不做乐观更新/回滚。
      return queueModelWrite(async () => {
        try {
          await window.api.conversations.setModel({ id, providerId, model: trimmed })
          return true
        } catch (error) {
          app.notify('error', errorMessage(error))
          return false
        }
      })
    }

    const seq = (modelWriteSeq.get(id) ?? 0) + 1
    modelWriteSeq.set(id, seq)

    // 乐观更新：顶栏与 send/regenerate/startGeneration 立即看到新选择，
    // 不必等待 IPC 往返。失败时再按序号回滚。
    set((state) => ({
      conversations: state.conversations.map((conversation) =>
        conversation.id === id
          ? {
              ...conversation,
              providerId,
              model: trimmed,
              updatedAt: new Date().toISOString()
            }
          : conversation
      )
    }))

    return queueModelWrite(async () => {
      try {
        await window.api.conversations.setModel({ id, providerId, model: trimmed })
        // 只有最新一次写入才更新全局默认，避免并发 saveSettings 失败时
        // 把用户之后的新选择回滚掉。
        if (modelWriteSeq.get(id) === seq) {
          void app.saveSettings({ defaultProviderId: providerId, defaultModel: trimmed })
        }
        return true
      } catch (error) {
        if (modelWriteSeq.get(id) === seq) {
          // 比较 provider 与 model 两者：切换供应商但模型名相同时也能识别。
          set((state) => ({
            conversations: state.conversations.map((conversation) =>
              conversation.id === id &&
              conversation.providerId === providerId &&
              conversation.model === trimmed
                ? {
                    ...conversation,
                    providerId: previous.providerId,
                    model: previous.model,
                    updatedAt: previous.updatedAt
                  }
                : conversation
            )
          }))
          app.notify('error', errorMessage(error))
        }
        return false
      }
    })
  },

  // 设置会话启用的技能；乐观更新并串行落库，发送前会等待该链。
  setConversationSkills: async (conversationId, skillIds) => {
    const app = useAppStore.getState()
    const previous =
      get().conversations.find((item) => item.id === conversationId)?.skillIds ?? null
    set((state) => ({
      conversations: state.conversations.map((item) =>
        item.id === conversationId ? { ...item, skillIds } : item
      )
    }))
    skillWriteTail = skillWriteTail
      .then(async () => {
        try {
          await window.api.conversations.setSkills({ conversationId, skillIds })
        } catch (error) {
          set((state) => ({
            conversations: state.conversations.map((item) =>
              item.id === conversationId ? { ...item, skillIds: previous } : item
            )
          }))
          app.notify('error', errorMessage(error))
        }
      })
      .catch(() => undefined)
    await skillWriteTail
  },

  // 发送消息：校验会话/供应商/附件能力后启动流式请求。
  send: async (content, attachmentIds) => {
    const app = useAppStore.getState()
    if (get().pending || turnStartInFlight) return
    const text = content.trim()
    const ids = attachmentIds ?? get().tray.map((attachment) => attachment.id)
    if (!text && ids.length === 0) return
    // 先快照参数，避免等待会话/上传期间用户改动输入区导致前后不一致。
    const composerOptions = get().composerOptions

    // 等待输入区刚发起的模型切换落库，避免用过期的 conversation.model。
    // 这里也是唯一的提前 await，置同步锁防止双击产生两次请求。
    let conversation: Conversation | null = null
    turnStartInFlight = true
    try {
      if (!(await awaitModelWrite())) return
      // 技能选择也要先落库：主进程从会话记录解析本轮生效技能。
      await skillWriteTail
      conversation = await get().ensureConversation()
    } finally {
      turnStartInFlight = false
    }
    if (!conversation) return
    if (!conversation.model) {
      app.notify('error', '请先选择模型')
      return
    }
    const provider = app.providers.find((item) => item.id === conversation.providerId)
    if (!provider?.hasKey) {
      app.notify('error', '该会话使用的供应商尚未完成配置')
      app.setView('providers')
      return
    }

    // 附件能力的最后一道校验：输入区虽然会提前提示，但粘贴、快捷键和重试
    // 都会走到这里；侧车端还会再校验一次。
    const model = provider.models.find((item) => item.id === conversation.model)
    const staged = get().tray.filter((attachment) => ids.includes(attachment.id))
    const blocked = unsupportedAttachmentKinds(staged, model?.capabilities, {
      // 配置了图片识别工具时，纯文本模型也能发送图片（侧车负责转写）。
      imageFallback: Boolean(
        app.settings.visionToolProviderId && app.settings.visionToolModel
      )
    })
    if (blocked.length > 0) {
      app.notify('error', incompatibleAttachmentMessage(blocked, conversation.model))
      return
    }

    const requestId = crypto.randomUUID()
    set({
      pending: true,
      draft: '',
      tray: [],
      stream: {
        requestId,
        conversationId: conversation.id,
        content: '',
        reasoning: '',
        toolRuns: []
      }
    })

    try {
      const result = await window.api.chat.send({
        requestId,
        conversationId: conversation.id,
        providerId: conversation.providerId,
        model: conversation.model,
        content: text,
        attachmentIds: ids,
        // 只有用户显式调过参数才发送；否则由主进程按设置默认值合并。
        ...(Object.keys(composerOptions).length > 0
          ? { options: composerOptions }
          : {})
      })
      // invoke 返回之前流可能已经结束；只有本次请求仍是当前流时才启动看门狗。
      const current = get().stream
      if (current?.requestId === requestId) {
        set({ stream: { ...current, assistantMessageId: result.assistantMessageId } })
        startReconcile()
      }
      await get().reloadMessages()
      await get().refreshConversations()
    } catch (error) {
      stopReconcile()
      set({ stream: null, pending: false })
      app.notify('error', errorMessage(error))
    }
  },

  // 重试失败消息：原地重新生成失败的助手回复，避免复制用户轮次。
  retry: async (message) => {
    // 重试按钮挂在失败的助手消息上；需要向前找到它对应的那条用户消息。
    const list = get().messages
    const index = list.findIndex((item) => item.id === message.id)
    const source = list
      .slice(0, index === -1 ? list.length : index)
      .reverse()
      .find((item) => item.role === 'user')
    if (!source) {
      useAppStore.getState().notify('error', '找不到可重试的用户消息')
      return
    }
    // `send` 只能看到输入区里的附件，因此重放消息自带的附件也要先做同样的
    // 能力校验，避免把附件发给纯文本模型。
    const app = useAppStore.getState()
    const conversation = get().conversations.find(
      (item) => item.id === source.conversationId
    )
    const provider = app.providers.find((item) => item.id === conversation?.providerId)
    const model = provider?.models.find((item) => item.id === conversation?.model)
    const blocked = unsupportedAttachmentKinds(source.attachments, model?.capabilities, {
      imageFallback: Boolean(
        app.settings.visionToolProviderId && app.settings.visionToolModel
      )
    })
    if (blocked.length > 0) {
      app.notify('error', incompatibleAttachmentMessage(blocked, conversation?.model))
      return
    }
    // 原地重新生成失败的助手回复：若改用 send()，主进程会新建一条用户
    // 消息，历史里就会出现两条相同的 user 消息（以及重复附件）。
    if (list[list.length - 1]?.id !== message.id) {
      app.notify('info', '只能重试最后一条失败回复')
      return
    }
    await get().regenerate(message)
  },

  // 点击“换模型重试”标签：先切换会话模型，再重放失败的那一轮。
  retryWithModel: async (message, modelId) => {
    // 仅当该消息仍属于当前可见会话且没有正在进行的流时才执行，
    // 避免一次延迟的点击作用到别处。
    if (modelRetryInFlight || get().pending) return
    const conversation = get().conversations.find((item) => item.id === message.conversationId)
    if (!conversation || get().activeId !== conversation.id) return

    modelRetryInFlight = true
    try {
      const updated = await get().setModel(conversation.providerId, modelId, conversation.id)
      if (!updated) return
      await get().retry(message)
    } finally {
      modelRetryInFlight = false
    }
  },

  // 重新生成最后一条助手回复；旧回复先乐观移除，失败时再重新载入恢复。
  regenerate: async (message) => {
    const app = useAppStore.getState()
    if (get().pending || turnStartInFlight) return
    const composerOptions = get().composerOptions
    const list = get().messages
    const isLast = list.length > 0 && list[list.length - 1]?.id === message.id
    if (
      message.role !== 'assistant' ||
      !isLast ||
      message.conversationId !== get().activeId ||
      message.status === 'streaming'
    ) {
      app.notify('info', '只能刷新最后一条回复')
      return
    }
    // 主进程的 regenerate 从数据库行读取模型；必须先等输入区的模型切换落库，
    // 再取会话快照，否则会重新生成到旧模型上。
    turnStartInFlight = true
    try {
      if (!(await awaitModelWrite())) return
      // 与发送一致：先让技能选择落库，主进程才能解析本轮技能。
      await skillWriteTail
    } finally {
      turnStartInFlight = false
    }
    const conversation = get().conversations.find(
      (item) => item.id === message.conversationId
    )
    if (!conversation?.model) {
      app.notify('error', '请先选择模型')
      return
    }
    const provider = app.providers.find((item) => item.id === conversation.providerId)
    if (!provider?.hasKey) {
      app.notify('error', '该会话使用的供应商尚未完成配置')
      app.setView('providers')
      return
    }

    const requestId = crypto.randomUUID()
    useSpeechStore.getState().stop()
    set({
      pending: true,
      stream: {
        requestId,
        conversationId: conversation.id,
        assistantMessageId: message.id,
        content: '',
        reasoning: '',
        toolRuns: []
      },
      messages: list.filter((item) => item.id !== message.id)
    })

    try {
      const result = await window.api.chat.regenerate({
        requestId,
        conversationId: conversation.id,
        assistantMessageId: message.id,
        ...(Object.keys(composerOptions).length > 0
          ? { options: composerOptions }
          : {})
      })
      const current = get().stream
      if (current?.requestId === requestId) {
        set({ stream: { ...current, assistantMessageId: result.assistantMessageId } })
        startReconcile()
      }
      await get().reloadMessages()
      await get().refreshConversations()
    } catch (error) {
      stopReconcile()
      set({ stream: null, pending: false })
      app.notify('error', errorMessage(error))
      // 恢复被乐观移除的旧回复。
      await get().reloadMessages()
    }
  },

  // 点赞/点踩：先乐观更新 UI，写库失败时按序号回滚。
  setFeedback: async (message, feedback) => {
    if (message.role !== 'assistant') return
    const current = get().messages.find((item) => item.id === message.id)
    if (!current) return
    const next = toggleFeedback(current.feedback, feedback)
    const seq = (feedbackSeq.get(message.id) ?? 0) + 1
    feedbackSeq.set(message.id, seq)
    set((state) => ({
      messages: state.messages.map((item) =>
        item.id === message.id ? withFeedback(item, next) : item
      )
    }))
    try {
      await window.api.messages.setFeedback({ messageId: message.id, feedback: next })
    } catch (error) {
      // 只有最新一次点击可以回滚 UI；更早失败的请求不能撤销用户之后的选择。
      if (feedbackSeq.get(message.id) === seq) {
        set((state) => ({
          messages: state.messages.map((item) =>
            item.id === message.id ? withFeedback(item, current.feedback ?? null) : item
          )
        }))
      }
      useAppStore.getState().notify('error', errorMessage(error))
    }
  },

  // 取消当前聊天流；终态由主进程写入并通过推送/对账同步回来。
  cancel: async () => {
    const stream = get().stream
    if (!stream) return
    try {
      await window.api.chat.cancel(stream.requestId)
    } catch (error) {
      useAppStore.getState().notify('error', errorMessage(error))
    }
  },

  // 按输入区模式发起图片/视频生成任务（异步作业，进度通过推送与对账同步）。
  startGeneration: async (prompt, options) => {
    const app = useAppStore.getState()
    if (get().pending || turnStartInFlight) return
    const mode = get().composerMode
    if (mode === 'chat') return
    const text = prompt.trim()
    if (!text) return

    // 与聊天一致：先等待模型切换落库，再读取 generation 使用的模型。
    let conversation: Conversation | null = null
    turnStartInFlight = true
    try {
      if (!(await awaitModelWrite())) return
      conversation = await get().ensureConversation()
    } finally {
      turnStartInFlight = false
    }
    if (!conversation) return
    if (!conversation.model) {
      app.notify('error', '请先选择模型')
      return
    }
    const provider = app.providers.find((item) => item.id === conversation.providerId)
    if (!provider?.hasKey) {
      app.notify('error', '该会话使用的供应商尚未完成配置')
      app.setView('providers')
      return
    }

    const kind: GenerationKind = mode
    const requestId = crypto.randomUUID()
    lastGenerationEventAt = Date.now()
    set({
      pending: true,
      draft: '',
      generation: {
        requestId,
        conversationId: conversation.id,
        kind,
        status: 'queued',
        progress: 5,
        message: '排队中'
      }
    })

    try {
      const result = await window.api.generation.start({
        requestId,
        conversationId: conversation.id,
        providerId: conversation.providerId,
        model: conversation.model,
        kind,
        prompt: text,
        ...(options?.size ? { size: options.size } : {}),
        ...(kind === 'video' && options?.durationSeconds
          ? { durationSeconds: options.durationSeconds }
          : {})
      })
      const current = get().generation
      if (current?.requestId === requestId) {
        set({ generation: { ...current, assistantMessageId: result.assistantMessageId } })
        startGenerationReconcile()
      }
      await get().reloadMessages()
      await get().refreshConversations()
    } catch (error) {
      stopGenerationReconcile()
      if (get().generation?.requestId === requestId) {
        set({ generation: null, pending: false })
      }
      app.notify('error', errorMessage(error))
      await get().reloadMessages()
    }
  },

  // 重新生成失败的图片/视频：复用原助手消息与原始提示词。
  retryGeneration: async (message) => {
    const app = useAppStore.getState()
    if (get().pending) return
    const generation = message.generation
    if (!generation || message.role !== 'assistant') return
    if (message.status === 'streaming') return
    const conversation = get().conversations.find(
      (item) => item.id === message.conversationId
    )
    if (!conversation) return
    const provider = app.providers.find((item) => item.id === generation.providerId)
    if (!provider?.hasKey) {
      app.notify('error', '生成所用供应商尚未完成配置')
      app.setView('providers')
      return
    }

    const requestId = crypto.randomUUID()
    lastGenerationEventAt = Date.now()
    set({
      pending: true,
      generation: {
        requestId,
        conversationId: message.conversationId,
        assistantMessageId: message.id,
        kind: generation.kind,
        status: 'queued',
        progress: 5,
        message: '重新生成中'
      }
    })

    try {
      const result = await window.api.generation.retry({
        requestId,
        conversationId: message.conversationId,
        assistantMessageId: message.id
      })
      const current = get().generation
      if (current?.requestId === requestId) {
        set({ generation: { ...current, assistantMessageId: result.assistantMessageId } })
        startGenerationReconcile()
      }
      await get().reloadMessages()
      await get().refreshConversations()
    } catch (error) {
      stopGenerationReconcile()
      if (get().generation?.requestId === requestId) {
        set({ generation: null, pending: false })
      }
      app.notify('error', errorMessage(error))
      await get().reloadMessages()
    }
  },

  // 取消当前生成任务（侧车会尽力停止远端作业）。
  cancelGeneration: async () => {
    const generation = get().generation
    if (!generation) return
    try {
      await window.api.generation.cancel(generation.requestId)
    } catch (error) {
      useAppStore.getState().notify('error', errorMessage(error))
    }
  },

  // 处理主进程推来的生成进度；终态时清理本地任务并刷新消息。
  handleGenerationPush: (push) => {
    const generation = get().generation
    if (!generation || push.requestId !== generation.requestId) return
    lastGenerationEventAt = Date.now()
    const terminal =
      push.status === 'succeeded' ||
      push.status === 'failed' ||
      push.status === 'cancelled'
    if (!terminal) {
      set({
        generation: {
          ...generation,
          status: push.status,
          progress: push.progress,
          ...(push.message ? { message: push.message } : {}),
          ...(push.error ? { error: push.error } : {})
        }
      })
      return
    }

    stopGenerationReconcile()
    const conversationId = push.conversationId
    set({ generation: null, pending: false })
    if (get().activeId === conversationId) void get().reloadMessages()
    void get().refreshConversations()
  },

  // 通过系统文件选择器添加附件，并受每条消息的附件数量上限约束。
  pickAttachment: async (kind) => {
    const app = useAppStore.getState()
    if (get().picking) return
    const conversation = await get().ensureConversation()
    if (!conversation) return
    set({ picking: true })
    try {
      const metas = await window.api.attachments.pick({
        conversationId: conversation.id,
        kind,
        multiple: kind !== 'video'
      })
      if (metas.length === 0) return
      const room = LIMITS.maxAttachmentsPerMessage - get().tray.length
      if (room <= 0) {
        app.notify('info', `每条消息最多 ${LIMITS.maxAttachmentsPerMessage} 个附件`)
        return
      }
      set((state) => ({ tray: [...state.tray, ...metas.slice(0, room)] }))
      if (metas.length > room) {
        app.notify('info', `每条消息最多 ${LIMITS.maxAttachmentsPerMessage} 个附件`)
      }
    } catch (error) {
      app.notify('error', errorMessage(error))
    } finally {
      set({ picking: false })
    }
  },

  // 处理粘贴进来的文件：只接受图片/视频，逐个校验大小后上传到附件托盘。
  pasteAttachments: async (files) => {
    // 必须在第一个 await 之前占住守卫，否则第二次粘贴可能挤进来。
    if (get().picking) return
    set({ picking: true })
    try {
      const conversation = await get().ensureConversation()
      if (!conversation) return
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
        if (!media) {
          unsupported += 1
          continue
        }
        candidates.push({ file, media })
      }

      if (unsupported > 0) {
        notices.push(`已忽略 ${unsupported} 个不是图片或视频的文件`)
      }
      if (candidates.length === 0) {
        if (notices.length > 0) app.notify('info', notices.join('；'))
        else app.notify('info', '剪贴板中没有可用的图片或视频')
        return
      }

      // 能力不匹配不会阻止上传：托盘会显示警告，`send` 会在用户切换模型前
      // 拒绝发送这条消息。
      const usable = candidates

      const room = LIMITS.maxAttachmentsPerMessage - get().tray.length
      if (room <= 0) {
        notices.push(
          `每条消息最多 ${LIMITS.maxAttachmentsPerMessage} 个附件，已跳过 ${usable.length} 个文件`
        )
        app.notify('info', notices.join('；'))
        return
      }
      const selected = usable.slice(0, room)
      if (usable.length > room) {
        notices.push(
          `每条消息最多 ${LIMITS.maxAttachmentsPerMessage} 个附件，已跳过 ${usable.length - room} 个文件`
        )
      }

      for (const { file, media } of selected) {
        const maxBytes =
          media.kind === 'image' ? LIMITS.maxImageBytes : LIMITS.maxPastedVideoBytes
        const limitMb = Math.round(maxBytes / (1024 * 1024))
        if (file.size === 0) {
          errors.push(`文件「${media.name}」为空`)
          continue
        }
        if (file.size > maxBytes) {
          errors.push(`文件「${media.name}」超过 ${limitMb}MB 上限`)
          continue
        }
        try {
          const data = await file.arrayBuffer()
          const meta = await window.api.attachments.upload({
            conversationId: conversation.id,
            name: media.name,
            mime: media.mime,
            data
          })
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
    } catch (error) {
      useAppStore.getState().notify('error', errorMessage(error))
    } finally {
      set({ picking: false })
    }
  },

  // 从附件托盘移除一项（仅影响待发送列表，不删除已上传文件）。
  removeAttachment: (id) =>
    set((state) => ({ tray: state.tray.filter((attachment) => attachment.id !== id) })),

  // 处理聊天流推送：把增量事件合入本地流状态，`done` 时结束并刷新持久化数据。
  handlePush: (push) => {
    const stream = get().stream
    if (!stream || push.requestId !== stream.requestId) return
    lastStreamEventAt = Date.now()
    const event = push.event
    switch (event.type) {
      case 'text-delta':
        set({ stream: { ...stream, content: stream.content + event.text } })
        break
      case 'reasoning-delta':
        set({ stream: { ...stream, reasoning: stream.reasoning + event.text } })
        break
      case 'tool-call':
        set({
          stream: {
            ...stream,
            toolRuns: [
              ...stream.toolRuns,
              {
                ...(event.call.id ? { callId: event.call.id } : {}),
                name: event.call.name,
                arguments: event.call.arguments,
                status: 'running',
                progress: 0
              }
            ]
          }
        })
        break
      case 'generation-progress':
        set({
          stream: {
            ...stream,
            toolRuns: updateToolRun(stream.toolRuns, event.callId, (run) => ({
              ...run,
              status: event.status,
              progress: Math.max(run.progress, event.progress),
              ...(event.message ? { message: event.message } : {})
            }))
          }
        })
        break
      case 'vision-status':
        set({
          stream: {
            ...stream,
            vision: {
              status: event.status,
              completed: event.completed,
              total: event.total,
              ...(event.message ? { message: event.message } : {})
            }
          }
        })
        break
      case 'generation-result':
        set({
          stream: {
            ...stream,
            toolRuns: updateToolRun(stream.toolRuns, event.callId, (run) => ({
              ...run,
              status: event.attachment ? 'succeeded' : 'failed',
              progress: event.attachment ? 100 : run.progress,
              ...(event.attachment ? { attachment: event.attachment } : {}),
              ...(event.error ? { error: event.error.message } : {})
            }))
          }
        })
        break
      case 'usage':
        set({
          stream: {
            ...stream,
            usage: { inputTokens: event.inputTokens, outputTokens: event.outputTokens }
          }
        })
        break
      case 'error':
        set({
          stream: {
            ...stream,
            error: event.message,
            usage: stream.usage
          }
        })
        break
      case 'done': {
        stopReconcile()
        const finished = get().stream
        set({ stream: null, pending: false })
        if (finished && get().activeId === finished.conversationId) {
          void get().reloadMessages()
        }
        void get().refreshConversations()
        break
      }
      default:
        break
    }
  },

  // 重新读取当前会话的消息，过滤掉仍标记为 streaming 的残留行。
  reloadMessages: async () => {
    const id = get().activeId
    if (!id) return
    try {
      const messages = await window.api.conversations.messages(id)
      if (get().activeId === id) {
        set({ messages: messages.filter((message) => message.status !== 'streaming') })
      }
    } catch (error) {
      console.warn('无法加载消息', errorMessage(error))
    }
  },

  // 重新读取会话列表（标题、模型、更新时间）。
  refreshConversations: async () => {
    try {
      const conversations = await window.api.conversations.list()
      set({ conversations })
    } catch (error) {
      console.warn('无法加载会话', errorMessage(error))
    }
  }
}))

// 通过稳定的监听模块绑定：热更新后新 store 实例接管，不会残留失效的监听器。
setStreamHandler((push) => useChatStore.getState().handlePush(push))
setGenerationHandler((push) => useChatStore.getState().handleGenerationPush(push))
