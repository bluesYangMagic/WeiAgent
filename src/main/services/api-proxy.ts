/**
 * 侧车 HTTP 客户端。
 *
 * 渲染进程永远不直接访问网络：所有请求都由主进程发往本地侧车，并附带
 * 每次启动生成的 Bearer token。这里还负责代理解析、超时合并、SSE 分帧
 * 以及把侧车错误转换成结构化的 `ApiError`。
 */
import { randomUUID } from 'node:crypto'
import { session } from 'electron'
import type { UnifiedStreamEvent } from '@shared/domain/stream'
import type { AppSettings } from '@shared/domain/settings'
import { parseProxyString } from '@shared/lib/proxy'
import { parseSseData, SseFrameBuffer } from '@shared/lib/sse'
import { providerProxyOrigin } from '@shared/lib/url'
import type { SidecarManager } from './sidecar-manager'

/** 带错误码与可重试标记的请求异常，供上层决定是否提示重试。 */
export class ApiError extends Error {
  constructor(
    /** 稳定的错误码，例如 `sidecar_unavailable`、`http_401`。 */
    readonly code: string,
    message: string,
    /** HTTP 状态码；非 HTTP 错误时缺省。 */
    readonly status?: number,
    /** 是否值得重试（5xx、429、连接失败为 true）。 */
    readonly retryable = false
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** 普通 JSON 请求的参数。 */
interface RequestOptions {
  /** HTTP 方法，默认 GET。 */
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** 请求体，会被序列化为 JSON。 */
  body?: unknown
  /** 调用方的取消信号。 */
  signal?: AbortSignal
  /** 供应商 ID，用于查表决定代理源。 */
  providerId?: string
  /** 本次请求的 Base URL，优先于缓存的供应商地址。 */
  providerBaseUrl?: string
  /** 超时毫秒数；与 `signal` 通过 `AbortSignal.any` 合并。 */
  timeoutMs?: number
}

/** SSE 请求参数：额外要求一个事件回调。 */
interface StreamOptions extends RequestOptions {
  /** 每解析出一个归一化事件就回调一次。 */
  onEvent: (event: UnifiedStreamEvent) => void
}

/** 与侧车通信的唯一出口。 */
export class ApiProxy {
  /** 供应商 ID → 代理解析用的源地址。 */
  private providerOrigins = new Map<string, string>()
  /** 延迟读取设置，保证代理模式变更立即生效。 */
  private settingsProvider: () => AppSettings

  constructor(
    private readonly sidecar: SidecarManager,
    getSettings: () => AppSettings
  ) {
    this.settingsProvider = getSettings
  }

  /** 用最新的供应商列表重建代理源缓存。 */
  setProviderOrigins(
    providers: { id: string; baseUrl?: string | null; defaultBaseUrl: string | null }[]
  ): void {
    this.providerOrigins.clear()
    for (const provider of providers) {
      const origin = providerProxyOrigin(provider)
      if (origin) this.providerOrigins.set(provider.id, origin)
    }
  }

  /**
   * 上传 multipart 表单。
   *
   * 单独实现而不复用 `fetchWithAuth`，因为 FormData 需要浏览器自动生成
   * boundary，不能手动设置 `Content-Type`。传入 `providerId` 时会附带与
   * JSON 请求相同的代理头，保证视觉/重绘等上传也走用户配置的代理。
   */
  async upload<T>(
    path: string,
    form: FormData,
    signal?: AbortSignal,
    providerId?: string
  ): Promise<T> {
    if (!this.sidecar.isReady) {
      throw new ApiError('sidecar_unavailable', '本地服务尚未就绪，请稍候重试。', undefined, true)
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.sidecar.token}`,
      'X-Request-Id': randomUUID()
    }
    if (providerId) {
      const proxy = await this.resolveProxy(providerId)
      if (proxy) headers['X-WeiAgent-Proxy'] = proxy
    }
    const response = await fetch(`${this.sidecar.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: form,
      ...(signal ? { signal } : {})
    })
    const text = await response.text()
    if (!response.ok) throw this.toApiError(response.status, text)
    return (text ? JSON.parse(text) : undefined) as T
  }

  /** 发起 JSON 请求并解析响应；204 等空响应返回 undefined。 */
  async requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.fetchWithAuth(path, options)
    const text = await response.text()
    if (!response.ok) throw this.toApiError(response.status, text)
    return text ? (JSON.parse(text) as T) : (undefined as T)
  }

  /**
   * 消费侧车的 SSE 流，逐帧解析为 `UnifiedStreamEvent`。
   *
   * 单个事件解析失败不会中断整个流，而是以 `bad_stream_event` 事件上报；
   * 这样用户能看到错误提示，同时后续 delta 仍可继续渲染。
   */
  async streamSSE(path: string, options: StreamOptions): Promise<void> {
    const response = await this.fetchWithAuth(path, {
      ...options,
      headers: { Accept: 'text/event-stream' }
    })
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '')
      throw this.toApiError(response.status, text)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()

    const parser = new SseFrameBuffer((frame) => {
      const payload = parseSseData(frame)
      if (!payload) return
      try {
        const event = JSON.parse(payload) as UnifiedStreamEvent
        options.onEvent(event)
      } catch (error) {
        options.onEvent({
          type: 'error',
          code: 'bad_stream_event',
          message: `无法解析流式事件：${(error as Error).message}`,
          retryable: true
        })
      }
    })

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        // `stream: true` 允许跨 chunk 的多字节字符被正确拼接。
        parser.push(decoder.decode(value, { stream: true }))
      }
      // 收尾：冲刷解码器与残余缓冲，确保最后一个事件不丢。
      parser.push(decoder.decode())
      parser.flush()
    } finally {
      reader.releaseLock()
    }
  }

  /** 统一注入鉴权、超时与代理头后发起 fetch；连接失败转为可重试错误。 */
  private async fetchWithAuth(
    path: string,
    options: RequestOptions & { headers?: Record<string, string> }
  ): Promise<Response> {
    if (!this.sidecar.isReady) {
      throw new ApiError('sidecar_unavailable', '本地服务尚未就绪，请稍候重试。', undefined, true)
    }
    const proxy = await this.resolveProxy(options.providerId, options.providerBaseUrl)
    // 调用方取消与超时是两回事，用 AbortSignal.any 合并成一个信号。
    const signals = [options.signal, options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined].filter(
      (signal): signal is AbortSignal => Boolean(signal)
    )
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.sidecar.token}`,
      'X-Request-Id': randomUUID(),
      ...options.headers
    }
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    if (proxy) headers['X-WeiAgent-Proxy'] = proxy

    try {
      return await fetch(`${this.sidecar.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        ...(signal ? { signal } : {})
      })
    } catch (error) {
      // 主动取消要保持原样，让上层区分“用户取消”与“服务不可达”。
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new ApiError(
        'sidecar_unreachable',
        `无法连接本地服务：${(error as Error).message}`,
        undefined,
        true
      )
    }
  }

  /** 按设置模式解析代理：直连、自定义 URL，或交给 Electron 解析系统代理。 */
  private async resolveProxy(providerId?: string, providerBaseUrl?: string): Promise<string | null> {
    const settings = this.settingsProvider()
    if (settings.proxyMode === 'direct') return null
    if (settings.proxyMode === 'custom') return settings.proxyUrl

    // 系统代理解析需要目标域名：优先本次覆盖值，其次缓存，最后用公共默认值。
    const origin =
      providerBaseUrl?.trim() ||
      (providerId ? this.providerOrigins.get(providerId) : undefined) ||
      'https://api.openai.com'
    try {
      const resolved = await session.defaultSession.resolveProxy(origin)
      return parseProxyString(resolved)
    } catch {
      return null
    }
  }

  /** 将 HTTP 响应转换为 `ApiError`，优先使用侧车提供的结构化错误。 */
  private toApiError(status: number, body: string): ApiError {
    let code = `http_${status}`
    let message = body || `请求失败（HTTP ${status}）`
    // 网络类错误默认可重试；服务端显式给出的 retryable 优先。
    let retryable = status >= 500 || status === 429
    try {
      const parsed = JSON.parse(body) as {
        error?: { code?: string; message?: string; retryable?: boolean }
        detail?: unknown
      }
      if (parsed.error?.code) code = parsed.error.code
      if (parsed.error?.message) message = parsed.error.message
      if (typeof parsed.error?.retryable === 'boolean') retryable = parsed.error.retryable
      // FastAPI 校验错误使用 detail 字段。
      if (!parsed.error && parsed.detail) message = typeof parsed.detail === 'string' ? parsed.detail : JSON.stringify(parsed.detail)
    } catch {
      // 响应体不是 JSON，沿用原始文本
    }
    return new ApiError(code, message, status, retryable)
  }
}
