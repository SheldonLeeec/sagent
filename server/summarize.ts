import type { ChatMessage, ModelClient } from './model.ts'
import type { ProviderRecord } from './config.ts'

/**
 * 较早对话的摘要。
 *
 * 之前超预算就**直接丢掉**最早的消息 —— 长对话聊到一半，模型会突然不记得
 * 开头说过的约束。这里改成先压成一段摘要再丢：保留目标、已做的决定、
 * 改过的文件、未完成的待办，丢掉寒暄和重复解释。
 *
 * 成本控制：只在丢弃量足够大（默认 4000 字符）时才调用，摘要限 500 token；
 * 调用失败就退回旧行为（直接丢），不让压缩本身把这一轮卡住。
 */

export type SummaryTurn = { role: 'user' | 'assistant'; text: string }

export const SUMMARY_MIN_CHARS = 4000

const SYSTEM = [
  '把下面这段较早的对话压成一段摘要，给后续对话当背景。',
  '',
  '必须保留：',
  '- 用户真正想要什么（目标、约束、偏好，尤其是「不要做什么」）',
  '- 已经确认的决定和理由',
  '- 已经改过/创建的文件，以及它们的作用',
  '- 还没做完的事、悬而未决的问题',
  '',
  '可以丢掉：寒暄、重复解释、已经被推翻的方案细节。',
  '不要评价，不要补充新信息，不超过 300 字。直接输出摘要正文。',
].join('\n')

export function summaryPrompt(turns: SummaryTurn[]): string {
  return turns
    .map((turn) => `${turn.role === 'user' ? '用户' : '助手'}：${turn.text}`)
    .join('\n\n')
    .slice(0, 12_000)
}

export async function summarizeTurns(input: {
  turns: SummaryTurn[]
  client: ModelClient
  provider: ProviderRecord
  apiKey: string
  model: string
  signal?: AbortSignal
}): Promise<string> {
  if (!input.turns.length) return ''

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: summaryPrompt(input.turns) },
  ]

  let text = ''
  try {
    for await (const chunk of input.client.stream({
      baseUrl: input.provider.baseUrl,
      apiKey: input.apiKey,
      model: input.model,
      messages,
      temperature: 0.2,
      maxTokens: 500,
      signal: input.signal,
    })) {
      if (chunk.type === 'text') text += chunk.text
    }
  } catch {
    return ''
  }

  return text.trim().slice(0, 1200)
}
