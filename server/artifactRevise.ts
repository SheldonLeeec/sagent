/**
 * 用一句自然语言改产物。
 *
 * 关键取舍：**让模型输出整份新代码，不让它写 diff。**
 * 实测模型写 diff 会错行、会漏上下文，而「整份重写 + 前端算差异」在正确率上高一个量级 ——
 * diff 是给人看的，不是给模型写的。
 */

import { openAICompatClient } from './model.ts'
import type { ChatMessage, ModelClient } from './model.ts'

const SYSTEM = [
  '你是产物代码编辑器。用户给你一段已有的产物代码和一句修改要求，',
  '你输出修改后的**完整代码**。',
  '规则：',
  '1. 只输出代码本身，不要解释、不要前后缀、不要 markdown 代码围栏；',
  '2. 保持原有结构与风格，只改要求改的部分，不要顺手"优化"别的地方；',
  '3. 如果代码里用了 var(--text) 这类主题变量，保持它们，不要换成具体色值；',
  '4. 不要引入外部资源（网络字体、CDN 脚本、外链图片）。',
].join('\n')

/** 去掉模型习惯性加的 ``` 围栏 */
export function stripFence(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```[a-zA-Z]*\n([\s\S]*?)\n```$/.exec(trimmed)
  if (fenced) return fenced[1].trim()
  return trimmed
}

export async function reviseCode(input: {
  title: string
  kind: string
  code: string
  instruction: string
  provider: { baseUrl: string; id: string }
  apiKey: string
  model: string
  signal?: AbortSignal
  client?: ModelClient
}): Promise<string> {
  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    {
      role: 'user',
      content: [
        `标题：${input.title}`,
        `类型：${input.kind}`,
        '',
        '--- 当前代码开始 ---',
        input.code,
        '--- 当前代码结束 ---',
        '',
        `修改要求：${input.instruction}`,
      ].join('\n'),
    },
  ]

  const client = input.client ?? openAICompatClient
  let text = ''
  for await (const chunk of client.stream({
    baseUrl: input.provider.baseUrl,
    apiKey: input.apiKey,
    model: input.model,
    messages,
    temperature: 0.2,
    maxTokens: 8000,
    signal: input.signal,
    timeoutMs: 120_000,
  })) {
    if (chunk.type === 'text') text += chunk.text
  }

  const code = stripFence(text)
  if (!code.trim()) throw new Error('模型没有返回代码')
  if (code.length > 200_000) throw new Error('改完的代码超过 200KB，拒绝写入')
  return code
}
