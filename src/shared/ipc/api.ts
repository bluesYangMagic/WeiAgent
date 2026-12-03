/**
 * 预加载脚本暴露给渲染进程的 API 契约。
 *
 * 渲染进程只能通过 `window.weiagent` 调用这些方法；它不直接接触网络、
 * 文件系统或密钥。返回 Promise 的调用都是跨进程请求，`on*` 订阅返回取消函数。
 */
import type { AttachmentKind, AttachmentMeta } from '../domain/attachment'
import type { CanvasAsset } from '../domain/canvas'
import type {
  ChatRegenerateRequest,
  ChatRegenerateResult,
  ChatSendRequest,
  ChatSendResult
} from '../domain/chat'
import type { Conversation } from '../domain/conversation'
import type {
  GenerationProgressPush,
  GenerationRetryRequest,
  GenerationStartRequest,
  GenerationStartResult
} from '../domain/generation'
import type { Message, MessageFeedback } from '../domain/message'
import type {
  Capability,
  ModelInfo,
  ProviderInfo,
  ProviderTestResult
} from '../domain/provider'
import type { AppSettings } from '../domain/settings'
import type { Skill, SkillChangedPush, SkillSaveInput } from '../domain/skill'
import type { CanvasZoomAction } from '../lib/zoom'
import type { SidecarStatusPush, StreamPush } from '../domain/stream'
import type {
  CodeFileNode,
  CodeOutputPush,
  CodeChatStreamPush,
  GeneratedCode,
  PreviewResult,
  WorkspaceCanvasPush,
  WorkspaceExportInput,
  WorkspaceExportResult,
  WorkspaceKind,
  WorkspaceMessage,
  WorkspaceMode,
  WorkspaceRecord,
  WorkspaceStreamPush,
  WorkspaceSummary
} from '../domain/workspace'

/** 保存供应商 Key 的输入；`apiKey` 只会进入主进程的加密存储。 */
export interface ProviderKeyInput {
  /** 供应商 ID。 */
  providerId: string
  /** 明文 Key；仅在本次 IPC 调用中存在，不会回传渲染进程。 */
  apiKey: string
  /** 自定义 Base URL；空字符串表示重置为默认地址。 */
  baseUrl?: string
  /** 可选：保存后立即验证的模型 ID。 */
  model?: string
}

/** 测试供应商连通性的输入；`apiKey` 可选，未提供时使用已保存的 Key。 */
export interface ProviderTestInput {
  /** 供应商 ID。 */
  providerId: string
  /** 临时 Key，用于“先测试再保存”的场景。 */
  apiKey?: string
  /** 自定义 Base URL。 */
  baseUrl?: string
  /** 要验证的模型 ID。 */
  model?: string
}

/** 打开原生文件选择器并上传的输入。 */
export interface AttachmentPickInput {
  /** 目标会话 ID。 */
  conversationId: string
  /** 允许选择的附件类别。 */
  kind: AttachmentKind
  /** 是否允许多选。 */
  multiple?: boolean
}

/** 上传剪贴板/拖拽数据的输入。 */
export interface AttachmentUploadInput {
  /** 目标会话 ID。 */
  conversationId: string
  /** 文件名。 */
  name: string
  /** MIME 类型；空字符串时由主进程按扩展名推断。 */
  mime: string
  /** 文件字节；粘贴通道只接受图片/视频。 */
  data: ArrayBuffer | Uint8Array
}

/** 设置消息反馈的输入。 */
export interface MessageFeedbackInput {
  /** 消息 ID。 */
  messageId: string
  /** `null` 表示取消反馈。 */
  feedback: MessageFeedback | null
}

/** 手动覆盖模型能力的输入。 */
export interface ProviderCapabilitiesInput {
  /** 供应商 ID。 */
  providerId: string
  /** 模型 ID。 */
  modelId: string
  /** 完整的能力标签列表（替换而非合并）。 */
  capabilities: Capability[]
}

/** “另存为”结果。 */
export interface SaveMediaResult {
  /** 用户是否确认保存。 */
  saved: boolean
  /** 保存后的绝对路径；取消时缺省。 */
  path?: string
}

/** “保存代码/文本”结果。 */
export interface SaveTextResult {
  /** 用户是否确认保存。 */
  saved: boolean
  /** 保存后的绝对路径；取消时缺省。 */
  path?: string
}

/** 设置增量更新；未出现的字段保持不变。 */
export type SettingsPatch = Partial<AppSettings>

/**
 * 渲染进程可见的全部 IPC 能力。
 *
 * 每个子对象对应 `CHANNELS` 中的一组通道，命名与主进程处理器一一对应。
 */
export interface WeiAgentApi {
  /** 应用级操作与侧车状态。 */
  app: {
    /** 当前平台标识（如 `darwin`）。 */
    platform: () => Promise<string>
    /** 主动查询侧车状态。 */
    getStatus: () => Promise<SidecarStatusPush>
    /** 通过系统剪贴板复制文本。 */
    copyText: (text: string) => Promise<void>
    /** 将生成媒体另存到用户选择的位置。 */
    saveMedia: (attachmentId: string) => Promise<SaveMediaResult>
    /** 将代码/文本另存为 UTF-8 文件；路径由系统保存框选择。 */
    saveText: (input: {
      content: string
      suggestedName: string
    }) => Promise<SaveTextResult>
    /** 设置当前窗口的界面缩放因子，返回最终生效值。 */
    setZoom: (scale: number) => Promise<number>
    /** 订阅缩放变化（快捷键/其他窗口操作），返回取消函数。 */
    onZoom: (cb: (scale: number) => void) => () => void
    /** 画布聚焦时把 Cmd/Ctrl 缩放快捷键转发给画布，而不是调整应用 UI。 */
    setCanvasZoomCapture: (active: boolean) => Promise<void>
    /** 订阅主进程转发的画布缩放动作，返回取消函数。 */
    onCanvasZoomShortcut: (
      cb: (payload: { action: CanvasZoomAction }) => void
    ) => () => void
    /** 订阅侧车状态变化，返回取消函数。 */
    onStatus: (cb: (status: SidecarStatusPush) => void) => () => void
  }
  /** 聊天流式请求。 */
  chat: {
    /** 发送消息；流式内容通过 `onStream` 推送。 */
    send: (request: ChatSendRequest) => Promise<ChatSendResult>
    /** 重新生成指定助手消息。 */
    regenerate: (request: ChatRegenerateRequest) => Promise<ChatRegenerateResult>
    /** 取消进行中的请求。 */
    cancel: (requestId: string) => Promise<void>
    /** 订阅流式事件，返回取消函数。 */
    onStream: (cb: (push: StreamPush) => void) => () => void
  }
  /** 图片/视频生成。 */
  generation: {
    /** 启动生成任务。 */
    start: (request: GenerationStartRequest) => Promise<GenerationStartResult>
    /** 重试失败的生成任务。 */
    retry: (request: GenerationRetryRequest) => Promise<GenerationStartResult>
    /** 取消生成任务。 */
    cancel: (requestId: string) => Promise<void>
    /** 订阅生成进度，返回取消函数。 */
    onProgress: (cb: (push: GenerationProgressPush) => void) => () => void
  }
  /** 会话管理。 */
  conversations: {
    /** 列出全部会话。 */
    list: () => Promise<Conversation[]>
    /** 新建会话。 */
    create: (input: { providerId: string; model: string; title?: string }) => Promise<Conversation>
    /** 重命名会话。 */
    rename: (input: { id: string; title: string }) => Promise<void>
    /** 删除会话及其消息与附件。 */
    remove: (id: string) => Promise<void>
    /** 读取会话内的全部消息。 */
    messages: (id: string) => Promise<Message[]>
    /** 切换会话使用的供应商与模型。 */
    setModel: (input: { id: string; providerId: string; model: string }) => Promise<void>
    /** 设置会话启用的技能；null 表示恢复默认。 */
    setSkills: (input: {
      conversationId: string
      skillIds: string[] | null
    }) => Promise<void>
  }
  /** 供应商配置。 */
  providers: {
    /** 列出供应商及其配置状态。 */
    list: () => Promise<ProviderInfo[]>
    /** 测试连通性（不保存 Key）。 */
    test: (input: ProviderTestInput) => Promise<ProviderTestResult>
    /** 加密保存 Key 并验证。 */
    setKey: (input: ProviderKeyInput) => Promise<ProviderTestResult>
    /** 删除已保存的 Key。 */
    deleteKey: (providerId: string) => Promise<void>
    /** 重新拉取模型列表。 */
    refreshModels: (providerId: string) => Promise<ModelInfo[]>
    /** 手动设置模型能力。 */
    setCapabilities: (input: ProviderCapabilitiesInput) => Promise<ModelInfo>
  }
  /** 消息操作。 */
  messages: {
    /** 设置点赞/点踩。 */
    setFeedback: (input: MessageFeedbackInput) => Promise<void>
  }
  /** 附件上传。 */
  attachments: {
    /** 通过原生文件选择器上传。 */
    pick: (input: AttachmentPickInput) => Promise<AttachmentMeta[]>
    /** 上传粘贴或拖拽的数据。 */
    upload: (input: AttachmentUploadInput) => Promise<AttachmentMeta>
  }
  /** 设置读写。 */
  settings: {
    /** 读取全部设置。 */
    get: () => Promise<AppSettings>
    /** 增量更新设置并返回合并后的完整设置。 */
    set: (patch: SettingsPatch) => Promise<AppSettings>
  }
  /** AI 技能。 */
  skills: {
    /** 全部技能（最近更新在前）。 */
    list: () => Promise<Skill[]>
    /** 新建或更新技能。 */
    save: (input: SkillSaveInput) => Promise<Skill>
    /** 删除技能。 */
    remove: (input: { id: string }) => Promise<void>
    /** 设置默认启用。 */
    setDefault: (input: { id: string; enabled: boolean }) => Promise<Skill>
    /** 订阅技能变更（AI 保存后刷新技能条）。 */
    onChanged: (handler: (push: SkillChangedPush) => void) => () => void
  }
  /** 设计与编码工作台。 */
  workspace: {
    /** 工作区列表；可按类型过滤。 */
    list: (input?: { kind?: WorkspaceKind }) => Promise<WorkspaceSummary[]>
    /** 读取完整工作区。 */
    get: (input: { workspaceId: string }) => Promise<WorkspaceRecord | null>
    /** 新建工作区。 */
    create: (input: {
      title?: string
      kind?: WorkspaceKind
      width?: number
      height?: number
      providerId?: string | null
      model?: string | null
    }) => Promise<WorkspaceRecord>
    /** 重命名。 */
    rename: (input: { workspaceId: string; title: string }) => Promise<void>
    /** 删除。 */
    remove: (input: { workspaceId: string }) => Promise<void>
    /** 保存画布（乐观锁）。 */
    saveCanvas: (input: {
      workspaceId: string
      canvas: unknown
      baseRevision: number
    }) => Promise<{ revision: number }>
    /** 设置工作区模型。 */
    setModel: (input: {
      workspaceId: string
      providerId: string | null
      model: string | null
    }) => Promise<void>
    /** 切换对话模式（plan / auto）。 */
    setMode: (input: { workspaceId: string; mode: WorkspaceMode }) => Promise<void>
    /** 设置工作区启用的技能；null 恢复默认。 */
    setSkills: (input: {
      workspaceId: string
      skillIds: string[] | null
    }) => Promise<void>
    /** 导出画布或选区为 PNG/JPG。 */
    exportCanvas: (input: WorkspaceExportInput) => Promise<WorkspaceExportResult>
    /** 对话记录。 */
    messages: (input: { workspaceId: string }) => Promise<WorkspaceMessage[]>
    /** 导入画布图片。 */
    uploadAsset: (input: { workspaceId: string }) => Promise<CanvasAsset[]>
    /** 选择一张参考图（不自动加入画布）。 */
    pickReference: (input: { workspaceId: string }) => Promise<CanvasAsset | null>
    /** 选择图片附件（多选，仅登记为待发送附件）。 */
    pickAttachments: (input: { workspaceId: string }) => Promise<AttachmentMeta[]>
    /** 上传粘贴的图片附件。 */
    uploadAttachment: (input: {
      workspaceId: string
      name: string
      mime?: string
      data: Uint8Array | ArrayBuffer
    }) => Promise<AttachmentMeta>
    /** 发起工作区对话。 */
    send: (input: {
      workspaceId: string
      content: string
      baseRevision: number
      mode?: WorkspaceMode
      referenceAssetId?: string | null
      attachmentIds?: string[]
    }) => Promise<{ runId: string }>
    /** 取消。 */
    cancel: (input: { runId: string }) => Promise<void>
    /** 订阅对话流。 */
    onStream: (handler: (push: WorkspaceStreamPush) => void) => () => void
    /** 订阅画布更新。 */
    onCanvas: (handler: (push: WorkspaceCanvasPush) => void) => () => void
  }
  /** 代码工作区。 */
  code: {
    /** 选择目录并返回根路径。 */
    pickRoot: (input: { workspaceId: string }) => Promise<{ rootPath: string | null }>
    /** 目录树。 */
    tree: (input: { workspaceId: string; path?: string }) => Promise<CodeFileNode[]>
    /** 读取文件。 */
    read: (input: { workspaceId: string; path: string }) => Promise<{
      path: string
      content: string
    }>
    /** 写入文件（需先经 Diff 确认）。 */
    write: (input: { workspaceId: string; path: string; content: string }) => Promise<void>
    /** 执行命令（主进程原生确认后运行）。 */
    run: (input: { workspaceId: string; command: string }) => Promise<
      { runId: string } | { cancelled: true }
    >
    /** 取消运行。 */
    cancelRun: (input: { runId: string }) => Promise<void>
    /** 订阅终端输出。 */
    onOutput: (handler: (push: CodeOutputPush) => void) => () => void
    /** 从画布生成代码（不落盘）。 */
    generate: (input: {
      workspaceId: string
      instructions?: string
      sourceWorkspaceId?: string
    }) => Promise<GeneratedCode>
    /** 预览 HTML 截图。 */
    preview: (input: {
      workspaceId: string
      path: string
      width?: number
      height?: number
    }) => Promise<PreviewResult>
    /** 与设计稿做视觉比对。 */
    compare: (input: {
      workspaceId: string
      path: string
      sourceWorkspaceId?: string
    }) => Promise<{
      text: string
      design: string
      preview: string
    }>
    /** 发起代码助手对话；流式事件通过 onChatStream 推送。 */
    chatSend: (input: {
      workspaceId: string
      content: string
      activePath?: string
      mode?: WorkspaceMode
    }) => Promise<{ runId: string }>
    /** 切换代码助手的计划/自动模式。 */
    chatSetMode: (input: {
      workspaceId: string
      mode: WorkspaceMode
    }) => Promise<void>
    /** 取消代码助手对话。 */
    chatCancel: (input: { runId: string }) => Promise<void>
    /** 代码助手历史（scope=code）。 */
    chatMessages: (input: { workspaceId: string }) => Promise<WorkspaceMessage[]>
    /** 订阅代码助手流。 */
    onChatStream: (
      handler: (push: CodeChatStreamPush) => void
    ) => () => void
  }
}
