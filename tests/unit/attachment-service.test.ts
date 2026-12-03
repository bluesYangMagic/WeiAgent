import { describe, expect, it, vi } from 'vitest'
import { dialog } from 'electron'
import { LIMITS } from '@shared/constants/limits'
import type { AttachmentMeta } from '@shared/domain/attachment'
import { AttachmentService } from '../../src/main/services/attachment.service'

vi.mock('electron', () => ({
  dialog: { showOpenDialog: vi.fn() }
}))

vi.mock('node:fs', () => ({
  openAsBlob: vi.fn(
    async (_path: string, options?: { type?: string }) =>
      new Blob([new Uint8Array([1, 2, 3])], options)
  )
}))

vi.mock('node:fs/promises', () => ({
  stat: vi.fn(async () => ({ isFile: () => true, size: 3 }))
}))

function meta(name: string, mime: string, kind: AttachmentMeta['kind']): AttachmentMeta {
  return {
    id: 'at1',
    name,
    mime,
    size: 3,
    kind,
    createdAt: '2026-01-01T00:00:00.000Z'
  }
}

function build() {
  const upload = vi.fn(async () => meta('pasted.png', 'image/png', 'image'))
  const save = vi.fn()
  const service = new AttachmentService(
    { upload } as never,
    { save } as never,
    () => null
  )
  return { service, upload, save }
}

function formOf(upload: ReturnType<typeof vi.fn>): FormData {
  const call = upload.mock.calls[0] as [string, FormData]
  return call[1]
}

describe('AttachmentService.uploadPasted', () => {
  it('reclassifies the bytes, uploads a canonical image and stores the metadata', async () => {
    const { service, upload, save } = build()
    const result = meta('shot.png', 'image/png', 'image')
    upload.mockResolvedValueOnce(result)

    const stored = await service.uploadPasted({
      conversationId: 'c1',
      name: 'C:\\Users\\me\\shot.PNG',
      mime: 'image/png',
      data: new Uint8Array([1, 2, 3])
    })

    expect(stored).toBe(result)
    expect(save).toHaveBeenCalledWith('c1', result)
    expect(upload).toHaveBeenCalledWith('/v1/uploads', expect.any(FormData))

    const form = formOf(upload)
    expect(form.get('conversation_id')).toBe('c1')
    expect(form.get('kind')).toBe('image')
    const file = form.get('file') as File
    expect(file.name).toBe('shot.png')
    expect(file.type).toBe('image/png')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  })

  it('copies only the exposed bytes of a typed-array view', async () => {
    const { service, upload } = build()
    upload.mockResolvedValueOnce(meta('clip.mov', 'video/quicktime', 'video'))
    const backing = new Uint8Array([9, 1, 2, 3, 9])

    await service.uploadPasted({
      conversationId: 'c1',
      name: 'clip.mov',
      mime: 'video/quicktime',
      data: backing.subarray(1, 4)
    })

    const form = formOf(upload)
    expect(form.get('kind')).toBe('video')
    const file = form.get('file') as File
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  })

  it('accepts ArrayBuffer payloads', async () => {
    const { service, upload } = build()

    await service.uploadPasted({
      conversationId: 'c1',
      name: 'pasted.png',
      mime: 'image/png',
      data: new Uint8Array([4, 5]).buffer
    })

    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('rejects documents and unclassified data without uploading', async () => {
    const { service, upload, save } = build()

    await expect(
      service.uploadPasted({
        conversationId: 'c1',
        name: 'notes.txt',
        mime: 'text/plain',
        data: new Uint8Array([1])
      })
    ).rejects.toThrow('仅支持粘贴图片或视频')

    expect(upload).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it('rejects empty payloads', async () => {
    const { service, upload } = build()

    await expect(
      service.uploadPasted({
        conversationId: 'c1',
        name: 'pasted.png',
        mime: 'image/png',
        data: new Uint8Array(0)
      })
    ).rejects.toThrow('粘贴的文件为空')

    expect(upload).not.toHaveBeenCalled()
  })

  it('applies the image limit', async () => {
    const { service, upload } = build()
    const huge = new Uint8Array(1)
    Object.defineProperty(huge, 'byteLength', { value: LIMITS.maxImageBytes + 1 })

    await expect(
      service.uploadPasted({
        conversationId: 'c1',
        name: 'huge.png',
        mime: 'image/png',
        data: huge
      })
    ).rejects.toThrow('超出大小上限')

    expect(upload).not.toHaveBeenCalled()
  })

  it('applies the smaller pasted-video limit', async () => {
    const { service, upload } = build()
    const huge = new Uint8Array(1)
    Object.defineProperty(huge, 'byteLength', {
      value: LIMITS.maxPastedVideoBytes + 1
    })

    await expect(
      service.uploadPasted({
        conversationId: 'c1',
        name: 'huge.mp4',
        mime: 'video/mp4',
        data: huge
      })
    ).rejects.toThrow('超出大小上限')

    expect(upload).not.toHaveBeenCalled()
  })
})

describe('AttachmentService.pickAndUpload', () => {
  function pick(path: string): void {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: [path]
    })
  }

  it('uploads CSV and XLSX as documents with the right MIME', async () => {
    const { service, upload } = build()

    pick('/tmp/report.csv')

    await service.pickAndUpload({
      conversationId: 'c1',
      kind: 'document',
      multiple: true
    })

    let form = formOf(upload)
    expect(form.get('kind')).toBe('document')
    let file = form.get('file') as File
    expect(file.name).toBe('report.csv')
    expect(file.type).toBe('text/csv')

    upload.mockClear()
    pick('/tmp/book.xlsx')

    await service.pickAndUpload({
      conversationId: 'c1',
      kind: 'document',
      multiple: true
    })

    form = formOf(upload)
    file = form.get('file') as File
    expect(file.type).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
  })

  it('maps legacy and presentation extensions to document MIME types', async () => {
    const { service, upload } = build()

    for (const [path, expected] of [
      ['/tmp/a.doc', 'application/msword'],
      ['/tmp/a.xls', 'application/vnd.ms-excel'],
      ['/tmp/a.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['/tmp/a.ppt', 'application/vnd.ms-powerpoint'],
      ['/tmp/a.json', 'application/json']
    ] as const) {
      upload.mockClear()
      pick(path)
      await service.pickAndUpload({
        conversationId: 'c1',
        kind: 'document',
        multiple: true
      })
      const file = formOf(upload).get('file') as File
      expect(file.type).toBe(expected)
    }
  })

  it('rejects an unsupported extension without uploading', async () => {
    const { service, upload } = build()
    pick('/tmp/evil.exe')

    await expect(
      service.pickAndUpload({
        conversationId: 'c1',
        kind: 'document',
        multiple: true
      })
    ).rejects.toThrow('不支持的文件类型')

    expect(upload).not.toHaveBeenCalled()
  })
})
