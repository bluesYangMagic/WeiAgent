/**
 * 画布拖动的吸附计算。
 *
 * 输入是待移动图层的世界坐标包围盒、其他图层/画布边缘作为目标，输出需要
 * 追加的平移量与参考线位置。纯函数，渲染层只负责画线。
 */
import type { CanvasRect } from '../domain/canvas'

/** 一条吸附参考线。 */
export interface SnapGuide {
  axis: 'x' | 'y'
  /** 世界坐标中的位置。 */
  position: number
}

/** 吸附结果。 */
export interface SnapResult {
  dx: number
  dy: number
  guides: SnapGuide[]
}

/** 默认吸附阈值（画布像素，调用方按 zoom 换算）。 */
export const SNAP_THRESHOLD = 6

/** 一条线上的三个候选点：起点/中点/终点。 */
function linesOf(start: number, size: number): number[] {
  return [start, start + size / 2, start + size]
}

/** 在候选位移中找出距离最近且不超过阈值的一个。 */
function nearest(
  candidates: number[],
  targets: number[],
  threshold: number
): { delta: number; target: number } | null {
  let best: { delta: number; target: number } | null = null
  for (const candidate of candidates) {
    for (const target of targets) {
      const delta = target - candidate
      if (Math.abs(delta) > threshold) continue
      if (!best || Math.abs(delta) < Math.abs(best.delta)) {
        best = { delta, target }
      }
    }
  }
  return best
}

/**
 * 计算吸附平移量。
 *
 * `targets` 是其他图层与画布的包围盒；画布的边与中线会自动加入。
 */
export function snapBox(
  box: CanvasRect,
  targets: CanvasRect[],
  canvas: { width: number; height: number },
  threshold: number = SNAP_THRESHOLD
): SnapResult {
  const xTargets: number[] = [0, canvas.width / 2, canvas.width]
  const yTargets: number[] = [0, canvas.height / 2, canvas.height]
  for (const target of targets) {
    xTargets.push(...linesOf(target.x, target.width))
    yTargets.push(...linesOf(target.y, target.height))
  }

  const xMatch = nearest(linesOf(box.x, box.width), xTargets, threshold)
  const yMatch = nearest(linesOf(box.y, box.height), yTargets, threshold)

  const guides: SnapGuide[] = []
  if (xMatch) guides.push({ axis: 'x', position: Math.round(xMatch.target) })
  if (yMatch) guides.push({ axis: 'y', position: Math.round(yMatch.target) })

  return {
    dx: xMatch ? Math.round(xMatch.delta) : 0,
    dy: yMatch ? Math.round(yMatch.delta) : 0,
    guides
  }
}
