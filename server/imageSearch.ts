import { EgressError, openSecure, readAll } from './egress.ts'

/**
 * 图片检索：给 agent 一双「能找图」的手。
 *
 * 为什么不接 Google/Bing 官方图片 API：都要 key，而且免费额度很小。
 * 为什么选 360 图片：它的检索接口返回结构化 JSON，且能直接给出可下载的原图地址。
 *
 * 已知代价：这类接口随时可能变（反爬、字段改名）。所以解析层是**宽容的**：
 * 字段缺一个就少一条结果，绝不让整个搜索报错。
 */

export type ImageHit = {
  title: string
  /** 原图地址（可能是 http，下载工具会自动尝试升到 https） */
  original?: string
  /** 缩略图（通常是 https，原图下不动时的退路） */
  thumb?: string
  width?: number
  height?: number
  /** 来源站点，展示给用户判断可信度 */
  site?: string
  /** 图片所在页面，方便「点进去看原文」 */
  page?: string
}

const SEARCH_URL = (query: string, count: number) =>
  `https://image.so.com/j?q=${encodeURIComponent(query)}&src=srp&pn=${count}`

/** 360 的宽高时而数字时而字符串，统一收一次 */
function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[^\d.]/g, ''))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  return undefined
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

/** 解析：只认能下载的条目；缺字段就跳过，不猜 */
export function parseImageSearch(payload: unknown, limit: number): ImageHit[] {
  const list = (payload as { list?: unknown })?.list
  if (!Array.isArray(list)) return []

  const hits: ImageHit[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const str = (key: string) => (typeof record[key] === 'string' ? (record[key] as string).trim() : '')

    const original = str('img') || str('https')  /* https 字段是主域名，不是完整地址 */
    const thumb = str('thumb') || str('thumb_bak')
    const url = original.startsWith('http') ? original : (thumb.startsWith('http') ? thumb : '')
    if (!url) continue

    hits.push({
      title: str('title') || str('litetitle') || '未命名图片',
      original: original.startsWith('http') ? original : undefined,
      thumb: thumb.startsWith('http') ? thumb : undefined,
      width: toNumber(record.width),
      height: toNumber(record.height),
      site: str('site') || str('dspurl') || undefined,
      page: str('link') || undefined,
    })
    if (hits.length >= limit) break
  }
  return hits
}

export async function searchImages(query: string, limit = 6, signal?: AbortSignal): Promise<ImageHit[]> {
  if (!query.trim()) throw new EgressError('搜索词不能为空')
  const response = await openSecure(SEARCH_URL(query, Math.min(Math.max(limit * 2, 8), 30)), {
    headers: { 'user-agent': UA, accept: 'application/json,text/plain,*/*' },
    timeoutMs: 20_000,
    signal,
  })
  const text = await readAll(response, 512 * 1024)
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new EgressError('图片检索返回的不是 JSON（接口可能变了）')
  }
  return parseImageSearch(payload, limit)
}
