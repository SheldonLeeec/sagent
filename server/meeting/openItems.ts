/**
 * 未决项：把结论里的「需查证 / 待定」变成有人认领的清单。
 *
 * 之前结论写着四条「需查证」，散在正文里，散会就没人管。现在要求结论单列一节，
 * 每条形如：
 *   - [ ] 实测手机端接口能否拿到字段 — 负责人：调研员 — 截止：下次会前
 * 解析出来带 owner/due，界面上按人显示，纪要里也留着。
 */

export type OpenItem = {
  text: string
  owner?: string
  due?: string
}

const ITEM = /^\s*[-*]\s*\[\s?\]\s*(.+)$/
const OWNER = /(?:负责人|owner)\s*[：:]\s*([^—\-，,；;）)]+)/
const DUE = /(?:截止|期限|due)\s*[：:]\s*([^—\-，,；;）)]+)/i

export function parseOpenItems(result: string): OpenItem[] {
  if (!result) return []
  const items: OpenItem[] = []
  for (const line of result.split('\n')) {
    const matched = ITEM.exec(line)
    if (!matched) continue

    let body = matched[1].trim()
    const owner = OWNER.exec(body)?.[1]?.trim()
    const due = DUE.exec(body)?.[1]?.trim()

    /* 去掉「— 负责人：X — 截止：Y」这些附属片段，剩下的事项才是要展示的正文 */
    body = body
      .replace(/[—\-–]\s*负责人\s*[：:][^—\-–]*/g, '')
      .replace(/[—\-–]\s*(?:截止|期限|due)\s*[：:][^\s—\-–]*/gi, '')
      .replace(/[（(]\s*(?:负责人|owner|截止|期限)[^）)]*[）)]/gi, '')
      .replace(/\s{2,}/g, ' ')
      .replace(/[—\-–\s]+$/, '')
      .trim()

    if (!body) continue
    items.push({ text: body.slice(0, 120), ...(owner ? { owner } : {}), ...(due ? { due } : {}) })
    if (items.length >= 10) break
  }
  return items
}
