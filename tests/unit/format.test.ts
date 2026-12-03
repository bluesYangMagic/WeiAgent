import { describe, expect, it } from 'vitest'
import { cn, errorMessage, formatBytes, truncate } from '@renderer/lib/format'

describe('cn', () => {
  it('merges conflicting Tailwind classes with the last one winning', () => {
    expect(cn('w-full', 'w-[148px]')).toBe('w-[148px]')
    expect(cn('py-2', 'py-0')).toBe('py-0')
    expect(cn('text-sm', 'text-xs')).toBe('text-xs')
  })

  it('filters empty values and keeps unrelated classes', () => {
    expect(cn('p-2', false, null, undefined, 'm-1')).toBe('p-2 m-1')
  })
})

describe('formatBytes', () => {
  it('formats byte ranges', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(12)).toBe('12 B')
    expect(formatBytes(2048)).toBe('2.00 KB')
    expect(formatBytes(20 * 1024 * 1024)).toBe('20.0 MB')
  })

  it('handles invalid input', () => {
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(-5)).toBe('0 B')
  })
})

describe('errorMessage', () => {
  it('strips Electron IPC prefixes', () => {
    expect(
      errorMessage(new Error("Error invoking remote method 'chat:send': Error: Key 无效"))
    ).toBe('Key 无效')
  })

  it('keeps plain messages', () => {
    expect(errorMessage('网络不可达')).toBe('网络不可达')
    expect(errorMessage(null)).toBe('操作失败，请稍后重试')
  })
})

describe('truncate', () => {
  it('adds an ellipsis when cutting', () => {
    expect(truncate('abcdef', 4)).toBe('abc…')
    expect(truncate('abc', 4)).toBe('abc')
  })
})
