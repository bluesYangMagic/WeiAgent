import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseMediaUrl, parseRange, resolveMediaFile } from '../../src/main/services/media-file'

const ID = 'a'.repeat(32)
const OTHER_ID = 'b'.repeat(32)

const dirs: string[] = []

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weiagent-media-'))
  dirs.push(dir)
  return dir
}

function makeUpload(root: string, id: string, meta: Record<string, unknown>): string {
  const directory = join(root, id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'meta.json'), JSON.stringify({ id, kind: 'image', ...meta }))
  return directory
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('parseMediaUrl', () => {
  it('accepts the media host with a 32-hex id', () => {
    expect(parseMediaUrl(`weiagent-media://media/${ID}`)).toBe(ID)
    expect(parseMediaUrl(`weiagent-media://media/${ID}/`)).toBe(ID)
  })

  it('rejects other hosts, schemes and malformed ids', () => {
    expect(parseMediaUrl(`weiagent-media://other/${ID}`)).toBeNull()
    expect(parseMediaUrl(`https://media/${ID}`)).toBeNull()
    expect(parseMediaUrl(`weiagent-media://media/${ID}0`)).toBeNull()
    expect(parseMediaUrl('weiagent-media://media/../../etc/passwd')).toBeNull()
    expect(parseMediaUrl('not a url')).toBeNull()
  })
})

describe('parseRange', () => {
  it('parses open, closed and suffix ranges', () => {
    expect(parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 })
    expect(parseRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 })
    expect(parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 })
    expect(parseRange('bytes=0-999999', 1000)).toEqual({ start: 0, end: 999 })
  })

  it('throws for malformed or unsatisfiable ranges', () => {
    expect(() => parseRange('bytes=1000-', 1000)).toThrow(RangeError)
    expect(() => parseRange('bytes=9-3', 1000)).toThrow(RangeError)
    expect(() => parseRange('bytes=', 1000)).toThrow(RangeError)
    expect(() => parseRange('items=0-1', 1000)).toThrow(RangeError)
    expect(() => parseRange('bytes=0-1', 0)).toThrow(RangeError)
  })
})

describe('resolveMediaFile', () => {
  it('prefers the normalized image', async () => {
    const root = tempRoot()
    const directory = makeUpload(root, ID, {
      originalPath: 'original.png',
      normalizedPath: 'processed/normalized.jpg'
    })
    mkdirSync(join(directory, 'processed'))
    writeFileSync(join(directory, 'original.png'), 'original')
    writeFileSync(join(directory, 'processed', 'normalized.jpg'), 'normalized')

    const file = await resolveMediaFile(root, ID)
    expect(file?.path).toBe(realpathSync(join(directory, 'processed', 'normalized.jpg')))
    expect(file?.mime).toBe('image/jpeg')
    expect(file?.size).toBe('normalized'.length)
  })

  it('serves the original for videos', async () => {
    const root = tempRoot()
    const directory = makeUpload(root, ID, {
      kind: 'video',
      originalPath: 'original.mp4',
      normalizedPath: 'processed/normalized.jpg'
    })
    writeFileSync(join(directory, 'original.mp4'), 'video')

    const file = await resolveMediaFile(root, ID)
    expect(file?.path).toBe(realpathSync(join(directory, 'original.mp4')))
    expect(file?.mime).toBe('video/mp4')
  })

  it('rejects documents, unknown ids and non-media paths', async () => {
    const root = tempRoot()
    makeUpload(root, ID, { kind: 'document', originalPath: 'original.txt' })
    writeFileSync(join(root, ID, 'original.txt'), 'text')

    expect(await resolveMediaFile(root, ID)).toBeNull()
    expect(await resolveMediaFile(root, OTHER_ID)).toBeNull()
    expect(await resolveMediaFile(root, '../../etc/passwd')).toBeNull()
  })

  it('rejects metadata that points outside the upload directory', async () => {
    const root = tempRoot()
    const directory = makeUpload(root, ID, { originalPath: '../outside.png' })
    writeFileSync(join(root, 'outside.png'), 'secret')
    writeFileSync(join(directory, 'meta.json'), JSON.stringify({
      id: ID,
      kind: 'image',
      originalPath: '../outside.png'
    }))

    expect(await resolveMediaFile(root, ID)).toBeNull()
  })

  it('rejects absolute paths and mismatched ids', async () => {
    const root = tempRoot()
    const directory = makeUpload(root, ID, { originalPath: '/etc/passwd' })
    expect(await resolveMediaFile(root, ID)).toBeNull()

    writeFileSync(join(directory, 'meta.json'), JSON.stringify({
      id: OTHER_ID,
      kind: 'image',
      originalPath: 'x.png'
    }))
    expect(await resolveMediaFile(root, ID)).toBeNull()
  })
})
