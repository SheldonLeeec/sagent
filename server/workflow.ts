import type { ErrorCode } from '../shared/contracts.ts'
import type { NodeOutcome, WorkflowRequest, WorkflowSeat } from '../shared/protocol.ts'
import { planFlow, validateFlow } from '../shared/flow.ts'
import type { PlanStep } from '../shared/flow.ts'
import type { ModelClient } from './model.ts'
import { ModelError } from './model.ts'
import type { ProviderRecord } from './config.ts'
import { scrub } from './config.ts'
import type { RunRegistry } from './runs.ts'

/**
 * 工作流执行器：把画布按波次跑成一条流水线。
 *
 * 三个决定：
 * 1. **按波次推进**，同一波次并行。`planFlow` 已经算好了顺序，这里只负责执行。
 * 2. **汇聚节点等齐上游**：deps 的产出拼成上下文一起给它。
 * 3. **回环 = 把结果交回上游再开一轮**，轮次由 `rounds` 封顶。
 *
 * 每个节点只做自己那一步，不替下游做决定 —— 这是它和单 agent 对话的区别。
 */

const DEFAULT_MAX_TOKENS = 200_000
const DEFAULT_WALL_CLOCK = 10 * 60 * 1000
const NODE_TEMPERATURE = 0.4
/* 上游产出给下游多少字：给少了下游判断会基于残缺输入，给多了挤爆上下文 */
const MAX_UPSTREAM_CHARS = 12_000

type NodeContext = {
  registry: RunRegistry
  runId: string
  request: WorkflowRequest
  provider: ProviderRecord
  apiKey: string
  client: ModelClient
  signal: AbortSignal
  /** 已完成的节点产出，按 `id@round` 存 */
  outputs: Map<string, string>
  roles: Map<string, WorkflowSeat>
  spent: { tokens: number }
}

export async function executeWorkflow(
  registry: RunRegistry,
  runId: string,
  request: WorkflowRequest,
  provider: ProviderRecord,
  apiKey: string,
  client: ModelClient,
): Promise<void> {
  const run = registry.get(runId)
  if (!run) return
  const signal = run.controller.signal

  /* 服务端自己再校验一遍：不能信客户端说「能跑」 */
  const validation = validateFlow(request.blocks, request.edges, request.startId)
  if (!validation.ok) {
    const message = validation.issues.filter((issue) => issue.level === 'error').map((issue) => issue.message).join('；')
    registry.fail(runId, 'internal', `画布结构有问题：${message}`)
    return
  }

  const steps = planFlow(request.blocks, request.edges, request.rounds, request.startId)
  if (!steps.length) {
    registry.fail(runId, 'internal', '执行计划为空：起点可能没有连出任何东西')
    return
  }

  const startedAt = Date.now()
  const wallClock = Math.max(30_000, request.budget?.maxWallClockMs ?? DEFAULT_WALL_CLOCK)
  const tokenBudget = Math.max(10_000, request.budget?.maxTokens ?? DEFAULT_MAX_TOKENS)
  const roles = new Map(request.roles.map((role) => [role.id, role]))
  const byId = new Map(request.blocks.map((block) => [block.id, block]))

  const ctx: NodeContext = {
    registry, runId, request, provider, apiKey, client, signal,
    outputs: new Map(),
    roles,
    spent: { tokens: 0 },
  }

  const outcomes: NodeOutcome[] = []

  try {
    registry.emit(runId, {
      type: 'task.started',
      taskId: runId,
      depth: 0,
      title: request.goal.slice(0, 40) || '工作流',
    })

    const waves = groupByWave(steps)
    for (const [index, wave] of waves.entries()) {
      if (signal.aborted) return
      if (Date.now() - startedAt > wallClock) {
        registry.fail(runId, 'timeout', `超出时长上限（${Math.round(wallClock / 60000)} 分钟），已中止`)
        return
      }
      if (ctx.spent.tokens >= tokenBudget) {
        registry.fail(runId, 'internal', `token 预算用尽（${ctx.spent.tokens}），已中止`)
        return
      }

      registry.emit(runId, {
        type: 'task.note',
        taskId: runId,
        text: `第 ${index + 1} 波 · ${wave.length} 个节点并行`,
      })

      /* 同一波次并行：它们之间没有依赖，等齐反而慢 */
      const settled = await Promise.all(wave.map((step) => runNode(ctx, step, byId)))
      outcomes.push(...settled)

      const failed = settled.find((outcome) => outcome.status === 'failed')
      if (failed) {
        registry.fail(runId, 'upstream', `节点「${byId.get(failed.nodeId)?.label ?? failed.nodeId}」失败：${failed.summary}`)
        return
      }
    }

    const summary = outcomes
      .filter((outcome) => outcome.status === 'done')
      .map((outcome) => {
        const label = byId.get(outcome.nodeId)?.label ?? outcome.nodeId
        return `- ${label}${outcome.round > 1 ? `（第 ${outcome.round} 轮）` : ''}：${outcome.summary}`
      })
      .join('\n')

    registry.finish(runId, {
      type: 'success',
      result: {
        taskId: runId,
        status: 'done',
        summary: summary || '工作流跑完了，但没有节点产出内容',
        /* 节点产出没有落成文件，用 doc + 内联引用占位；以后落盘再换 uri */
        artifacts: outcomes.map((outcome) => ({
          id: `${outcome.nodeId}@${outcome.round}`,
          kind: 'doc' as const,
          uri: `workflow://${request.workflowId}/${outcome.nodeId}@${outcome.round}`,
          hash: String(outcome.summary.length),
          additions: 0,
          deletions: 0,
        })),
        evidence: [],
        criteria: [{ id: 'nodes', met: outcomes.every((outcome) => outcome.status === 'done') }],
        risks: [],
        spend: { tokens: ctx.spent.tokens, ms: Date.now() - startedAt },
      },
    })
  } catch (error) {
    if (signal.aborted) {
      registry.finish(runId, { type: 'cancelled', reason: '用户停止' })
      return
    }
    const code: ErrorCode = error instanceof ModelError ? error.code : 'internal'
    registry.fail(runId, code, scrub(error instanceof Error ? error.message : String(error)))
  }
}

async function runNode(
  ctx: NodeContext,
  step: PlanStep,
  byId: Map<string, { id: string; kind: string; roleId?: string; label: string }>,
): Promise<NodeOutcome> {
  const block = byId.get(step.id)
  const taskId = `${step.id}@${step.round}`
  const startedAt = Date.now()

  if (!block) {
    return { nodeId: step.id, round: step.round, status: 'skipped', summary: '积木已删除', tokens: 0, ms: 0 }
  }

  ctx.registry.emit(ctx.runId, {
    type: 'task.started',
    taskId,
    depth: 1,
    title: `${block.label}${step.round > 1 ? ` · 第 ${step.round} 轮` : ''}`,
  })

  /* 上游产出：按「本轮优先、没有就取第 1 轮」找，和 planFlow 的依赖解析保持一致 */
  const upstream = step.deps
    .map((id) => {
      const text = ctx.outputs.get(`${id}@${step.round}`) ?? ctx.outputs.get(`${id}@1`)
      if (!text) return null
      return { label: byId.get(id)?.label ?? id, text }
    })
    .filter((item): item is { label: string; text: string } => Boolean(item))

  /* 回环轮次要带上「上一轮被退回的意见」，否则第二轮会和第一轮一模一样 */
  const retryNote = step.retryFrom
    ? ctx.outputs.get(`${step.retryFrom}@${step.round - 1}`)
    : undefined

  const role = block.roleId ? ctx.roles.get(block.roleId) : undefined
  const messages = buildNodeMessages(ctx.request, block, role, upstream, retryNote)

  try {
    let text = ''
    let tokens = 0
    for await (const chunk of ctx.client.stream({
      baseUrl: ctx.provider.baseUrl,
      apiKey: ctx.apiKey,
      model: ctx.request.model,
      messages,
      temperature: NODE_TEMPERATURE,
      signal: ctx.signal,
    })) {
      if (chunk.type === 'text') {
        text += chunk.text
        ctx.registry.emit(ctx.runId, { type: 'text.delta', taskId, text: chunk.text })
      } else if (chunk.type === 'usage') {
        tokens += chunk.inputTokens + chunk.outputTokens
      }
    }

    const summary = text.trim() || '（没有产出内容）'
    ctx.outputs.set(taskId, summary)
    ctx.spent.tokens += tokens

    ctx.registry.emit(ctx.runId, {
      type: 'task.returned',
      taskId,
      result: {
        taskId,
        status: 'done',
        summary: summary.slice(0, 400),
        artifacts: [],
        evidence: [],
        criteria: [{ id: 'output', met: Boolean(text.trim()) }],
        risks: [],
        spend: { tokens, ms: Date.now() - startedAt },
      },
    })

    return { nodeId: step.id, round: step.round, status: 'done', summary: summary.slice(0, 200), tokens, ms: Date.now() - startedAt }
  } catch (error) {
    if (ctx.signal.aborted) {
      return { nodeId: step.id, round: step.round, status: 'skipped', summary: '已取消', tokens: 0, ms: Date.now() - startedAt }
    }
    const message = scrub(error instanceof Error ? error.message : String(error))
    return { nodeId: step.id, round: step.round, status: 'failed', summary: message, tokens: 0, ms: Date.now() - startedAt }
  }
}

function buildNodeMessages(
  request: WorkflowRequest,
  block: { id: string; kind: string; label: string },
  role: WorkflowSeat | undefined,
  upstream: { label: string; text: string }[],
  retryNote?: string,
): { role: 'system' | 'user'; content: string }[] {
  const isInput = block.kind === 'input'
  const isOutput = block.kind === 'output'

  const system = [
    `你在一个多步工作流里负责「${block.label}」这一步。`,
    role ? `你的职责：${role.brief ?? role.name}` : '',
    '',
    `整个工作流的目标：${request.goal}`,
    '',
    '要求：',
    '- 只做这一步，不要替下游做决定，也不要复述上游说过的话',
    '- 输出就是这一步的成果，直接可用',
    '- 有需要下游注意的约束、假设、风险，写清楚',
    isOutput ? '- 这是最后一步：把前面所有产出收敛成最终交付，不要再提出新问题' : '',
    isInput ? '- 这是第一步：把目标拆成这一层要处理的要点，不要展开细节' : '',
  ].filter(Boolean).join('\n')

  const parts: string[] = []
  if (upstream.length) {
    parts.push('上游产出：')
    for (const item of upstream) {
      /* 截断要说清楚：不然下游会以为这就是全部，然后基于残缺输入做判断 */
      const clipped = item.text.length > MAX_UPSTREAM_CHARS
        ? `${item.text.slice(0, MAX_UPSTREAM_CHARS)}\n（上游产出较长，此处截断；完整内容在节点产出里）`
        : item.text
      parts.push(`【${item.label}】`, clipped, '')
    }
  } else if (!isInput) {
    parts.push('（没有上游产出，按目标自己判断这一步该做什么）', '')
  }

  if (retryNote) {
    parts.push('上一轮被退回的意见（这次要针对性改进）：', retryNote.slice(0, 2000), '')
  }

  parts.push(isInput ? '请开始。' : `请完成「${block.label}」这一步。`)

  return [
    { role: 'system', content: system },
    { role: 'user', content: parts.join('\n') },
  ]
}

/** 按波次分组：同一波次并行 */
function groupByWave(steps: PlanStep[]): PlanStep[][] {
  const groups: PlanStep[][] = []
  for (const step of steps) {
    const last = groups[groups.length - 1]
    if (last && last[0].wave === step.wave) last.push(step)
    else groups.push([step])
  }
  return groups
}
