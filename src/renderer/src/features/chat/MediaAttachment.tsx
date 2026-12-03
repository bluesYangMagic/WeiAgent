/**
 * 消息中的图片/视频附件展示。
 *
 * 媒体通过受限的 `weiagent-media://` 协议读取，渲染进程拿不到真实文件路径。
 * 加载失败时回退到缩略图或文字提示。
 */
import { useState, type JSX } from 'react'
import type { AttachmentMeta } from '@shared/domain/attachment'
import { errorMessage, formatBytes } from '../../lib/format'
import { useAppStore } from '../../store/app.store'
import { Button } from '../../components/ui/Button'
import { Icon } from '../../components/ui/Icon'

/** 由附件 ID 构造自定义协议的媒体地址（不回传本地路径）。 */
function mediaUrl(attachmentId: string): string {
  return `weiagent-media://media/${attachmentId}`
}

/** 媒体附件组件。 */
export function MediaAttachment({
  attachment
}: {
  /** 附件元数据。 */
  attachment: AttachmentMeta
}): JSX.Element {
  /** 主资源加载失败（文件缺失或格式不支持）时置真。 */
  const [broken, setBroken] = useState(false)
  /** “另存为”进行中，防止重复触发系统对话框。 */
  const [saving, setSaving] = useState(false)
  const src = mediaUrl(attachment.id)
  const isImage = attachment.kind === 'image'

  /** 弹出系统保存对话框并复制媒体文件。 */
  const save = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    try {
      const result = await window.api.app.saveMedia(attachment.id)
      if (result.saved) {
        useAppStore
          .getState()
          .notify('success', `已保存到 ${result.path ?? '所选位置'}`)
      }
    } catch (error) {
      useAppStore.getState().notify('error', errorMessage(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <figure className="group/media w-full max-w-[520px] overflow-hidden rounded-lg border border-border-strong bg-surface-0/60">
      {isImage ? (
        <div className="flex min-h-[96px] items-center justify-center bg-void/40 p-1">
          {!broken ? (
            <img
              src={src}
              alt={attachment.name}
              loading="lazy"
              onError={() => setBroken(true)}
              className="max-h-[min(360px,50vh)] max-w-full rounded object-contain"
            />
          ) : attachment.thumbnailDataUrl ? (
            <img
              src={attachment.thumbnailDataUrl}
              alt={attachment.name}
              className="max-h-[min(360px,50vh)] max-w-full rounded object-contain opacity-80"
            />
          ) : (
            <span className="flex items-center gap-2 px-4 py-8 text-[11px] text-text-muted">
              <Icon name="image" className="size-4" />
              图片文件不可用
            </span>
          )}
        </div>
      ) : (
        <video
          controls
          preload="metadata"
          src={src}
          poster={attachment.thumbnailDataUrl}
          onError={() => setBroken(true)}
          className="max-h-[min(420px,55vh)] w-full bg-void"
        >
          当前环境无法播放该视频。
        </video>
      )}

      <figcaption className="flex items-center gap-2 border-t border-border px-2.5 py-1.5">
        <Icon
          name={isImage ? 'image' : 'film'}
          className="size-3.5 shrink-0 text-primary"
        />
        <span className="min-w-0 flex-1 truncate text-[10px] text-text-muted">
          {attachment.name} · {formatBytes(attachment.size)}
          {broken ? ' · 文件不可用' : ''}
        </span>
        <Button
          size="sm"
          variant="ghost"
          disabled={saving}
          onClick={() => void save()}
          className="h-6 shrink-0 px-1.5 text-[10px]"
        >
          <Icon name="file" className="size-3" />
          {saving ? '保存中…' : '另存为'}
        </Button>
      </figcaption>
    </figure>
  )
}
