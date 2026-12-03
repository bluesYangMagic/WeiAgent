import { describe, expect, it } from 'vitest'
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  fitWindowSize
} from '../../src/main/windows/window-state'

const workArea = { width: 1440, height: 900 }

describe('fitWindowSize', () => {
  it('keeps a size that fits the work area', () => {
    expect(fitWindowSize({ width: 1200, height: 800 }, workArea)).toEqual({
      width: 1200,
      height: 800
    })
  })

  it('raises sizes below the supported minimum', () => {
    expect(fitWindowSize({ width: 500, height: 400 }, workArea)).toEqual({
      width: MIN_WINDOW_WIDTH,
      height: MIN_WINDOW_HEIGHT
    })
  })

  it('shrinks sizes larger than the work area', () => {
    expect(fitWindowSize({ width: 2000, height: 1200 }, workArea)).toEqual({
      width: workArea.width - 40,
      height: workArea.height - 40
    })
  })

  it('uses the work area when it is smaller than the normal minimum', () => {
    expect(
      fitWindowSize({ width: 700, height: 500 }, { width: 700, height: 500 })
    ).toEqual({ width: 660, height: 460 })
  })

  it('rounds fractional sizes', () => {
    expect(fitWindowSize({ width: 1000.6, height: 700.4 }, workArea)).toEqual({
      width: 1001,
      height: 700
    })
  })
})
