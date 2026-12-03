import { describe, expect, it, vi } from 'vitest'
import { createCanvasDocument } from '@shared/domain/canvas'
import {
  MAX_EXPORT_DIMENSION,
  planCanvasExport
} from '@shared/lib/canvas-export-plan'
import { addLayer, createShapeLayer, setSelection } from '@shared/lib/canvas-ops'
import {
  CanvasExportService,
  type SaveImageInput
} from '../../src/main/services/canvas-export.service'
import type { PreviewService } from '../../src/main/services/preview.service'
import type { WorkspaceRepository } from '../../src/main/repositories/workspace.repo'

const doc = createCanvasDocument(1280, 800, '#101418')

describe('planCanvasExport', () => {
  it('exports the full canvas at the requested scale', () => {
    const plan = planCanvasExport(doc, { format: 'png', scale: 2 })
    expect(plan).toMatchObject({
      clip: { x: 0, y: 0, width: 1280, height: 800 },
      outputWidth: 2560,
      outputHeight: 1600,
      effectiveScale: 2,
      mime: 'image/png',
      extension: '.png',
      transparent: false
    })
  })

  it('reduces the effective scale beyond the 4096 limit', () => {
    const plan = planCanvasExport(doc, { format: 'png', scale: 4 })!
    expect(Math.max(plan.outputWidth, plan.outputHeight)).toBe(MAX_EXPORT_DIMENSION)
    expect(plan.effectiveScale).toBeCloseTo(3.2)
    expect(plan.outputWidth).toBe(4096)
    expect(plan.outputHeight).toBe(2560)
  })

  it('crops to the selection with padding', () => {
    const plan = planCanvasExport(doc, {
      format: 'png',
      scale: 2,
      selectionOnly: true,
      selectionBox: { x: 100, y: 100, width: 200, height: 100 },
      padding: 10
    })
    expect(plan?.clip).toEqual({ x: 90, y: 90, width: 220, height: 120 })
    expect(plan?.outputWidth).toBe(440)
    expect(plan?.outputHeight).toBe(240)
  })

  it('falls back to the rect selection and returns null without any selection', () => {
    const plan = planCanvasExport(doc, {
      format: 'png',
      scale: 1,
      selectionOnly: true,
      rectSelection: { x: 10, y: 20, width: 100, height: 50 }
    })
    expect(plan?.clip).toEqual({ x: 10, y: 20, width: 100, height: 50 })
    expect(
      planCanvasExport(doc, { format: 'png', scale: 1, selectionOnly: true })
    ).toBeNull()
  })

  it('never keeps transparency for jpeg and clamps quality', () => {
    const plan = planCanvasExport(doc, {
      format: 'jpeg',
      scale: 1,
      quality: 500,
      transparent: true
    })
    expect(plan?.transparent).toBe(false)
    expect(plan?.extension).toBe('.jpg')
    expect(plan?.quality).toBe(100)
    expect(plan?.mime).toBe('image/jpeg')
  })

  it('allows a transparent PNG', () => {
    const plan = planCanvasExport(doc, {
      format: 'png',
      scale: 1,
      transparent: true
    })
    expect(plan?.transparent).toBe(true)
  })
})

describe('CanvasExportService', () => {
  function selectedDoc() {
    let canvas = createCanvasDocument(800, 600, '#101418')
    canvas = addLayer(
      canvas,
      createShapeLayer('a', 'rect', {
        transform: { x: 100, y: 100, width: 100, height: 50 }
      })
    )
    return setSelection(canvas, { layerIds: ['a'] })
  }

  function makeService(save: (input: SaveImageInput) => Promise<{ saved: boolean; path?: string }>) {
    const capture = vi.fn(async () => ({
      buffer: Buffer.from('image'),
      mime: 'image/jpeg',
      width: 200,
      height: 100
    }))
    const previews = { captureCanvasBuffer: capture } as unknown as PreviewService
    const repo = {
      get: () => ({ title: '我的 海报.png', kind: 'canvas', canvas: selectedDoc() })
    } as unknown as WorkspaceRepository
    return {
      capture,
      service: new CanvasExportService(repo, previews, save)
    }
  }

  it('exports the selected bounds at the requested format and scale', async () => {
    const saved: { input: SaveImageInput | null } = { input: null }
    const { service, capture } = makeService(async (input) => {
      saved.input = input
      return { saved: true, path: '/tmp/poster.jpg' }
    })
    const result = await service.exportCanvas(null, {
      workspaceId: 'w1',
      format: 'jpeg',
      scale: 2,
      selectionOnly: true
    })

    expect(capture).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        width: 200,
        height: 100,
        offsetX: 100,
        offsetY: 100,
        scale: 2,
        format: 'jpeg',
        transparent: false,
        quality: 90
      })
    )
    expect(saved.input?.suggestedName).toBe('我的 海报.jpg')
    expect(saved.input?.mime).toBe('image/jpeg')
    expect(result).toMatchObject({
      saved: true,
      path: '/tmp/poster.jpg',
      width: 200,
      height: 100,
      scale: 2
    })
  })

  it('returns saved=false when the dialog is cancelled', async () => {
    const { service } = makeService(async () => ({ saved: false }))
    const result = await service.exportCanvas(null, {
      workspaceId: 'w1',
      format: 'png',
      scale: 1,
      selectionOnly: true
    })
    expect(result).toEqual({ saved: false })
  })

  it('rejects selection-only export without a selection', async () => {
    const capture = vi.fn()
    const previews = { captureCanvasBuffer: capture } as unknown as PreviewService
    const repo = {
      get: () => ({
        title: '空画布',
        kind: 'canvas',
        canvas: createCanvasDocument(800, 600)
      })
    } as unknown as WorkspaceRepository
    const service = new CanvasExportService(repo, previews, async () => ({ saved: false }))
    await expect(
      service.exportCanvas(null, {
        workspaceId: 'w1',
        format: 'png',
        scale: 1,
        selectionOnly: true
      })
    ).rejects.toThrow(/请先选择/)
    expect(capture).not.toHaveBeenCalled()
  })
})
