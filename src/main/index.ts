/**
 * Electron 主进程入口。
 *
 * 负责应用生命周期、单实例锁、窗口创建、会话加固、`weiagent-media://` 协议
 * 以及按顺序启动/停止本地侧车。所有网络与文件访问都发生在这里或侧车中，
 * 渲染进程始终处于沙箱内。
 */
import { createReadStream } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { app, BrowserWindow, dialog, nativeTheme, protocol, session } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import type { SidecarStatusPush } from '@shared/domain/stream'
import { createContext, type AppContext } from './context'
import { registerIpc } from './ipc/register-all'
import {
  MEDIA_SCHEME,
  parseMediaUrl,
  parseRange,
  resolveMediaFile,
  uploadsRootFor
} from './services/media-file'
import { createMainWindow } from './windows/main-window'

/** Windows/macOS 使用的应用标识。 */
const APP_ID = 'com.weiagent.app'

// 为 Playwright/诊断提供隔离的数据目录。必须是绝对路径，否则相对值可能把
// 应用数据写到当前工作目录。
const userDataOverride = process.env.WEIAGENT_USER_DATA_DIR
if (userDataOverride && isAbsolute(userDataOverride)) {
  app.setPath('userData', userDataOverride)
}

// 必须在 app ready 之前注册。`stream` 让视频的 Range 响应可拖动进度；
// `standard` 使该协议拥有常规 origin，CSP 才能按源匹配。
protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true
    }
  }
])

/** 当前主窗口；窗口关闭后置空，`activate` 时重建。 */
let mainWindow: BrowserWindow | null = null
/** 应用级服务容器；在 app ready 后创建。 */
let context: AppContext | null = null
/** 是否已进入退出流程，用于避免重复执行清理与错误弹窗。 */
let quitting = false

// 单实例锁：第二个实例启动时只聚焦已有窗口，避免两个进程同时读写数据库与侧车。
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  // 创建主窗口并注入缩放设置：启动时应用 uiScale，快捷键/滚轮变化后持久化。
  const openMainWindow = (): BrowserWindow => {
    const window = createMainWindow({
      initialZoom: context?.settings.get().uiScale ?? 1,
      onZoomChange: (scale) => {
        context?.settings.set({ uiScale: scale })
      }
    })
    window.on('closed', () => {
      mainWindow = null
    })
    return window
  }

  app.whenReady().then(async () => {
    app.setAppUserModelId(APP_ID)
    // 应用仅提供深色主题：让原生标题栏、菜单与系统对话框保持深色。
    nativeTheme.themeSource = 'dark'
    hardenSession()
    registerProtocolHandlers()

    // 先建服务容器与 IPC，再启动侧车：窗口可能在侧车 ready 前就渲染，
    // 此时调用会得到明确的“正在启动”错误而不是“无处理器”。
    context = createContext(() => mainWindow)
    registerIpc(context)
    registerMediaProtocol(context)

    context.sidecar.onStatus((status) => broadcastStatus(status))

    mainWindow = openMainWindow()

    try {
      await context.sidecar.start()
      const pruneContext = context
      // 清理侧车上传目录中已不被本地数据库引用的旧文件；成败都不影响启动。
      void (async () => {
        try {
          await pruneContext.api.requestJson('/v1/uploads/prune', {
            method: 'POST',
            body: {
              keep: [
                ...pruneContext.attachments.listIds(),
                ...pruneContext.workspaces.listAssetIds()
              ]
            },
            timeoutMs: 60_000
          })
        } catch {
          // 清理是尽力而为：失败时留待下次启动再试
        }
      })()
    } catch (error) {
      // 退出过程中侧车失败无需打扰用户。
      if (!quitting) {
        broadcastStatus({
          status: 'error',
          message: (error as Error).message
        })
        dialog.showErrorBox('本地服务启动失败', (error as Error).message)
      }
    }

    // 侧车就绪后刷新供应商源地址，供系统代理解析使用。
    void context.refreshProviderOrigins()
  })

  // macOS 点击 Dock 图标时，若窗口已全部关闭就重建主窗口。
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = openMainWindow()
    }
  })

  // macOS 习惯是关窗不退出应用；其他平台直接退出。
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // 退出前先取消进行中的请求并优雅停止侧车，避免子进程与流式连接悬挂。
  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    context?.chat.cancelAll()
    context?.generation.cancelAll()
    context?.workspaceAgent.cancelAll()
    context?.codeAgent.cancelAll()
    context?.terminal.dispose()
    const stop = context?.sidecar.stop() ?? Promise.resolve()
    // 无论侧车是否正常退出都要关闭数据库并真正退出，防止应用卡在后台。
    void stop.finally(() => {
      context?.database.close()
      app.quit()
    })
  })
}

/**
 * 注册 `weiagent-media://<id>` 协议，用于在沙箱渲染进程中展示与播放本地附件。
 *
 * 只允许读取数据库中存在的附件 ID，路径由侧车目录推导，渲染进程无法借此
 * 访问任意本地文件；响应头同时禁止嗅探并给媒体资源套上独立 CSP。
 */
function registerMediaProtocol(context: AppContext): void {
  const uploadsRoot = uploadsRootFor(app.getPath('userData'))

  protocol.handle(MEDIA_SCHEME, async (request) => {
    // 媒体协议是只读的：拒绝任何写方法。
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405 })
    }
    const id = parseMediaUrl(request.url)
    // 未在数据库登记（聊天附件或工作区资产）的 ID 一律 404，
    // 避免探测上传目录中的其他文件。
    if (!id || (!context.attachments.get(id) && !context.workspaces.hasAsset(id))) {
      return new Response(null, { status: 404 })
    }
    const file = await resolveMediaFile(uploadsRoot, id)
    if (!file) return new Response(null, { status: 404 })

    // 所有响应共享的安全头；CSP 设为 none，媒体内容不能主动加载任何资源。
    const headers: Record<string, string> = {
      'Content-Type': file.mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'"
    }
    if (request.method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: { ...headers, 'Content-Length': String(file.size) }
      })
    }

    // 视频播放依赖 Range 请求实现拖动；非法区间返回 416 并附上文件总长度。
    const rangeHeader = request.headers.get('range')
    if (rangeHeader) {
      try {
        const { start, end } = parseRange(rangeHeader, file.size)
        const stream = createReadStream(file.path, { start, end })
        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
          status: 206,
          headers: {
            ...headers,
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${file.size}`
          }
        })
      } catch {
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Range': `bytes */${file.size}` }
        })
      }
    }

    // 未携带 Range 时返回完整文件。
    const stream = createReadStream(file.path)
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
      status: 200,
      headers: { ...headers, 'Content-Length': String(file.size) }
    })
  })
}

/** 把侧车状态变化广播给所有窗口（正常情况下只有一个）。 */
function broadcastStatus(status: SidecarStatusPush): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send(CHANNELS.APP_STATUS, status)
  }
}

/**
 * 加固默认会话：拒绝所有权限请求，并在打包环境下注入严格 CSP。
 *
 * 开发模式由 Vite dev server 自己下发 CSP；生产环境所有响应都强制套用
 * 白名单策略，`connect-src 'self'` 确保渲染进程不能直接访问外网或 localhost。
 */
function hardenSession(): void {
  const defaultSession = session.defaultSession

  // 麦克风、摄像头、通知、剪贴板读取等一律不授权。
  defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
  defaultSession.setPermissionCheckHandler(() => false)

  if (!app.isPackaged) return

  defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob: weiagent-media:",
            "media-src 'self' blob: weiagent-media:",
            "font-src 'self' data:",
            "connect-src 'self'",
            "object-src 'none'",
            "base-uri 'none'",
            "frame-ancestors 'none'"
          ].join('; ')
        ]
      }
    })
  })
}

/** 禁止任何 `<webview>` 挂载，缩小渲染进程可触达的攻击面。 */
function registerProtocolHandlers(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault())
  })
}
