import { describe, expect, it } from 'vitest'
import { createCanvasDocument } from '@shared/domain/canvas'
import type { CanvasDocument } from '@shared/domain/canvas'
import {
  addAsset,
  addLayer,
  createImageLayer,
  createShapeLayer,
  createTextLayer
} from '@shared/lib/canvas-ops'
import {
  CanvasToolError,
  executeCanvasTool,
  summarizeToolCall
} from '../../src/main/services/canvas-tools'

function factory(): (prefix?: string) => string {
  let index = 0
  return (prefix = 'l') => `${prefix}_${(index += 1)}`
}

function run(
  name: string,
  args: Record<string, unknown>,
  doc: CanvasDocument = createCanvasDocument(800, 600),
  idFactory = factory()
) {
  return executeCanvasTool(name, JSON.stringify(args), {
    workspaceId: 'w1',
    doc,
    idFactory
  })
}

function docWith(
  make: (doc: CanvasDocument) => CanvasDocument,
  base = createCanvasDocument(800, 600)
): CanvasDocument {
  return make(base)
}

describe('canvas_compose', () => {
  it('builds a full page from an explicit layer list', async () => {
    const result = await run('canvas_compose', {
      canvas: { width: 1080, height: 1080, background: '#111827' },
      layers: [
        { type: 'shape', name: '背景', x: 0, y: 0, width: 1080, height: 1080, fill: '#111827' },
        {
          type: 'text',
          name: '标题',
          text: '新品发布',
          x: 80,
          y: 120,
          width: 920,
          height: 120,
          fontSize: 72,
          fontWeight: 700,
          color: '#ffffff',
          align: 'center'
        },
        {
          type: 'shape',
          name: '按钮',
          shape: 'rect',
          x: 440,
          y: 900,
          width: 200,
          height: 64,
          fill: '#f97316',
          radius: 32
        }
      ]
    })

    expect(result.mutated).toBe(true)
    expect(result.doc.meta.width).toBe(1080)
    expect(result.doc.meta.height).toBe(1080)
    expect(result.doc.meta.background).toBe('#111827')
    expect(result.doc.rootOrder.length).toBe(3)
    expect(result.affected).toEqual(result.doc.rootOrder)

    const title = Object.values(result.doc.layers).find((layer) => layer.type === 'text')
    expect(title?.type === 'text' ? title.text : '').toBe('新品发布')
    const button = Object.values(result.doc.layers).find((layer) => layer.name === '按钮')
    expect(button?.type === 'shape' ? button.radius : 0).toBe(32)
    expect(result.data.layerCount).toBe(3)
  })

  it('appends by default and clears when replace is true', async () => {
    const existing = docWith((doc) =>
      addLayer(
        doc,
        createShapeLayer('old', 'rect', {
          name: '旧层',
          transform: { x: 0, y: 0, width: 100, height: 100 }
        })
      )
    )

    const appended = await run(
      'canvas_compose',
      {
        layers: [
          { type: 'shape', name: '新层', x: 10, y: 10, width: 100, height: 100 }
        ]
      },
      existing
    )
    expect(appended.doc.rootOrder.length).toBe(2)

    const replaced = await run(
      'canvas_compose',
      {
        replace: true,
        layers: [
          { type: 'shape', name: '唯一层', x: 10, y: 10, width: 100, height: 100 }
        ]
      },
      existing
    )
    expect(replaced.doc.rootOrder.length).toBe(1)
    expect(replaced.doc.selection.layerId).toBeNull()
  })

  it('rejects the entire batch and names the failing layer', async () => {
    await expect(
      run('canvas_compose', {
        layers: [
          { type: 'shape', x: 0, y: 0, width: 100, height: 100 },
          { type: 'text', text: '   ', x: 0, y: 0, width: 100, height: 100 }
        ]
      })
    ).rejects.toThrow(/layers\[1\]/)
  })

  it('accepts snake_case aliases and ignores null optionals', async () => {
    const result = await run('canvas_compose', {
      layers: [
        {
          type: 'text',
          name: '副标题',
          text: '副标题文案',
          x: 0,
          y: 0,
          width: 400,
          height: 80,
          font_size: 24,
          font_weight: 500,
          line_height: 1.4,
          color: '#cbd5e1',
          radius: null
        }
      ]
    })
    const layer = Object.values(result.doc.layers)[0]
    expect(layer?.type).toBe('text')
    if (layer?.type === 'text') {
      expect(layer.fontSize).toBe(24)
      expect(layer.fontWeight).toBe(500)
      expect(layer.lineHeight).toBe(1.4)
    }
  })

  it('rejects unknown non-null keys with the allowed list', async () => {
    await expect(
      run('canvas_compose', {
        layers: [
          {
            type: 'shape',
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            magic: true
          }
        ]
      })
    ).rejects.toThrow(/magic/)
  })

  it('accepts a design-spec shaped payload (sections + role/copy)', async () => {
    const result = await run('canvas_compose', {
      canvas: { width: 900, height: 600, background: '#0b1020' },
      palette: ['#f97316'],
      sections: [
        {
          type: 'text',
          role: 'hero-title',
          copy: '确切标题',
          x: 40,
          y: 60,
          width: 820,
          height: 100,
          fontSize: 48
        }
      ]
    })
    expect(result.doc.meta.width).toBe(900)
    expect(result.doc.rootOrder.length).toBe(1)
    const layer = Object.values(result.doc.layers)[0]
    expect(layer?.name).toBe('hero-title')
    expect(layer?.type === 'text' ? layer.text : '').toBe('确切标题')
  })

  it('requires image assets to exist', async () => {
    await expect(
      run('canvas_compose', {
        layers: [
          { type: 'image', assetId: 'missing', x: 0, y: 0, width: 100, height: 100 }
        ]
      })
    ).rejects.toThrow(/素材不存在/)
  })
})

describe('canvas_update_layer content props', () => {
  it('updates text, font size, alignment and maps fill to color', async () => {
    const doc = docWith((base) =>
      addLayer(
        base,
        createTextLayer('title', '旧标题', {
          transform: { x: 0, y: 0, width: 400, height: 100 }
        })
      )
    )
    const result = await run(
      'canvas_update_layer',
      {
        layer_id: 'title',
        text: '新标题',
        font_size: 36,
        align: 'center',
        fill: '#22d3ee'
      },
      doc
    )
    const layer = result.doc.layers.title
    expect(layer?.type).toBe('text')
    if (layer?.type === 'text') {
      expect(layer.text).toBe('新标题')
      expect(layer.fontSize).toBe(36)
      expect(layer.align).toBe('center')
      expect(layer.color).toBe('#22d3ee')
    }
  })

  it('updates shape fill and radius', async () => {
    const doc = docWith((base) =>
      addLayer(
        base,
        createShapeLayer('card', 'rect', {
          transform: { x: 0, y: 0, width: 200, height: 120 }
        })
      )
    )
    const result = await run(
      'canvas_update_layer',
      { layerId: 'card', fill: 'red', radius: 24 },
      doc
    )
    const layer = result.doc.layers.card
    expect(layer?.type).toBe('shape')
    if (layer?.type === 'shape') {
      expect(layer.fill).toBe('red')
      expect(layer.radius).toBe(24)
    }
  })

  it('rejects unknown keys instead of silently ignoring them', async () => {
    const doc = docWith((base) =>
      addLayer(
        base,
        createShapeLayer('card', 'rect', {
          transform: { x: 0, y: 0, width: 200, height: 120 }
        })
      )
    )
    await expect(
      run('canvas_update_layer', { layerId: 'card', colour: 'red' }, doc)
    ).rejects.toThrow(/colour/)
  })
})

describe('canvas_add_layer validation', () => {
  it('requires a complete positive transform', async () => {
    await expect(
      run('canvas_add_layer', { type: 'shape', fill: '#fff' })
    ).rejects.toThrow(/transform/)
    await expect(
      run('canvas_add_layer', {
        type: 'shape',
        transform: { x: 0, y: 0, width: 0, height: 100 }
      })
    ).rejects.toThrow(/大于 0/)
  })

  it('requires non-empty text for text layers', async () => {
    await expect(
      run('canvas_add_layer', {
        type: 'text',
        text: '',
        transform: { x: 0, y: 0, width: 100, height: 100 }
      })
    ).rejects.toThrow(CanvasToolError)
  })
})

describe('canvas layout and batch tools', () => {
  function threeBoxes(): CanvasDocument {
    let doc = createCanvasDocument(800, 600)
    for (const [id, x] of [
      ['a', 0],
      ['b', 50],
      ['c', 300]
    ] as const) {
      doc = addLayer(
        doc,
        createShapeLayer(id, 'rect', {
          name: `卡片 ${id}`,
          transform: { x, y: 0, width: 100, height: 100 }
        })
      )
    }
    return doc
  }

  it('aligns and distributes layers', async () => {
    const aligned = await run(
      'canvas_align',
      { layerIds: ['a', 'b', 'c'], mode: 'left', relativeTo: 'canvas' },
      threeBoxes()
    )
    expect(aligned.doc.layers.a?.transform.x).toBe(0)
    expect(aligned.doc.layers.b?.transform.x).toBe(0)
    expect(aligned.doc.layers.c?.transform.x).toBe(0)

    const distributed = await run(
      'canvas_distribute',
      { layerIds: ['a', 'b', 'c'], axis: 'horizontal' },
      threeBoxes()
    )
    expect(distributed.doc.layers.b?.transform.x).toBe(150)
  })

  it('batch-updates by selector and rejects no matches', async () => {
    let doc = threeBoxes()
    doc = addLayer(
      doc,
      createTextLayer('t', '标题', {
        name: '标题',
        transform: { x: 0, y: 200, width: 200, height: 60 }
      })
    )
    const result = await run(
      'canvas_batch_update',
      {
        where: { nameContains: '卡片' },
        patch: { radius: 20, fill: '#111827' }
      },
      doc
    )
    expect(result.data.count).toBe(3)
    const shape = result.doc.layers.a
    expect(shape?.type === 'shape' ? shape.radius : 0).toBe(20)
    expect(shape?.type === 'shape' ? shape.fill : '').toBe('#111827')
    // 文字层不受影响。
    const text = result.doc.layers.t
    expect(text?.type === 'text' ? text.text : '').toBe('标题')

    await expect(
      run('canvas_batch_update', { where: { nameContains: '不存在' }, patch: { radius: 4 } }, doc)
    ).rejects.toThrow(/没有匹配/)
  })

  it('duplicates, groups and ungroups layers', async () => {
    const duplicated = await run(
      'canvas_duplicate',
      { layerIds: ['a'], offsetX: 10, offsetY: 20, count: 2 },
      threeBoxes()
    )
    expect(duplicated.data.count).toBe(2)
    const copies = duplicated.affected
    expect(copies.length).toBe(2)
    expect(duplicated.doc.layers[copies[0]!]?.transform).toMatchObject({
      x: 10,
      y: 20
    })

    const grouped = await run(
      'canvas_group',
      { layerIds: ['a', 'b'], name: '卡片组' },
      threeBoxes()
    )
    const groupId = String(grouped.data.groupId)
    expect(grouped.doc.children[groupId]).toEqual(['a', 'b'])

    const ungrouped = await run('canvas_ungroup', { groupId }, grouped.doc)
    expect(ungrouped.doc.layers[groupId]).toBeUndefined()
    expect(ungrouped.doc.rootOrder).toEqual(['a', 'b', 'c'])
  })

  it('resizes the canvas and updates selection layerIds', async () => {
    const resized = await run('canvas_resize', {
      width: 1080,
      height: 1080,
      background: 'linear-gradient(#000, #111)'
    })
    expect(resized.doc.meta.width).toBe(1080)
    expect(resized.doc.meta.background).toBe('linear-gradient(#000, #111)')

    const selected = await run(
      'canvas_set_selection',
      { layerIds: ['a', 'b'] },
      threeBoxes()
    )
    expect(selected.mutated).toBe(false)
    expect(selected.doc.selection.layerIds).toEqual(['a', 'b'])
    expect(selected.doc.selection.layerId).toBe('b')

    await expect(
      run('canvas_set_selection', { layerIds: ['missing'] }, threeBoxes())
    ).rejects.toThrow(/图层不存在/)
  })
})

describe('canvas shadow and visibility props', () => {
  it('sets and removes shadows through update_layer', async () => {
    const doc = docWith((base) =>
      addLayer(
        base,
        createShapeLayer('card', 'rect', {
          transform: { x: 0, y: 0, width: 200, height: 120 }
        })
      )
    )
    const withShadow = await run(
      'canvas_update_layer',
      {
        layerId: 'card',
        shadow: { x: 0, y: 8, blur: 24, spread: 2, color: '#00000066' }
      },
      doc
    )
    expect(withShadow.doc.layers.card?.shadow).toMatchObject({
      y: 8,
      blur: 24,
      spread: 2
    })
    const removed = await run(
      'canvas_update_layer',
      { layerId: 'card', shadow: null },
      withShadow.doc
    )
    expect(removed.doc.layers.card?.shadow).toBeUndefined()
  })

  it('accepts visible/locked on add_layer', async () => {
    const result = await run('canvas_add_layer', {
      type: 'shape',
      visible: false,
      locked: true,
      transform: { x: 0, y: 0, width: 10, height: 10 }
    })
    const layer = Object.values(result.doc.layers)[0]
    expect(layer?.visible).toBe(false)
    expect(layer?.locked).toBe(true)
  })
})

describe('canvas_describe_asset', () => {
  function docWithImage(): CanvasDocument {
    let doc = createCanvasDocument(400, 300)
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
    return addLayer(
      doc,
      createImageLayer('img1', 'asset1', {
        transform: { x: 0, y: 0, width: 100, height: 80 }
      })
    )
  }

  it('returns a description without mutating the document', async () => {
    const result = await executeCanvasTool(
      'canvas_describe_asset',
      JSON.stringify({ assetId: 'asset1' }),
      {
        workspaceId: 'w1',
        doc: docWithImage(),
        describeAsset: async (input) => ({ text: `描述 ${input.assetId}` })
      }
    )
    expect(result.mutated).toBe(false)
    expect(result.data.description).toBe('描述 asset1')
  })

  it('rejects when no vision callback is configured', async () => {
    await expect(
      executeCanvasTool(
        'canvas_describe_asset',
        JSON.stringify({ assetId: 'asset1' }),
        { workspaceId: 'w1', doc: docWithImage() }
      )
    ).rejects.toThrow(/视觉模型/)
  })
})

describe('read-only tools', () => {
  it('returns layout issues from canvas_state', async () => {
    let doc = createCanvasDocument(400, 300)
    doc = addLayer(
      doc,
      createTextLayer('a', 'A', {
        transform: { x: 10, y: 10, width: 200, height: 40 }
      })
    )
    doc = addLayer(
      doc,
      createTextLayer('b', 'B', {
        transform: { x: 60, y: 20, width: 40, height: 40 }
      })
    )
    const result = await run('canvas_state', {}, doc)
    expect(result.mutated).toBe(false)
    expect(result.data.overlapCount).toBe(1)
    expect(Array.isArray(result.data.layoutIssues)).toBe(true)
    expect(result.data.layoutIssueCount).toBeGreaterThan(0)
    expect(summarizeToolCall('canvas_state', result.data)).toContain('处重叠')
  })

  it('reports mutated=false for canvas_state and set_selection', async () => {
    const state = await run('canvas_state', {})
    expect(state.mutated).toBe(false)

    const selection = await run('canvas_set_selection', {
      rect: { x: 0, y: 0, width: 100, height: 100 }
    })
    expect(selection.mutated).toBe(false)
    expect(selection.doc.selection.rect?.width).toBe(100)
  })
})
