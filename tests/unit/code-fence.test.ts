import { describe, expect, it } from 'vitest'
import { resolveCodeLanguage, splitCodeFences } from '@shared/lib/code-fence'

describe('splitCodeFences', () => {
  it('splits text and a basic fenced block', () => {
    expect(splitCodeFences('before\n```ts\nconst a = 1\n```\nafter')).toEqual([
      { type: 'text', content: 'before' },
      { type: 'code', content: 'const a = 1', language: 'ts', closed: true },
      { type: 'text', content: 'after' }
    ])
  })

  it('supports tilde fences, longer fences and content dedent', () => {
    const segments = splitCodeFences(
      '  ~~~~js\n    const x = 1\n  const y = 2\n  ~~~~'
    )

    expect(segments).toEqual([
      {
        type: 'code',
        content: '  const x = 1\nconst y = 2',
        language: 'js',
        closed: true
      }
    ])
  })

  it('does not close on a shorter, different-char or info-bearing fence', () => {
    expect(splitCodeFences('```ts\na\n``\nb\n```')[0]).toMatchObject({
      type: 'code',
      content: 'a\n``\nb',
      closed: true
    })
    expect(splitCodeFences('```ts\na\n~~~\nb\n```')[0]).toMatchObject({
      type: 'code',
      content: 'a\n~~~\nb'
    })
    expect(splitCodeFences('```ts\na\n``` extra\nb\n```')[0]).toMatchObject({
      type: 'code',
      content: 'a\n``` extra\nb'
    })
  })

  it('normalizes CRLF and strips a leading BOM', () => {
    expect(splitCodeFences('﻿```py\r\nprint(1)\r\n```')).toEqual([
      { type: 'code', content: 'print(1)', language: 'py', closed: true }
    ])
  })

  it('keeps an unclosed fence and returns an empty block for an opener-only stream', () => {
    expect(splitCodeFences('text\n```js\nconst a = 1')).toEqual([
      { type: 'text', content: 'text' },
      { type: 'code', content: 'const a = 1', language: 'js', closed: false }
    ])
    expect(splitCodeFences('```js')).toEqual([
      { type: 'code', content: '', language: 'js', closed: false }
    ])
  })

  it('does not treat four-space indentation as a fence', () => {
    const segments = splitCodeFences('    ```ts\ncode\n    ```')
    expect(segments.every((segment) => segment.type === 'text')).toBe(true)
    expect((segments[0] as { content: string }).content).toContain('```ts')
  })

  it('handles adjacent blocks and trims boundary newlines', () => {
    expect(splitCodeFences('```js\na\n```\n```py\nb\n```')).toEqual([
      { type: 'code', content: 'a', language: 'js', closed: true },
      { type: 'code', content: 'b', language: 'py', closed: true }
    ])

    expect(splitCodeFences('before\n\n```ts\na\n```\n\nafter')).toEqual([
      { type: 'text', content: 'before' },
      { type: 'code', content: 'a', language: 'ts', closed: true },
      { type: 'text', content: 'after' }
    ])
  })

  it('leaves inline backticks untouched', () => {
    expect(splitCodeFences('use `code` here')).toEqual([
      { type: 'text', content: 'use `code` here' }
    ])
  })

  it('parses brace-style and unknown language info', () => {
    expect(splitCodeFences('```{.ts}\nconst a = 1\n```')[0]).toMatchObject({
      language: 'ts'
    })
    expect(splitCodeFences('```brainfuck\n+\n```')[0]).toMatchObject({
      language: 'brainfuck'
    })
  })
})

describe('resolveCodeLanguage', () => {
  it('maps aliases to canonical highlight.js ids and extensions', () => {
    expect(resolveCodeLanguage('ts')).toEqual({
      id: 'typescript',
      label: 'TypeScript',
      extension: 'ts'
    })
    expect(resolveCodeLanguage('TypeScript')).toMatchObject({ id: 'typescript' })
    expect(resolveCodeLanguage('{.py}')).toMatchObject({
      id: 'python',
      extension: 'py'
    })
    expect(resolveCodeLanguage('language-js')).toMatchObject({ id: 'javascript' })
    expect(resolveCodeLanguage('yml')).toMatchObject({ id: 'yaml' })
    expect(resolveCodeLanguage('c++')).toMatchObject({ id: 'cpp' })
  })

  it('returns null for empty or unknown languages', () => {
    expect(resolveCodeLanguage(null)).toBeNull()
    expect(resolveCodeLanguage('   ')).toBeNull()
    expect(resolveCodeLanguage('brainfuck')).toBeNull()
  })
})
