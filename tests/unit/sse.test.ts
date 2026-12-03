import { describe, expect, it } from 'vitest'
import { parseSseData, SseFrameBuffer } from '@shared/lib/sse'

function collect(): { frames: string[]; parser: SseFrameBuffer } {
  const frames: string[] = []
  return { frames, parser: new SseFrameBuffer((frame) => frames.push(frame)) }
}

describe('SseFrameBuffer', () => {
  it('buffers a frame split across chunks', () => {
    const { frames, parser } = collect()
    parser.push('data: {"type":"text-delta","text":"你')
    expect(frames).toHaveLength(0)
    parser.push('好"}\n\n')
    expect(frames).toEqual(['data: {"type":"text-delta","text":"你好"}'])
  })

  it('emits multiple frames from one chunk', () => {
    const { frames, parser } = collect()
    parser.push('data: a\n\ndata: b\n\ndata: c')
    expect(frames).toEqual(['data: a', 'data: b'])
    parser.flush()
    expect(frames).toEqual(['data: a', 'data: b', 'data: c'])
  })

  it('supports CRLF separators', () => {
    const { frames, parser } = collect()
    parser.push('data: one\r\n\r\ndata: two\r\n\r\n')
    expect(frames).toEqual(['data: one', 'data: two'])
  })

  it('joins multi-line data payloads', () => {
    const { frames, parser } = collect()
    parser.push('data: line-1\ndata: line-2\n\n')
    expect(frames).toHaveLength(1)
    expect(parseSseData(frames[0]!)).toBe('line-1\nline-2')
  })

  it('ignores comments and blank keepalives', () => {
    const { frames, parser } = collect()
    parser.push(': keepalive\n\n')
    parser.flush()
    expect(frames).toEqual([': keepalive'])
    expect(parseSseData(frames[0]!)).toBeNull()
  })
})

describe('parseSseData', () => {
  it('extracts JSON', () => {
    expect(parseSseData('data: {"type":"done"}')).toBe('{"type":"done"}')
  })

  it('skips [DONE] and empty payloads', () => {
    expect(parseSseData('data: [DONE]')).toBeNull()
    expect(parseSseData('data:')).toBeNull()
    expect(parseSseData('event: ping')).toBeNull()
  })
})
