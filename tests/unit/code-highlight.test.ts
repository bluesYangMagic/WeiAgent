import { describe, expect, it } from 'vitest'
import { highlightCode } from '@renderer/lib/code-highlight'

describe('highlightCode', () => {
  it('highlights keywords and comments for known languages', () => {
    const typescript = highlightCode('// note\nconst value = 1', 'typescript')
    expect(typescript).not.toBeNull()
    expect(typescript).toContain('hljs-comment')
    expect(typescript).toContain('hljs-keyword')

    const python = highlightCode('# note\ndef run():\n    pass', 'python')
    expect(python).toContain('hljs-comment')
    expect(python).toContain('hljs-keyword')
  })

  it('escapes HTML instead of injecting it', () => {
    const html = highlightCode('<script>alert(1)</script>', 'xml')
    expect(html).not.toBeNull()
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;')
    expect(html).toContain('script')
  })

  it('returns null for unknown or missing languages without throwing', () => {
    expect(highlightCode('const x = 1', 'brainfuck')).toBeNull()
    expect(highlightCode('const x = 1', null)).toBeNull()
  })
})
