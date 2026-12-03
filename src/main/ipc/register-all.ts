/**
 * 主进程 IPC 处理器注册。
 *
 * 每个通道都经过同一层包装：先校验发送方来源，再用 zod schema 解析入参，
 * 最后调用服务层。这里是渲染进程与主进程之间唯一的信任边界，新的通道
 * 必须复用 `handle`，不要直接调用 `ipcMain.handle`。
 */
import { copyFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  type IpcMainInvokeEvent,
  type SaveDialogOptions
} from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import {
  attachmentPickSchema,
  attachmentUploadSchema,
  chatCancelSchema,
  chatRegenerateSchema,
  chatSendSchema,
  codeCancelSchema,
  codeChatSendSchema,
  codeChatSetModeSchema,
  codeCompareSchema,
  codeGenerateSchema,
  codePathSchema,
  codePreviewSchema,
  codeRunSchema,
  codeWriteSchema,
  conversationCreateSchema,
  conversationIdSchema,
  conversationModelSchema,
  conversationRenameSchema,
  conversationSkillsSchema,
  copyTextSchema,
  generationCancelSchema,
  generationRetrySchema,
  generationStartSchema,
  messageFeedbackSchema,
  providerCapabilitiesSchema,
  providerIdSchema,
  providerSetKeySchema,
  providerTestSchema,
  saveMediaSchema,
  saveTextSchema,
  settingsSetSchema,
  skillIdSchema,
  skillSaveSchema,
  skillSetDefaultSchema,
  workspaceAttachmentPickSchema,
  workspaceAttachmentUploadSchema,
  workspaceCancelSchema,
  workspaceCreateSchema,
  workspaceExportSchema,
  workspaceIdSchema,
  workspaceListSchema,
  workspaceRenameSchema,
  workspaceSaveCanvasSchema,
  workspaceSendSchema,
  workspaceSetModeSchema,
  workspaceSetModelSchema,
  workspaceSkillsSchema,
  workspaceUploadAssetSchema,
  canvasZoomCaptureSchema,
  zoomSchema
} from '@shared/ipc/contracts'
import type { ModelInfo, ProviderInfo, ProviderTestResult } from '@shared/domain/provider'
import type { SaveMediaResult, SaveTextResult } from '@shared/ipc/api'
import type { AppContext } from '../context'
import { resolveMediaFile, uploadsRootFor } from '../services/media-file'
import { sanitizeTextFileName, textFileExtension } from '../services/text-file'
import { applyWindowZoom, setCanvasZoomCapture } from '../services/zoom'

/**
 * 校验 IPC 调用来自我们自己的页面。
 *
 * 开发时只信任 Vite dev server 的地址；生产时只信任打包后的 index.html。
 * 被嵌入的 iframe 或导航到外部页面后发起的调用都会被拒绝。
 */
export function assertTrustedSender(event: IpcMainInvokeEvent): void {
  const url = event.senderFrame?.url ?? ''
  const devUrl = process.env.ELECTRON_RENDERER_URL
  const bundleUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href
  const trusted = devUrl
    ? url.startsWith(devUrl)
    : url.split('#')[0] === bundleUrl
  if (!trusted) throw new Error('拒绝来自未知来源的 IPC 调用')
}

/** 只依赖 `parse` 的最小 schema 接口，方便测试替换。 */
interface Parser<T> {
  parse: (value: unknown) => T
}

/**
 * 注册一个 IPC 处理器并统一做安全校验。
 *
 * `schema` 为 null 表示该通道不接收参数（历史遗留的查询类通道）。
 */
function handle<TInput, TResult>(
  channel: string,
  schema: Parser<TInput> | null,
  fn: (input: TInput) => Promise<TResult> | TResult
): void {
  handleWithEvent(channel, schema, (input) => fn(input))
}

/**
 * 与 `handle` 相同，但把 IPC 事件一并传给处理器。
 * 供需要拿到发送窗口（例如模态保存框）的通道使用。
 */
function handleWithEvent<TInput, TResult>(
  channel: string,
  schema: Parser<TInput> | null,
  fn: (input: TInput, event: IpcMainInvokeEvent) => Promise<TResult> | TResult
): void {
  ipcMain.handle(channel, async (event, raw: unknown) => {
    assertTrustedSender(event)
    const input = schema ? schema.parse(raw) : (undefined as TInput)
    return await fn(input, event)
  })
}

/** 注册全部通道；由主进程在 app ready 后调用一次。 */
export function registerIpc(ctx: AppContext): void {
  // 应用级：状态查询、剪贴板、另存媒体
  handle(CHANNELS.APP_STATUS_GET, null, () => ctx.sidecar.getStatus())
  handle(CHANNELS.APP_COPY_TEXT, copyTextSchema, (input) => {
    clipboard.writeText(input.text)
  })
  handle(CHANNELS.APP_SAVE_MEDIA, saveMediaSchema, async (input): Promise<SaveMediaResult> => {
    // 先确认元数据与文件都还在，再弹保存框，避免用户选完路径才失败。
    const meta = ctx.attachments.get(input.attachmentId)
    if (!meta) throw new Error('附件不存在或已被清理')
    const file = await resolveMediaFile(
      uploadsRootFor(app.getPath('userData')),
      input.attachmentId
    )
    if (!file) throw new Error('附件文件已丢失')
    const result = await dialog.showSaveDialog({
      title: '保存生成内容',
      defaultPath: meta.name,
      filters: file.mime.startsWith('image/')
        ? [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
        : [{ name: '视频', extensions: ['mp4', 'mov', 'webm'] }]
    })
    if (result.canceled || !result.filePath) return { saved: false }
    await copyFile(file.path, result.filePath)
    return { saved: true, path: result.filePath }
  })
  handleWithEvent(
    CHANNELS.APP_SAVE_TEXT,
    saveTextSchema,
    async (input, event): Promise<SaveTextResult> => {
      const safeName = sanitizeTextFileName(input.suggestedName)
      const extension = textFileExtension(safeName)
      const options: SaveDialogOptions = {
        title: '保存代码',
        defaultPath: join(app.getPath('downloads'), safeName),
        filters: extension
          ? [
              { name: '代码文件', extensions: [extension] },
              { name: '所有文件', extensions: ['*'] }
            ]
          : [{ name: '所有文件', extensions: ['*'] }],
        properties: ['showOverwriteConfirmation']
      }
      const owner = BrowserWindow.fromWebContents(event.sender)
      const result = owner
        ? await dialog.showSaveDialog(owner, options)
        : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return { saved: false }
      await writeFile(result.filePath, input.content, 'utf8')
      return { saved: true, path: result.filePath }
    }
  )
  handleWithEvent(CHANNELS.APP_SET_ZOOM, zoomSchema, (input, event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window) throw new Error('窗口不可用')
    const scale = applyWindowZoom(window, input.scale)
    ctx.settings.set({ uiScale: scale })
    return scale
  })
  handleWithEvent(
    CHANNELS.APP_SET_CANVAS_ZOOM_CAPTURE,
    canvasZoomCaptureSchema,
    (input, event) => {
      setCanvasZoomCapture(event.sender, input.active)
    }
  )

  // 聊天：流式内容通过 CHAT_STREAM 推送，不走请求返回
  handle(CHANNELS.CHAT_SEND, chatSendSchema, (input) => ctx.chat.send(input))
  handle(CHANNELS.CHAT_REGENERATE, chatRegenerateSchema, (input) =>
    ctx.chat.regenerate(input)
  )
  handle(CHANNELS.CHAT_CANCEL, chatCancelSchema, (input) => {
    ctx.chat.cancel(input.requestId)
  })

  // 消息反馈
  handle(CHANNELS.MESSAGE_SET_FEEDBACK, messageFeedbackSchema, (input) => {
    ctx.messages.setFeedback(input.messageId, input.feedback)
  })

  // 图片/视频生成
  handle(CHANNELS.GENERATION_START, generationStartSchema, (input) =>
    ctx.generation.start(input)
  )
  handle(CHANNELS.GENERATION_RETRY, generationRetrySchema, (input) =>
    ctx.generation.retry(input)
  )
  handle(CHANNELS.GENERATION_CANCEL, generationCancelSchema, (input) =>
    ctx.generation.cancel(input.requestId)
  )

  // 会话管理
  handle(CHANNELS.CONVERSATION_LIST, null, () => ctx.conversations.list())
  handle(CHANNELS.CONVERSATION_CREATE, conversationCreateSchema, (input) =>
    ctx.conversations.create(input)
  )
  handle(CHANNELS.CONVERSATION_RENAME, conversationRenameSchema, (input) => {
    ctx.conversations.rename(input.id, input.title)
  })
  handle(CHANNELS.CONVERSATION_DELETE, conversationIdSchema, (input) => {
    ctx.conversations.delete(input.id)
  })
  handle(CHANNELS.CONVERSATION_MESSAGES, conversationIdSchema, (input) =>
    ctx.messages.list(input.id)
  )
  handle(CHANNELS.CONVERSATION_SET_MODEL, conversationModelSchema, (input) => {
    ctx.conversations.updateModel(input.id, input.providerId, input.model)
  })
  handle(CHANNELS.CONVERSATION_SET_SKILLS, conversationSkillsSchema, (input) => {
    ctx.conversations.setSkills(input.conversationId, input.skillIds)
  })

  // 供应商配置；每次读取列表都顺带刷新代理源地址缓存
  handle(CHANNELS.PROVIDER_LIST, null, async () => {
    const providers = await ctx.api.requestJson<ProviderInfo[]>('/v1/providers')
    ctx.api.setProviderOrigins(providers)
    return providers
  })

  handle(CHANNELS.PROVIDER_TEST, providerTestSchema, (input) =>
    ctx.api.requestJson<ProviderTestResult>('/v1/providers/test', {
      method: 'POST',
      body: input,
      providerId: input.providerId,
      providerBaseUrl: input.baseUrl,
      timeoutMs: 60_000
    })
  )

  handle(CHANNELS.PROVIDER_SET_KEY, providerSetKeySchema, async (input) => {
    // Key 明文只在这一跳传给侧车，响应里不会回显。
    const result = await ctx.api.requestJson<ProviderTestResult>('/v1/keys', {
      method: 'POST',
      body: input,
      providerId: input.providerId,
      providerBaseUrl: input.baseUrl,
      timeoutMs: 60_000
    })
    await ctx.refreshProviderOrigins()
    return result
  })

  handle(CHANNELS.PROVIDER_DELETE_KEY, providerIdSchema, async (input) => {
    await ctx.api.requestJson<void>(`/v1/keys/${encodeURIComponent(input.providerId)}`, {
      method: 'DELETE',
      providerId: input.providerId
    })
    await ctx.refreshProviderOrigins()
  })

  handle(CHANNELS.PROVIDER_REFRESH_MODELS, providerIdSchema, (input) =>
    ctx.api.requestJson<ModelInfo[]>(
      `/v1/providers/${encodeURIComponent(input.providerId)}/models/refresh`,
      { method: 'POST', providerId: input.providerId, timeoutMs: 60_000 }
    )
  )

  handle(CHANNELS.PROVIDER_SET_CAPABILITIES, providerCapabilitiesSchema, (input) =>
    ctx.api.requestJson<ModelInfo>(
      `/v1/providers/${encodeURIComponent(input.providerId)}/model-capabilities`,
      {
        method: 'PUT',
        body: { modelId: input.modelId, capabilities: input.capabilities },
        providerId: input.providerId
      }
    )
  )

  // 附件：原生选择器与粘贴通道分别处理
  handle(CHANNELS.ATTACHMENT_PICK, attachmentPickSchema, (input) =>
    ctx.attachmentService.pickAndUpload(input)
  )
  handle(CHANNELS.ATTACHMENT_UPLOAD, attachmentUploadSchema, (input) =>
    ctx.attachmentService.uploadPasted(input)
  )

  // 设置
  // AI 技能
  handle(CHANNELS.SKILL_LIST, null, () => ctx.skills.list())
  handle(CHANNELS.SKILL_SAVE, skillSaveSchema, (input) => ctx.skills.save(input))
  handle(CHANNELS.SKILL_DELETE, skillIdSchema, (input) => {
    ctx.skills.remove(input.id)
  })
  handle(CHANNELS.SKILL_SET_DEFAULT, skillSetDefaultSchema, (input) =>
    ctx.skills.setDefault(input.id, input.enabled)
  )

  handle(CHANNELS.SETTINGS_GET, null, () => ctx.settings.get())
  handleWithEvent(CHANNELS.SETTINGS_SET, settingsSetSchema, (input, event) => {
    const saved = ctx.settings.set(input)
    // 设置整包保存也可能带 uiScale；写库后同步应用到调用窗口。
    if (typeof input.uiScale === 'number') {
      const window = BrowserWindow.fromWebContents(event.sender)
      if (window) applyWindowZoom(window, input.uiScale)
    }
    return saved
  })

  // ---------------------------------------------------------------- 工作台
  handle(CHANNELS.WORKSPACE_LIST, workspaceListSchema, (input) =>
    ctx.workspace.list(input?.kind)
  )
  handle(CHANNELS.WORKSPACE_GET, workspaceIdSchema, (input) => ctx.workspace.get(input.workspaceId))
  handle(CHANNELS.WORKSPACE_CREATE, workspaceCreateSchema, (input) => ctx.workspace.create(input))
  handle(CHANNELS.WORKSPACE_RENAME, workspaceRenameSchema, (input) => {
    ctx.workspace.rename(input.workspaceId, input.title)
  })
  handle(CHANNELS.WORKSPACE_DELETE, workspaceIdSchema, (input) => {
    const kind = ctx.workspace.get(input.workspaceId)?.kind ?? 'canvas'
    if (kind === 'canvas') {
      ctx.workspaceAgent.cancelForWorkspace(input.workspaceId)
    } else {
      ctx.codeAgent.cancelForWorkspace(input.workspaceId)
    }
    ctx.workspace.delete(input.workspaceId)
  })
  handle(CHANNELS.WORKSPACE_SAVE_CANVAS, workspaceSaveCanvasSchema, (input) => {
    const saved = ctx.workspace.saveCanvas(
      input.workspaceId,
      input.canvas,
      input.baseRevision
    )
    return { revision: saved.revision }
  })
  handle(CHANNELS.WORKSPACE_SET_MODEL, workspaceSetModelSchema, (input) => {
    ctx.workspace.setModel(input.workspaceId, input.providerId, input.model)
  })
  handle(CHANNELS.WORKSPACE_SET_MODE, workspaceSetModeSchema, (input) => {
    ctx.workspace.setMode(input.workspaceId, input.mode)
  })
  handle(CHANNELS.WORKSPACE_SET_SKILLS, workspaceSkillsSchema, (input) => {
    ctx.workspace.setSkills(input.workspaceId, input.skillIds)
  })
  handleWithEvent(CHANNELS.WORKSPACE_EXPORT, workspaceExportSchema, (input, event) =>
    ctx.canvasExport.exportCanvas(
      BrowserWindow.fromWebContents(event.sender),
      input
    )
  )
  handle(CHANNELS.WORKSPACE_MESSAGES, workspaceIdSchema, (input) =>
    ctx.workspace.messages(input.workspaceId)
  )
  handleWithEvent(
    CHANNELS.WORKSPACE_UPLOAD_ASSET,
    workspaceUploadAssetSchema,
    (input, event) =>
      ctx.workspace.uploadAsset(
        BrowserWindow.fromWebContents(event.sender),
        input.workspaceId
      )
  )
  handleWithEvent(CHANNELS.WORKSPACE_PICK_REFERENCE, workspaceIdSchema, (input, event) =>
    ctx.workspace.pickReference(
      BrowserWindow.fromWebContents(event.sender),
      input.workspaceId
    )
  )
  handleWithEvent(
    CHANNELS.WORKSPACE_PICK_ATTACHMENTS,
    workspaceAttachmentPickSchema,
    (input, event) =>
      ctx.workspace.pickChatAttachments(
        BrowserWindow.fromWebContents(event.sender),
        input.workspaceId
      )
  )
  handle(CHANNELS.WORKSPACE_UPLOAD_ATTACHMENT, workspaceAttachmentUploadSchema, (input) =>
    ctx.workspace.uploadChatAttachment(input)
  )
  handle(CHANNELS.WORKSPACE_SEND, workspaceSendSchema, (input) =>
    ctx.workspaceAgent.send(input)
  )
  handle(CHANNELS.WORKSPACE_CANCEL, workspaceCancelSchema, (input) => {
    ctx.workspaceAgent.cancel(input.runId)
  })

  // ---------------------------------------------------------------- 代码
  handleWithEvent(
    CHANNELS.CODE_PICK_ROOT,
    workspaceIdSchema,
    (input, event) =>
      ctx.workspaceFiles
        .pickRoot(BrowserWindow.fromWebContents(event.sender), input.workspaceId)
        .then((rootPath) => ({ rootPath }))
  )
  handle(CHANNELS.CODE_TREE, codePathSchema, (input) =>
    ctx.workspaceFiles.tree(input.workspaceId, input.path)
  )
  handle(CHANNELS.CODE_READ, codePathSchema, (input) => {
    if (!input.path) throw new Error('缺少文件路径')
    return ctx.workspaceFiles.read(input.workspaceId, input.path)
  })
  handle(CHANNELS.CODE_WRITE, codeWriteSchema, (input) => {
    ctx.workspaceFiles.write(input.workspaceId, input.path, input.content)
  })
  handleWithEvent(
    CHANNELS.CODE_RUN,
    codeRunSchema,
    (input, event) =>
      ctx.terminal.start(
        BrowserWindow.fromWebContents(event.sender),
        ctx.workspaceFiles.rootOf(input.workspaceId),
        input.command,
        input.workspaceId
      )
  )
  handle(CHANNELS.CODE_CANCEL_RUN, codeCancelSchema, (input) => {
    ctx.terminal.cancel(input.runId)
  })
  handle(CHANNELS.CODE_GENERATE, codeGenerateSchema, (input) =>
    ctx.codeExport.generate(
      input.workspaceId,
      input.instructions ?? '',
      input.sourceWorkspaceId
    )
  )
  handle(CHANNELS.CODE_PREVIEW, codePreviewSchema, (input) =>
    ctx.codeExport.preview(
      input.workspaceId,
      input.path,
      input.width,
      input.height
    )
  )
  handle(CHANNELS.CODE_COMPARE, codeCompareSchema, (input) =>
    ctx.codeExport.compare(input.workspaceId, input.path, input.sourceWorkspaceId)
  )
  handle(CHANNELS.CODE_CHAT_SEND, codeChatSendSchema, (input) =>
    ctx.codeAgent.send(input)
  )
  handle(CHANNELS.CODE_CHAT_CANCEL, codeCancelSchema, (input) => {
    ctx.codeAgent.cancel(input.runId)
  })
  handle(CHANNELS.CODE_CHAT_MESSAGES, workspaceIdSchema, (input) =>
    ctx.codeAgent.messages(input.workspaceId)
  )
  handle(CHANNELS.CODE_CHAT_SET_MODE, codeChatSetModeSchema, (input) => {
    ctx.workspace.setCodeMode(input.workspaceId, input.mode)
  })
}
