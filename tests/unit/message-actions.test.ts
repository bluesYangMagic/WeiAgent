import { describe, expect, it } from 'vitest'
import { buildShareText, toggleFeedback } from '@renderer/lib/message-actions'

describe('buildShareText', () => {
  it('trims the reply and appends the attribution', () => {
    expect(buildShareText('  你好世界  ')).toBe('你好世界\n\n— 来自 WeiAgent')
  })

  it('returns an empty string for an empty reply', () => {
    expect(buildShareText('   ')).toBe('')
  })
})

describe('toggleFeedback', () => {
  it('selects feedback from an empty state', () => {
    expect(toggleFeedback(undefined, 'like')).toBe('like')
  })

  it('switches between mutually exclusive values', () => {
    expect(toggleFeedback('like', 'dislike')).toBe('dislike')
  })

  it('clears feedback when the selected value is clicked again', () => {
    expect(toggleFeedback('dislike', 'dislike')).toBeNull()
  })
})
