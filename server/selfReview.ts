import type { ProviderRecord } from './config.ts'
import type { ChatMessage, ModelClient } from './model.ts'

/**
 * 交付前自查：用一次小调用挑毛病。
 *
 * 为什么值得多花一次调用：模型最容易犯的错不是不会做，是**没做却写成做完了**。
 * 它自己看不出这个偏差（同一个上下文里它会为自己的结论找理由），
 * 换一次调用、只给它「要求 + 动作 + 回答」，反而更容易发现缺口。
 *
 * 只挑三类，且必须具体到「哪句/哪步」：
 * 泛泛的「建议补充测试」没有用，只会让它再写一段废话。
 */

const MAX_ACTIONS = 24
const MAX_ANSWER = 3000
const MAX_ISSUES = 3

const SYSTEM = [
  '你在做交付前自查。给你用户的要求、agent 实际做过的动作、以及它准备交出的回答。',
  '只找这三类问题：',
  '1. 没有验证就下结论 —— 说「已修复 / 没问题」，但动作里没有回读改动、也没有跑过任何命令；',
  '2. 漏掉了用户明确要求的某一项；',
  '3. 有一个明显更短的做法，而它绕了远路（只在差距很大时才提）。',
  '',
  '不要评价文风，不要复述它已经说过的话，不要提「建议补充测试」「建议多验证」这类空话。',
  '每条必须指出具体位置：哪一句结论、哪一步动作、漏了哪一项要求。',
  `没有就返回空。最多 ${MAX_ISSUES} 条，每条一句，不超过 40 字。`,
  '',
  '只输出 JSON，不要解释：{"issues":["..."]}',
].join('\n')

function parseIssues(raw: string): string[] {
  const text = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  const source = start >= 0 && end > start ? text.slice(start, end + 1) : text
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch {
    return []
  }
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { issues?: unknown }).issues)
      ? (parsed as { issues: unknown[] }).issues
      : [])

  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const clean = item.replace(/\s+/g, ' ').trim()
    if (clean.length < 4 || clean.length > 60) continue
    if (!out.includes(clean)) out.push(clean)
  }
  return out.slice(0, MAX_ISSUES)
}

export async function reviewAnswer(input: {
  client: ModelClient
  provider: ProviderRecord
  apiKey: string
  model: string
  goal: string
  answer: string
  /** 这一轮做过的动作，按顺序：`read_file src/a.ts` 这种 */
  actions: string[]
  signal?: AbortSignal
}): Promise<string[]> {
  if (!input.answer.trim()) return []

  const body = [
    `用户的要求：\n${input.goal.slice(0, 1200)}`,
    `\n做过的动作（按顺序）：\n${input.actions.slice(-MAX_ACTIONS).map((item, index) => `${index + 1}. ${item}`).join('\n') || '（没有调用任何工具）'}`,
    `\n准备交出的回答：\n${input.answer.slice(0, MAX_ANSWER)}`,
  ].join('\n')

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: body },
  ]

  let text = ''
  for await (const chunk of input.client.stream({
    baseUrl: input.provider.baseUrl,
    apiKey: input.apiKey,
    model: input.model,
    messages,
    signal: input.signal,
  })) {
    if (chunk.type === 'text') text += chunk.text
  }
  return parseIssues(text)
}
