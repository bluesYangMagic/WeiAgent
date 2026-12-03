/**
 * 工作台布局计算。
 *
 * 只有「分栏 / 单栏」两档：分栏时为「对话 + 工作区」，工作区内部在
 * 画布与代码之间用 tab 切换，不再为代码单独分配一列。属性面板与代码
 * 文件树始终是抽屉，不参与宽度分配。
 */

/** 图层栏固定宽度。 */
export const LAYER_WIDTH = 148
/** 舞台最小宽度。 */
export const STAGE_MIN = 240
/** 工作区最小宽度 = 图层 + 舞台。 */
export const CENTER_MIN = LAYER_WIDTH + STAGE_MIN
/** 对话栏边界。 */
export const LEFT_MIN = 220
/** 默认左栏占工作台可用宽度的比例。 */
export const DEFAULT_LEFT_RATIO = 0.4
/** 左栏最大比例；同时受中心最小宽度约束。 */
export const LEFT_MAX_RATIO = 0.6
/** 图层栏可拖拽的最小宽度。 */
export const LAYER_MIN = 120
/** 对话栏与工作区之间的 8px 拖拽热区。 */
export const RESIZER_TOTAL = 8
/**
 * 分栏所需的最小可用宽度。
 *
 * 沿用原三栏模式的 904px 断点，窄窗继续使用现有单栏 tab 模式，
 * 避免改变既有体验。
 */
export const MIN_SPLIT = 904
/** 布局结果。 */
export interface WorkspaceLayout {
  mode: 'split' | 'compact'
  left: number
  /** 工作区宽度（画布或代码 tab 的可用宽度）；compact 下等于可用宽度。 */
  center: number
}

/** 数值夹取。 */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * 根据可用宽度与用户偏好计算布局。
 *
 * 保证分栏模式下 `left + center + RESIZER_TOTAL === available`
 * 且 `center >= CENTER_MIN`；可用宽度不足时退化为单栏。
 */
export function computeWorkspaceLayout(
  available: number,
  preferredLeft?: number
): WorkspaceLayout {
  if (!Number.isFinite(available) || available <= 0) {
    return { mode: 'compact', left: 0, center: 0 }
  }
  if (available < MIN_SPLIT) {
    return { mode: 'compact', left: 0, center: available }
  }

  const desired = preferredLeft ?? Math.round(available * DEFAULT_LEFT_RATIO)
  const left = clamp(desired, LEFT_MIN, maxLeftWidth(available))
  return { mode: 'split', left, center: available - left - RESIZER_TOTAL }
}

/** 左栏可拖拽的最大宽度：最多 60%，且保证中心最小宽度。 */
export function maxLeftWidth(available: number): number {
  const budget = available - CENTER_MIN - RESIZER_TOTAL
  return Math.max(LEFT_MIN, Math.min(available * LEFT_MAX_RATIO, budget))
}

/** 画布适应视口的结果。 */
export interface FitResult {
  zoom: number
  panX: number
  panY: number
}

/**
 * 计算让画布完整落在视口内的缩放与平移。
 *
 * 不放大超过 100%；四周保留 `pad` 像素；结果居中。
 */
export function computeFit(
  docWidth: number,
  docHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  pad = 16
): FitResult {
  if (
    !Number.isFinite(docWidth) ||
    !Number.isFinite(docHeight) ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    docWidth <= 0 ||
    docHeight <= 0 ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    return { zoom: 1, panX: 0, panY: 0 }
  }
  const zoom = clamp(
    Math.min(
      1,
      (viewportWidth - pad * 2) / docWidth,
      (viewportHeight - pad * 2) / docHeight
    ),
    0.05,
    1
  )
  return {
    zoom,
    panX: Math.round((viewportWidth - docWidth * zoom) / 2),
    panY: Math.round((viewportHeight - docHeight * zoom) / 2)
  }
}

/** 单栏模式下图层栏宽度。 */
export function compactLayerWidth(available: number): number {
  if (!Number.isFinite(available) || available <= 0) return LAYER_WIDTH
  return Math.round(clamp(available * 0.22, 132, LAYER_WIDTH))
}
