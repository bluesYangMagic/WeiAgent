/**
 * 粘贴/拖拽媒体的类型识别与文件名规范化。
 *
 * 只处理图片与视频；文档走原生文件选择器。主进程会重新调用同一函数，
 * 因此这里同时承担渲染进程的预览判断与主进程的安全校验。
 */
import { IMAGE_MIME_TYPES, VIDEO_MIME_TYPES } from '../constants/limits'

/** 粘贴通道允许的类别。 */
export type PastedMediaKind = 'image' | 'video'

/** 识别结果：类别、规范化 MIME 与安全的文件名。 */
export interface PastedMediaInfo {
  /** 媒体类别。 */
  kind: PastedMediaKind
  /** 规范化后的 MIME。 */
  mime: string
  /** 由原始文件名清洗得到的文件名，扩展名与 MIME 一致。 */
  name: string
}

const IMAGE_MIMES = new Set<string>(IMAGE_MIME_TYPES)
const VIDEO_MIMES = new Set<string>(VIDEO_MIME_TYPES)

/** 浏览器/系统剪贴板常见的 MIME 别名。 */
const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png'
}

/** 规范 MIME 到扩展名的映射，用于修正粘贴数据的文件名。 */
const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm'
}

/** 扩展名到 MIME 的映射，在 MIME 缺失或为通用二进制时兜底。 */
const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm'
}

/** 取路径最后一段，同时兼容 Windows 与 POSIX 分隔符。 */
function basename(value: string): string {
  const parts = value.split(/[\\/]/)
  return parts[parts.length - 1] ?? ''
}

/** 取小写扩展名；以点开头的隐藏文件名视为无扩展名。 */
function extensionOf(value: string): string {
  const index = value.lastIndexOf('.')
  return index > 0 ? value.slice(index).toLowerCase() : ''
}

/** 去掉 MIME 参数并转小写，再套用别名表。 */
function normalizeMime(value: string | null | undefined): string {
  const mime = (value ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  return MIME_ALIASES[mime] ?? mime
}

/** 根据 MIME 判定类别；非图片/视频返回 null。 */
function kindForMime(mime: string): PastedMediaKind | null {
  if (IMAGE_MIMES.has(mime)) return 'image'
  if (VIDEO_MIMES.has(mime)) return 'video'
  return null
}

/**
 * 从粘贴或拖拽的数据中识别图片/视频。
 *
 * 范围刻意窄于侧车的文档白名单：剪贴板媒体只允许与原生文件选择器相同的格式。
 * 主进程会再次调用本函数，确保被攻陷的渲染进程无法借粘贴通道上传文档。
 */
export function classifyPastedMedia(
  name: string,
  mime?: string | null
): PastedMediaInfo | null {
  // 去掉控制字符，避免文件名污染日志或落盘路径。
  const safeBase = basename(name).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  const extension = extensionOf(safeBase)
  const normalized = normalizeMime(mime)

  let resolvedMime = ''
  if (kindForMime(normalized)) {
    resolvedMime = normalized
  } else if (!normalized || normalized === 'application/octet-stream') {
    // 通用类型不足以判断，退回扩展名。
    resolvedMime = MIME_BY_EXT[extension] ?? ''
  } else {
    // 明确声明但不在白名单内的图片/视频子类型（SVG、HEIC、AVI 等）不能退回扩展名，
    // 否则会把不支持的内容当成支持格式上传。
    return null
  }

  const kind = kindForMime(resolvedMime)
  if (!kind) return null

  // 统一扩展名与 MIME，侧车就不必再猜格式。
  const canonicalExtension = EXT_BY_MIME[resolvedMime]
  const stem = extension ? safeBase.slice(0, -extension.length) : safeBase
  const fallback = kind === 'image' ? 'pasted-image' : 'pasted-video'
  const safeStem = (stem || fallback).slice(0, 180)
  return {
    kind,
    mime: resolvedMime,
    name: `${safeStem}${canonicalExtension}`
  }
}
