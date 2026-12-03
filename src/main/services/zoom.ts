/**
 * 主窗口界面缩放。
 *
 * 所有入口（快捷键、设置滑块、设置整包保存）都走这里：统一钳制范围、
 * 应用 `webContents.setZoomFactor`，并向渲染进程推送最终值。
 */
import type { BrowserWindow, WebContents } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import { clampZoom, type CanvasZoomAction } from '@shared/lib/zoom'

/** 应用缩放并推送 `APP_ZOOM_CHANGED`；返回最终生效值。 */
export function applyWindowZoom(window: BrowserWindow, scale: number): number {
  const next = clampZoom(scale)
  if (window.isDestroyed()) return next
  try {
    window.webContents.setZoomFactor(next)
    window.webContents.send(CHANNELS.APP_ZOOM_CHANGED, { scale: next })
  } catch {
    // 窗口正在销毁时 setZoomFactor 可能抛错；下一次创建会重新应用设置。
  }
  return next
}

/** 已开启“画布缩放捕获”的窗口。 */
const canvasZoomCaptures = new WeakSet<WebContents>()

/** 开启/关闭画布缩放捕获；关闭时 Cmd/Ctrl 仍调整应用 UI 缩放。 */
export function setCanvasZoomCapture(
  contents: WebContents,
  active: boolean
): void {
  if (active) canvasZoomCaptures.add(contents)
  else canvasZoomCaptures.delete(contents)
}

/** 当前窗口是否处于画布缩放捕获。 */
export function isCanvasZoomCapture(contents: WebContents): boolean {
  return canvasZoomCaptures.has(contents)
}

/** 把缩放动作转发给渲染进程的画布。 */
export function sendCanvasZoomShortcut(
  contents: WebContents,
  action: CanvasZoomAction
): void {
  if (contents.isDestroyed()) return
  contents.send(CHANNELS.CANVAS_ZOOM_SHORTCUT, { action })
}
