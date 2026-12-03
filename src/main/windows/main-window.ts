/**
 * 主窗口创建与窗口状态持久化。
 *
 * 窗口使用最严格的 webPreferences（沙箱、隔离上下文、禁用 Node 与 webview），
 * 并在启动时恢复上次的尺寸与位置；若坐标已不在任何显示器内则回退到默认值。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, screen } from 'electron'
import {
  ZOOM_STEP,
  clampZoom,
  resolveCanvasZoomInput,
  resolveZoomInput
} from '@shared/lib/zoom'
import {
  applyWindowZoom,
  isCanvasZoomCapture,
  sendCanvasZoomShortcut
} from '../services/zoom'
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  fitWindowSize
} from './window-state'

/** 持久化到 `window-state.json` 的窗口状态。 */
interface WindowState {
  /** 窗口宽度（像素）。 */
  width: number
  /** 窗口高度（像素）。 */
  height: number
  /** 窗口左上角 X 坐标；缺省表示交给系统决定。 */
  x?: number
  /** 窗口左上角 Y 坐标；缺省表示交给系统决定。 */
  y?: number
  /** 关闭时是否处于最大化状态。 */
  maximized: boolean
}

/** 首次启动或状态文件损坏时使用的尺寸。 */
const DEFAULTS: WindowState = { width: 1280, height: 820, maximized: false }

/** 状态文件的绝对路径（位于 userData 目录）。 */
function stateFile(): string {
  return join(app.getPath('userData'), 'window-state.json')
}

/** 读取并校验窗口状态；任何异常都回退到默认值。 */
function loadState(): WindowState {
  try {
    const parsed = JSON.parse(readFileSync(stateFile(), 'utf8')) as Partial<WindowState>
    // 尺寸的有效性（最小/工作区）统一在 createMainWindow 里用 fitWindowSize 处理。
    const width = typeof parsed.width === 'number' ? parsed.width : DEFAULTS.width
    const height = typeof parsed.height === 'number' ? parsed.height : DEFAULTS.height
    return {
      width,
      height,
      ...(typeof parsed.x === 'number' ? { x: parsed.x } : {}),
      ...(typeof parsed.y === 'number' ? { y: parsed.y } : {}),
      maximized: Boolean(parsed.maximized)
    }
  } catch {
    return { ...DEFAULTS }
  }
}

/** 判断保存的位置是否仍落在某个显示器的工作区内（留出少量容差）。 */
function isVisibleOnSomeDisplay(state: WindowState): boolean {
  if (state.x === undefined || state.y === undefined) return false
  return screen.getAllDisplays().some((display) => {
    const { x, y, width, height } = display.workArea
    return (
      state.x! >= x - 50 &&
      state.y! >= y - 50 &&
      state.x! + state.width <= x + width + 100 &&
      state.y! + state.height <= y + height + 100
    )
  })
}

/** 主窗口创建选项：初始缩放与持久化回调。 */
export interface MainWindowOptions {
  /** 启动时应用的缩放因子。 */
  initialZoom?: number
  /** 快捷键/滚轮改变缩放后的持久化回调。 */
  onZoomChange?: (scale: number) => void
}

/** 创建主窗口，接好安全策略、状态保存与页面加载。 */
export function createMainWindow(options: MainWindowOptions = {}): BrowserWindow {
  const state = loadState()
  const visible = isVisibleOnSomeDisplay(state)
  const display =
    visible && state.x !== undefined && state.y !== undefined
      ? screen.getDisplayNearestPoint({ x: state.x, y: state.y })
      : screen.getPrimaryDisplay()
  const fitted = fitWindowSize(
    { width: state.width, height: state.height },
    display.workArea
  )
  const minWidth = Math.min(MIN_WINDOW_WIDTH, display.workArea.width)
  const minHeight = Math.min(MIN_WINDOW_HEIGHT, display.workArea.height)

  const window = new BrowserWindow({
    width: fitted.width,
    height: fitted.height,
    ...(visible ? { x: state.x, y: state.y } : {}),
    minWidth,
    minHeight,
    // 先隐藏，等首帧就绪再显示，避免白屏闪烁。
    show: false,
    backgroundColor: '#1f1f1f',
    title: 'WeiAgent',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // 渲染进程不得直接使用 Node、必须经过 preload 桥，并运行在沙箱中。
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      webviewTag: false
    }
  })

  if (state.maximized) window.maximize()

  // 界面缩放：manual 模式关闭 Chromium 的自动缩放，`zoom-changed` 仍会派发，
  // 由应用统一应用/持久化；同时关闭捏合视觉缩放。
  const initialZoom = clampZoom(options.initialZoom ?? 1)
  window.webContents.setZoomMode('manual')
  void window.webContents.setVisualZoomLevelLimits(1, 1).catch(() => undefined)

  // 每次导航（含 dev HMR）后重新应用保存的缩放。
  window.webContents.on('dom-ready', () => applyWindowZoom(window, initialZoom))

  // Cmd/Ctrl + +/-/0；只处理按下事件，忽略 AltGr 与自动重复。
  // before-input-event 先于菜单快捷键，preventDefault 会同时抑制默认页面缩放。
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.alt || input.isAutoRepeat) return
    if (!input.meta && !input.control) return
    // 画布聚焦且不在输入框时，缩放键交给画布；否则保持应用 UI 缩放。
    if (isCanvasZoomCapture(window.webContents)) {
      const canvasAction = resolveCanvasZoomInput(input.key, input.code)
      if (canvasAction) {
        event.preventDefault()
        sendCanvasZoomShortcut(window.webContents, canvasAction)
      }
      return
    }
    const action = resolveZoomInput(input.key, input.code)
    if (!action) return
    event.preventDefault()
    const current = window.webContents.getZoomFactor()
    const target =
      action === 'reset'
        ? 1
        : current + (action === 'in' ? ZOOM_STEP : -ZOOM_STEP)
    const scale = applyWindowZoom(window, target)
    options.onZoomChange?.(scale)
  })

  // Ctrl+滚轮/触控板请求缩放：manual 模式下不会自动缩放，由我们按方向调整。
  window.webContents.on('zoom-changed', (_event, direction) => {
    const current = window.webContents.getZoomFactor()
    const target = current + (direction === 'in' ? ZOOM_STEP : -ZOOM_STEP)
    const scale = applyWindowZoom(window, target)
    options.onZoomChange?.(scale)
  })

  // 显示器变化（拔插/缩放比例变化）时把窗口钳制回可见工作区；
  // 最大化/全屏状态不强制还原。
  const refitToDisplay = (): void => {
    if (window.isDestroyed() || window.isMaximized() || window.isFullScreen()) return
    const bounds = window.getBounds()
    const nearest = screen.getDisplayMatching(bounds)
    const sized = fitWindowSize(bounds, nearest.workArea)
    const x = Math.min(
      Math.max(bounds.x, nearest.workArea.x),
      nearest.workArea.x + nearest.workArea.width - sized.width
    )
    const y = Math.min(
      Math.max(bounds.y, nearest.workArea.y),
      nearest.workArea.y + nearest.workArea.height - sized.height
    )
    if (
      sized.width !== bounds.width ||
      sized.height !== bounds.height ||
      x !== bounds.x ||
      y !== bounds.y
    ) {
      window.setBounds({ x, y, ...sized })
    }
  }
  screen.on('display-removed', refitToDisplay)
  screen.on('display-metrics-changed', refitToDisplay)
  window.on('closed', () => {
    screen.removeListener('display-removed', refitToDisplay)
    screen.removeListener('display-metrics-changed', refitToDisplay)
  })

  window.once('ready-to-show', () => window.show())

  // 外部链接不在应用内打开，也不允许创建新窗口。
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  window.webContents.on('will-navigate', (event, url) => {
    const allowed = process.env.ELECTRON_RENDERER_URL
    if (allowed && url.startsWith(allowed)) return
    // 生产环境是单页本地应用，任何导航都不合法，一律阻止。
    event.preventDefault()
  })

  /** 将当前窗口几何信息写入状态文件；失败时忽略（下次用默认值）。 */
  const saveState = (): void => {
    if (window.isDestroyed()) return
    const bounds = window.getNormalBounds()
    const next: WindowState = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      maximized: window.isMaximized()
    }
    try {
      writeFileSync(stateFile(), JSON.stringify(next))
    } catch {
      // 状态保存失败不影响退出
    }
  }

  window.on('close', saveState)

  // 开发时加载 Vite dev server，生产时加载打包后的本地 HTML。
  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    const indexHtml = join(__dirname, '../renderer/index.html')
    if (!existsSync(indexHtml)) {
      throw new Error(`未找到渲染页面：${indexHtml}`)
    }
    void window.loadFile(indexHtml)
  }

  return window
}
