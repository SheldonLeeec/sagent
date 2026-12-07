import { ModelError, openAICompatClient } from './model.ts'
import type { ChatMessage, ToolCall } from './model.ts'
import type { RunRegistry } from './runs.ts'
import type { RunRequest } from '../shared/protocol.ts'
import type { ProviderRecord } from './config.ts'
import { scrub } from './config.ts'
import { builtinByName, builtinSchemas } from './tools/index.ts'
import type { ToolContext } from './tools/index.ts'

/**
 * 跑一次 run：消息 → 模型 →（工具 → 结果 → 模型）→ 终态。
 *
 * 工具循环是 agent 与聊天机器人的分界线：模型说「我要读这个文件」，
 * 服务端真的去读，把内容塞回上下文，再让模型继续。
 * 步数上限由调度器强制，不交给模型自觉。
 */

const MAX_STEPS = 8

/** 工具调用的展示文案：界面上的灰字行 */
function describeCall(name: string, args: Record<string, unknown>): string {
  const pick = (key: string) => (typeof args[key] === 'string' ? String(args[key]) : '')
  switch (name) {
    case 'read_file':
    case 'list_dir':
    case 'write_file':
    case 'edit_file':
    case 'make_dir':
      return `${name} ${pick('path')}`
    case 'grep':
      return `grep /${pick('pattern')}/${pick('glob') ? ` ${pick('glob')}` : ''}`
    case 'glob':
      return `glob ${pick('pattern')}`
    case 'run_command':
      return pick('command')
    case 'web_fetch':
      return `web_fetch ${pick('url')}`
    default:
      return name
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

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
  const startedAt = Date.now()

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

  const ctx: ToolContext = {
    workspaceDir: request.workspaceDir || process.cwd(),
    fullAccess: Boolean(request.fullAccess),
    signal,
  }

  let answer = ''
  let usedTools = false

  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      let text = ''
      let reason: 'stop' | 'tool_calls' | 'length' | 'unknown' = 'stop'
      const pending = new Map<number, ToolCall>()

      for await (const chunk of openAICompatClient.stream({
        baseUrl: provider.baseUrl,
        apiKey,
        model: request.model,
        messages,
        tools: builtinSchemas,
        signal,
      })) {
        if (chunk.type === 'text') {
          text += chunk.text
          registry.emit(runId, { type: 'text.delta', taskId: runId, text: chunk.text })
        } else if (chunk.type === 'tool_call') {
          const current = pending.get(chunk.index) ?? { id: '', name: '', args: '' }
          pending.set(chunk.index, {
            id: chunk.id ?? current.id,
            name: chunk.name ?? current.name,
            args: current.args + (chunk.argsDelta ?? ''),
          })
        } else if (chunk.type === 'done') {
          reason = chunk.reason
        }
      }

      const calls = [...pending.values()].filter((call) => call.name)

      if (reason !== 'tool_calls' || !calls.length) {
        answer = text
        registry.finish(runId, {
          type: 'success',
          result: {
            taskId: runId,
            status: 'done',
            summary: text || '（模型没有返回内容）',
            artifacts: [],
            evidence: [],
            criteria: [{ id: 'answer', met: Boolean(text) }],
            risks: [],
            spend: { tokens: 0, ms: Date.now() - startedAt },
          },
        })
        return
      }

      usedTools = true
      messages.push({ role: 'assistant', content: text, toolCalls: calls })

      for (const call of calls) {
        const tool = builtinByName.get(call.name)
        const args = parseArgs(call.args)
        const callStarted = Date.now()

        registry.emit(runId, {
          type: 'tool.call',
          taskId: runId,
          callId: call.id || `${call.name}-${callStarted}`,
          tool: call.name,
          text: describeCall(call.name, args),
          target: typeof args.path === 'string' ? args.path : typeof args.url === 'string' ? args.url : undefined,
        })

        const result = tool
          ? await tool.run(args, ctx).catch((error: unknown) => ({
            ok: false,
            content: error instanceof Error ? error.message : String(error),
          }))
          : { ok: false, content: `未知工具：${call.name}` }

        registry.emit(runId, {
          type: 'tool.result',
          taskId: runId,
          callId: call.id || `${call.name}-${callStarted}`,
          ok: result.ok,
          summary: result.ok ? '完成' : '失败',
          detail: result.content.slice(0, 400),
          durationMs: Date.now() - callStarted,
        })

        messages.push({ role: 'tool', toolCallId: call.id, content: result.content.slice(0, 8000) })
      }
    }

    registry.fail(runId, 'internal', `工具调用超过 ${MAX_STEPS} 步仍未收敛，已中止`)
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

  void usedTools
  void answer
}
