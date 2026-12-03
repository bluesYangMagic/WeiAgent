/**
 * Electron 系统代理字符串到 URL 的转换。
 *
 * 渲染进程不直接联网；主进程解析系统代理后把结果交给侧车，由 `httpx` 使用。
 */

/**
 * 把 Electron `session.resolveProxy()` 的返回值转换成侧车可用的代理 URL。
 *
 * 返回值形如 `PROXY 127.0.0.1:9981`、`SOCKS5 127.0.0.1:1080; DIRECT`
 * 或 `DIRECT`。只取第一项，因为侧车只支持单代理。
 */
export function parseProxyString(resolved: string): string | null {
  const first = resolved.split(';')[0]?.trim()
  if (!first || first === 'DIRECT') return null
  const [kind, address] = first.split(/\s+/)
  if (!address) return null
  switch (kind?.toUpperCase()) {
    case 'PROXY':
    case 'HTTPS':
      return `http://${address}`
    case 'SOCKS5':
    case 'SOCKS':
      return `socks5://${address}`
    default:
      return null
  }
}
