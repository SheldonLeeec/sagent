import { EgressError, openSecure, readAll } from './egress.ts'
import { searchBing } from './imageSources/bing.ts'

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

/**
 * 浏览器会带的一组头。少了它们，图源会直接判爬虫：
 * 百度回 `{"antiFlag":1,"message":"Forbid spider access"}`，
 * 360 回一段 HTML —— 看起来像「限流」，其实只是头太干净。
 *
 * `accept-encoding: identity` 是必须的：我们没做解压，要 gzip 会拿到乱码。
 */
const BROWSER_HEADERS = {
  'user-agent': UA,
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'accept-encoding': 'identity',
}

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
 * 简化查询。实测「唯卓仕 50mm F2 Air 样片」这种又长又具体的词在 360 直接 0 条
 * （total:0），退到 Bing 又回一堆无关内容。这时用前两个词再试一次，
 * 往往能命中 —— 精度降一点，总比整节没图好。
 */
export function simplifyQuery(query: string): string | null {
  const tokens = queryTokens(query)
  if (tokens.length < 3) return null
  return tokens.slice(0, 2).join(' ')
}

/**
 * 按标题过滤掉不相关的条目。
 *
 * 之前是「整组里有一条命中就全收」，太松：实测搜「腾龙 28-200」会混进
 * 「腾龙 28-75mm」——品牌词对了、型号不对，用户看到的就是错图。
 * 现在按条目算命中率：词多的时候要求命中一半以上，词少时至少一个。
 */
function filterRelevant(hits: ImageHit[], tokens: string[]): ImageHit[] {
  if (!tokens.length) return hits
  const need = tokens.length >= 3 ? Math.max(2, Math.ceil(tokens.length / 2)) : 1
  return hits.filter((hit) => {
    const haystack = `${hit.title} ${hit.page ?? ''}`.toLowerCase()
    return tokens.filter((token) => haystack.includes(token)).length >= need
  })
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

const BAIDU_URL = (query: string, count: number) =>
  `https://image.baidu.com/search/acjson?tn=resultjson_com&logid=1&ipn=rj&ct=201326592&is=&fp=result&word=${encodeURIComponent(query)}&pn=0&rn=${count}&gsm=1e`

/**
 * 百度图片：免费源里最稳的一个（实测 360 被限流时它照常返回 12 条，标题也准）。
 *
 * 它的 objURL 是加密串，不能直接下载；可用的最大图是 middleURL（约 600px）。
 * 对「在对话框里看图」够用 —— 点开放大才需要原图。
 */
export function parseBaiduImages(payload: unknown, limit: number): ImageHit[] {
  const list = (payload as { data?: unknown })?.data
  if (!Array.isArray(list)) return []

  const hits: ImageHit[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const pickUrl = (key: string) => {
      const value = record[key]
      return typeof value === 'string' && value.startsWith('http') ? value : ''
    }

    /* 优先中等图，退到悬浮图/缩略图 */
    const url = pickUrl('middleURL') || pickUrl('hoverURL') || pickUrl('thumbURL')
    if (!url) continue

    const rawTitle = String(record.fromPageTitle ?? record.fromPageTitleEnc ?? '')
    const title = rawTitle.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() || '图片'

    hits.push({
      title,
      original: url,
      thumb: pickUrl('thumbURL') || undefined,
      width: toNumber(record.width),
      height: toNumber(record.height),
    })
    if (hits.length >= limit) break
  }
  return hits
}

async function fetchBaiduHits(query: string, limit: number, signal?: AbortSignal): Promise<ImageHit[]> {
  const response = await openSecure(BAIDU_URL(query, Math.min(Math.max(limit * 2, 10), 30)), {
    headers: {
      ...BROWSER_HEADERS,
      referer: 'https://image.baidu.com/',
      accept: 'application/json, text/plain, */*',
    },
    timeoutMs: 20_000,
    signal,
  })
  const text = await readAll(response, 512 * 1024)
  try {
    return parseBaiduImages(JSON.parse(text), limit)
  } catch {
    throw new EgressError(`百度图片没有返回 JSON：${text.slice(0, 60).replace(/\s+/g, ' ')}`)
  }
}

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
    headers: { ...BROWSER_HEADERS, referer: 'https://cn.bing.com/', accept: 'text/html,application/xhtml+xml' },
    timeoutMs: 20_000,
    signal,
  })
  const html = await readAll(response, 512 * 1024)
  return parseBingImages(html, limit)
}

async function fetchHits(query: string, limit: number, signal?: AbortSignal): Promise<unknown> {
  const response = await openSecure(SEARCH_URL(query, Math.min(Math.max(limit * 2, 8), 30)), {
    headers: { ...BROWSER_HEADERS, referer: 'https://image.so.com/', accept: 'application/json,text/plain,*/*' },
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

  const tokens = queryTokens(query).map((token) => token.toLowerCase())
  const shape = (hits: ImageHit[]) => {
    /* 同一条结果常被图源重复返回（实测唯卓仕那组前两条一模一样） */
    const seen = new Set<string>()
    const unique = hits.filter((hit) => {
      const key = `${hit.title}|${hit.width ?? ''}x${hit.height ?? ''}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })

    /* 尺寸明显偏小的一律靠后：搜索页里常混进图标、头像、水印小图。
       缺尺寸字段的条目不动（不知道就不判），全部偏小时再退回原列表。 */
    const solid = unique.filter((hit) => !hit.width || !hit.height || (hit.width >= 200 && hit.height >= 200))
    return rankHits(solid.length ? solid : unique, query)
  }

  /* 原词搜不到就退一步用简化词：「唯卓仕 50mm F2 Air 样片」在 360 是 0 条，
     换成「唯卓仕 50mm」有结果。精度低一点，好过整节没图。 */
  const simplified = simplifyQuery(query)
  const attempts = simplified ? [query, simplified] : [query]

  let lastError: unknown = null
  /* 有任何一个源正常应答（哪怕 0 条），就说明「网络是通的，只是没搜到」，
     不该在最后把自己的限流异常抛给模型 —— 那会让人误以为是故障而不是没结果 */
  let responded = false

  for (const attempt of attempts) {
    /* 主源：360。连续搜多个主题时它会偶发回非 JSON，退避重试一次能把抖动和真挂分开 */
    for (let retry = 0; retry < 2; retry++) {
      try {
        const payload = await fetchHits(attempt, limit, signal)
        responded = true
        const hits = filterRelevant(shape(parseImageSearch(payload, limit)), tokens)
        if (hits.length) return hits
        break
      } catch (error) {
        lastError = error
        if (signal?.aborted || retry === 1) break
        await new Promise((resolveWait) => setTimeout(resolveWait, 700))
      }
    }

    /* 备源一：百度。免费源里最稳，360 限流时它常照常可用 */
    try {
      const hits = filterRelevant(shape(await fetchBaiduHits(attempt, limit, signal)), tokens)
      responded = true
      if (hits.length) return hits
    } catch (error) {
      lastError = lastError ?? error
      if (signal?.aborted) throw error
    }

    /* 备源二：Bing。它对中文生僻型号覆盖很差（实测回环球影城、赛博朋克），
       所以只在「结果确实命中核心词」时才采信，否则当它没搜到。 */
    try {
      const hits = filterRelevant(shape(await fetchBingHits(attempt, limit, signal)), tokens)
      responded = true
      if (hits.length) return hits
    } catch (error) {
      lastError = lastError ?? error
      if (signal?.aborted) throw error
    }
  }

  /* 所有源都抛错才算故障；只要有一个应答过，就是「真没搜到」，返回空 */
  if (!responded && lastError) throw lastError instanceof Error ? lastError : new EgressError('图片检索失败')
  return []
}

/**
 * 标题相关性：视觉模型只能看画面，认不出「腾龙洞」不是「腾龙镜头」。
 *
 * 实测搜「腾龙 28-200 样片」时，360 返回过「恩施大峡谷-腾龙洞」和 24-70 的镜头图 ——
 * 画面本身都是照片，模型会照单全收。所以下载前先用标题筛一道：
 * 型号对不上、品牌对不上的直接不进候选池。
 */
const BRANDS: [RegExp, RegExp][] = [
  [/腾龙|tamron/i, /腾龙|tamron/i],
  [/索尼|sony/i, /索尼|sony/i],
  [/佳能|canon/i, /佳能|canon/i],
  [/尼康|nikon/i, /尼康|nikon/i],
  [/富士|fujifilm|fuji/i, /富士|fujifilm|fuji/i],
  [/适马|sigma/i, /适马|sigma/i],
  [/松下|panasonic|lumix/i, /松下|panasonic|lumix/i],
]

/** 查询里带了具体型号（28-200 / 50mm）时，标题必须对上，否则宁可说没找到 */
export function queryHasModel(query: string): boolean {
  return /\d{2,3}\s*-\s*\d{2,3}|\d{2,3}\s*mm/i.test(query)
}

export function titleMatchesQuery(title: string, query: string): boolean {
  const norm = (value: string) => value
    .toLowerCase()
    .replace(/[\s_—–－~～]/g, '-')
    .replace(/-{2,}/g, '-')
  const t = norm(title)
  const q = norm(query)

  /* 型号优先：28-200 / 50mm 这类。标题里必须出现，否则就是另一支镜头 */
  const models = q.match(/\d{2,3}-\d{2,3}/g) ?? q.match(/\d{2,3}mm/g) ?? []
  if (models.length) {
    return models.some((model) => t.includes(model) || t.includes(model.replace('-', '')))
  }

  /* 没有型号时看品牌：中英文名互认（腾龙 ↔ Tamron） */
  for (const [queryName, titleName] of BRANDS) {
    if (queryName.test(q)) return titleName.test(t)
  }

  return true
}

/**
 * 多源检索：360 + 必应。
 *
 * 单源是搜图质量差的主因之一：同一个词 360 只回 6 条时，必应往往还有十几条不同站点。
 * 两个源都免费、都不需要 key；百度 acjson 直接反爬（antiFlag），搜狗返回空，
 * Commons 在本机 12 秒超时 —— 这些都试过，不能用。
 */
export async function searchImagesAll(query: string, limit: number, signal?: AbortSignal): Promise<ImageHit[]> {
  const [cn, bing] = await Promise.allSettled([
    searchImages(query, Math.max(limit, 12), signal),
    searchBing(query, Math.max(limit, 10), signal),
  ])

  const a = cn.status === 'fulfilled' ? cn.value : []
  const b = bing.status === 'fulfilled' ? bing.value : []

  const seen = new Set<string>()
  const out: ImageHit[] = []
  const push = (hit: ImageHit) => {
    const key = (hit.original ?? hit.thumb ?? '').split('?')[0].toLowerCase()
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(hit)
  }

  /* 交替合并：每两条 360 插一条必应。两边顺序都保留，去重靠原图地址 */
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if (a[index]) push(a[index])
    if (index % 2 === 1 && b[Math.floor(index / 2)]) push(b[Math.floor(index / 2)])
  }
  for (const hit of b) push(hit)

  return out.slice(0, limit)
}

/**
 * 查询改写：中文品牌名换成英文，再补一个意图词。
 *
 * 「腾龙 28-200 实拍样片」在中文源里搜不到东西，换成 Tamron 往往就有了 ——
 * 器材的实拍/评测内容大量在英文站点。这里只做确定性的替换，不再调一次模型，
 * 免得为了改词多等两秒。
 */
const BRAND_EN: [RegExp, string][] = [
  [/腾龙/gi, 'Tamron'],
  [/索尼/gi, 'Sony'],
  [/佳能/gi, 'Canon'],
  [/尼康/gi, 'Nikon'],
  [/富士/gi, 'Fujifilm'],
  [/适马/gi, 'Sigma'],
  [/松下/gi, 'Panasonic'],
  [/奥林巴斯/gi, 'Olympus'],
  [/徕卡/gi, 'Leica'],
  [/哈苏/gi, 'Hasselblad'],
]

export function expandQueries(query: string, limit = 3): string[] {
  const out = [query.trim()]
  const push = (value: string) => {
    const cleaned = value.replace(/\s+/g, ' ').trim()
    if (cleaned && !out.includes(cleaned)) out.push(cleaned)
  }

  const english = BRAND_EN.reduce((text, [pattern, name]) => text.replace(pattern, name), query)
  if (english !== query) push(english)

  /* 意图词补一路：要样片的补 sample，要评测的补 review */
  if (/样片|样张|实拍/.test(query)) {
    push(`${english} sample photos`)
  } else if (/评测|测评|对比/.test(query)) {
    push(`${english} review`)
  } else if (/外观|产品图|长什么样/.test(query)) {
    push(`${english} product photo`)
  }

  return out.slice(0, Math.max(1, limit))
}
