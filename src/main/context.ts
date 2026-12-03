/**
 * 主进程服务容器。
 *
 * 在 app ready 后按依赖顺序装配数据库、仓储、侧车管理器与业务服务，
 * 供 IPC 处理器共享。所有跨进程推送都通过注入的 `getWindow` 发送，
 * 避免服务层直接依赖窗口生命周期。
 */
import { join } from 'node:path'
import { app, dialog, nativeImage, type BrowserWindow } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import type { ProviderInfo } from '@shared/domain/provider'
import { AttachmentRepository } from './repositories/attachment.repo'
import { ConversationRepository } from './repositories/conversation.repo'
import { MessageRepository } from './repositories/message.repo'
import { SettingsRepository } from './repositories/settings.repo'
import { SkillRepository } from './repositories/skill.repo'
import { WorkspaceRepository } from './repositories/workspace.repo'
import { Database } from './storage/database'
import { ApiProxy } from './services/api-proxy'
import { AttachmentService } from './services/attachment.service'
import { CanvasExportService } from './services/canvas-export.service'
import { ChatService } from './services/chat.service'
import { CodeAgentService } from './services/code-agent.service'
import { CodeExportService } from './services/code-export.service'
import { ConversationActivity } from './services/conversation-activity'
import { GenerationService } from './services/generation.service'
import { PreviewService } from './services/preview.service'
import { SidecarManager } from './services/sidecar-manager'
import { SkillService } from './services/skill.service'
import { TerminalService } from './services/terminal.service'
import {
  WorkspaceAgentService,
  type ReferenceLoader
} from './services/workspace-agent.service'
import { resolveMediaFile, uploadsRootFor } from './services/media-file'
import { WorkspaceFilesService } from './services/workspace-files'
import { WorkspaceService } from './services/workspace.service'

/** 应用级服务的共享集合，生命周期与主进程一致。 */
export interface AppContext {
  /** 本地 SQLite 连接。 */
  database: Database
  /** 侧车子进程管理器（启动/停止/健康检查）。 */
  sidecar: SidecarManager
  /** 侧车 HTTP 代理，注入鉴权、超时与代理解析。 */
  api: ApiProxy
  /** 会话仓储。 */
  conversations: ConversationRepository
  /** 消息仓储。 */
  messages: MessageRepository
  /** 附件元数据仓储。 */
  attachments: AttachmentRepository
  /** 设置仓储。 */
  settings: SettingsRepository
  /** AI 技能服务。 */
  skills: SkillService
  /** 工作区仓储。 */
  workspaces: WorkspaceRepository
  /** 聊天流式服务。 */
  chat: ChatService
  /** 图片/视频生成服务。 */
  generation: GenerationService
  /** 附件选择与上传服务。 */
  attachmentService: AttachmentService
  /** 工作区管理（CRUD/画布/资产）。 */
  workspace: WorkspaceService
  /** 工作区智能体（工具循环）。 */
  workspaceAgent: WorkspaceAgentService
  /** 代码助手（独立代码对话与文件工具）。 */
  codeAgent: CodeAgentService
  /** 代码目录沙箱。 */
  workspaceFiles: WorkspaceFilesService
  /** 终端。 */
  terminal: TerminalService
  /** 隐藏窗口截图。 */
  previews: PreviewService
  /** 画布 PNG/JPG 导出。 */
  canvasExport: CanvasExportService
  /** 画布转代码与视觉比对。 */
  codeExport: CodeExportService
  /** 侧车就绪后刷新供应商 Base URL，供系统代理判断使用。 */
  refreshProviderOrigins: () => Promise<void>
}

/**
 * 创建服务容器。
 *
 * 数据库位于 Electron userData 目录；推送回调延迟获取窗口，因为窗口在
 * 容器创建之后才出现，且可能被关闭重建。
 */
export function createContext(getWindow: () => BrowserWindow | null): AppContext {
  const database = new Database(join(app.getPath('userData'), 'weiagent.db'))
  const conversations = new ConversationRepository(database)
  const messages = new MessageRepository(database)
  const attachments = new AttachmentRepository(database)
  const settings = new SettingsRepository(database)
  const skills = new SkillService(new SkillRepository(database), (push) => {
    getWindow()?.webContents.send(CHANNELS.SKILL_CHANGED, push)
  })

  // ApiProxy 通过 getter 读取最新设置，代理模式变更后无需重建服务。
  const sidecar = new SidecarManager()
  const api = new ApiProxy(sidecar, () => settings.get())
  // 记录会话最近活跃时间，用于侧车空闲回收等判断。
  const activity = new ConversationActivity()
  const chat = new ChatService(
    conversations,
    messages,
    attachments,
    settings,
    api,
    (push) => {
      getWindow()?.webContents.send(CHANNELS.CHAT_STREAM, push)
    },
    activity,
    skills
  )
  const generation = new GenerationService(
    conversations,
    messages,
    attachments,
    api,
    activity,
    (push) => {
      getWindow()?.webContents.send(CHANNELS.GENERATION_STREAM, push)
    }
  )
  const attachmentService = new AttachmentService(api, attachments, getWindow)

  // ------------------------------------------------------------ 工作台
  const workspaces = new WorkspaceRepository(database)
  const workspaceService = new WorkspaceService(workspaces, settings, api)
  const workspaceFiles = new WorkspaceFilesService(workspaces, async (window) => {
    const options: Electron.OpenDialogOptions = {
      title: '选择代码工作区目录',
      properties: ['openDirectory', 'createDirectory']
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled) return null
    return result.filePaths[0] ?? null
  })
  const previews = new PreviewService()
  const canvasExport = new CanvasExportService(workspaces, previews)
  const uploadsRoot = uploadsRootFor(app.getPath('userData'))
  const loadReference: ReferenceLoader = async (assetId) => {
    const file = await resolveMediaFile(uploadsRoot, assetId)
    if (!file) return null
    const image = nativeImage.createFromPath(file.path)
    if (image.isEmpty()) return null
    const size = image.getSize()
    const longest = Math.max(size.width, size.height)
    const scale = longest > 1600 ? 1600 / longest : 1
    const resized =
      scale < 1
        ? image.resize({
            width: Math.max(1, Math.round(size.width * scale)),
            height: Math.max(1, Math.round(size.height * scale)),
            quality: 'best'
          })
        : image
    const finalSize = resized.getSize()
    return {
      id: assetId,
      png: resized.toPNG(),
      width: finalSize.width,
      height: finalSize.height,
      name: '参考图.png'
    }
  }
  const workspaceAgent = new WorkspaceAgentService(
    workspaces,
    workspaceService,
    settings,
    api,
    previews,
    (push) => {
      getWindow()?.webContents.send(CHANNELS.WORKSPACE_STREAM, push)
    },
    (push) => {
      getWindow()?.webContents.send(CHANNELS.WORKSPACE_CANVAS, push)
    },
    loadReference,
    skills
  )
  const terminal = new TerminalService((push) => {
    getWindow()?.webContents.send(CHANNELS.CODE_OUTPUT, push)
  })
  const codeExport = new CodeExportService(
    workspaces,
    settings,
    workspaceFiles,
    previews,
    api
  )
  const codeAgent = new CodeAgentService(
    workspaces,
    settings,
    api,
    workspaceFiles,
    skills,
    (push) => getWindow()?.webContents.send(CHANNELS.CODE_CHAT_STREAM, push)
  )

  /** 拉取供应商列表并缓存其源地址；侧车尚未就绪时静默失败。 */
  const refreshProviderOrigins = async (): Promise<void> => {
    try {
      const providers = await api.requestJson<ProviderInfo[]>('/v1/providers')
      api.setProviderOrigins(providers)
    } catch {
      // 侧车可能仍在启动；供应商列表 IPC 稍后会再次触发刷新
    }
  }

  return {
    database,
    sidecar,
    api,
    conversations,
    messages,
    attachments,
    settings,
    skills,
    workspaces,
    chat,
    generation,
    attachmentService,
    workspace: workspaceService,
    workspaceAgent,
    codeAgent,
    workspaceFiles,
    terminal,
    previews,
    canvasExport,
    codeExport,
    refreshProviderOrigins
  }
}
