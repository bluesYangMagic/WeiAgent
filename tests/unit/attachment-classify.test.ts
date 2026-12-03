import { describe, expect, it } from 'vitest'
import { classifyPastedMedia } from '@shared/lib/attachment'

describe('classifyPastedMedia', () => {
  it('classifies by MIME and canonicalises the extension', () => {
    expect(classifyPastedMedia('image.bin', 'image/png')).toEqual({
      kind: 'image',
      mime: 'image/png',
      name: 'image.png'
    })
  })

  it('accepts an image/jpg alias', () => {
    expect(classifyPastedMedia('photo.jpg', 'image/jpg')?.mime).toBe('image/jpeg')
  })

  it('falls back to the extension when the MIME is empty', () => {
    expect(classifyPastedMedia('  Photo.JPG ', '')).toEqual({
      kind: 'image',
      mime: 'image/jpeg',
      name: 'Photo.jpg'
    })
  })

  it('falls back to the extension for application/octet-stream', () => {
    expect(classifyPastedMedia('clip.mov', 'application/octet-stream')).toEqual({
      kind: 'video',
      mime: 'video/quicktime',
      name: 'clip.mov'
    })
  })

  it('strips directories and control characters', () => {
    expect(classifyPastedMedia('C:\\Users\\me\\shot.png', 'image/png')?.name).toBe('shot.png')
    expect(classifyPastedMedia('../dir/\u0000shot.png', 'image/png')?.name).toBe('shot.png')
  })

  it('uses a fallback name for unnamed clipboard images', () => {
    expect(classifyPastedMedia('', 'image/png')?.name).toBe('pasted-image.png')
    expect(classifyPastedMedia('', 'video/mp4')?.name).toBe('pasted-video.mp4')
  })

  it('rejects explicit unsupported media types even with a known extension', () => {
    expect(classifyPastedMedia('image.png', 'image/svg+xml')).toBeNull()
    expect(classifyPastedMedia('photo.png', 'image/heic')).toBeNull()
    expect(classifyPastedMedia('clip.mp4', 'video/x-msvideo')).toBeNull()
  })

  it('rejects documents and text', () => {
    expect(classifyPastedMedia('notes.txt', 'text/plain')).toBeNull()
    expect(classifyPastedMedia('report.pdf', 'application/pdf')).toBeNull()
  })

  it('rejects unknown extensions without a MIME', () => {
    expect(classifyPastedMedia('payload', '')).toBeNull()
    expect(classifyPastedMedia('payload.bin', '')).toBeNull()
  })
})
