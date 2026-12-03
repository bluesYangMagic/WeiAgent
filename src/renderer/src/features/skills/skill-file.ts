/**
 * 技能文件读取（渲染层）。
 *
 * 拖拽对象只在事件分发期间有效，这里提供同步快照；文件内容按 BOM 解码，
 * 非 UTF-8/UTF-16 的文件给出明确错误而不是导入乱码。
 */
import { SKILL_LIMITS } from '@shared/constants/limits'
import { isSkillFileName } from '@shared/lib/skill-import'

/** 拖拽快照；必须在 drop 事件中同步调用。 */
export interface DropSnapshot {
  files: File[]
  /** 目录数量（不读取内容）。 */
  directoryCount: number
  /** 原始条目数（文件 + 目录），用于上限判断。 */
  entryCount: number
}

interface EntryLike {
  isDirectory?: boolean
}

/** 同步读取 dataTransfer；调用后再 await 就取不到这些对象了。 */
export function snapshotDrop(dataTransfer: DataTransfer): DropSnapshot {
  const items = Array.from(dataTransfer.items ?? [])
  let directoryCount = 0
  for (const item of items) {
    const entry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => EntryLike | null }
    ).webkitGetAsEntry?.()
    if (entry?.isDirectory) directoryCount += 1
  }
  const files = Array.from(dataTransfer.files ?? [])
  return {
    files,
    directoryCount,
    entryCount: Math.max(items.length, files.length)
  }
}

function decode(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let encoding = 'utf-8'
  let offset = 0

  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = 'utf-16le'
    offset = 2
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    encoding = 'utf-16be'
    offset = 2
  }

  const text = new TextDecoder(encoding).decode(bytes.subarray(offset))
  if (text.includes('\u0000') || text.includes('�')) {
    throw new Error('文件编码不是 UTF-8/UTF-16，无法安全导入')
  }
  return text
}

/** 读取单个技能文件；错误以字符串返回，方便逐项展示。 */
export async function readSkillFile(
  file: File
): Promise<{ text: string; error?: undefined } | { text?: undefined; error: string }> {
  if (!isSkillFileName(file.name)) {
    return { error: `${file.name}：不支持的文件类型（仅 .md/.json/.txt）` }
  }
  if (file.size === 0) return { error: `${file.name}：文件为空` }
  if (file.size > SKILL_LIMITS.importBytes) {
    return { error: `${file.name}：超过 1MB 上限` }
  }
  try {
    const buffer = await file.arrayBuffer()
    return { text: decode(buffer) }
  } catch (error) {
    return { error: `${file.name}：${(error as Error).message || '读取失败'}` }
  }
}
