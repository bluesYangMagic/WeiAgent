/**
 * SSE 分帧工具，供主进程增量解析侧车流式响应。
 *
 * 侧车按 `data: {...}\n\n` 输出；网络分片可能切断任意位置，因此缓冲与分帧
 * 集中在这里，而不是散落在 fetch 调用处。
 */

/** 逐块累积字节并按空行切出完整 SSE 帧。 */
export class SseFrameBuffer {
  /** 尚未凑成完整帧的残余文本。 */
  private buffer = ''

  constructor(private readonly onFrame: (frame: string) => void) {}

  /** 追加一个分片，尽可能多地派发完整帧；不完整的尾部留到下一次。 */
  push(chunk: string): void {
    this.buffer += chunk
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.buffer)
      if (!match) return
      const frame = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      this.onFrame(frame)
    }
  }

  /** 流结束时派发剩余内容（若只有空白则丢弃）。 */
  flush(): void {
    if (this.buffer.trim()) this.onFrame(this.buffer)
    this.buffer = ''
  }
}

/** 取出单个 `data:` 帧的载荷；保活注释与 `[DONE]` 返回 null。 */
export function parseSseData(frame: string): string | null {
  const dataLines = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
  if (dataLines.length === 0) return null
  const payload = dataLines.join('\n')
  if (!payload || payload === '[DONE]') return null
  return payload
}
