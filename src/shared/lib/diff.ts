/**
 * 按行的文本差异（不引入第三方依赖）。
 *
 * 代码面板的 Diff 审查用 CodeMirror MergeView 展示原文与新文；这里提供
 * 纯函数版本，供主进程做补丁摘要、测试与降级展示。
 */

/** 一次差异操作。 */
export interface DiffOp {
  type: 'equal' | 'insert' | 'delete'
  line: string
}

/** 差异统计。 */
export interface DiffStats {
  added: number
  removed: number
  unchanged: number
}

/** 超过该行数时放弃精确 LCS，退化为整文件替换（避免 O(n²) 内存）。 */
const MAX_LCS_LINES = 1200

function splitLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\r\n/g, '\n').split('\n')
}

/** 计算逐行差异；保持原文顺序并标记新增/删除。 */
export function diffLines(oldText: string, newText: string): DiffOp[] {
  const before = splitLines(oldText)
  const after = splitLines(newText)
  const n = before.length
  const m = after.length

  if (n === 0) return after.map((line) => ({ type: 'insert', line }))
  if (m === 0) return before.map((line) => ({ type: 'delete', line }))
  if (n > MAX_LCS_LINES || m > MAX_LCS_LINES) {
    return [
      ...before.map((line): DiffOp => ({ type: 'delete', line })),
      ...after.map((line): DiffOp => ({ type: 'insert', line }))
    ]
  }

  // dp[i][j] = before[i:] 与 after[j:] 的 LCS 长度。
  const width = m + 1
  const dp = new Uint16Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] =
        before[i] === after[j]
          ? dp[(i + 1) * width + (j + 1)]! + 1
          : Math.max(dp[(i + 1) * width + j]!, dp[i * width + (j + 1)]!)
    }
  }

  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ type: 'equal', line: before[i]! })
      i += 1
      j += 1
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      ops.push({ type: 'delete', line: before[i]! })
      i += 1
    } else {
      ops.push({ type: 'insert', line: after[j]! })
      j += 1
    }
  }
  while (i < n) {
    ops.push({ type: 'delete', line: before[i]! })
    i += 1
  }
  while (j < m) {
    ops.push({ type: 'insert', line: after[j]! })
    j += 1
  }
  return ops
}

/** 统计新增/删除/未变行数。 */
export function diffStats(ops: DiffOp[]): DiffStats {
  return ops.reduce<DiffStats>(
    (stats, op) => {
      if (op.type === 'insert') stats.added += 1
      else if (op.type === 'delete') stats.removed += 1
      else stats.unchanged += 1
      return stats
    },
    { added: 0, removed: 0, unchanged: 0 }
  )
}

/** 生成带上下文的统一 Diff 文本（用于日志/测试；界面用 MergeView）。 */
export function unifiedDiff(
  oldText: string,
  newText: string,
  context = 3,
  fileLabel = 'file'
): string {
  const ops = diffLines(oldText, newText)
  const lines: string[] = [`--- a/${fileLabel}`, `+++ b/${fileLabel}`]
  let oldLine = 1
  let newLine = 1
  let index = 0

  while (index < ops.length) {
    if (ops[index]?.type === 'equal') {
      oldLine += 1
      newLine += 1
      index += 1
      continue
    }
    // 找到一段连续变更。
    const start = index
    let lastChange = index
    while (index < ops.length) {
      const op = ops[index]
      if (!op || op.type === 'equal') break
      lastChange = index
      index += 1
    }
    // 向前补齐上下文。
    let hunkStart = start
    for (let back = 0; back < context && hunkStart > 0; back += 1) {
      if (ops[hunkStart - 1]?.type !== 'equal') break
      hunkStart -= 1
    }
    // 向后补齐上下文。
    let hunkEnd = lastChange + 1
    for (let ahead = 0; ahead < context && hunkEnd < ops.length; ahead += 1) {
      if (ops[hunkEnd]?.type !== 'equal') break
      hunkEnd += 1
    }

    const oldCount = ops
      .slice(hunkStart, hunkEnd)
      .filter((op) => op.type !== 'insert').length
    const newCount = ops
      .slice(hunkStart, hunkEnd)
      .filter((op) => op.type !== 'delete').length
    lines.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`)
    for (const op of ops.slice(hunkStart, hunkEnd)) {
      if (op.type === 'equal') {
        lines.push(` ${op.line}`)
        oldLine += 1
        newLine += 1
      } else if (op.type === 'delete') {
        lines.push(`-${op.line}`)
        oldLine += 1
      } else {
        lines.push(`+${op.line}`)
        newLine += 1
      }
    }
  }
  return lines.join('\n')
}
