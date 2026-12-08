import type { ChatMessage, ModelClient } from '../model.ts'
import type { ProviderRecord } from '../config.ts'
import { builtinTools } from '../tools/index.ts'
import type { ToolContext } from '../tools/index.ts'
import { describeCall, parseArgs } from '../execute.ts'

/**
 * 座位发言时可以使用**只读工具**。
 *
 * 之前座位只能凭训练记忆说话：调研员会给出「mtop 接口需要 _m_h5_tk 签名」这种
 * 具体到字段的判断，却一次都没查过 —— 它自己在「最不确定」里也承认要实测。
 * 这里给它读文件、搜代码、抓网页的能力，并把「查没查」记下来，界面能看见。
 *
 * 三条边界：
 * 1. 只读：写文件、跑命令一律不给 —— 会议是讨论，不该改工作区；
 * 2. 步数少：最多两轮工具，够核实一两个关键事实，不做成研究项目；
 * 3. 失败不拦：抓不到网页就退回「未查证」，不能因为网络问题把发言卡死。
 */

const READ_ONLY = ['read_file', 'list_dir', 'glob', 'grep', 'web_fetch']
const MAX_TOOL_RESULT = 4000

export type SeatEvidence = { tool: string; ok: boolean; summary: string }

export type SeatToolsResult = {
  text: string
  tokens: number
  ms: number
  evidence: SeatEvidence[]
}

export async function collectWithTools(input: {
  client: ModelClient
  provider: ProviderRecord
  apiKey: string
  model: string
  messages: ChatMessage[]
  workspaceDir: string
  meetingId: string
  signal: AbortSignal
  temperature: number
  maxSteps?: number
  onDelta?: (text: string) => void
}): Promise<SeatToolsResult> {
  const startedAt = Date.now()
  const tools = builtinTools.filter((tool) => READ_ONLY.includes(tool.name) && !tool.needsWrite)
  const schemas = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  const toolCtx: ToolContext = {
    workspaceDir: input.workspaceDir,
    fullAccess: false,
    signal: input.signal,
    taskId: `meeting:${input.meetingId}`,
  }

  const messages = [...input.messages]
  const evidence: SeatEvidence[] = []
  let finalText = ''
  let tokens = 0
  const maxSteps = input.maxSteps ?? 3

  for (let step = 0; step < maxSteps; step += 1) {
    let roundText = ''
    let reason: 'stop' | 'tool_calls' | 'length' | 'unknown' = 'stop'
    const pending = new Map<number, { id: string; name: string; args: string }>()

    for await (const chunk of input.client.stream({
      baseUrl: input.provider.baseUrl,
      apiKey: input.apiKey,
      model: input.model,
      messages,
      temperature: input.temperature,
      tools: schemas.length ? schemas : undefined,
      signal: input.signal,
    })) {
      if (chunk.type === 'text') {
        roundText += chunk.text
        input.onDelta?.(chunk.text)
      } else if (chunk.type === 'tool_call') {
        const current = pending.get(chunk.index) ?? { id: '', name: '', args: '' }
        pending.set(chunk.index, {
          id: chunk.id ?? current.id,
          name: chunk.name ?? current.name,
          args: current.args + (chunk.argsDelta ?? ''),
        })
      } else if (chunk.type === 'usage') {
        tokens += chunk.inputTokens + chunk.outputTokens
      } else if (chunk.type === 'done') {
        reason = chunk.reason
      }
    }

    if (roundText.trim()) finalText = roundText

    const calls = [...pending.values()].filter((call) => call.name)
    if (reason !== 'tool_calls' || !calls.length) break

    messages.push({ role: 'assistant', content: roundText, toolCalls: calls })

    for (const call of calls) {
      const tool = tools.find((item) => item.name === call.name)
      const args = parseArgs(call.args)
      const callId = call.id || `${call.name}-${evidence.length}`
      /* 工具失败只记录，不中断发言：查不到就退回未查证 */
      const result = tool
        ? await tool.run(args, toolCtx).catch((error: unknown) => ({
          ok: false,
          content: error instanceof Error ? error.message : String(error),
        }))
        : { ok: false, content: `会议里没有这个工具：${call.name}` }

      evidence.push({ tool: call.name, ok: result.ok, summary: describeCall(call.name, args) })
      messages.push({ role: 'tool', toolCallId: callId, content: result.content.slice(0, MAX_TOOL_RESULT) })
    }
  }

  /* 步数用尽还没写出正文：给一次不带工具的收口，别让「我先查一下」当发言 */
  if (!finalText.trim() && evidence.length) {
    messages.push({
      role: 'user',
      content: '查证到此为止。用已经拿到的材料给出你的判断，不要再调用工具。',
    })
    for await (const chunk of input.client.stream({
      baseUrl: input.provider.baseUrl,
      apiKey: input.apiKey,
      model: input.model,
      messages,
      temperature: input.temperature,
      signal: input.signal,
    })) {
      if (chunk.type === 'text') {
        finalText += chunk.text
        input.onDelta?.(chunk.text)
      } else if (chunk.type === 'usage') {
        tokens += chunk.inputTokens + chunk.outputTokens
      }
    }
  }

  return { text: finalText.trim(), tokens, ms: Date.now() - startedAt, evidence }
}
