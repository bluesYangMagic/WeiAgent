/**
 * 文本文件保存辅助。
 *
 * 渲染进程只能提供“建议文件名”，真正的保存路径来自系统保存框。这里把
 * 建议名清理成跨平台安全的 basename，避免路径分隔符、控制字符与 Windows
 * 保留名导致保存失败或产生意外路径。
 */
import { LIMITS } from '@shared/constants/limits'

/** 文件名中不安全或跨平台非法的字符（含路径分隔符与控制字符）。 */
const INVALID_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g
/** Windows 设备保留名；带扩展名时同样不合法。 */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

/** 把建议文件名清理为安全 basename；空值回退到 fallback。 */
export function sanitizeTextFileName(
  name: string,
  fallback = 'snippet.txt'
): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  let cleaned = base
    .replace(INVALID_CHARS, '_')
    .replace(/[. ]+$/g, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') cleaned = fallback
  if (RESERVED_NAMES.test(cleaned)) cleaned = `_${cleaned}`
  return cleaned.slice(0, LIMITS.maxCodeFileNameChars)
}

/** 从文件名提取可用于保存框过滤器的扩展名；无扩展名返回 null。 */
export function textFileExtension(name: string): string | null {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return null
  const extension = name.slice(dot + 1)
  return /^[a-z0-9]{1,16}$/i.test(extension) ? extension.toLowerCase() : null
}
