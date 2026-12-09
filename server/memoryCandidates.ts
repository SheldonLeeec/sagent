import type { ProviderRecord } from './config.ts'
import type { ChatMessage, ModelClient } from './model.ts'

/**
 * 从一段对话里提炼「值得长期记住的偏好」。
 *
 * 为什么不是每轮都做：这是一次额外的小调用，钱不多但会累积。
 * 调用方按会话做冷却（见 execute.ts），只在有足够上下文时才问一次。
 *
 * 为什么只提「跨项目的偏好」：项目事实有专门的 project 记忆（由 write 类动作产生），
 * 这里要抓的是「这个人怎么工作」—— 用哪个包管理器、要不要注释、回复多长。
 * 抓错了会变成一条永久噪声，所以宁可少提。
 */

const MAX_TURNS = 8
const MAX_TURN_CHARS = 800
const MAX_TOTAL_CHARS = 4000
const MAX_ITEMS = 2
const MAX_ITEM_CHARS = 60

const SYSTEM = [
  '你在帮一个本地 agent 整理长期记忆。读下面这段对话，只提炼「跨项目、长期有效」的用户偏好：',
  '工作习惯（包管理器、目录约定）、技术选型偏好、沟通风格（回复长短、要不要解释）、',
  '以及用户明确说过的「以后都 / 不要 / 别」这类约束。',
  '',
  '不要提炼：这次任务的具体事实、一次性要求、文件内容、助手自己说过的话。',
  '拿不准就不要提。没有就返回空数组。',
  `最多 ${MAX_ITEMS} 条，每条一句陈述句，不超过 ${MAX_ITEM_CHARS} 字，用「用户…」或直接陈述。`,
  '',
  '只输出 JSON，不要解释：{"items":["..."]}',
].join('\n')

/** 从模型输出里抠出 JSON：它经常会包一层 ```json */
function parseItems(raw: string): string[] {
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
    : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : [])

  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const clean = item.replace(/\s+/g, ' ').trim()
    if (clean.length < 4 || clean.length > MAX_ITEM_CHARS) continue
    if (!out.includes(clean)) out.push(clean)
  }
  return out.slice(0, MAX_ITEMS)
}

export async function proposeMemoryCandidates(input: {
  turns: { role: 'user' | 'assistant'; text: string }[]
  client: ModelClient
  provider: ProviderRecord
  apiKey: string
  model: string
  signal?: AbortSignal
}): Promise<string[]> {
  const transcript = input.turns
    .filter((turn) => turn.text.trim())
    .slice(-MAX_TURNS)
    .map((turn) => `${turn.role === 'user' ? '用户' : '助手'}：${turn.text.slice(0, MAX_TURN_CHARS)}`)
    .join('\n')
    .slice(-MAX_TOTAL_CHARS)
  /* 太短的对话不值得花一次调用：两轮「你好」「在吗」提炼不出偏好。
     真正的前提在调用方（至少两条用户消息），这里只是兜底 */
  if (transcript.trim().length < 12) return []

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: transcript },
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
  return parseItems(text)
}
