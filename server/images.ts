import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { dataRoot } from './config.ts'
import { EgressError, openSecure } from './egress.ts'
import type { IncomingMessage } from 'node:http'

/**
 * 图片通道：下载 → 校验 → 落盘 → 给界面一个本地 URL。
 *
 * 三条安全约束：
 * 1. 只走 `openSecure`（https、拒私网、逐跳重定向校验）——防 SSRF；
 * 2. 只收四种位图（jpeg/png/webp/gif），**不收 SVG**（SVG 能带脚本）；
 * 3. 落盘前按魔数嗅探，不信任 Content-Type：一个 HTML 伪装成 image/png 会被拒。
 *
 * 为什么不让浏览器直接加载外链图：那会把你访问过什么、IP 是多少泄露给第三方。
 * 统一由服务端代理下载，前端只认 `/api/file/<id>`。
 */

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const MAX_IMAGES = 500

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

export type SavedImage = {
  id: string
  mime: string
  bytes: number
  width?: number
  height?: number
  /** 只保留展示用的摄影参数，GPS 一律不取 */
  exif?: Record<string, string>
  source?: string
}

export const uploadDir = (root = dataRoot): string => join(root, 'uploads')

/** 按内容寻址：同一张图重复下载只存一份，也天然做了去重与缓存 */
export function imageId(buffer: Buffer): string {
  return createHash('sha1').update(buffer).digest('hex').slice(0, 20)
}

/** 魔数嗅探。返回真实 mime；认不出来就返回 null（拒绝） */
export function sniffMime(buffer: Buffer): string | null {
  if (buffer.length < 12) return null
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  if (buffer.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif'
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return null
}

export const isServeableId = (id: string) => /^[a-f0-9]{20}$/.test(id)

/** 从 buffer 里读尺寸与摄影参数；失败就当没有，不让 EXIF 挡住主流程 */
export async function readMeta(buffer: Buffer, mime: string): Promise<Pick<SavedImage, 'width' | 'height' | 'exif'>> {
  if (mime !== 'image/jpeg') return {}
  try {
    const { default: exifr } = await import('exifr')
    const parsed = await exifr.parse(buffer, {
      pick: ['Make', 'Model', 'LensModel', 'FNumber', 'ExposureTime', 'ISO', 'FocalLength', 'ExifImageWidth', 'ExifImageHeight'],
    }) as Record<string, unknown> | undefined
    if (!parsed) return {}
    const fmt = (value: unknown) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
      return value >= 1 ? String(Math.round(value)) : `1/${Math.round(1 / value)}`
    }
    const exif: Record<string, string> = {}
    const make = typeof parsed.Make === 'string' ? parsed.Make.trim() : ''
    const model = typeof parsed.Model === 'string' ? parsed.Model.trim() : ''
    if (model) exif['机型'] = `${make}${make && make !== model ? ' ' : ''}${model}`.trim()
    if (typeof parsed.LensModel === 'string' && parsed.LensModel.trim()) exif['镜头'] = parsed.LensModel.trim()
    if (typeof parsed.FNumber === 'number') exif['光圈'] = `f/${parsed.FNumber}`
    if (typeof parsed.ExposureTime === 'number') exif['快门'] = `${fmt(parsed.ExposureTime)}s`
    if (typeof parsed.ISO === 'number') exif['ISO'] = `ISO${parsed.ISO}`
    const focal = typeof parsed.FocalLength === 'number' ? `${Math.round(parsed.FocalLength)}mm` : ''
    if (focal) exif['焦距'] = focal
    return {
      width: typeof parsed.ExifImageWidth === 'number' ? parsed.ExifImageWidth : undefined,
      height: typeof parsed.ExifImageHeight === 'number' ? parsed.ExifImageHeight : undefined,
      exif: Object.keys(exif).length ? exif : undefined,
    }
  } catch {
    return {}
  }
}

/** 落盘。同名（同内容）直接复用，不重复写 */
export async function saveImage(buffer: Buffer, root = dataRoot): Promise<SavedImage> {
  const mime = sniffMime(buffer)
  if (!mime) throw new Error('不是可识别的图片（支持 jpeg / png / webp / gif）')
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error(`图片过大（${Math.round(buffer.length / 1024)}KB，上限 8MB）`)

  const id = imageId(buffer)
  const ext = MIME_EXT[mime]
  const dir = uploadDir(root)
  await mkdir(dir, { recursive: true }).catch(() => {})
  const path = join(dir, `${id}.${ext}`)
  const exists = await stat(path).then(() => true).catch(() => false)
  if (!exists) await writeFile(path, buffer)

  const meta = await readMeta(buffer, mime)
  return { id, mime, bytes: buffer.length, ...meta }
}

export async function readImage(id: string, root = dataRoot): Promise<{ buffer: Buffer; mime: string } | null> {
  if (!isServeableId(id)) return null
  const dir = uploadDir(root)
  for (const [mime, ext] of Object.entries(MIME_EXT)) {
    const path = resolve(dir, `${id}.${ext}`)
    if (!path.startsWith(resolve(dir))) continue
    try {
      return { buffer: await readFile(path), mime }
    } catch {
      /* 换下一个扩展名 */
    }
  }
  return null
}

/** 读二进制的完整响应体，带上限；超了直接销毁连接 */
function readBinary(response: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    response.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        response.destroy()
        reject(new EgressError('图片超过 8MB 上限'))
        return
      }
      chunks.push(chunk)
    })
    response.on('end', () => resolvePromise(Buffer.concat(chunks)))
    response.on('error', (error) => reject(error))
  })
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

/** 下载并落盘。http 的图片尝试升到 https（很多图床两者都支持） */
export async function fetchAndSaveImage(rawUrl: string, root = dataRoot, signal?: AbortSignal): Promise<SavedImage> {
  const url = new URL(rawUrl)
  const candidates = url.protocol === 'http:' ? [`https:${rawUrl.slice(5)}`, rawUrl] : [rawUrl]

  let lastError: unknown = null
  for (const candidate of candidates) {
    if (!candidate.startsWith('https://')) continue
    try {
      const response = await openSecure(candidate, {
        headers: { 'user-agent': UA, accept: 'image/*,*/*;q=0.8' },
        timeoutMs: 20_000,
        signal,
      })
      if (response.statusCode && response.statusCode >= 400) {
        response.destroy()
        throw new Error(`HTTP ${response.statusCode}`)
      }
      const buffer = await readBinary(response, MAX_IMAGE_BYTES)
      const saved = await saveImage(buffer, root)
      return { ...saved, source: new URL(candidate).host }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('下载失败')
}

/** 展示用的参数行：`ILCE-7RM2 · 90mm · f/2.2 · 1/399s · ISO200` */
export function captionOf(image: SavedImage): string {
  const parts: string[] = []
  if (image.exif) {
    const order = ['机型', '镜头', '焦距', '光圈', '快门', 'ISO']
    for (const key of order) if (image.exif[key]) parts.push(image.exif[key])
  }
  if (image.width && image.height) parts.push(`${image.width}×${image.height}`)
  return parts.join(' · ')
}

/** 清理：只留最近 500 张，避免磁盘无限长 */
export async function pruneImages(root = dataRoot): Promise<number> {
  const dir = uploadDir(root)
  try {
    const names = await readdir(dir)
    if (names.length <= MAX_IMAGES) return 0
    const items = await Promise.all(names.map(async (name) => ({
      name,
      at: await stat(join(dir, name)).then((info) => info.mtimeMs).catch(() => 0),
    })))
    const stale = items.sort((left, right) => left.at - right.at).slice(0, items.length - MAX_IMAGES)
    for (const item of stale) await unlink(join(dir, item.name)).catch(() => {})
    return stale.length
  } catch {
    return 0
  }
}
