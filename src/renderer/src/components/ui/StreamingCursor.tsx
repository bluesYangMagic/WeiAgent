/**
 * 流式输出时的闪烁光标（纯装饰）。
 */
import type { JSX } from 'react'

/** 闪烁竖线。 */
export function StreamingCursor(): JSX.Element {
  return (
    <span
      className="ml-0.5 inline-block h-4 w-[2px] translate-y-0.5 bg-cyan/85 animate-[cursor-blink_1.05s_steps(1)_infinite]"
      aria-hidden="true"
    />
  )
}
