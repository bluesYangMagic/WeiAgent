import { describe, expect, it } from 'vitest'
import {
  sanitizeTextFileName,
  textFileExtension
} from '../../src/main/services/text-file'

describe('sanitizeTextFileName', () => {
  it('keeps only the basename for both path separators', () => {
    expect(sanitizeTextFileName('a/b.ts')).toBe('b.ts')
    expect(sanitizeTextFileName('..\\evil.ts')).toBe('evil.ts')
  })

  it('replaces control and invalid characters', () => {
    expect(sanitizeTextFileName('foo\u0000bar.ts')).toBe('foo_bar.ts')
    expect(sanitizeTextFileName('a<b>c:d.ts')).toBe('a_b_c_d.ts')
  })

  it('handles Windows reserved names and trailing dots/spaces', () => {
    expect(sanitizeTextFileName('CON.txt')).toBe('_CON.txt')
    expect(sanitizeTextFileName('com1')).toBe('_com1')
    expect(sanitizeTextFileName('foo.ts... ')).toBe('foo.ts')
  })

  it('falls back for empty or dot-only names', () => {
    expect(sanitizeTextFileName('   ')).toBe('snippet.txt')
    expect(sanitizeTextFileName('.')).toBe('snippet.txt')
    expect(sanitizeTextFileName('..')).toBe('snippet.txt')
  })

  it('truncates overly long names', () => {
    expect(sanitizeTextFileName(`${'x'.repeat(200)}.ts`)).toHaveLength(120)
  })
})

describe('textFileExtension', () => {
  it('returns a safe extension when present', () => {
    expect(textFileExtension('snippet.ts')).toBe('ts')
    expect(textFileExtension('snippet.dockerfile')).toBe('dockerfile')
  })

  it('returns null for missing or unsafe extensions', () => {
    expect(textFileExtension('snippet')).toBeNull()
    expect(textFileExtension('.env')).toBeNull()
    expect(textFileExtension('snippet.toolongextensionx')).toBeNull()
  })
})
