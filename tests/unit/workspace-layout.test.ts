import { describe, expect, it } from 'vitest'
import {
  CENTER_MIN,
  LEFT_MIN,
  MIN_SPLIT,
  RESIZER_TOTAL,
  compactLayerWidth,
  computeFit,
  computeWorkspaceLayout,
  maxLeftWidth
} from '@renderer/features/workspace/layout'

describe('computeWorkspaceLayout', () => {
  it('switches to compact below the split minimum', () => {
    expect(computeWorkspaceLayout(732).mode).toBe('compact')
    expect(computeWorkspaceLayout(MIN_SPLIT - 1).mode).toBe('compact')
    expect(computeWorkspaceLayout(MIN_SPLIT).mode).toBe('split')
    expect(computeWorkspaceLayout(0)).toEqual({
      mode: 'compact',
      left: 0,
      center: 0
    })
  })

  it('keeps the width budget at every size', () => {
    for (const available of [904, 920, 996, 1060, 1156, 1372, 1920]) {
      const layout = computeWorkspaceLayout(available)
      expect(layout.mode).toBe('split')
      expect(layout.left + layout.center + RESIZER_TOTAL).toBe(available)
      expect(layout.center).toBeGreaterThanOrEqual(CENTER_MIN)
      expect(layout.left).toBeGreaterThanOrEqual(LEFT_MIN)
      expect(layout.left).toBeLessThanOrEqual(maxLeftWidth(available))
    }
  })

  it('defaults the dialog to 40% of the workbench width', () => {
    const laptop = computeWorkspaceLayout(996)
    expect(laptop).toMatchObject({ mode: 'split', left: 398, center: 590 })
    // 工作区内容宽度 = 中心 - 图层 148
    expect(laptop.center - 148).toBe(442)

    const wide = computeWorkspaceLayout(1156)
    expect(wide).toMatchObject({ left: 462, center: 686 })
    expect(wide.center - 148).toBe(538)
  })

  it('clamps extreme preferences without a jump', () => {
    const layout = computeWorkspaceLayout(996, 1000)
    expect(layout.left).toBeCloseTo(maxLeftWidth(996))
    expect(layout.left).toBeCloseTo(597.6)
    expect(layout.center).toBeCloseTo(390.4)
    expect(layout.left).toBeGreaterThanOrEqual(LEFT_MIN)
    expect(layout.left + layout.center + RESIZER_TOTAL).toBe(996)
  })
})

describe('computeFit', () => {
  it('fits a large document into a narrow stage and centers it', () => {
    const fit = computeFit(1280, 800, 272, 480, 16)
    expect(fit.zoom).toBeCloseTo(240 / 1280)
    expect(fit.panX).toBe(16)
    expect(fit.panY).toBe(165)
  })

  it('never upscales beyond 100%', () => {
    const fit = computeFit(400, 300, 1000, 800, 16)
    expect(fit.zoom).toBe(1)
    expect(fit.panX).toBe(300)
    expect(fit.panY).toBe(250)
  })

  it('degrades safely for zero-sized viewports', () => {
    expect(computeFit(1280, 800, 0, 0)).toEqual({ zoom: 1, panX: 0, panY: 0 })
  })
})

describe('compactLayerWidth', () => {
  it('stays within the icon-header range', () => {
    expect(compactLayerWidth(732)).toBe(148)
    expect(compactLayerWidth(465)).toBe(132)
  })
})
