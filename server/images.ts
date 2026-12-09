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

/**
 * 占位图门槛。图床对盗链常返回两种「假成功」：
 * - 24×24 的小图标（实测只有 130 字节）；
 * - 1×1 透明像素或纯色块。
 * 它们能通过魔数嗅探，却让界面出现一个小方块或白条 —— 比没有图更糟。
 * 用户要看的是照片、画作、样张，100px 以下的一律不认。
 */
export const MIN_IMAGE_BYTES = 2 * 1024
export const MIN_IMAGE_SIDE = 100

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

/**
 * 从头部读像素尺寸。只解析必要的几段，不引解码库：
 * 为了拦占位图去装一个 sharp 不值得，我们要的只是一个「是不是太小」的判断。
 */
export function imageSize(buffer: Buffer, mime: string): { width: number; height: number } | null {
  if (mime === 'image/png') {
    if (buffer.length < 24) return null
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  }
  if (mime === 'image/gif') {
    if (buffer.length < 10) return null
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
  }
  if (mime === 'image/webp') {
    const tag = buffer.slice(12, 16).toString('ascii')
    /* VP8X 扩展格式：24 位宽高（存的是减一后的值） */
    if (tag === 'VP8X' && buffer.length >= 30) {
      return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 }
    }
    /* 有损 VP8：14 位宽高 */
    if (tag === 'VP8 ' && buffer.length >= 30) {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
    }
    /* 无损 VP8L：14 位宽高挤在一个 32 位字里 */
    if (tag === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    return null
  }
  if (mime === 'image/jpeg') {
    /* 逐个段跳，直到 SOF（含尺寸）。C4/C8/CC 是 DHT/JPG/DAC，不是 SOF */
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++
        continue
      }
      const marker = buffer[offset + 1]
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof) return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
      const length = buffer.readUInt16BE(offset + 2)
      if (length < 2) return null
      offset += 2 + length
    }
    return null
  }
  return null
}

/** 判定「这张图不值得给用户看」。认不出尺寸时只按体积兜底，不冤枉正常图 */
export function isPlaceholder(buffer: Buffer, mime: string): string | null {
  if (buffer.length < MIN_IMAGE_BYTES) return `图太小（${buffer.length} 字节），像是图床的占位图`
  const size = imageSize(buffer, mime)
  if (size && (size.width < MIN_IMAGE_SIDE || size.height < MIN_IMAGE_SIDE)) {
    return `尺寸只有 ${size.width}×${size.height}，是缩略图或占位图`
  }
  return null
}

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

  const placeholder = isPlaceholder(buffer, mime)
  if (placeholder) throw new Error(placeholder)

  const id = imageId(buffer)
  const ext = MIME_EXT[mime]
  const dir = uploadDir(root)
  await mkdir(dir, { recursive: true }).catch(() => {})
  const path = join(dir, `${id}.${ext}`)
  const exists = await stat(path).then(() => true).catch(() => false)
  if (!exists) await writeFile(path, buffer)

  const meta = await readMeta(buffer, mime)
  /* EXIF 只有 jpeg 才有，且不少网图被剥过 exif；PNG / WebP 一律靠文件头兜底。
     图注里有尺寸，用户才能判断是不是缩略图。 */
  const size = imageSize(buffer, mime)
  return {
    id,
    mime,
    bytes: buffer.length,
    ...meta,
    width: meta.width ?? size?.width,
    height: meta.height ?? size?.height,
  }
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

/** 只问「在不在」，不读整份内容 —— 校验引用时会被调用几十次 */
export async function imageExists(id: string, root = dataRoot): Promise<boolean> {
  if (!isServeableId(id)) return false
  const dir = uploadDir(root)
  for (const ext of Object.values(MIME_EXT)) {
    try {
      await stat(resolve(dir, `${id}.${ext}`))
      return true
    } catch {
      /* 换下一个扩展名 */
    }
  }
  return false
}

/**
 * 清洗回复里指向不存在图片的引用。
 *
 * 为什么必须做在服务端：模型会「学会」写 `![...](/api/file/<id>)` 之后，
 * 在没真正调用 fetch_image 的轮次里照着编一个 id —— 界面上就是一张破图。
 * 提示词管不住，只有拿到磁盘上核对才管得住。
 */
export async function dropMissingImageRefs(
  text: string,
  root = dataRoot,
): Promise<{ text: string; dropped: string[] }> {
  const ids = new Set<string>()
  for (const match of text.matchAll(/\/api\/file\/([a-f0-9]{20})/g)) ids.add(match[1])
  if (!ids.size) return { text, dropped: [] }

  const missing = new Set<string>()
  await Promise.all([...ids].map(async (id) => {
    if (!(await imageExists(id, root))) missing.add(id)
  }))
  if (!missing.size) return { text, dropped: [] }

  const dropped: string[] = []
  const replaced = text.replace(/!\[([^\]]*)\]\(\/api\/file\/([a-f0-9]{20})\)/g, (whole, alt: string, id: string) => {
    if (!missing.has(id)) return whole
    dropped.push((alt || id).slice(0, 60))
    return `（图片未取到：${alt || '地址无效'}）`
  })
  /* 单独出现的地址（没有 markdown 包装）也要清，但只清失效的那些 */
  const cleaned = replaced.replace(/\/api\/file\/([a-f0-9]{20})/g, (whole, id: string) =>
    missing.has(id) ? '（无效图片地址已移除）' : whole)
  return { text: cleaned, dropped }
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

/**
 * 清理：只留最近 500 张，避免磁盘无限长；顺带删掉历史上存进来的占位图。
 *
 * 为什么连占位图一起清：早期版本没有体积门槛，图床的 24×24 小图标被当正常图存下来，
 * 旧会话里还引用着它们。留着只会让老对话里一直挂一个小方块；删掉后前端会显示
 * 「图片未能加载」，至少是句人话。
 */
export async function pruneImages(root = dataRoot): Promise<number> {
  const dir = uploadDir(root)
  try {
    const names = await readdir(dir)
    const items = await Promise.all(names.map(async (name) => ({
      name,
      at: await stat(join(dir, name)).then((info) => info.mtimeMs).catch(() => 0),
      size: await stat(join(dir, name)).then((info) => info.size).catch(() => 0),
    })))

    const stubs = items.filter((item) => item.size > 0 && item.size < MIN_IMAGE_BYTES)
    for (const item of stubs) await unlink(join(dir, item.name)).catch(() => {})

    const rest = items.filter((item) => !stubs.includes(item))
    if (rest.length <= MAX_IMAGES) return stubs.length

    const stale = rest.sort((left, right) => left.at - right.at).slice(0, rest.length - MAX_IMAGES)
    for (const item of stale) await unlink(join(dir, item.name)).catch(() => {})
    return stubs.length + stale.length
  } catch {
    return 0
  }
}

/**
 * 最后一道保险：这一轮确实取到过图，但正文里一个有效地址都没有时，把行补在末尾。
 *
 * 为什么要这层：提示词、工具返回、清洗逻辑都已经反复强调「原样复制」，
 * 但实测仍然出现连续多轮「写 [图] 占位」或「自己编地址」—— 用户连一张图都看不到。
 * 与其继续加提示词强度，不如让「至少能看到图」这条成为服务端保证。
 *
 * 只在完全没有有效地址时补：模型已经贴对的地方不动，避免重复铺图。
 */
export function appendDeliveredImages(text: string, lines: string[]): string {
  if (!lines.length) return text
  /* 清洗之后还留着的地址就是有效的（无效的已经被换成说明文字） */
  if (/\/api\/file\/[a-f0-9]{20}/.test(text)) return text
  return `${text.trim()}\n\n---\n\n图在这里（取到 ${lines.length} 张）：\n${lines.join('\n')}`
}

/**
 * 缩略图：列表和正文里的图不该拉原图。
 *
 * 实测一屏四张 2–3MB 的原图要十几秒，纯浪费。这里按宽度分档生成 webp，
 * 落在 .data/thumbs，之后直接命中缓存。sharp 加载失败或图片损坏就退回原图 ——
 * 缩略图是优化，不能变成「图打不开」的新原因。
 */
const THUMB_WIDTHS = [160, 320, 480, 800, 1200]
const thumbDir = (root = dataRoot) => join(root, 'thumbs')

export async function readThumb(
  id: string,
  requested: number,
  root = dataRoot,
): Promise<{ buffer: Buffer; mime: string } | null> {
  const width = THUMB_WIDTHS.find((item) => requested <= item) ?? 1600
  const cachePath = join(thumbDir(root), `${id}-${width}.webp`)
  try {
    return { buffer: await readFile(cachePath), mime: 'image/webp' }
  } catch { /* 还没生成 */ }

  const found = await readImage(id, root)
  if (!found) return null
  /* 动图缩放会丢帧，原样返回 */
  if (found.mime === 'image/gif') return found

  try {
    const sharp = (await import('sharp')).default
    const buffer = await sharp(found.buffer)
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer()
    await mkdir(thumbDir(root), { recursive: true }).catch(() => {})
    await writeFile(cachePath, buffer).catch(() => {})
    return { buffer, mime: 'image/webp' }
  } catch {
    return found
  }
}
