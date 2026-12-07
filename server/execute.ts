import { ModelError, openAICompatClient } from './model.ts'
import type { ChatMessage } from './model.ts'
import type { RunRegistry } from './runs.ts'
import type { RunRequest } from '../shared/protocol.ts'
import type { ProviderRecord } from './config.ts'
import { scrub } from './config.ts'

/**
 * 跑一次对话型 run：消息 → 模型流 → RunEvent。
 *
 * 这一层只管「一次单节点运行」。工具循环、预算、递归派发分别在 M4 / M5 / M7，
 * 都会复用这里的 emit 与终态处理，所以现在就把出口收在 registry 里。
 */
export async function executeRun(
  registry: RunRegistry,
  runId: string,
  request: RunRequest,
  provider: ProviderRecord,
  apiKey: string,
): Promise<void> {
  const run = registry.get(runId)
  if (!run) return
  const signal = run.controller.signal

  registry.emit(runId, {
    type: 'task.started',
    taskId: runId,
    depth: 0,
    title: request.goal.slice(0, 40) || '对话',
  })

  const messages: ChatMessage[] = [
    ...request.history.map((turn): ChatMessage => ({ role: turn.role, content: turn.text })),
    { role: 'user', content: request.goal },
  ]

  let text = ''
  const startedAt = Date.now()

  try {
    for await (const chunk of openAICompatClient.stream({
      baseUrl: provider.baseUrl,
      apiKey,
      model: request.model,
      messages,
      signal,
    })) {
      if (chunk.type === 'text') {
        text += chunk.text
        registry.emit(runId, { type: 'text.delta', taskId: runId, text: chunk.text })
      }
    }

    registry.finish(runId, {
      type: 'success',
      result: {
        taskId: runId,
        status: 'done',
        summary: text || '（模型没有返回内容）',
        artifacts: [],
        /* 对话轮次没有机器可验收的产物；M4 的工具任务必须带 evidence */
        evidence: [],
        criteria: [{ id: 'answer', met: Boolean(text) }],
        risks: [],
        spend: { tokens: 0, ms: Date.now() - startedAt },
      },
    })
  } catch (error) {
    if (signal.aborted) {
      registry.finish(runId, { type: 'cancelled', reason: '用户停止' })
      return
    }
    if (error instanceof ModelError) {
      registry.fail(runId, error.code, scrub(error.message))
      return
    }
    registry.fail(runId, 'internal', scrub(error instanceof Error ? error.message : String(error)))
  }
}
