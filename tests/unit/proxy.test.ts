import { describe, expect, it } from 'vitest'
import { parseProxyString } from '@shared/lib/proxy'

describe('parseProxyString', () => {
  it('maps Electron PROXY to an http proxy URL', () => {
    expect(parseProxyString('PROXY 127.0.0.1:9981')).toBe('http://127.0.0.1:9981')
  })

  it('maps HTTPS entries to http proxies', () => {
    expect(parseProxyString('HTTPS proxy.example.com:8443')).toBe(
      'http://proxy.example.com:8443'
    )
  })

  it('maps SOCKS5 entries', () => {
    expect(parseProxyString('SOCKS5 127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
  })

  it('uses the first entry of a fallback list', () => {
    expect(parseProxyString('PROXY 10.0.0.2:8080; DIRECT')).toBe('http://10.0.0.2:8080')
  })

  it('returns null for direct connections and malformed input', () => {
    expect(parseProxyString('DIRECT')).toBeNull()
    expect(parseProxyString('')).toBeNull()
    expect(parseProxyString('PROXY')).toBeNull()
    expect(parseProxyString('UNKNOWN 1.2.3.4:80')).toBeNull()
  })
})
