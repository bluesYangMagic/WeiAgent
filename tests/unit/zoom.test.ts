import { describe, expect, it } from 'vitest'
import {
  ZOOM_MAX,
  ZOOM_MIN,
  clampZoom,
  resolveCanvasZoomInput,
  resolveZoomInput
} from '@shared/lib/zoom'

describe('clampZoom', () => {
  it('clamps to the supported range and rounds to two decimals', () => {
    expect(clampZoom(1)).toBe(1)
    expect(clampZoom(1.234)).toBe(1.23)
    expect(clampZoom(0.5)).toBe(ZOOM_MIN)
    expect(clampZoom(3)).toBe(ZOOM_MAX)
    expect(clampZoom(1.5)).toBe(1.5)
  })

  it('falls back to 100% for invalid values', () => {
    expect(clampZoom(Number.NaN)).toBe(1)
    expect(clampZoom(Infinity)).toBe(1)
    expect(clampZoom('1.2')).toBe(1)
    expect(clampZoom(null)).toBe(1)
    expect(clampZoom(undefined)).toBe(1)
  })
})

describe('resolveZoomInput', () => {
  it('maps zoom-in keys, including numpad', () => {
    expect(resolveZoomInput('=', 'Equal')).toBe('in')
    expect(resolveZoomInput('+', 'Equal')).toBe('in')
    expect(resolveZoomInput('', 'NumpadAdd')).toBe('in')
  })

  it('maps zoom-out keys, including numpad', () => {
    expect(resolveZoomInput('-', 'Minus')).toBe('out')
    expect(resolveZoomInput('_', 'Minus')).toBe('out')
    expect(resolveZoomInput('', 'NumpadSubtract')).toBe('out')
  })

  it('maps reset keys', () => {
    expect(resolveZoomInput('0', 'Digit0')).toBe('reset')
    expect(resolveZoomInput('', 'Numpad0')).toBe('reset')
  })

  it('ignores unrelated keys', () => {
    expect(resolveZoomInput('a', 'KeyA')).toBeNull()
    expect(resolveZoomInput('ArrowUp', 'ArrowUp')).toBeNull()
  })
})

describe('resolveCanvasZoomInput', () => {
  it('maps application zoom keys and fit', () => {
    expect(resolveCanvasZoomInput('=', 'Equal')).toBe('in')
    expect(resolveCanvasZoomInput('', 'NumpadAdd')).toBe('in')
    expect(resolveCanvasZoomInput('-', 'Minus')).toBe('out')
    expect(resolveCanvasZoomInput('', 'NumpadSubtract')).toBe('out')
    expect(resolveCanvasZoomInput('0', 'Digit0')).toBe('reset')
    expect(resolveCanvasZoomInput('', 'Numpad0')).toBe('reset')
    expect(resolveCanvasZoomInput('1', 'Digit1')).toBe('fit')
    expect(resolveCanvasZoomInput('', 'Numpad1')).toBe('fit')
  })

  it('ignores unrelated keys', () => {
    expect(resolveCanvasZoomInput('a', 'KeyA')).toBeNull()
    expect(resolveCanvasZoomInput('ArrowUp', 'ArrowUp')).toBeNull()
  })
})
