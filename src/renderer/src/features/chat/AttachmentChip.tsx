/**
 * 附件小卡：缩略图/类型图标、文件名、大小与警告。
 *
 * 主对话与工作台对话共用，避免两处附件托盘的样式漂移。
 */
import type { JSX } from 'react'
import type { AttachmentMeta } from '@shared/domain/attachment'
import { formatBytes } from '../../lib/format'
import { Icon } from '../../components/ui/Icon'

export function AttachmentChip({
  attachment,
  warning,
  onRemove
}: {
  /** 附件元数据。 */
  attachment: AttachmentMeta
  /** 能力或预处理提示；与侧车返回的 warning 合并展示。 */
  warning?: string
  /** 移除回调。 */
  onRemove: () => void
}): JSX.Element {
  const notes = [warning, attachment.warning].filter(
    (note): note is string => Boolean(note)
  )
  return (
    <div className="flex max-w-[240px] items-center gap-2 rounded-lg border border-border-strong bg-surface-2/70 py-1 pl-1 pr-1.5">
      {attachment.kind === 'image' && attachment.thumbnailDataUrl ? (
        <img
          src={attachment.thumbnailDataUrl}
          alt=""
          className="size-7 shrink-0 rounded object-cover"
        />
      ) : (
        <span className="flex size-7 shrink-0 items-center justify-center rounded bg-surface-0/70">
          <Icon
            name={
              attachment.kind === 'video'
                ? 'film'
                : attachment.kind === 'image'
                  ? 'image'
                  : 'file'
            }
            className="size-3.5 text-primary"
          />
        </span>
      )}
      <div className="min-w-0">
        <p className="truncate text-[11px] text-text-secondary">{attachment.name}</p>
        <p className="font-mono text-[9px] text-text-muted">
          {formatBytes(attachment.size)}
        </p>
        {notes.map((note) => (
          <p key={note} className="max-w-[180px] text-[9px] leading-snug text-warning">
            {note}
          </p>
        ))}
      </div>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`移除 ${attachment.name}`}
        className="rounded p-1 text-text-muted transition-colors hover:text-danger"
      >
        <Icon name="close" className="size-3" />
      </button>
    </div>
  )
}
