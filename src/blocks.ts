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
export const BLOCK_NAMES = ['compare', 'steps', 'metric', 'callout', 'timeline', 'html'] as const
export type BlockName = typeof BLOCK_NAMES[number]

export const isBlockName = (name: string): name is BlockName =>
  (BLOCK_NAMES as readonly string[]).includes(name)
