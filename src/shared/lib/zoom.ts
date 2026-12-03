/**
 * 界面缩放的共享常量与纯函数。
 *
 * 缩放因子同时被主进程（快捷键/IPC）、设置仓储（脏数据校验）与渲染进程
 * （设置滑块）使用，集中在这里避免三处范围不一致。
 */

/** 最小缩放因子（75%）。 */
export const ZOOM_MIN = 0.75
/** 最大缩放因子（150%）；更高由系统 DPI 缩放承担，避免小窗口内容不可用。 */
export const ZOOM_MAX = 1.5
/** 快捷键每次调整的步长。 */
export const ZOOM_STEP = 0.1

/** 把任意输入钳制为合法缩放因子；非法值回退 100%，并四舍五入到 2 位。 */
export function clampZoom(scale: unknown): number {
  if (typeof scale !== 'number' || !Number.isFinite(scale)) return 1
  const rounded = Math.round(scale * 100) / 100
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, rounded))
}

/** 一次缩放快捷键对应的动作。 */
export type ZoomInputAction = 'in' | 'out' | 'reset' | null

/**
 * 把键盘事件的 `key`/`code` 映射为缩放动作。
 *
 * 同时接受 `=`/`+`、小键盘加减与 Shift 组合，兼容不同键盘布局；
 * 主进程还会额外过滤 Alt/AltGr 与自动重复。
 */
export function resolveZoomInput(key: string, code: string): ZoomInputAction {
  const normalizedKey = key.toLowerCase()
  const normalizedCode = code.toLowerCase()
  if (
    normalizedKey === '0' ||
    normalizedCode === 'digit0' ||
    normalizedCode === 'numpad0'
  ) {
    return 'reset'
  }
  if (
    normalizedKey === '=' ||
    normalizedKey === '+' ||
    normalizedCode === 'equal' ||
    normalizedCode === 'numpadadd'
  ) {
    return 'in'
  }
  if (
    normalizedKey === '-' ||
    normalizedKey === '_' ||
    normalizedCode === 'minus' ||
    normalizedCode === 'numpadsubtract'
  ) {
    return 'out'
  }
  return null
}

/** 画布缩放的快捷键动作；`fit` 表示适应视口。 */
export type CanvasZoomAction = 'in' | 'out' | 'reset' | 'fit'

/**
 * 画布聚焦时的 Cmd/Ctrl 缩放映射。
 *
 * 复用应用缩放的无修饰键映射，并额外把 1 映射为“适应视口”。
 */
export function resolveCanvasZoomInput(
  key: string,
  code: string
): CanvasZoomAction | null {
  const action = resolveZoomInput(key, code)
  if (action) return action
  const normalizedKey = key.toLowerCase()
  const normalizedCode = code.toLowerCase()
  if (
    normalizedKey === '1' ||
    normalizedCode === 'digit1' ||
    normalizedCode === 'numpad1'
  ) {
    return 'fit'
  }
  return null
}
