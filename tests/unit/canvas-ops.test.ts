import { describe, expect, it } from 'vitest'
import type { CanvasDocument } from '@shared/domain/canvas'
import { createCanvasDocument, parseCanvasDocument } from '@shared/domain/canvas'
import {
  addAsset,
  addLayer,
  adjustLayer,
  alignLayers,
  applyMask,
  auditCanvasLayout,
  boundsOfLayers,
  copyLayers,
  createGroupLayer,
  createImageLayer,
  createShapeLayer,
  createTextLayer,
  distributeLayers,
  duplicateLayers,
  generateLayout,
  groupLayers,
  isEffectivelyLocked,
  isEffectivelyVisible,
  moveLayer,
  mutedTextColor,
  pasteLayers,
  readableTextColor,
  rectContainsPoint,
  removeLayer,
  resizeCanvas,
  selectableRootIds,
  selectedLayerIds,
  selectionBounds,
  setSelection,
  summarizeAsText,
  summarizeDocument,
  ungroupLayer,
  updateLayer,
  worldRect
} from '@shared/lib/canvas-ops'

function base(): CanvasDocument {
  return createCanvasDocument(800, 600, '#000000')
}

function withLayers(): CanvasDocument {
  let doc = base()
  doc = addLayer(doc, createShapeLayer('a', 'rect', { name: '底', transform: { x: 0, y: 0, width: 100, height: 100 } }))
  doc = addLayer(doc, createTextLayer('b', '标题', { name: '标题', transform: { x: 10, y: 10, width: 200, height: 50 } }))
  return doc
}

describe('canvas-ops structural', () => {
  it('creates an empty document with the requested size', () => {
    const doc = base()
    expect(doc.meta.width).toBe(800)
    expect(doc.meta.height).toBe(600)
    expect(doc.rootOrder).toEqual([])
    expect(parseCanvasDocument(doc)).toBeTruthy()
  })

  it('adds layers in order and into groups', () => {
    let doc = withLayers()
    expect(doc.rootOrder).toEqual(['a', 'b'])
    doc = addLayer(doc, createGroupLayer('g'), { index: 1 })
    expect(doc.rootOrder).toEqual(['a', 'g', 'b'])
    doc = addLayer(doc, createShapeLayer('c', 'ellipse'), { parentId: 'g' })
    expect(doc.children.g).toEqual(['c'])
    expect(doc.layers.c?.parentId).toBe('g')
  })

  it('removes a group with its descendants and clears selection', () => {
    let doc = withLayers()
    doc = addLayer(doc, createGroupLayer('g'))
    doc = addLayer(doc, createShapeLayer('c', 'rect'), { parentId: 'g' })
    doc = setSelection(doc, { layerId: 'c' })
    doc = removeLayer(doc, 'g')
    expect(doc.layers.g).toBeUndefined()
    expect(doc.layers.c).toBeUndefined()
    expect(doc.selection.layerId).toBeNull()
  })

  it('reorders layers and rejects moving a group into itself', () => {
    let doc = withLayers()
    doc = moveLayer(doc, 'b', { index: 0 })
    expect(doc.rootOrder).toEqual(['b', 'a'])
    doc = addLayer(doc, createGroupLayer('g'))
    doc = addLayer(doc, createShapeLayer('c', 'rect'), { parentId: 'g' })
    // 把分组移动到自身内部会形成环。
    expect(() => moveLayer(doc, 'g', { parentId: 'g' })).toThrow()
  })

  it('clamps opacity and transform values', () => {
    const doc = withLayers()
    const next = updateLayer(doc, 'a', {
      opacity: 5,
      transform: { rotation: 99999, width: -10 }
    })
    expect(next.layers.a?.opacity).toBe(1)
    expect(next.layers.a?.transform.rotation).toBe(3600)
    expect(next.layers.a?.transform.width).toBe(0)
  })
})

describe('canvas-ops adjustments and masks', () => {
  it('clamps adjustments and resets them', () => {
    const doc = withLayers()
    const adjusted = adjustLayer(doc, 'a', { brightness: 500, blur: -3 })
    expect(adjusted.layers.a?.adjustments.brightness).toBe(100)
    expect(adjusted.layers.a?.adjustments.blur).toBe(0)
    const reset = adjustLayer(adjusted, 'a', {}, true)
    expect(reset.layers.a?.adjustments.brightness).toBe(0)
  })

  it('merges mask defaults, inverts and removes', () => {
    const doc = withLayers()
    const masked = applyMask(doc, 'a', { kind: 'linear', feather: 999 })
    expect(masked.layers.a?.mask?.kind).toBe('linear')
    expect(masked.layers.a?.mask?.feather).toBe(200)
    const inverted = applyMask(masked, 'a', { invert: true })
    expect(inverted.layers.a?.mask?.invert).toBe(true)
    const removed = applyMask(inverted, 'a', null)
    expect(removed.layers.a?.mask).toBeUndefined()
  })
})

describe('canvas-ops selection and summary', () => {
  it('computes rect and polygon bounds', () => {
    expect(
      selectionBounds({ layerId: null, feather: 0, rect: { x: 10, y: 20, width: 30, height: 40 } })
    ).toEqual({ x: 10, y: 20, width: 30, height: 40 })
    expect(
      selectionBounds({
        layerId: null,
        feather: 0,
        polygon: [
          { x: 5, y: 5 },
          { x: 25, y: 10 },
          { x: 15, y: 30 }
        ]
      })
    ).toEqual({ x: 5, y: 5, width: 20, height: 25 })
    expect(selectionBounds({ layerId: null, feather: 0 })).toBeNull()
  })

  it('summarizes layers in paint order and truncates text', () => {
    const doc = withLayers()
    const summary = summarizeDocument(doc)
    expect(summary.layers.map((layer) => layer.id)).toEqual(['a', 'b'])
    expect(summary.layers[1]?.text).toBe('标题')
    expect(summarizeAsText(doc)).toContain('图层（底→顶')
  })
})

describe('canvas-ops white artboard defaults', () => {
  it('creates documents with a white background', () => {
    expect(createCanvasDocument().meta.background).toBe('#ffffff')
    const doc = generateLayout(createCanvasDocument())
    expect(doc.meta.background).toBe('#ffffff')
  })

  it('generates readable text colors on white', () => {
    const doc = generateLayout(createCanvasDocument())
    const title = Object.values(doc.layers).find((layer) => layer.name === '标题')
    const subtitle = Object.values(doc.layers).find((layer) => layer.name === '副标题')
    expect(title?.type === 'text' ? title.color : '').toBe('#0f172a')
    expect(subtitle?.type === 'text' ? subtitle.color : '').toBe('#475569')
  })

  it('picks text colors by background luminance', () => {
    expect(readableTextColor('#ffffff')).toBe('#0f172a')
    expect(readableTextColor('#181818')).toBe('#f8fafc')
    expect(readableTextColor('linear-gradient(#000, #fff)')).toBe('#f8fafc')
    expect(mutedTextColor('#ffffff')).toBe('#475569')
    expect(mutedTextColor('#000000')).toBe('#cbd5e1')
  })
})

describe('canvas-ops layout generation', () => {
  it('creates a background, title, subtitle and three cards', () => {
    let index = 0
    const doc = generateLayout(base(), { headline: '发布' }, () => `id${(index += 1)}`)
    // 背景 + 强调条 + 标题 + 副标题 + 三张卡片
    expect(doc.rootOrder.length).toBe(7)
    expect(doc.layers[doc.rootOrder[0]!]?.type).toBe('shape')
    expect(Object.values(doc.layers).some((layer) => layer.type === 'text')).toBe(true)
  })

  it('replaces or keeps existing layers', () => {
    const existing = withLayers()
    const replaced = generateLayout(existing, {})
    expect(replaced.layers.a).toBeUndefined()
    const kept = generateLayout(existing, { replace: false })
    expect(kept.layers.a).toBeDefined()
    expect(kept.rootOrder.length).toBeGreaterThan(2)
  })

  it('rejects invalid documents', () => {
    const doc = base()
    expect(() =>
      parseCanvasDocument({ ...doc, meta: { ...doc.meta, width: 1 } })
    ).toThrow()
    expect(() =>
      parseCanvasDocument({ ...doc, layers: { x: { id: 'x' } } })
    ).toThrow()
  })
})

describe('canvas-ops assets', () => {
  it('creates image layers referencing assets', () => {
    const doc = addLayer(base(), createImageLayer('img', 'a'.repeat(32)))
    expect(doc.layers.img?.type).toBe('image')
    expect((doc.layers.img as { assetId: string }).assetId).toBe('a'.repeat(32))
  })
})

describe('canvas-ops multi selection', () => {
  it('normalizes layerIds and keeps the region selection', () => {
    let doc = withLayers()
    doc = setSelection(doc, {
      layerIds: ['a', 'missing', 'a', 'b'],
      layerId: 'a'
    })
    expect(doc.selection.layerIds).toEqual(['a', 'b'])
    expect(doc.selection.layerId).toBe('b')

    doc = setSelection(doc, { rect: { x: 1, y: 2, width: 3, height: 4 } })
    expect(doc.selection.layerIds).toEqual(['a', 'b'])
    expect(doc.selection.rect?.width).toBe(3)

    doc = setSelection(doc, { layerId: 'a' })
    expect(doc.selection.layerIds).toBeUndefined()
    expect(doc.selection.layerId).toBe('a')
    expect(doc.selection.rect?.width).toBe(3)
  })

  it('cleans layerIds when layers are removed', () => {
    let doc = withLayers()
    doc = setSelection(doc, { layerIds: ['a', 'b'] })
    doc = removeLayer(doc, 'b')
    expect(doc.selection.layerIds).toEqual(['a'])
    expect(doc.selection.layerId).toBe('a')
    expect(selectedLayerIds(doc)).toEqual(['a'])
  })
})

describe('canvas-ops world coordinates and layout', () => {
  function boxes(): CanvasDocument {
    let doc = base()
    doc = addLayer(
      doc,
      createShapeLayer('a', 'rect', {
        name: 'A',
        transform: { x: 100, y: 100, width: 100, height: 100 }
      })
    )
    doc = addLayer(
      doc,
      createShapeLayer('b', 'rect', {
        name: 'B',
        transform: { x: 300, y: 200, width: 100, height: 50 }
      })
    )
    return doc
  }

  it('groups and ungroups without moving layers in world space', () => {
    const doc = boxes()
    const beforeA = worldRect(doc, doc.layers.a!)
    const beforeB = worldRect(doc, doc.layers.b!)

    const grouped = groupLayers(doc, ['a', 'b'], {
      idFactory: () => 'g1',
      name: '卡片组'
    })
    const group = grouped.doc.layers.g1!
    expect(group.type).toBe('group')
    expect(group.transform).toMatchObject({ x: 100, y: 100, width: 300, height: 150 })
    expect(grouped.doc.children.g1).toEqual(['a', 'b'])
    expect(worldRect(grouped.doc, grouped.doc.layers.a!)).toEqual(beforeA)
    expect(worldRect(grouped.doc, grouped.doc.layers.b!)).toEqual(beforeB)

    const ungrouped = ungroupLayer(grouped.doc, 'g1')
    expect(ungrouped.doc.layers.g1).toBeUndefined()
    expect(ungrouped.affected).toEqual(['a', 'b'])
    expect(worldRect(ungrouped.doc, ungrouped.doc.layers.a!)).toEqual(beforeA)
    expect(worldRect(ungrouped.doc, ungrouped.doc.layers.b!)).toEqual(beforeB)
    expect(ungrouped.doc.rootOrder).toEqual(['a', 'b'])
  })

  it('aligns to the canvas and to the selection bounds', () => {
    const doc = boxes()
    const left = alignLayers(doc, ['a', 'b'], 'left', 'canvas')
    expect(left.layers.a?.transform.x).toBe(0)
    expect(left.layers.b?.transform.x).toBe(0)

    const centered = alignLayers(doc, ['a', 'b'], 'hcenter', 'canvas')
    // 画布中线 400，两个图层中心分别 150/350 → 位移 250/50
    expect(centered.layers.a?.transform.x).toBe(350)
    expect(centered.layers.b?.transform.x).toBe(350)

    const selectionRight = alignLayers(doc, ['a', 'b'], 'right', 'selection')
    expect(selectionRight.layers.a?.transform.x).toBe(300)
    expect(selectionRight.layers.b?.transform.x).toBe(300)
  })

  it('distributes layers with equal gaps', () => {
    let doc = base()
    for (const [id, x] of [
      ['a', 0],
      ['b', 50],
      ['c', 300]
    ] as const) {
      doc = addLayer(
        doc,
        createShapeLayer(id, 'rect', {
          transform: { x, y: 0, width: 100, height: 100 }
        })
      )
    }
    const result = distributeLayers(doc, ['a', 'b', 'c'], 'horizontal')
    expect(result.layers.a?.transform.x).toBe(0)
    expect(result.layers.b?.transform.x).toBe(150)
    expect(result.layers.c?.transform.x).toBe(300)
  })

  it('duplicates a group with its children and offsets the root', () => {
    const grouped = groupLayers(boxes(), ['a', 'b'], { idFactory: () => 'g1' })
    let index = 0
    const result = duplicateLayers(grouped.doc, ['g1'], {
      idFactory: (prefix = 'l') => `${prefix}_${(index += 1)}`,
      offsetX: 20,
      offsetY: 10
    })
    const newGroupId = result.affected[0]!
    const newGroup = result.doc.layers[newGroupId]
    expect(newGroup?.type).toBe('group')
    expect(newGroup?.name).toBe('分组 副本')
    expect(newGroup?.transform).toMatchObject({ x: 120, y: 110, width: 300, height: 150 })
    const children = result.doc.children[newGroupId] ?? []
    expect(children.length).toBe(2)
    // 子层保留组内局部坐标。
    expect(result.doc.layers[children[0]!]?.transform).toMatchObject({ x: 0, y: 0 })
  })

  it('pastes a copied child back at its world position', () => {
    const grouped = groupLayers(boxes(), ['a', 'b'], {
      idFactory: () => 'g1'
    }).doc
    const clipboard = copyLayers(grouped, ['b'])
    expect(clipboard).not.toBeNull()
    const pasted = pasteLayers(grouped, clipboard!, {
      idFactory: (prefix = 'l') => `new_${prefix}`,
      offsetX: 10,
      offsetY: 10
    })
    const newId = pasted.affected[0]!
    // b 在世界坐标 (300, 200)，粘贴后偏移到 (310, 210)。
    expect(pasted.doc.layers[newId]?.transform).toMatchObject({ x: 310, y: 210 })
  })

  it('computes world bounds and resizes the canvas', () => {
    const grouped = groupLayers(boxes(), ['a', 'b'], { idFactory: () => 'g1' })
    expect(boundsOfLayers(grouped.doc, ['a'])).toEqual({
      x: 100,
      y: 100,
      width: 100,
      height: 100
    })
    expect(boundsOfLayers(grouped.doc, ['g1'])).toEqual({
      x: 100,
      y: 100,
      width: 300,
      height: 150
    })
    const resized = resizeCanvas(grouped.doc, { width: 1080, height: 1080 })
    expect(resized.meta.width).toBe(1080)
  })
})

describe('canvas-ops summary and validation', () => {
  it('shows hierarchy, text styles and shadow in the summary', () => {
    let doc = withLayers()
    doc = updateLayer(doc, 'b', {
      shadow: { x: 0, y: 4, blur: 8, spread: 0, color: '#00000080' }
    })
    doc = groupLayers(doc, ['a', 'b'], { idFactory: () => 'g1' }).doc
    const text = summarizeAsText(doc)
    expect(text).toContain('[group]')
    expect(text).toContain('parent=g1')
    expect(text).toContain('font=Inter, sans-serif 48/600')
    expect(text).toContain('shadow=0,4,8,0')
  })

  it('shows the asset id for image layers', () => {
    let doc = base()
    doc = addAsset(doc, {
      id: 'asset1',
      name: 'login.png',
      kind: 'image',
      uri: 'weiagent-media://media/asset1',
      width: 100,
      height: 80,
      mime: 'image/png',
      createdAt: '2026-01-01T00:00:00.000Z'
    })
    doc = addLayer(
      doc,
      createImageLayer('img1', 'asset1', {
        transform: { x: 0, y: 0, width: 100, height: 80 }
      })
    )
    const text = summarizeAsText(doc)
    expect(text).toContain('asset=asset1')
    expect(text).toContain('asset1 "login.png"')
  })

  it('keeps legacy documents parseable', () => {
    const doc = base()
    const legacy = {
      ...doc,
      selection: { layerId: null, feather: 0 }
    }
    expect(() => parseCanvasDocument(legacy)).not.toThrow()
  })

  it('applies transform and parent change in one update', () => {
    let doc = withLayers()
    doc = addLayer(doc, createGroupLayer('g'))
    const next = updateLayer(doc, 'b', {
      parentId: 'g',
      transform: { x: 50, y: 60 }
    })
    expect(next.layers.b?.parentId).toBe('g')
    expect(next.layers.b?.transform).toMatchObject({ x: 50, y: 60 })
  })
})

describe('compact summary and layout audit', () => {
  it('keeps every layer in a compact large-canvas summary', () => {
    let doc = createCanvasDocument(1280, 2080)
    for (let index = 0; index < 181; index += 1) {
      doc = addLayer(
        doc,
        createTextLayer(`t${index}`, `第 ${index} 层文本 ${'内容'.repeat(30)}`, {
          transform: { x: 10, y: index * 10, width: 400, height: 20 }
        })
      )
    }
    const text = summarizeAsText(doc, { compact: true })
    expect(text.length).toBeLessThanOrEqual(16000)
    expect(text).toContain('- t0 ')
    expect(text).toContain('- t180 ')
  })

  it('audits same-depth overlaps and ignores backgrounds/containment', () => {
    let doc = createCanvasDocument(400, 300)
    doc = addLayer(
      doc,
      createShapeLayer('bg', 'rect', {
        name: '背景',
        transform: { x: 0, y: 0, width: 400, height: 300 },
        fill: '#ffffff'
      })
    )
    doc = addLayer(
      doc,
      createTextLayer('a', 'A', {
        name: '标题',
        transform: { x: 10, y: 10, width: 200, height: 40 }
      })
    )
    doc = addLayer(
      doc,
      createTextLayer('b', 'B', {
        name: '水印',
        transform: { x: 60, y: 20, width: 40, height: 40 }
      })
    )
    doc = addLayer(
      doc,
      createShapeLayer('card', 'rect', {
        name: '卡片',
        transform: { x: 10, y: 60, width: 200, height: 100 },
        fill: '#eeeeee'
      })
    )
    doc = addLayer(
      doc,
      createTextLayer('label', 'L', {
        name: '文字',
        transform: { x: 20, y: 70, width: 100, height: 30 }
      })
    )
    const audit = auditCanvasLayout(doc)
    expect(audit.overlapCount).toBe(1)
    expect(audit.overlaps[0]?.a.id).toBe('a')
    expect(audit.overlaps[0]?.b.id).toBe('b')
  })

  it('reports off-canvas layers and ignores hidden ones', () => {
    let doc = createCanvasDocument(400, 300)
    doc = addLayer(
      doc,
      createShapeLayer('off', 'rect', {
        name: '越界',
        transform: { x: 380, y: 10, width: 100, height: 40 },
        fill: '#ff0000'
      })
    )
    doc = addLayer(
      doc,
      createShapeLayer('hidden', 'rect', {
        name: '隐藏',
        visible: false,
        transform: { x: 10, y: 10, width: 100, height: 100 },
        fill: '#00ff00'
      })
    )
    const audit = auditCanvasLayout(doc)
    expect(audit.offCanvasCount).toBe(1)
    expect(audit.offCanvas[0]?.id).toBe('off')
  })
})

describe('canvas selection helpers', () => {
  it('reports effective lock/visibility through ancestors', () => {
    let locked = createCanvasDocument()
    locked = addLayer(locked, createGroupLayer('g', { locked: true }))
    locked = addLayer(locked, createShapeLayer('child', 'rect'), {
      parentId: 'g'
    })
    expect(isEffectivelyLocked(locked, 'child')).toBe(true)
    expect(isEffectivelyLocked(locked, 'g')).toBe(true)

    let hidden = createCanvasDocument()
    hidden = addLayer(hidden, createGroupLayer('h', { visible: false }))
    hidden = addLayer(hidden, createShapeLayer('c2', 'rect'), {
      parentId: 'h'
    })
    expect(isEffectivelyVisible(hidden, 'c2')).toBe(false)
    expect(isEffectivelyVisible(hidden, 'h')).toBe(false)
  })

  it('selects only visible unlocked roots', () => {
    let doc = createCanvasDocument()
    doc = addLayer(doc, createShapeLayer('a', 'rect'))
    doc = addLayer(doc, createShapeLayer('b', 'rect', { locked: true }))
    doc = addLayer(doc, createGroupLayer('g', { visible: false }))
    doc = addLayer(doc, createShapeLayer('child', 'rect'), { parentId: 'g' })
    expect(selectableRootIds(doc)).toEqual(['a'])
  })

  it('hits rect boundaries inclusively', () => {
    const rect = { x: 10, y: 20, width: 100, height: 50 }
    expect(rectContainsPoint(rect, { x: 10, y: 20 })).toBe(true)
    expect(rectContainsPoint(rect, { x: 110, y: 70 })).toBe(true)
    expect(rectContainsPoint(rect, { x: 9, y: 20 })).toBe(false)
    expect(rectContainsPoint(rect, { x: 110.1, y: 70 })).toBe(false)
  })
})
