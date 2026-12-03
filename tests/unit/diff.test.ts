import { describe, expect, it } from 'vitest'
import { diffLines, diffStats, unifiedDiff } from '@shared/lib/diff'

describe('diffLines', () => {
  it('marks unchanged, inserted and deleted lines', () => {
    const ops = diffLines('a\nb\nc', 'a\nx\nc')
    expect(ops.map((op) => op.type)).toEqual(['equal', 'delete', 'insert', 'equal'])
    expect(diffStats(ops)).toEqual({ added: 1, removed: 1, unchanged: 2 })
  })

  it('handles empty inputs', () => {
    expect(diffLines('', 'a\nb').map((op) => op.type)).toEqual(['insert', 'insert'])
    expect(diffLines('a', '').map((op) => op.type)).toEqual(['delete'])
    expect(diffLines('', '')).toEqual([])
  })

  it('normalizes CRLF', () => {
    expect(diffLines('a\r\nb', 'a\nb').every((op) => op.type === 'equal')).toBe(true)
  })
})

describe('unifiedDiff', () => {
  it('emits a header and a hunk', () => {
    const text = unifiedDiff('a\nb\nc', 'a\nx\nc', 1, 'file.ts')
    expect(text).toContain('--- a/file.ts')
    expect(text).toContain('+++ b/file.ts')
    expect(text).toContain('@@')
    expect(text).toContain('-b')
    expect(text).toContain('+x')
  })

  it('returns only headers for identical content', () => {
    const text = unifiedDiff('same', 'same')
    expect(text).toBe('--- a/file\n+++ b/file')
  })
})
