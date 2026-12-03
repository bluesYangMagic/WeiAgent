import { describe, expect, it } from 'vitest'
import {
  isOfficialDeepSeekEndpoint,
  normalizeBaseUrl,
  providerProxyOrigin
} from '@shared/lib/url'

describe('normalizeBaseUrl', () => {
  it('keeps explicit schemes untouched', () => {
    expect(normalizeBaseUrl('http://localhost:11434/v1')).toBe('http://localhost:11434/v1')
    expect(normalizeBaseUrl('https://gateway.example.com/v1')).toBe(
      'https://gateway.example.com/v1'
    )
  })

  it('defaults local hosts to http', () => {
    expect(normalizeBaseUrl('localhost:11434/v1')).toBe('http://localhost:11434/v1')
    expect(normalizeBaseUrl('127.0.0.1:8000/v1')).toBe('http://127.0.0.1:8000/v1')
    expect(normalizeBaseUrl('192.168.1.20:1234/v1')).toBe('http://192.168.1.20:1234/v1')
    expect(normalizeBaseUrl('[::1]:11434/v1')).toBe('http://[::1]:11434/v1')
    expect(normalizeBaseUrl('ollama.local')).toBe('http://ollama.local')
  })

  it('defaults public hosts to https', () => {
    expect(normalizeBaseUrl('gateway.example.com/v1')).toBe('https://gateway.example.com/v1')
    expect(normalizeBaseUrl('api.deepseek.com')).toBe('https://api.deepseek.com')
  })

  it('returns undefined for empty input', () => {
    expect(normalizeBaseUrl('   ')).toBeUndefined()
  })
})

describe('providerProxyOrigin', () => {
  it('prefers the configured base URL', () => {
    expect(
      providerProxyOrigin({
        baseUrl: 'https://gateway.example.com/v1',
        defaultBaseUrl: 'https://api.openai.com/v1'
      })
    ).toBe('https://gateway.example.com/v1')
  })

  it('falls back to the default base URL', () => {
    expect(
      providerProxyOrigin({ baseUrl: null, defaultBaseUrl: 'https://api.deepseek.com/v1' })
    ).toBe('https://api.deepseek.com/v1')
    expect(
      providerProxyOrigin({ baseUrl: '   ', defaultBaseUrl: 'https://api.deepseek.com/v1' })
    ).toBe('https://api.deepseek.com/v1')
  })

  it('returns null when neither is configured', () => {
    expect(providerProxyOrigin({ baseUrl: '', defaultBaseUrl: null })).toBeNull()
  })
})

describe('isOfficialDeepSeekEndpoint', () => {
  it('recognizes official DeepSeek hosts', () => {
    const official = 'https://api.deepseek.com/v1'
    expect(
      isOfficialDeepSeekEndpoint({ id: 'deepseek', baseUrl: official, defaultBaseUrl: null })
    ).toBe(true)
    expect(
      isOfficialDeepSeekEndpoint({
        id: 'custom',
        baseUrl: 'https://API.DEEPSEEK.COM:443/v1/',
        defaultBaseUrl: null
      })
    ).toBe(true)
    expect(
      isOfficialDeepSeekEndpoint({
        id: 'deepseek',
        baseUrl: 'api.deepseek.com/v1',
        defaultBaseUrl: null
      })
    ).toBe(true)
  })

  it('uses the DeepSeek default only when no URL is configured', () => {
    expect(
      isOfficialDeepSeekEndpoint({
        id: 'deepseek',
        baseUrl: null,
        defaultBaseUrl: 'https://api.deepseek.com/v1'
      })
    ).toBe(true)
    expect(
      isOfficialDeepSeekEndpoint({ id: 'deepseek', baseUrl: '  ', defaultBaseUrl: null })
    ).toBe(true)
    expect(
      isOfficialDeepSeekEndpoint({ id: 'custom', baseUrl: null, defaultBaseUrl: null })
    ).toBe(false)
  })

  it('allows custom relays and rejects lookalike hosts', () => {
    for (const baseUrl of [
      'https://relay.example.com/v1',
      'http://127.0.0.1:8080/v1',
      'https://api.deepseek.com.evil.test',
      'https://notapi.deepseek.com',
      'https://api.deepseek.com.cn'
    ]) {
      expect(
        isOfficialDeepSeekEndpoint({ id: 'deepseek', baseUrl, defaultBaseUrl: null })
      ).toBe(false)
    }
  })
})
