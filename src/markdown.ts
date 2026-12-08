/**
 * 极简 Markdown 分块（纯逻辑，不碰 React，方便直接断言）。
 *
 * 模型实际会吐标题、有序列表、对比表、代码块、引用；
 * 只认 `###` 和 `-` 的话，一张对比表会被拼成一坨。
 */

export type Align = 'left' | 'center' | 'right' | null

import { TONE_NAMES, resolveBlockName } from './blocks.ts'

export type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'table'; header: string[]; rows: string[][]; align: Align[] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'math'; text: string }
  | { kind: 'tasks'; items: { text: string; checked: boolean }[] }
  /** 围栏组件：:::compare / :::steps / :::metric / :::callout / :::timeline / :::html */
  | { kind: 'component'; name: string; body: string; closed: boolean }
  | { kind: 'quote'; text: string }
  | { kind: 'hr' }
  | { kind: 'p'; text: string }

const isTableRow = (line: string) => line.trim().startsWith('|')
const isTableDivider = (line: string) => /^\|?[\s:|-]+\|[\s:|-]*$/.test(line.trim()) && line.includes('-')

const splitRow = (line: string) => line.trim()
  .replace(/^\|/, '')
  .replace(/\|$/, '')
  .split('|')
  .map((cell) => cell.trim())

export function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()

    if (!trimmed) {
      index += 1
      continue
    }

    /* 围栏组件：:::name … ::: ；没闭合时 closed=false，界面画骨架而不是等。
       名字后面允许带参数（`:::callout info 正文…` / `:::steps 3 步`），
       参数当作 body 的第一行 —— 模型经常把 tone 写在开围栏那一行。 */
    const fence = /^:::([a-z][\w-]*)(?:\s+(.*))?$/.exec(trimmed)
    if (fence) {
      const name = fence[1].toLowerCase()
      const inline = (fence[2] ?? '').trim()
      const body: string[] = inline ? [inline] : []
      let closed = false
      index += 1
      while (index < lines.length) {
        if (/^:::\s*$/.test(lines[index].trim())) {
          closed = true
          index += 1
          break
        }
        body.push(lines[index])
        index += 1
      }
      const target = resolveBlockName(name)
      if (target) {
        /* `:::tip 内容` 这种把语气词当名字的写法，补一行 tone 让 callout 认得出 */
        const withTone = (TONE_NAMES as readonly string[]).includes(name) ? [name, ...body] : body
        blocks.push({ kind: 'component', name: target, body: withTone.join('\n').trim(), closed })
        continue
      }
      /* 认不出的指令：闭合了就按代码块原样保留（模型可能真在讲语法）；
         没闭合基本是残缺的意图（实测出现过 `:::gal 抱歉…` 没有结尾），
         直接吞掉 —— 正文里露一行 :::gal 比不显示更糟 */
      if (closed) blocks.push({ kind: 'code', lang: name, text: body.join('\n') })
      continue
    }

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim()
      const body: string[] = []
      index += 1
      while (index < lines.length && !lines[index].trim().startsWith('```')) {
        body.push(lines[index])
        index += 1
      }
      index += 1
      blocks.push({ kind: 'code', lang, text: body.join('\n') })
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] })
      index += 1
      continue
    }

    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      blocks.push({ kind: 'hr' })
      index += 1
      continue
    }

    if (isTableRow(line) && index + 1 < lines.length && isTableDivider(lines[index + 1])) {
      const header = splitRow(line)
      /* 对齐写在分隔行里：:--- 左、---: 右、:---: 居中。数字列右对齐是硬需求 */
      const align: Align[] = splitRow(lines[index + 1]).map((cell) => {
        const left = cell.startsWith(':')
        const right = cell.endsWith(':')
        if (left && right) return 'center'
        if (right) return 'right'
        if (left) return 'left'
        return null
      })
      const rows: string[][] = []
      index += 2
      while (index < lines.length && isTableRow(lines[index])) {
        rows.push(splitRow(lines[index]))
        index += 1
      }
      blocks.push({ kind: 'table', header, rows, align })
      continue
    }

    /* 块级公式：$$ ... $$ 独占若干行 */
    if (trimmed.startsWith('$$')) {
      const body: string[] = []
      const first = trimmed.slice(2)
      if (first && !first.endsWith('$$')) body.push(first)
      index += 1
      while (index < lines.length && !lines[index].trim().endsWith('$$')) {
        body.push(lines[index])
        index += 1
      }
      if (index < lines.length) {
        const last = lines[index].trim().replace(/\$\$$/, '')
        if (last) body.push(last)
        index += 1
      }
      blocks.push({ kind: 'math', text: body.join('\n').trim() })
      continue
    }

    if (/^[-*+]\s+\[[ xX]\]\s+/.test(trimmed)) {
      const items: { text: string; checked: boolean }[] = []
      while (index < lines.length && /^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[index])) {
        const body = lines[index].trim().replace(/^[-*+]\s+\[(.)\]\s+/, (_all, mark: string) => `${mark}|`)
        const [mark, ...rest] = body.split('|')
        items.push({ text: rest.join('|'), checked: mark.toLowerCase() === 'x' })
        index += 1
      }
      blocks.push({ kind: 'tasks', items })
      continue
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
        items.push(lines[index].trim().replace(/^[-*+]\s+/, ''))
        index += 1
      }
      blocks.push({ kind: 'ul', items })
      continue
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = []
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
        items.push(lines[index].trim().replace(/^\d+[.)]\s+/, ''))
        index += 1
      }
      blocks.push({ kind: 'ol', items })
      continue
    }

    if (trimmed.startsWith('>')) {
      const body: string[] = []
      while (index < lines.length && lines[index].trim().startsWith('>')) {
        body.push(lines[index].trim().replace(/^>\s?/, ''))
        index += 1
      }
      blocks.push({ kind: 'quote', text: body.join(' ') })
      continue
    }

    const para: string[] = []
    while (index < lines.length) {
      const current = lines[index].trim()
      if (!current) break
      /* 围栏也要让位：`:::` 夹在正文中间时，不能被前面的段落吞掉 */
      if (/^(#{1,6}\s|```|:::|\s*[-*+]\s|\d+[.)]\s|>)/.test(current)) break
      /* 模型会把围栏写进句子末尾（`…结果如下。:::product`）。把它拆成两行：
         前半截留在段落里，后半截改成行首 `:::`，下一轮按围栏处理。 */
      const inlineFence = /^(.+?)(:::[a-z][\w-]*.*)$/.exec(current)
      if (inlineFence) {
        const head = inlineFence[1].trim()
        if (head) para.push(head)
        lines[index] = inlineFence[2]
        break
      }
      /* 只有真正的表格（下一行是分隔行）才让位；孤立的竖线当普通文本 */
      if (isTableRow(lines[index]) && index + 1 < lines.length && isTableDivider(lines[index + 1])) break
      para.push(current)
      index += 1
    }
    /* 兜底：任何情况下都必须前进，否则会原地死循环 */
    if (!para.length) {
      index += 1
      continue
    }
    blocks.push({ kind: 'p', text: para.join(' ') })
  }

  return blocks
}

/**
 * 从 alt 里读出尺寸占位。
 *
 * 图注格式是「标题（来源：x） · 1024×684」，那个尺寸不只是给人看的：
 * 写进 <img width height> 后，浏览器在图片到达之前就能按比例留出空间，
 * 否则每张图加载完都会把下面的正文往下推一次（图组四张就跳四次）。
 */
export function sizeOf(alt: string): { width: number; height: number } | null {
  const hit = /(\d{2,5})\s*[×x]\s*(\d{2,5})/.exec(alt)
  if (!hit) return null
  const width = Number(hit[1])
  const height = Number(hit[2])
  if (!width || !height) return null
  return { width, height }
}

/**
 * 流式输出时把「还没写完的图片语法」剪掉。
 *
 * 生成过程中 `![图注](/api/file/ab` 会出现几百毫秒，直接渲染就是正文里
 * 闪一串原始 markdown。等右括号到了才让它出现，肉眼看是「图突然长出来」，
 * 比先闪一下语法要好。
 */
export function trimOpenImage(text: string): string {
  const start = text.lastIndexOf('![')
  if (start < 0) return text
  const tail = text.slice(start)
  return tail.includes(')') ? text : text.slice(0, start)
}

/**
 * 容错：把「! [alt] (url)」这种带空格的图片语法拉直。
 *
 * 模型输出图片时偶尔会在感叹号和方括号之间、右括号和左括号之间塞空格
 * （实测出现的是 `! [北京故宫雪景] (/api/file/xxx)`）。markdown 里这就不算
 * 图片了，整行原样显示成一串字 —— 用户看到的是「它又没给图」。
 *
 * 只认「叹号 + 方括号 + 圆括号」这个完整形状，不动普通文本里的 `] (`。
 */
export function normalizeImageSyntax(text: string): string {
  if (!text.includes('!')) return text
  return text.replace(/!\s*\[([^\]]*)\]\s*\(\s*([^)\s]+)\s*\)/g, '![$1]($2)')
}
