import { describe, expect, it } from 'vitest'
import { snapBox } from '@shared/lib/canvas-snap'

const canvas = { width: 800, height: 600 }

describe('snapBox', () => {
  it('snaps an edge to another layer and reports a guide', () => {
    const result = snapBox(
      { x: 195, y: 300, width: 100, height: 50 },
      [{ x: 200, y: 0, width: 100, height: 100 }],
      canvas
    )
    expect(result.dx).toBe(5)
    expect(result.guides).toContainEqual({ axis: 'x', position: 200 })
  })

  it('snaps to the canvas center', () => {
    const result = snapBox(
      { x: 395, y: 10, width: 10, height: 10 },
      [],
      canvas
    )
    expect(result.guides).toContainEqual({ axis: 'x', position: 400 })
  })

  it('ignores targets beyond the threshold', () => {
    const result = snapBox(
      { x: 185, y: 10, width: 100, height: 50 },
      [{ x: 300, y: 0, width: 100, height: 100 }],
      canvas,
      6
    )
    expect(result.dx).toBe(0)
    expect(result.guides).toEqual([])
  })

  it('snaps both axes independently', () => {
    const result = snapBox(
      { x: 197, y: 297, width: 100, height: 50 },
      [{ x: 200, y: 300, width: 100, height: 100 }],
      canvas
    )
    expect(result.dx).toBe(3)
    expect(result.dy).toBe(3)
    expect(result.guides.map((guide) => guide.axis).sort()).toEqual(['x', 'y'])
  })
})
