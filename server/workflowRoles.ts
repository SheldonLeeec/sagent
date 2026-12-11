import type { ChatMessage, ModelClient } from './model.ts'
import type { ProviderRecord } from './config.ts'
import { scrub } from './config.ts'

export type RoleGap = { group: string; why: string }

/**
 * 从模型输出里取提示词。两种形状都认：`{"prompt": "..."}` 和直接给字符串。
 *
 * 早先只认第一种，而系统提示写的是「每项只有 prompt 字符串」—— 这句话本身有歧义，
 * 模型照着理解成「数组里就是字符串」，于是每次都解析失败，用户只看到「角色生成失败」。
 */
function readPrompts(raw: string): string[] {
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let rows: unknown
  try {
    rows = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(rows)) return []
  return rows.map((row: unknown) => {
    if (typeof row === 'string') return row.trim()
    const prompt: unknown = (row as { prompt?: unknown })?.prompt
    return typeof prompt === 'string' ? prompt.trim() : ''
  }).filter(Boolean)
}

export async function draftWorkflowRoles(input: {
  topic: string; kind: 'meeting' | 'workflow'; gaps: RoleGap[]
  provider: ProviderRecord; apiKey: string; client: ModelClient; model: string; signal: AbortSignal
}) {
  const count = input.gaps.length
  const system: ChatMessage = {
    role: 'system',
    content: `为已获用户批准的职责编写角色提示词。返回 JSON 数组，每项是 {"prompt": "提示词"} 对象，按输入顺序对应，明确职责、输入、交付、证据和何时退回。`
      + `数组长度必须正好是 ${count}：一个职责一条，同一职责的多项要求写在同一条里，不得新增角色。`
      + `不得提升工作区权限，也不得把完成自述当证据。`,
  }
  const ask = async (extra: ChatMessage[] = []) => {
    let raw = ''
    for await (const chunk of input.client.stream({
      baseUrl: input.provider.baseUrl, apiKey: input.apiKey, model: input.model, signal: input.signal, maxTokens: 2400,
      messages: [
        system,
        { role: 'user', content: JSON.stringify({ topic: input.topic, kind: input.kind, roles: input.gaps }) },
        ...extra,
      ],
    })) if (chunk.type === 'text') raw += chunk.text
    return readPrompts(raw)
  }

  let prompts = await ask()
  /**
   * 条数不对就带着「必须是几条」再要一次。
   *
   * 模型常见的两种偏差：把一个职责拆成两条写（实现一条、配套检查一条），
   * 或者干脆多编一个角色。前者是正常发挥，后者必须拦住 —— 所以不放宽成「多出来的并进去」，
   * 而是把数量讲清楚让它自己合并；两次都讲不清就不猜，直接说明差多少。
   */
  if (prompts.length !== count) {
    prompts = await ask([
      { role: 'assistant', content: `[${prompts.map((prompt) => JSON.stringify(prompt)).join(',')}]` },
      { role: 'user', content: `这次是 ${prompts.length} 条，需要正好 ${count} 条。请把同一条职责拆开的内容并回一条，不要新增角色，重新给数组。` },
    ])
  }
  if (prompts.length !== count) {
    throw new Error(`角色提示词生成不完整：需要 ${count} 条，模型给了 ${prompts.length} 条`)
  }
  return input.gaps.map((gap, index) => ({
    name: gap.group,
    prompt: scrub(prompts[index].slice(0, 1600)),
    scope: '沿用本次已授权的权限。发现缺失输入、无法验证或需要额外操作时，向派发者说明。',
  }))
}
