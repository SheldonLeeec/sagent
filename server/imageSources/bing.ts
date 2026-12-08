import { openSecure, readAll } from '../egress.ts'
import type { ImageHit } from '../imageSearch.ts'

/**
 * 必应图片（cn.bing.com）：免费、无需 key 的第二图源。
 *
 * 为什么是它：实测百度 `acjson` 直接回 `antiFlag`，搜狗返回空，Commons 在本机
 * 12 秒超时；必应能稳定返回 HTML，里面 `class="iusc"` 的 `m` 属性就是结构化 JSON
 * （原图、缩略图、来源页、标题）。
 *
 * 它补的是 360 的召回短板：同一个词在 360 上只有 6 条时，必应往往还能给出
 * 十几条不同站点的结果。解析只认能拿到原图或缩略图的条目。
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

type BingItem = {
  murl?: string
  turl?: string
  purl?: string
  t?: string
}

function decodeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

/** 从 async 返回的 HTML 里抠出 iusc 条目 */
export function parseBing(html: string, limit: number): ImageHit[] {
  const hits: ImageHit[] = []
  const pattern = /<a[^>]*class="iusc"[^>]*\bm="([^"]+)"/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(html)) && hits.length < limit) {
    let item: BingItem
    try {
      item = JSON.parse(decodeAttr(match[1])) as BingItem
    } catch {
      continue
    }
    const original = typeof item.murl === 'string' ? item.murl : ''
    const thumb = typeof item.turl === 'string' ? item.turl : ''
    if (!original && !thumb) continue

    let site: string | undefined
    let page: string | undefined
    if (typeof item.purl === 'string' && item.purl) {
      page = item.purl
      try {
        site = new URL(item.purl).host
      } catch {
        site = undefined
      }
    }

    hits.push({
      title: (typeof item.t === 'string' && item.t.trim()) || '未命名图片',
      original: original.startsWith('http') ? original : undefined,
      thumb: thumb.startsWith('http') ? thumb : undefined,
      site,
      page,
    })
  }
  return hits
}

export async function searchBing(query: string, limit: number, signal?: AbortSignal): Promise<ImageHit[]> {
  const params = new URLSearchParams({
    q: query,
    first: '0',
    count: String(Math.min(30, Math.max(limit, 8))),
    adlt: 'moderate',
    mkt: 'zh-CN',
  })

  const response = await openSecure(`https://cn.bing.com/images/async?${params.toString()}`, {
    headers: {
      'user-agent': UA,
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      accept: 'text/html,application/xhtml+xml',
      referer: 'https://cn.bing.com/images/search',
    },
    timeoutMs: 12_000,
    signal,
  })
  if ((response.statusCode ?? 0) >= 400) {
    response.destroy()
    throw new Error(`Bing HTTP ${response.statusCode}`)
  }
  return parseBing(await readAll(response, 4 * 1024 * 1024), limit)
}
