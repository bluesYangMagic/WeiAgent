/**
 * 窗口尺寸的纯函数计算。
 *
 * 恢复上次窗口大小时必须同时满足：不小于可用下限、不超过当前显示器工作区
 * （留出边距）。放在独立文件里便于在 Node 环境的 Vitest 中测试，避免依赖
 * Electron 的 `screen`。
 */

/** 窗口最小宽度（DIP）。 */
export const MIN_WINDOW_WIDTH = 800
/** 窗口最小高度（DIP）。 */
export const MIN_WINDOW_HEIGHT = 560
/** 与显示器工作区保留的边距（DIP）。 */
export const WORK_AREA_MARGIN = 40

/** 宽高（DIP）。 */
export interface WindowSize {
  width: number
  height: number
}

/** 把窗口尺寸钳制到工作区与最小值之间；工作区过小时以工作区为准。 */
export function fitWindowSize(size: WindowSize, workArea: WindowSize): WindowSize {
  const maxWidth = Math.max(1, workArea.width - WORK_AREA_MARGIN)
  const maxHeight = Math.max(1, workArea.height - WORK_AREA_MARGIN)
  const minWidth = Math.min(MIN_WINDOW_WIDTH, maxWidth)
  const minHeight = Math.min(MIN_WINDOW_HEIGHT, maxHeight)
  return {
    width: Math.round(Math.min(Math.max(size.width, minWidth), maxWidth)),
    height: Math.round(Math.min(Math.max(size.height, minHeight), maxHeight))
  }
}
