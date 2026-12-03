/**
 * IPC 入参的 zod 校验契约。
 *
 * 主进程在处理器入口用这些 schema 校验渲染进程传入的数据；这是信任边界上的
 * 第一道防线，因此长度、枚举与互斥条件都在这里声明，不要在其他层重复放宽。
 */
import { z } from 'zod'
import {
  IMAGE_GENERATION_SIZES,
  LIMITS,
  SKILL_LIMITS,
  VIDEO_GENERATION_DURATIONS,
  VIDEO_GENERATION_SIZES
} from '../constants/limits'
import { ZOOM_MAX, ZOOM_MIN } from '../lib/zoom'

/** 通用 ID：非空且不超过 128 字符（UUID 或侧车生成的短 ID）。 */
const id = z.string().min(1).max(128)

/** 推理强度枚举：与领域类型 `ReasoningEffort` 保持一致。 */
export const reasoningEffortSchema = z.enum(['low', 'medium', 'high', 'max'])

/**
 * 单次请求的对话参数。
 *
 * 温度上限 2、输出上限 1,000,000 是跨供应商的安全边界；具体供应商是否支持
 * 由侧车在适配器内决定（不支持的参数会被省略，而不是在校验层拒绝）。
 */
export const chatOptionsSchema = z.object({
  systemPrompt: z.string().max(20_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(1_000_000).optional(),
  reasoningEffort: reasoningEffortSchema.optional()
})

/** 发送聊天消息：文本与附件至少提供一项。 */
export const chatSendSchema = z
  .object({
    requestId: id,
    conversationId: id,
    providerId: id,
    model: z.string().min(1).max(200),
    content: z.string().max(200_000),
    attachmentIds: z.array(id).max(LIMITS.maxAttachmentsPerMessage).default([]),
    options: chatOptionsSchema.optional()
  })
  .refine((v) => v.content.trim().length > 0 || v.attachmentIds.length > 0, {
    message: '消息内容或附件至少提供一项'
  })

/** 取消聊天请求。 */
export const chatCancelSchema = z.object({ requestId: id })

/** 重新生成助手消息；参数覆盖与发送共用同一套校验。 */
export const chatRegenerateSchema = z.object({
  requestId: id,
  conversationId: id,
  assistantMessageId: id,
  options: chatOptionsSchema.optional()
})

/** 设置点赞/点踩；`null` 表示取消。 */
export const messageFeedbackSchema = z.object({
  messageId: id,
  feedback: z.enum(['like', 'dislike']).nullable()
})

/**
 * 发起生成任务。
 *
 * 图片与视频的尺寸/时长取值范围不同，因此用 `superRefine` 按 `kind` 分支校验，
 * 而不是把所有组合做成枚举。
 */
export const generationStartSchema = z
  .object({
    requestId: id,
    conversationId: id,
    providerId: id,
    model: z.string().trim().min(1).max(200),
    kind: z.enum(['image', 'video']),
    prompt: z.string().trim().min(1).max(LIMITS.maxGenerationPrompt),
    size: z.string().max(32).optional(),
    durationSeconds: z.number().int().optional()
  })
  .superRefine((value, ctx) => {
    if (value.kind === 'image') {
      if (
        value.size !== undefined &&
        !IMAGE_GENERATION_SIZES.includes(value.size as (typeof IMAGE_GENERATION_SIZES)[number])
      ) {
        ctx.addIssue({ code: 'custom', path: ['size'], message: '不支持的图片尺寸' })
      }
      if (value.durationSeconds !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['durationSeconds'], message: '图片生成不支持时长' })
      }
      return
    }
    if (
      value.size !== undefined &&
      !VIDEO_GENERATION_SIZES.includes(value.size as (typeof VIDEO_GENERATION_SIZES)[number])
    ) {
      ctx.addIssue({ code: 'custom', path: ['size'], message: '不支持的视频比例' })
    }
    if (
      value.durationSeconds !== undefined &&
      !VIDEO_GENERATION_DURATIONS.includes(
        value.durationSeconds as (typeof VIDEO_GENERATION_DURATIONS)[number]
      )
    ) {
      ctx.addIssue({ code: 'custom', path: ['durationSeconds'], message: '不支持的视频时长' })
    }
  })

/** 重试失败生成。 */
export const generationRetrySchema = z.object({
  requestId: id,
  conversationId: id,
  assistantMessageId: id
})

/** 取消生成任务。 */
export const generationCancelSchema = z.object({ requestId: id })

/** 另存生成媒体。 */
export const saveMediaSchema = z.object({ attachmentId: id })

/** 允许手动标记的全部能力标签。 */
export const CAPABILITY_TAGS = [
  'text',
  'vision',
  'pdf',
  'video-native',
  'video-frames',
  'tools',
  'reasoning',
  'image-gen',
  'video-gen',
  'text-only'
] as const

/** 手动设置模型能力；列表整体替换，最多与标签总数相同。 */
export const providerCapabilitiesSchema = z.object({
  providerId: id,
  modelId: z.string().trim().min(1).max(200),
  capabilities: z.array(z.enum(CAPABILITY_TAGS)).max(CAPABILITY_TAGS.length)
})

/** 复制文本到剪贴板。 */
export const copyTextSchema = z.object({
  text: z.string().min(1).max(LIMITS.maxClipboardChars)
})

/** 设置界面缩放因子；范围与共享常量保持一致。 */
export const zoomSchema = z.object({
  scale: z.number().min(ZOOM_MIN).max(ZOOM_MAX)
})

/** 画布聚焦时把 Cmd/Ctrl 缩放快捷键转发给画布。 */
export const canvasZoomCaptureSchema = z.object({ active: z.boolean() })

/** 把代码/文本保存为文件；路径由主进程的系统保存框决定。 */
export const saveTextSchema = z.object({
  content: z.string().min(1).max(LIMITS.maxCodeSaveChars),
  suggestedName: z.string().trim().min(1).max(LIMITS.maxCodeFileNameChars)
})

/**
 * 粘贴/拖拽的文件字节。
 *
 * 上限使用更严格的 `maxPastedVideoBytes`：这些字节要经过 contextBridge 与 IPC
 * 复制，比直接从磁盘读取的文件更容易造成内存压力。
 */
const pastedBytesSchema = z
  .union([z.instanceof(Uint8Array), z.instanceof(ArrayBuffer)])
  .refine(
    (value) => value.byteLength > 0 && value.byteLength <= LIMITS.maxPastedVideoBytes,
    { message: '粘贴的附件为空或超出大小上限' }
  )

/** 上传粘贴的图片/视频。 */
export const attachmentUploadSchema = z.object({
  conversationId: id,
  name: z.string().trim().min(1).max(200),
  mime: z.string().max(200).optional().default(''),
  data: pastedBytesSchema
})

/** 新建会话。 */
export const conversationCreateSchema = z.object({
  providerId: id,
  model: z.string().min(1).max(200),
  title: z.string().min(1).max(120).optional()
})

/** 重命名会话。 */
export const conversationRenameSchema = z.object({
  id,
  title: z.string().min(1).max(120)
})

/** 按 ID 操作会话（删除/读取消息）。 */
export const conversationIdSchema = z.object({ id })

/** 切换会话的供应商与模型。 */
export const conversationModelSchema = z.object({
  id,
  providerId: id,
  model: z.string().min(1).max(200)
})

/** Base URL：空字符串有特殊含义——重置为供应商默认地址。 */
const baseUrlSchema = z
  .string()
  .max(500)
  .refine(
    (value) => {
      const trimmed = value.trim()
      if (!trimmed) return true
      try {
        const url = new URL(trimmed)
        return url.protocol === 'http:' || url.protocol === 'https:'
      } catch {
        return false
      }
    },
    { message: 'Base URL 必须是 http(s) 地址' }
  )
  .optional()

/** 测试供应商连通性。 */
export const providerTestSchema = z.object({
  providerId: id,
  apiKey: z.string().max(4096).optional(),
  baseUrl: baseUrlSchema,
  model: z.string().max(200).optional()
})

/** 保存供应商 Key。 */
export const providerSetKeySchema = z.object({
  providerId: id,
  apiKey: z.string().max(4096),
  baseUrl: baseUrlSchema,
  model: z.string().max(200).optional()
})

/** 按供应商 ID 操作（删除 Key/刷新模型）。 */
export const providerIdSchema = z.object({ providerId: id })

/** 打开文件选择器上传附件。 */
export const attachmentPickSchema = z.object({
  conversationId: id,
  kind: z.enum(['image', 'document', 'video']),
  multiple: z.boolean().default(false)
})

/** 代理模式取值。 */
const proxyModeSchema = z.enum(['system', 'direct', 'custom'])

/** 设置的增量更新：所有字段可选，但至少要提供一个，避免空写入。 */
export const settingsSetSchema = z
  .object({
    proxyMode: proxyModeSchema,
    proxyUrl: z.string().url().max(500).nullable(),
    systemPrompt: z.string().max(20_000),
    useDefaultSystemPrompt: z.boolean(),
    temperature: z.number().min(0).max(2).nullable(),
    maxTokens: z.number().int().min(1).max(1_000_000).nullable(),
    reasoningEffort: reasoningEffortSchema.nullable(),
    sendOnEnter: z.boolean(),
    defaultProviderId: z.string().max(128).nullable(),
    defaultModel: z.string().max(200).nullable(),
    autoLatestModel: z.boolean(),
    // 内置图像工具：两者都非空时启用，清空即关闭。
    imageToolProviderId: z.string().max(128).nullable(),
    imageToolModel: z.string().max(200).nullable(),
    // 图片识别工具：给 text-only 聊天模型转写图片，同样成对出现。
    visionToolProviderId: z.string().max(128).nullable(),
    visionToolModel: z.string().max(200).nullable(),
    uiScale: z.number().min(ZOOM_MIN).max(ZOOM_MAX),
    theme: z.literal('dark'),
    workspacePane: z.enum(['canvas', 'code'])
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: '设置不能为空' })

// ---------------------------------------------------------------- AI 技能

/** 保存技能；带 id 表示更新。 */
export const skillSaveSchema = z.object({
  id: id.optional(),
  name: z.string().trim().min(1).max(SKILL_LIMITS.nameChars),
  description: z.string().max(SKILL_LIMITS.descriptionChars).default(''),
  instructions: z
    .string()
    .trim()
    .min(1)
    .max(SKILL_LIMITS.instructionsChars),
  tools: z.array(z.enum(['image', 'vision'])).max(2).default([]),
  enabledByDefault: z.boolean().default(false)
})

/** 删除技能。 */
export const skillIdSchema = z.object({ id })

/** 设置默认启用。 */
export const skillSetDefaultSchema = z.object({
  id,
  enabled: z.boolean()
})

/** 设置会话启用的技能；null 表示恢复默认。 */
export const conversationSkillsSchema = z.object({
  conversationId: id,
  skillIds: z.array(id).max(SKILL_LIMITS.maxSkills).nullable()
})

// ---------------------------------------------------------------- 工作台

/** 新建工作区。 */
export const workspaceCreateSchema = z.object({
  title: z.string().max(200).optional(),
  kind: z.enum(['canvas', 'code']).default('canvas'),
  width: z.number().int().min(64).max(16384).optional(),
  height: z.number().int().min(64).max(16384).optional(),
  providerId: id.nullable().optional(),
  model: z.string().max(200).nullable().optional()
})

/** 工作区列表；可按类型过滤。 */
export const workspaceListSchema = z
  .object({ kind: z.enum(['canvas', 'code']).optional() })
  .optional()

/** 重命名工作区。 */
export const workspaceRenameSchema = z.object({
  workspaceId: id,
  title: z.string().min(1).max(200)
})

/** 删除/读取工作区。 */
export const workspaceIdSchema = z.object({ workspaceId: id })

/** 保存画布（带乐观锁版本）。 */
export const workspaceSaveCanvasSchema = z.object({
  workspaceId: id,
  canvas: z.unknown(),
  baseRevision: z.number().int().min(0)
})

/** 设置工作区模型。 */
export const workspaceSetModelSchema = z.object({
  workspaceId: id,
  providerId: id.nullable(),
  model: z.string().min(1).max(200).nullable()
})

/** 上传画布图片。 */
export const workspaceUploadAssetSchema = z.object({ workspaceId: id })

/** 工作台对话：选择图片附件。 */
export const workspaceAttachmentPickSchema = z.object({ workspaceId: id })

/** 工作台对话：粘贴图片附件。 */
export const workspaceAttachmentUploadSchema = z.object({
  workspaceId: id,
  name: z.string().trim().min(1).max(200),
  mime: z.string().max(200).optional().default(''),
  data: z
    .union([z.instanceof(Uint8Array), z.instanceof(ArrayBuffer)])
    .refine(
      (value) => value.byteLength > 0 && value.byteLength <= LIMITS.maxImageBytes,
      { message: '粘贴的图片为空或超出大小上限' }
    )
})

/** 发起工作区对话；有参考图或图片附件时允许只发图。 */
export const workspaceSendSchema = z
  .object({
    workspaceId: id,
    content: z.string().max(20_000).default(''),
    baseRevision: z.number().int().min(0),
    /** 本轮模式；省略时沿用工作区保存的模式。 */
    mode: z.enum(['plan', 'auto']).optional(),
    /** 参考图资产 ID（需属于该工作区）。 */
    referenceAssetId: id.nullable().optional(),
    /** 普通图片附件 ID（需属于该工作区）。 */
    attachmentIds: z.array(id).max(LIMITS.maxAttachmentsPerMessage).default([])
  })
  .refine(
    (value) =>
      value.content.trim().length > 0 ||
      Boolean(value.referenceAssetId) ||
      value.attachmentIds.length > 0,
    { message: '请输入内容、选择参考图或添加图片' }
  )

/** 切换工作区对话模式。 */
export const workspaceSetModeSchema = z.object({
  workspaceId: id,
  mode: z.enum(['plan', 'auto'])
})

/** 设置工作区启用的技能；null 表示恢复默认。 */
export const workspaceSkillsSchema = z.object({
  workspaceId: id,
  skillIds: z.array(id).max(SKILL_LIMITS.maxSkills).nullable()
})

/** 导出画布为 PNG/JPG。 */
export const workspaceExportSchema = z.object({
  workspaceId: id,
  format: z.enum(['png', 'jpeg']).default('png'),
  scale: z.number().min(0.1).max(3).default(1),
  quality: z.number().int().min(1).max(100).optional(),
  transparent: z.boolean().optional(),
  selectionOnly: z.boolean().optional(),
  fileName: z.string().max(200).optional()
})

/** 取消工作区对话。 */
export const workspaceCancelSchema = z.object({ runId: id })

/** 代码目录树 / 读取 / 写入 / 预览。 */
export const codePathSchema = z.object({
  workspaceId: id,
  path: z.string().max(1000).default('')
})

/** 代码写入。 */
export const codeWriteSchema = z.object({
  workspaceId: id,
  path: z.string().min(1).max(1000),
  content: z.string().max(1_000_000)
})

/** 终端运行。 */
export const codeRunSchema = z.object({
  workspaceId: id,
  command: z.string().min(1).max(2000)
})

/** 取消终端运行。 */
export const codeCancelSchema = z.object({ runId: id })

/** 设计稿转代码 / 代码预览 / 视觉比对。 */
export const codeGenerateSchema = z.object({
  workspaceId: id,
  instructions: z.string().max(4000).default(''),
  /** 画布来源工作区；代码工作区只提供项目目录。 */
  sourceWorkspaceId: id.optional()
})

/** 代码预览。 */
export const codePreviewSchema = z.object({
  workspaceId: id,
  path: z.string().min(1).max(1000),
  width: z.number().int().min(320).max(4096).default(1280),
  height: z.number().int().min(240).max(4096).default(800)
})

/** 代码预览与设计比对。 */
export const codeCompareSchema = z.object({
  workspaceId: id,
  path: z.string().min(1).max(1000),
  /** 画布来源工作区；代码工作区只提供预览文件。 */
  sourceWorkspaceId: id.optional()
})

/** 发起代码助手对话。 */
export const codeChatSendSchema = z.object({
  workspaceId: id,
  content: z.string().trim().min(1).max(20_000),
  activePath: z.string().max(1000).optional(),
  /** 本轮模式；省略时沿用工作区保存的代码模式。 */
  mode: z.enum(['plan', 'auto']).optional()
})

/** 切换代码助手的计划/自动模式。 */
export const codeChatSetModeSchema = z.object({
  workspaceId: id,
  mode: z.enum(['plan', 'auto'])
})

/** 由 schema 推导的输入类型，供主进程处理器直接标注参数。 */
export type ChatSendInput = z.infer<typeof chatSendSchema>
export type ChatRegenerateInput = z.infer<typeof chatRegenerateSchema>
export type MessageFeedbackInput = z.infer<typeof messageFeedbackSchema>
export type AttachmentUploadInput = z.infer<typeof attachmentUploadSchema>
export type GenerationStartInput = z.infer<typeof generationStartSchema>
export type GenerationRetryInput = z.infer<typeof generationRetrySchema>
export type GenerationCancelInput = z.infer<typeof generationCancelSchema>
export type ProviderCapabilitiesInput = z.infer<typeof providerCapabilitiesSchema>
export type SettingsPatch = z.infer<typeof settingsSetSchema>
export type SkillSaveRequest = z.infer<typeof skillSaveSchema>
export type SkillIdInput = z.infer<typeof skillIdSchema>
export type SkillSetDefaultInput = z.infer<typeof skillSetDefaultSchema>
export type ConversationSkillsInput = z.infer<typeof conversationSkillsSchema>
export type WorkspaceCreateInput = z.infer<typeof workspaceCreateSchema>
export type WorkspaceRenameInput = z.infer<typeof workspaceRenameSchema>
export type WorkspaceIdInput = z.infer<typeof workspaceIdSchema>
export type WorkspaceSaveCanvasInput = z.infer<typeof workspaceSaveCanvasSchema>
export type WorkspaceSetModelInput = z.infer<typeof workspaceSetModelSchema>
export type WorkspaceUploadAssetInput = z.infer<typeof workspaceUploadAssetSchema>
export type WorkspaceSendInput = z.infer<typeof workspaceSendSchema>
export type WorkspaceSetModeInput = z.infer<typeof workspaceSetModeSchema>
export type WorkspaceSkillsInput = z.infer<typeof workspaceSkillsSchema>
export type WorkspaceExportRequest = z.infer<typeof workspaceExportSchema>
export type WorkspaceCancelInput = z.infer<typeof workspaceCancelSchema>
export type CodePathInput = z.infer<typeof codePathSchema>
export type CodeWriteInput = z.infer<typeof codeWriteSchema>
export type CodeRunInput = z.infer<typeof codeRunSchema>
export type CodeCancelInput = z.infer<typeof codeCancelSchema>
export type CodeGenerateInput = z.infer<typeof codeGenerateSchema>
export type CodePreviewInput = z.infer<typeof codePreviewSchema>
export type CodeCompareInput = z.infer<typeof codeCompareSchema>
export type CodeChatSendRequest = z.infer<typeof codeChatSendSchema>
export type CodeChatSetModeInput = z.infer<typeof codeChatSetModeSchema>
