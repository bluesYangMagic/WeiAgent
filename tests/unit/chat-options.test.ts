import { describe, expect, it } from 'vitest'
import type { ChatOptions } from '@shared/domain/chat'
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/domain/settings'
import { composeSystemPrompt, DEFAULT_SYSTEM_PROMPT } from '@shared/lib/prompt'
import { resolveChatOptions } from '../../src/main/services/chat-options'

function settings(patch: Partial<AppSettings> = {}): AppSettings {
  return { ...DEFAULT_SETTINGS, ...patch }
}

describe('composeSystemPrompt', () => {
  it('uses the built-in prompt when enabled and no custom text exists', () => {
    expect(composeSystemPrompt(settings())).toBe(DEFAULT_SYSTEM_PROMPT)
  })

  it('joins the built-in prompt and the custom supplement with a blank line', () => {
    const prompt = composeSystemPrompt(settings({ systemPrompt: '回答要简短' }))
    expect(prompt).toBe(`${DEFAULT_SYSTEM_PROMPT}\n\n回答要简短`)
  })

  it('uses only the custom text when the built-in prompt is disabled', () => {
    expect(
      composeSystemPrompt(
        settings({ useDefaultSystemPrompt: false, systemPrompt: '回答要简短' })
      )
    ).toBe('回答要简短')
  })

  it('returns undefined when nothing is configured', () => {
    expect(
      composeSystemPrompt(settings({ useDefaultSystemPrompt: false, systemPrompt: '   ' }))
    ).toBeUndefined()
  })

  it('replaces everything with a per-message override', () => {
    expect(
      composeSystemPrompt(settings({ systemPrompt: '全局补充' }), '仅本次')
    ).toBe('仅本次')
  })

  it('treats a blank override as absent', () => {
    expect(composeSystemPrompt(settings(), '   ')).toBe(DEFAULT_SYSTEM_PROMPT)
  })

  it('truncates the combined prompt to 20,000 characters', () => {
    const prompt = composeSystemPrompt(settings({ systemPrompt: 'x'.repeat(25_000) }))
    expect(prompt).toHaveLength(20_000)
  })
})

describe('resolveChatOptions', () => {
  it('returns settings defaults when no override is given', () => {
    expect(
      resolveChatOptions(
        settings({ temperature: 0.7, maxTokens: 8192, reasoningEffort: 'medium' })
      )
    ).toEqual({
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      temperature: 0.7,
      maxTokens: 8192,
      reasoningEffort: 'medium'
    })
  })

  it('lets every override field win independently', () => {
    const override: ChatOptions = {
      temperature: 1.5,
      maxTokens: 2048,
      reasoningEffort: 'max'
    }
    expect(
      resolveChatOptions(
        settings({ temperature: 0.3, maxTokens: 16384, reasoningEffort: 'low' }),
        override
      )
    ).toMatchObject(override)
  })

  it('omits null settings and absent overrides', () => {
    const resolved = resolveChatOptions(
      settings({ useDefaultSystemPrompt: false })
    )
    expect(resolved).toEqual({})
    expect('temperature' in resolved).toBe(false)
    expect('maxTokens' in resolved).toBe(false)
    expect('reasoningEffort' in resolved).toBe(false)
  })
})
