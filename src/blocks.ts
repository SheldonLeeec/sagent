/**
 * 围栏组件的解析。纯函数，可离线断言。
 *
 * 模型这样写：
 *   :::compare
 *   | 方案 | 成本 | 风险 |
 *   | :--- | ---: | :--- |
 *   | A | 3 | 低 |
 *   :::
 *
 * 为什么不让模型直接吐 HTML：HTML 等于把渲染权交出去，样式会散、脚本会有风险。
 * 围栏指令只允许五种结构，前端映射到固定组件，安全且风格统一。
 */

export type CompareData = { header: string[]; rows: string[][] }
export type StepItem = { title: string; detail?: string }
export type MetricItem = { label: string; value: string; note?: string }
export type TimelineItem = { when: string; text: string }
export type CalloutTone = 'info' | 'tip' | 'warn'

const splitRow = (line: string) => line.trim()
  .replace(/^\|/, '')
  .replace(/\|$/, '')
  .split('|')
  .map((cell) => cell.trim())

const isDivider = (line: string) => /^\|?[\s:|-]+\|[\s:|-]*$/.test(line.trim()) && line.includes('-')

/** 对比表：内部就是一张 markdown 表格；不是表就返回 null，交给调用方降级 */
export function parseCompare(body: string): CompareData | null {
  const lines = body.split('\n').map((line) => line.trim()).filter(Boolean)
  if (lines.length < 3) return null
  if (!lines[0].startsWith('|') || !isDivider(lines[1])) return null
  const header = splitRow(lines[0])
  const rows = lines.slice(2).filter((line) => line.startsWith('|')).map(splitRow)
  if (!header.length || !rows.length) return null
  return { header, rows }
}

/** 步骤：认 1. / - 两种写法；「标题：说明」拆成两段 */
export function parseSteps(body: string): StepItem[] {
  return body.split('\n')
    .map((line) => line.trim())
    .filter((line) => /^(?:\d+[.)]|[-*+])\s+/.test(line))
    .map((line) => line.replace(/^(?:\d+[.)]|[-*+])\s+/, '').trim())
    .map((line) => {
      const cut = line.search(/[：:]/)
      if (cut > 0 && cut < 40) {
        return { title: line.slice(0, cut).trim(), detail: line.slice(cut + 1).trim() || undefined }
      }
      return { title: line }
    })
}

/** 指标：`名称 | 值 | 备注` 或 `名称：值` */
export function parseMetrics(body: string): MetricItem[] {
  return body.split('\n')
    .map((line) => line.trim().replace(/^[-*+]\s+/, ''))
    .filter(Boolean)
    .map((line) => {
      if (line.includes('|')) {
        const [label, value, note] = splitRow(line)
        return { label: label ?? '', value: value ?? '', note: note || undefined }
      }
      const cut = line.search(/[：:]/)
      if (cut > 0) return { label: line.slice(0, cut).trim(), value: line.slice(cut + 1).trim() }
      return { label: line, value: '' }
    })
    .filter((item) => item.label)
}

/** 提示块：第一行可以是 tip / info / warn，其余是正文。
 *  两种写法都认：`info` 单独一行，或 `info 正文…` 挤在同一行（模型常这么写）。 */
export function parseCallout(body: string): { tone: CalloutTone; text: string } {
  const lines = body.split('\n')
  const first = (lines[0] ?? '').trim()
  const tones: CalloutTone[] = ['info', 'tip', 'warn']
  const prefix = /^(info|tip|warn)\b[\s:：-]*(.*)$/i.exec(first)
  if (prefix) {
    const rest = [prefix[2], ...lines.slice(1)].join('\n').trim()
    return { tone: prefix[1].toLowerCase() as CalloutTone, text: rest || first }
  }
  if (tones.includes(first.toLowerCase() as CalloutTone)) {
    return { tone: first.toLowerCase() as CalloutTone, text: lines.slice(1).join('\n').trim() }
  }
  return { tone: 'info', text: body.trim() }
}

/** 时间线：`- 2026-12-07 事件` 或 `2026-12-07 | 事件` */
export function parseTimeline(body: string): TimelineItem[] {
  return body.split('\n')
    .map((line) => line.trim().replace(/^[-*+]\s+/, ''))
    .filter(Boolean)
    .map((line) => {
      if (line.includes('|')) {
        const [when, ...rest] = splitRow(line)
        return { when: (when ?? '').trim(), text: rest.join(' ').trim() }
      }
      const match = /^(\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?|\d{1,2}:\d{2}|第\s*\d+\s*(?:天|周|月|轮))\s+(.*)$/.exec(line)
      if (match) return { when: match[1], text: match[2] }
      return { when: '', text: line }
    })
}

/** 支持的名字；不在名单里的按代码块原样显示，不猜 */
export const BLOCK_NAMES = ['compare', 'steps', 'metric', 'callout', 'timeline', 'gallery', 'product', 'html', 'artifact'] as const
export type BlockName = typeof BLOCK_NAMES[number]

export const isBlockName = (name: string): name is BlockName =>
  (BLOCK_NAMES as readonly string[]).includes(name)

/**
 * 别名表。模型会写 `:::gal`、`:::prod`、`:::tip` 这种简写或近似名，
 * 一次拼不中就整段漏成代码块，界面上很难看。这里做一层宽容映射。
 */
const ALIASES: Record<string, BlockName> = {
  gal: 'gallery', gallery: 'gallery', imgs: 'gallery', images: 'gallery',
  prod: 'product', product: 'product', item: 'product', card: 'product',
  cmp: 'compare', compare: 'compare', vs: 'compare',
  step: 'steps', steps: 'steps',
  metric: 'metric', metrics: 'metric', stat: 'metric',
  callout: 'callout', note: 'callout', tip: 'callout', warn: 'callout', info: 'callout',
  time: 'timeline', timeline: 'timeline',
  html: 'html', sandbox: 'html',
  /* 「产物」的各种叫法：模型实测会写 canvas / viz / figure / widget */
  artifact: 'artifact', canvas: 'artifact', viz: 'artifact', figure: 'artifact', widget: 'artifact',
}

export function resolveBlockName(name: string): BlockName | null {
  const key = name.trim().toLowerCase()
  if (isBlockName(key)) return key
  return ALIASES[key] ?? null
}

/** 这些名字本身就是语气词：`:::tip 内容` 要变成 callout，且首行补上 tone */
export const TONE_NAMES = ['tip', 'warn', 'info'] as const

export type GalleryItem = {
  /** 左侧小标签，例如「20mm」「1994」；没有就空着 */
  label?: string
  /** 图注，说明这张图在讲什么 */
  caption: string
  src: string
}

/**
 * 图组：一组「并排看才有意义」的图。
 *
 * 为什么单独做一个组件而不是让模型连贴几张 markdown 图片：并排看图才有对比价值
 * （不同焦段、不同版本、不同年代），而 markdown 图片是纵向排的，铺开就没了对照关系。
 *
 * 写法（标题可选，两种行都认）：
 *   :::gallery 不同焦段拍风景的效果
 *   - 20mm | 广阔山川、星空 | /api/file/abc
 *   ![24mm 经典自然风光](/api/file/def)
 *   :::
 */
export function parseGallery(body: string): { title: string; items: GalleryItem[] } {
  const lines = body.split('\n').map((line) => line.trim()).filter(Boolean)
  let title = ''
  if (lines.length && !lines[0].startsWith('-') && !lines[0].startsWith('![') && !lines[0].startsWith('*')) {
    title = lines[0]
    lines.shift()
  }

  const items: GalleryItem[] = []
  for (const line of lines) {
    const markdown = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(line)
    if (markdown) {
      const alt = markdown[1].trim()
      /* 「20mm 广阔山川」这种 alt 拆成标签 + 说明，首段够短才当标签 */
      const cut = alt.search(/[\s·，,]/)
      const head = cut > 0 ? alt.slice(0, cut).trim() : ''
      if (head && head.length <= 12) {
        items.push({ label: head, caption: alt.slice(cut + 1).trim() || alt, src: markdown[2] })
      } else {
        items.push({ caption: alt || '图片', src: markdown[2] })
      }
      continue
    }

    const row = line.replace(/^[-*+]\s+/, '')
    if (!row.includes('|')) continue
    const [label, caption, rawSrc] = row.split('|').map((cell) => cell.trim())
    if (!rawSrc) continue

    /* 第三列可能是裸地址，也可能是完整的 markdown 图片（模型两种都写过）。
       后者要把地址取出来，别因为多了一层 ![alt](…) 就把整行判成非法 */
    const wrapped = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(rawSrc)
    const src = wrapped ? wrapped[2].trim() : rawSrc
    if (!/^\/api\/file\/[a-f0-9]{20}$/.test(src)) continue

    /* 说明为空时用图片 alt 顶上（alt 里通常有来源与尺寸） */
    const alt = wrapped ? wrapped[1].trim() : ''
    items.push({ label: label || undefined, caption: caption || alt || label || '图片', src })
  }

  return { title, items: items.slice(0, 6) }
}

export type ProductCard = {
  image?: string
  name: string
  subtitle?: string
  /** 一行一个小标签：「全画幅」「自动对焦」「9 组 13 片」 */
  specs: string[]
  price?: string
  verdict?: string
}

/**
 * 产品卡：一个东西的「一眼看懂」。
 *
 * 讲器材、型号、具体商品时，散在段落里读者要自己拼；卡片把
 * 图 / 名称 / 关键参数 / 价格 / 一句话判断收在一处。
 *
 * 写法（`键: 值`，顺序随意，`图` 必须是 /api/file/<id>）：
 *   :::product
 *   图: /api/file/abc
 *   名称: 唯卓仕 AF 50mm F2.0 Air
 *   副标题: Full-Frame Lens for Sony E-Mount
 *   参数: 2025 年发布 | 全画幅 | 自动对焦
 *   价格: 首发 989 元 · 二手 600–750 元
 *   判断: 解析力对得起 4240 万像素，但拍风景不如 24mm 实用
 *   :::
 */
export function parseProduct(body: string): ProductCard | null {
  const card: ProductCard = { name: '', specs: [] }

  for (const line of body.split('\n')) {
    const match = /^([^:：]{1,6})[:：]\s*(.*)$/.exec(line.trim())
    if (!match) continue
    const key = match[1].trim()
    const value = match[2].trim()
    if (!value) continue

    if (key === '图' || key === '图:') {
      /* 模型有两种写法：裸地址，或完整 markdown 图片（它更习惯后者）。
         两种都得认，否则卡片就少一张图。 */
      const bare = /^\/api\/file\/[a-f0-9]{20}$/.test(value) ? value : null
      const inMarkdown = /!\[[^\]]*\]\((\/api\/file\/[a-f0-9]{20})\)/.exec(value)
      const src = bare ?? inMarkdown?.[1]
      if (src) card.image = src
    } else if (key === '名称' || key === '型号') {
      card.name = value
    } else if (key === '副标题' || key === '说明') {
      card.subtitle = value
    } else if (key === '参数' || key === '规格') {
      /* 这些是标签不是键值对：「2025 年发布」中间那个空格不能被当分隔符，
         否则会拆成 label=2025 / value=年发布。整段当一个 chip。 */
      card.specs = value.split(/[|｜]/).map((part) => part.trim()).filter(Boolean)
    } else if (key === '价格' || key === '参考价') {
      card.price = value
    } else if (key === '判断' || key === '结论') {
      card.verdict = value
    }
  }

  /* 没有「名称:」字段时，用第一行不是键值对的话当名称。
     实测模型会把标题直接写在围栏那一行（`:::product 马头星云 Barnard 33`），
     body 里只剩「图: …」—— 那时如果返回 null，整块连同图片一起消失，
     用户看到「就是这张」但什么都没有。 */
  if (!card.name) {
    const firstPlain = body.split('\n').map((line) => line.trim())
      .find((line) => line && !/^[^:：]{1,6}[:：]/.test(line))
    if (firstPlain) card.name = firstPlain.replace(/\s+/g, ' ').slice(0, 60)
  }

  return card.name ? card : null
}
