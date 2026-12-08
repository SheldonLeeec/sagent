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

/**
 * 标题里的「像成片」「像资讯配图」信号。
 *
 * 360 的默认序偏相关性，实测会把新闻配图、展览海报排在真作品前面
 * （搜「蒙娜丽莎」第一条是看展新闻图）。这里只做加分/减分重排，
 * 同分保持原序 —— 不推翻它的相关性，只把明显不是用户要的往后挪。
 */
const GOOD_TITLE = /原图|高清|作品|实拍|样张|直出|全图|真迹|大图|画作|真品|4k/i
const BAD_TITLE = /海报|展览|发布会|新闻|图赏|横评|开箱|参数|价格|评测|预告|广告|促销|活动|门票|购买/i

/** 去掉查询里的修饰词，留下「必须出现在标题里」的核心词。
 *  「的实拍样片」这类连续修饰要一层层剥，一次正则剥不干净。 */
const NOISE_TAIL = /(?:的)?(?:画作|作品|图片|原图|高清|大图|样张|样片|实拍|照片|壁纸|图集)$/i

export function queryTokens(query: string): string[] {
  return query
    .split(/[\s,，、。;；:：/|]+/)
    .map((part) => {
      let trimmed = part.trim()
      while (NOISE_TAIL.test(trimmed)) trimmed = trimmed.replace(NOISE_TAIL, '').trim()
      return trimmed
    })
    .filter((part) => part.length >= 2 && !/^(图片|高清|原图|大图|照片|的)$/.test(part))
}

/**
 * 重排。除了「像不像成片」，最要紧的是**标题里有没有查询词**：
 * 实测搜「蒙娜丽莎」会返回「名画启示录经典画作的现代『翻新』术」这种泛类推荐，
 * 相关性排序靠不住，得自己按标题核一遍。
 */
export function rankHits(hits: ImageHit[], query = ''): ImageHit[] {
  const tokens = queryTokens(query).map((token) => token.toLowerCase())

  const scoreOf = (hit: ImageHit) => {
    const title = hit.title.toLowerCase()
    let score = 0
    if (tokens.length) score += tokens.some((token) => title.includes(token)) ? 4 : -4
    if (GOOD_TITLE.test(hit.title)) score += 3
    if (BAD_TITLE.test(hit.title)) score -= 3
    if (hit.width && hit.height && hit.width >= 1000) score += 1
    return score
  }

  return hits
    .map((hit, index) => ({ hit, index, score: scoreOf(hit) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((item) => item.hit)
}

const BING_URL = (query: string, count: number) =>
  `https://cn.bing.com/images/async?q=${encodeURIComponent(query)}&first=1&count=${count}&mkt=zh-CN`

/**
 * Bing 的异步图集接口：结果是 HTML，每条躺在 `m="{...}"` 里，整体做过实体编码。
 * 实测连续搜索时 360 会反爬（回 HTML 而非 JSON），这时切到这里保住一组图。
 */
export function parseBingImages(html: string, limit: number): ImageHit[] {
  const unescape = (value: string) => value
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')

  const hits: ImageHit[] = []
  for (const match of html.matchAll(/m="(\{[^"]*\})"/g)) {
    const block = match[1]
    const pick = (key: string) => {
      const found = new RegExp(`&quot;${key}&quot;:&quot;(.*?)&quot;`).exec(block)
      return found ? unescape(found[1]) : ''
    }

    const original = pick('murl')
    if (!original.startsWith('http')) continue

    const page = pick('purl')
    let site: string | undefined
    try {
      site = page ? new URL(page).host : undefined
    } catch {
      site = undefined
    }

    hits.push({
      title: pick('t') || original.split('/').pop() || '图片',
      original,
      thumb: pick('turl').startsWith('http') ? pick('turl') : undefined,
      page: page.startsWith('http') ? page : undefined,
      site,
    })
    if (hits.length >= limit) break
  }
  return hits
}

async function fetchBingHits(query: string, limit: number, signal?: AbortSignal): Promise<ImageHit[]> {
  const response = await openSecure(BING_URL(query, Math.min(Math.max(limit * 2, 8), 30)), {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    timeoutMs: 20_000,
    signal,
  })
  const html = await readAll(response, 512 * 1024)
  return parseBingImages(html, limit)
}

async function fetchHits(query: string, limit: number, signal?: AbortSignal): Promise<unknown> {
  const response = await openSecure(SEARCH_URL(query, Math.min(Math.max(limit * 2, 8), 30)), {
    headers: { 'user-agent': UA, accept: 'application/json,text/plain,*/*' },
    timeoutMs: 20_000,
    signal,
  })
  const text = await readAll(response, 512 * 1024)
  try {
    return JSON.parse(text)
  } catch {
    /* 被限流时它常回一段 HTML 而不是 JSON —— 把开头带上，便于判断是反爬还是接口真变了 */
    throw new EgressError(`图片检索没有返回 JSON（可能被限流）：${text.slice(0, 60).replace(/\s+/g, ' ')}`)
  }
}

export async function searchImages(query: string, limit = 6, signal?: AbortSignal): Promise<ImageHit[]> {
  if (!query.trim()) throw new EgressError('搜索词不能为空')

  const shape = (hits: ImageHit[]) => {
    /* 尺寸明显偏小的一律靠后：搜索页里常混进图标、头像、水印小图。
       缺尺寸字段的条目不动（不知道就不判），全部偏小时再退回原列表。 */
    const solid = hits.filter((hit) => !hit.width || !hit.height || (hit.width >= 200 && hit.height >= 200))
    return rankHits(solid.length ? solid : hits, query)
  }

  let lastError: unknown = null

  /* 主源：360。连续搜多个主题时它会偶发回非 JSON，退避重试一次能把抖动和真挂分开 */
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const payload = await fetchHits(query, limit, signal)
      const hits = shape(parseImageSearch(payload, limit))
      if (hits.length) return hits
      break
    } catch (error) {
      lastError = error
      if (signal?.aborted || attempt === 1) break
      await new Promise((resolveWait) => setTimeout(resolveWait, 700))
    }
  }

  /* 备源：Bing。主源被限流时它常常还能给一组，总比整组图白丢好 */
  try {
    const hits = shape(await fetchBingHits(query, limit, signal))
    if (hits.length) return hits
  } catch (error) {
    lastError = lastError ?? error
    if (signal?.aborted) throw error
  }

  if (lastError) throw lastError instanceof Error ? lastError : new EgressError('图片检索失败')
  return []
}
