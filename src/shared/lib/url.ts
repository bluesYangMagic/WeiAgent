/**
 * Base URL 归一化与代理源计算。
 *
 * 供应商可以填完整 URL，也可以只填主机名；这里统一补全协议，并识别内网地址
 * 以便默认使用 http。
 */

/** 本机/内网地址（含端口）：这类端点通常不提供 TLS。 */
const LOCAL_AUTHORITY =
  /^(?:localhost|0\.0\.0\.0|127(?:\.\d{1,3}){3}|\[::1\]|::1|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+)?$/i

/**
 * 接受完整 URL 或裸主机名。
 *
 * 裸的本机地址（Ollama、LM Studio、局域网网关）默认 http，公网主机默认 https；
 * 空字符串返回 undefined，表示“未配置”。
 */
export function normalizeBaseUrl(value: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed

  const authority = trimmed.split('/')[0] ?? ''
  const bareHost = authority.startsWith('[')
    ? authority.slice(0, authority.indexOf(']') + 1)
    : (authority.split(':')[0] ?? '')
  const local =
    LOCAL_AUTHORITY.test(authority) || /\.(?:local|internal|lan)$/i.test(bareHost)
  return `${local ? 'http' : 'https'}://${trimmed}`
}

/** 判断官方 DeepSeek 端点所需的最小供应商信息。 */
export interface DeepSeekEndpointProvider {
  /** 供应商标识；没有配置地址时用于判断默认端点。 */
  id: string
  /** 用户自定义 Base URL。 */
  baseUrl?: string | null
  /** 内置默认 Base URL。 */
  defaultBaseUrl: string | null
}

/**
 * 判断生成请求是否会落到 DeepSeek 官方 API 主机。
 *
 * 官方 DeepSeek 没有图片/视频生成接口。有地址时按 host 判断（不依赖
 * 供应商标识），这样自定义中转可以放行，而误填官方地址的其他供应商也会
 * 被拦截；没有地址时只有 DeepSeek 供应商的默认地址是官方主机。
 */
export function isOfficialDeepSeekEndpoint(
  provider: DeepSeekEndpointProvider
): boolean {
  const raw = provider.baseUrl?.trim() || provider.defaultBaseUrl?.trim()
  if (!raw) return provider.id === 'deepseek'
  try {
    const url = new URL(normalizeBaseUrl(raw) ?? raw)
    return url.hostname.toLowerCase() === 'api.deepseek.com'
  } catch {
    return false
  }
}

/** 计算代理源所需的最小供应商信息。 */
export interface ProxyOriginProvider {
  /** 用户自定义 Base URL。 */
  baseUrl?: string | null
  /** 内置默认 Base URL。 */
  defaultBaseUrl: string | null
}

/**
 * 解析系统代理时使用的源地址：用户配置的 Base URL 优先，否则用供应商默认值。
 *
 * 用对端地址而不是固定值，才能让 Electron 的按域代理规则生效。
 */
export function providerProxyOrigin(provider: ProxyOriginProvider): string | null {
  return provider.baseUrl?.trim() || provider.defaultBaseUrl
}
