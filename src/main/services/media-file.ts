/**
 * 生成媒体文件的解析与 Range 支持。
 *
 * 渲染进程通过 `weiagent-media://media/<id>` 读取本地图片/视频。这里负责
 * 从 URL 提取 ID、校验上传目录边界、推导 MIME，以及解析单个字节区间。
 */
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative } from 'node:path'

/** 自定义协议名；注册特权协议与解析 URL 时共用。 */
export const MEDIA_SCHEME = 'weiagent-media'

/** 合法的附件 ID：32 位小写十六进制（侧车生成）。 */
const UPLOAD_ID_RE = /^[a-f0-9]{32}$/

/** 扩展名 → MIME 的兜底表。 */
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska'
}

/** 侧车写入的 `meta.json` 中与本模块相关的字段。 */
interface UploadMetaFile {
  /** 附件 ID，必须与目录名一致。 */
  id?: string
  /** 原始 MIME。 */
  mime?: string
  /** 附件类别；只暴露 image/video。 */
  kind?: string
  /** 原始文件的相对路径。 */
  originalPath?: string
  /** 预处理后文件的相对路径（图片为归一化 JPEG）。 */
  normalizedPath?: string | null
}

/** 可读取的媒体文件信息。 */
export interface MediaFile {
  /** 已解析的真实绝对路径。 */
  path: string
  /** 响应用 MIME。 */
  mime: string
  /** 文件字节数。 */
  size: number
}

/** 上传目录位置（与侧车的目录布局保持一致）。 */
export function uploadsRootFor(userDataPath: string): string {
  return join(userDataPath, 'data', 'uploads')
}

/** 从 `weiagent-media://media/<id>` 中提取附件 ID；格式不符返回 null。 */
export function parseMediaUrl(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== `${MEDIA_SCHEME}:`) return null
  if (url.hostname !== 'media') return null
  const id = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '')
  return UPLOAD_ID_RE.test(id) ? id : null
}

/**
 * 解析单区间 `Range` 头。
 *
 * 格式非法或区间不可满足时抛出 `RangeError`，调用方据此返回 416；
 * 只支持 `bytes=start-end` 与 `bytes=-suffix` 两种写法。
 */
export function parseRange(header: string, size: number): { start: number; end: number } {
  if (size <= 0) throw new RangeError('empty file')
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) throw new RangeError('unsupported range')
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) throw new RangeError('invalid range')

  if (!rawStart) {
    // 后缀形式：`bytes=-500` 表示最后 500 字节。
    const suffix = Number(rawEnd)
    if (!Number.isInteger(suffix) || suffix <= 0) throw new RangeError('invalid suffix')
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }

  const start = Number(rawStart)
  if (!Number.isInteger(start) || start < 0 || start >= size) {
    throw new RangeError('range out of bounds')
  }
  const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1
  if (!Number.isInteger(end) || end < start) throw new RangeError('invalid end')
  return { start, end }
}

/**
 * 解析附件对应的磁盘文件。
 *
 * 只暴露图片与视频；同时校验 ID 格式、meta.json 内容与真实路径，确保被
 * 篡改的 `meta.json` 无法把读取范围引到上传目录之外（路径穿越防护）。
 */
export async function resolveMediaFile(
  uploadsRoot: string,
  attachmentId: string
): Promise<MediaFile | null> {
  if (!UPLOAD_ID_RE.test(attachmentId)) return null
  const directory = join(uploadsRoot, attachmentId)
  let meta: UploadMetaFile
  try {
    meta = JSON.parse(await readFile(join(directory, 'meta.json'), 'utf8')) as UploadMetaFile
  } catch {
    return null
  }
  // meta.json 内的 ID 必须与目录一致，防止复制元数据指向其他附件。
  if (meta.id !== attachmentId) return null
  if (meta.kind !== 'image' && meta.kind !== 'video') return null

  // 图片优先使用预处理后的归一化文件，其余使用原始文件。
  const relativePath =
    meta.kind === 'image' && meta.normalizedPath
      ? meta.normalizedPath
      : meta.originalPath
  if (!relativePath || isAbsolute(relativePath)) return null

  try {
    // realpath 解析符号链接后再比较，避免通过链接逃逸上传目录。
    const [root, candidate] = await Promise.all([
      realpath(directory),
      realpath(join(directory, relativePath))
    ])
    const inside = relative(root, candidate)
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return null
    const info = await stat(candidate)
    if (!info.isFile()) return null

    const mime =
      meta.kind === 'image' && meta.normalizedPath && relativePath === meta.normalizedPath
        ? 'image/jpeg'
        : MIME_BY_EXT[extname(candidate).toLowerCase()] ??
          (typeof meta.mime === 'string' ? meta.mime : '')
    // 最终再确认 MIME 属于媒体，避免把任意文件当媒体返回。
    if (!mime.startsWith('image/') && !mime.startsWith('video/')) return null
    return { path: candidate, mime, size: info.size }
  } catch {
    return null
  }
}
