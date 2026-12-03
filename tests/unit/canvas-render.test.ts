import { describe, expect, it } from 'vitest'
import { createCanvasDocument } from '@shared/domain/canvas'
import {
  adjustmentsToFilter,
  clippingClipPath,
  maskToCss,
  shadowCss,
  styleToCss,
  temperatureOverlay
} from '@shared/lib/canvas-css'
import { renderCanvasHtml, renderMaskHtml } from '@shared/lib/canvas-html'
import {
  addAsset,
  addLayer,
  createImageLayer,
  createShapeLayer,
  createTextLayer,
  setSelection
} from '@shared/lib/canvas-ops'

const neutral = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  hue: 0,
  temperature: 0,
  exposure: 0,
  blur: 0
}

describe('canvas-css', () => {
  it('renders shadows on the drawn element (text vs box)', () => {
    const text = createTextLayer('t', '标题', {
      shadow: { x: 0, y: 2, blur: 6, spread: 4, color: '#00000080' }
    })
    expect(shadowCss(text)).toEqual({
      textShadow: '0px 2px 6px #00000080'
    })
    const shape = createShapeLayer('s', 'ellipse', {
      shadow: { x: 0, y: 2, blur: 6, spread: 4, color: '#00000080' }
    })
    expect(shadowCss(shape)).toEqual({
      boxShadow: '0px 2px 6px 4px #00000080'
    })
  })

  it('maps adjustments to CSS filters', () => {
    expect(adjustmentsToFilter(neutral)).toBe('none')
    expect(adjustmentsToFilter({ ...neutral, brightness: 50 })).toContain('brightness(1.500)')
    expect(adjustmentsToFilter({ ...neutral, exposure: 100 })).toContain('brightness(32.000)')
    const combined = adjustmentsToFilter({
      ...neutral,
      contrast: 20,
      saturation: -50,
      hue: 90,
      blur: 4
    })
    expect(combined).toContain('contrast')
    expect(combined).toContain('saturate(0.500)')
    expect(combined).toContain('hue-rotate(90.0deg)')
    expect(combined).toContain('blur(4.0px)')
  })

  it('expresses temperature as a soft-light overlay', () => {
    expect(temperatureOverlay(neutral)).toBeNull()
    expect(temperatureOverlay({ ...neutral, temperature: 60 })?.color).toBe('#ff8a3d')
    expect(temperatureOverlay({ ...neutral, temperature: -60 })?.color).toBe('#4da3ff')
  })

  it('builds linear masks and swaps stops when inverted', () => {
    const normal = maskToCss({
      kind: 'linear',
      angle: 180,
      start: 0,
      end: 1,
      invert: false,
      feather: 0,
      enabled: true
    })
    expect(normal).toContain('rgba(0,0,0,1) 0%')
    expect(normal).toContain('rgba(0,0,0,0) 100%')
    const inverted = maskToCss({
      kind: 'linear',
      angle: 180,
      start: 0,
      end: 1,
      invert: true,
      feather: 0,
      enabled: true
    })
    expect(inverted).toContain('rgba(0,0,0,0) 0%')
  })

  it('approximates clipping with an inset clip-path', () => {
    const base = createShapeLayer('a', 'rect', {
      transform: { x: 0, y: 0, width: 200, height: 200 }
    })
    const clip = createShapeLayer('b', 'rect', {
      transform: { x: 50, y: 50, width: 300, height: 300 },
      clippingMask: true
    })
    // 交集是画布坐标的 [50,200]，换算到本层局部坐标即右侧/底部各 150。
    expect(clippingClipPath(clip, base)).toBe(
      'inset(0.0px 150.0px 150.0px 0.0px)'
    )
    expect(clippingClipPath(base, undefined)).toBeUndefined()
  })

  it('serializes lengths with px and keeps unitless properties unitless', () => {
    const css = styleToCss({
      left: 10,
      top: 0,
      width: 200,
      height: 50,
      opacity: 0.5,
      fontSize: 16,
      fontWeight: 600,
      lineHeight: 1.4,
      letterSpacing: 2,
      borderRadius: 8
    })
    expect(css).toContain('left:10px')
    expect(css).toContain('top:0px')
    expect(css).toContain('width:200px')
    expect(css).toContain('height:50px')
    expect(css).toContain('opacity:0.5')
    expect(css).toContain('font-size:16px')
    expect(css).toContain('font-weight:600')
    expect(css).toContain('line-height:1.4')
    expect(css).toContain('letter-spacing:2px')
    expect(css).toContain('border-radius:8px')
  })

  it('passes percentage and transform strings through unchanged', () => {
    const css = styleToCss({
      width: '100%',
      borderRadius: '50%',
      transformOrigin: '50% 50%',
      transform: 'rotate(0deg) scale(1, 1)'
    })
    expect(css).toContain('width:100%')
    expect(css).toContain('border-radius:50%')
    expect(css).toContain('transform-origin:50% 50%')
    expect(css).toContain('transform:rotate(0deg) scale(1, 1)')
  })
})

describe('canvas-html', () => {
  it('renders layers, escaped text, assets and a strict CSP', () => {
    let doc = createCanvasDocument(400, 300, '#101010')
    doc = addAsset(doc, {
      id: 'a'.repeat(32),
      kind: 'image',
      uri: `weiagent-media://media/${'a'.repeat(32)}`,
      width: 100,
      height: 100,
      mime: 'image/png',
      createdAt: '2026-01-01'
    })
    doc = addLayer(doc, createImageLayer('img', 'a'.repeat(32), { name: '图' }))
    doc = addLayer(
      doc,
      createTextLayer('t', '<script>alert(1)</script>', {
        transform: { x: 10, y: 10, width: 200, height: 40 }
      })
    )
    const html = renderCanvasHtml(doc, { width: 400, height: 300 })
    expect(html).toContain("Content-Security-Policy")
    expect(html).toContain("default-src 'none'")
    expect(html).toContain('weiagent-media://media/')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('data-id="img"')
    // 导出必须是带单位的 CSS，否则标准模式下所有图层会塌陷。
    expect(html).toContain('width:400px')
    expect(html).toContain('left:10px')
    expect(html).toContain('width:200px')
    expect(html).toContain('font-size:48px')
    expect(html).toContain('line-height:1.2')
  })

  it('renders the mask with a transparent hole for the selection', () => {
    let doc = createCanvasDocument(100, 100)
    doc = setSelection(doc, { rect: { x: 20, y: 20, width: 40, height: 40 } })
    const html = renderMaskHtml(doc, {
      width: 100,
      height: 100,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
      feather: 0,
      invert: false
    })
    expect(html).toContain('fill-rule="evenodd"')
    expect(html).toContain('M0,0 H100 V100 H0 Z')
    const inverted = renderMaskHtml(doc, {
      width: 100,
      height: 100,
      offsetX: 0,
      offsetY: 0,
      scale: 1,
      feather: 0,
      invert: true
    })
    expect(inverted).not.toContain('fill-rule="evenodd"')
    expect(inverted).toContain('fill="#fff"')
  })
})
