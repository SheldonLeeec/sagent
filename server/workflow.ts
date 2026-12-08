import type { ErrorCode } from '../shared/contracts.ts'
import type { NodeOutcome, WorkflowRequest, WorkflowSeat } from '../shared/protocol.ts'
import { planFlow, validateFlow } from '../shared/flow.ts'
import type { PlanStep } from '../shared/flow.ts'
import type { ChatMessage, ModelClient, ToolCall } from './model.ts'
import { ModelError } from './model.ts'
import type { ProviderRecord } from './config.ts'
import { scrub } from './config.ts'
import type { RunRegistry } from './runs.ts'
import { localCheckpoints } from './checkpoint.ts'
import type { CheckpointStore, WorkflowCheckpoint } from './checkpoint.ts'
import { nodeIdentity } from './identity.ts'
import { judgeDelivery } from './judge.ts'
import { builtinTools } from './tools/index.ts'
import type { ToolContext } from './tools/index.ts'
import { describeCall, parseArgs } from './execute.ts'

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

/* 一条三到四节点的流水线实测要 20–25 万：默认 20 万会在最后一个节点前停住 */
const DEFAULT_MAX_TOKENS = 400_000
const DEFAULT_WALL_CLOCK = 10 * 60 * 1000
const NODE_TEMPERATURE = 0.4
/* 上游产出给下游多少字：给少了下游判断会基于残缺输入，给多了挤爆上下文 */
const MAX_UPSTREAM_CHARS = 12_000
/* 粗筛：低于这个字数连验收调用都不必发（「已完成」这类空壳） */
const MIN_NODE_CHARS = 24
/**
 * 节点内的工具步数上限。一个节点读几个文件、grep 几次就够；
 * 用满还不停，通常说明它没抓住这一步要做什么，不如让它交现有结论。
 */
const NODE_MAX_STEPS = 8
/* 工具返回进节点上下文前截断，和对话侧保持一致 */
const MAX_TOOL_RESULT_CHARS = 6000

/**
 * 节点内部撞到预算上限。
 *
 * 以前只在波次之间检查：一波里一个节点自己跑十几轮，可以把 6 万的额度烧到 11 万
 * （实测超了 88%），因为「这一波结束后」那次检查来得太晚。
 */
class BudgetExceeded extends Error {
  constructor() {
    super('预算用尽')
    this.name = 'BudgetExceeded'
  }
}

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
  spent: { tokens: number; judgeTokens: number }
  /**
   * 某个节点刚跑完就落一次盘。
   *
   * 原来只在整波跑完后落盘：一波并行 4 个节点，跑完 3 个被 kill 的话，
   * 那 3 个的产出全丢，续跑得重花一遍钱。现在每完成一个就存一次。
   */
  onNodeDone?: () => void
  /** 节点每轮工具循环前问一句：还够不够预算 */
  overBudget?: () => boolean
}

export async function executeWorkflow(
  registry: RunRegistry,
  runId: string,
  request: WorkflowRequest,
  provider: ProviderRecord,
  apiKey: string,
  client: ModelClient,
  /* 恢复与落盘：不传就按默认目录存，测试可注入 */
  options: { resume?: WorkflowCheckpoint; store?: CheckpointStore; runId?: string; freshBudget?: boolean } = {},
): Promise<void> {
  const store = options.store ?? localCheckpoints
  const resumed = options.resume
  const checkpointId = options.runId ?? resumed?.runId ?? runId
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
    spent: { tokens: 0, judgeTokens: 0 },
  }

  /* 历史累计：续跑时要把上次花掉的算进总量（只看不用）。
   *
   * 预算语义（见 ORCHESTRATION §5）：**恢复不自动重置额度**，否则反复点「继续」
   * 就成了无限预算。但也不能让用尽过的流水线彻底续不动 —— 所以规则是
   * 「显式带新额度才重置」：请求里给了 budget.maxTokens，就是一次重新授权，
   * 本轮从 0 开始计；没给就沿用上次的用量，可能立刻再次中止（报错会说明原因）。 */
  let spentBefore = 0
  /* 「重置」由调用方显式声明，不看 request.budget 有没有值 ——
     续跑沿用检查点里的旧额度时，那个值也是有的 */
  const freshBudget = Boolean(options.freshBudget)
  const outcomes: NodeOutcome[] = resumed?.outcomes ? [...resumed.outcomes] : []
  /* 被验收拒收、但按缺口继续的节点：最后要在结果里显式列出来 */
  const degraded: { label: string; reason: string }[] = []

  /* 恢复：把上次已完成的产出灌回去，这几步不会再跑，也就不会再花钱 */
  if (resumed) {
    for (const [taskId, text] of Object.entries(resumed.outputs)) ctx.outputs.set(taskId, text)
    spentBefore = resumed.tokens
    ctx.spent.tokens = freshBudget ? 0 : resumed.tokens
    registry.emit(runId, {
      type: 'task.note',
      taskId: runId,
      text: `从检查点继续：已完成 ${Object.keys(resumed.outputs).length} 个节点，只跑剩下的`
        + (spentBefore
          ? `（上次花掉 ${spentBefore.toLocaleString('en-US')} token，${freshBudget ? '本次按新额度重新计' : '沿用原额度'}）`
          : ''),
    })
  }

  const doneTaskIds = () => new Set(ctx.outputs.keys())

  /* 落盘串行化：并发节点同时完成时，各自读一遍 outputs 会互相覆盖，
     串成一条队列后每次都写最新快照 */
  let currentWave = resumed?.wavesDone ?? 0
  let saving: Promise<void> = Promise.resolve()
  const persist = (status: WorkflowCheckpoint['status'], wavesDone = currentWave) => {
    currentWave = wavesDone
    saving = saving
      .then(() => store.save({
        runId: checkpointId,
        at: Date.now(),
        status,
        request,
        outputs: Object.fromEntries(ctx.outputs),
        outcomes,
        wavesDone: currentWave,
        tokens: spentBefore + ctx.spent.tokens,
      }))
      .catch(() => {})
    return saving
  }
  ctx.onNodeDone = () => { void persist('running') }
  ctx.overBudget = () =>
    ctx.spent.tokens >= tokenBudget || Date.now() - startedAt > wallClock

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
        await persist('interrupted', index)
        registry.fail(runId, 'timeout', `超出时长上限（${Math.round(wallClock / 60000)} 分钟），已中止`)
        return
      }
      if (ctx.spent.tokens >= tokenBudget) {
        /* 和超时一样先落盘：不落的话检查点还停在上一次的状态，
           用户想「继续」都不知道从哪儿继续 */
        await persist('interrupted', index)
        const judge = ctx.spent.judgeTokens
        const detail = judge
          ? `，其中验收 ${judge.toLocaleString('en-US')}（${Math.round(judge / ctx.spent.tokens * 100)}%）`
          : ''
        registry.fail(runId, 'internal', `token 预算用尽：已用 ${ctx.spent.tokens.toLocaleString('en-US')} / 上限 ${tokenBudget.toLocaleString('en-US')}${detail}。进度已保存 —— 继续时给一个新的额度才能接着跑`)
        return
      }

      registry.emit(runId, {
        type: 'task.note',
        taskId: runId,
        text: `第 ${index + 1} 波 · ${wave.length} 个节点并行`,
      })

      /* 恢复时跳过已完成节点（幂等键 = 节点@轮次） */
      const completed = doneTaskIds()
      const pending = wave.filter((step) => !completed.has(`${step.id}@${step.round}`))
      for (const step of wave) {
        if (completed.has(`${step.id}@${step.round}`)) {
          registry.emit(runId, {
            type: 'task.note',
            taskId: runId,
            text: `跳过已完成：${byId.get(step.id)?.label ?? step.id}（沿用上次产出）`,
          })
        }
      }

      /* 同一波次并行：它们之间没有依赖，等齐反而慢 */
      const settled = pending.length
        ? await Promise.all(pending.map((step) => runNode(ctx, step, byId)))
        : []
      /* 同一节点续跑后会再交一次：按 nodeId 覆盖，别在结论里出现两条「定位入口」 */
      for (const outcome of settled) {
        const previous = outcomes.findIndex((item) => item.nodeId === outcome.nodeId)
        if (previous >= 0) outcomes[previous] = outcome
        else outcomes.push(outcome)
      }
      await persist('running', index + 1)

      /* 派发者在这儿收货：把这一波交上来的东西点一遍名，
         界面上就能看到「谁交了什么、收没收到」，而不是只有一串节点日志 */
      const accepted = settled.filter((outcome) => outcome.status === 'done')
      const names = wave.map((step) => byId.get(step.id)?.label ?? step.id)
      registry.emit(runId, {
        type: 'task.note',
        taskId: runId,
        text: `派发者验收：收到 ${accepted.length}/${wave.length} 份交付（${names.join(' / ')}）`,
      })

      const failed = settled.find((outcome) => outcome.status === 'failed')
      if (failed) {
        /* 节点是因为撞预算才失败的？那就按预算的规矩处理（落盘 + 说明可续），
           而不是报成「某个节点挂了」，让用户以为是代码问题 */
        if (ctx.overBudget?.()) {
          await persist('interrupted', index)
          const judge = ctx.spent.judgeTokens
          const detail = judge ? `，其中验收 ${judge.toLocaleString('en-US')}（${Math.round(judge / ctx.spent.tokens * 100)}%）` : ''
          registry.fail(runId, 'internal', `token 预算用尽：已用 ${ctx.spent.tokens.toLocaleString('en-US')} / 上限 ${tokenBudget.toLocaleString('en-US')}${detail}。进度已保存 —— 继续时给一个新的额度才能接着跑`)
          return
        }
        /* 验收拒收不是「程序崩了」：把缺口写进产出交给下游，整条继续跑。
           以前这里直接 fail 整条流水线，用户拿到的是「什么也没有」；
           现在拿到的是「大部分做完了，这两处没过验收，缺口写在这」。
           输入节点和交付节点仍然硬停 —— 它们的失败会让整条结果失去意义。 */
        const failedBlock = byId.get(failed.nodeId)
        /* 只有「验收拒收」才降级继续；节点抛错、模型调用失败仍然整条停 ——
           那种情况下游拿不到任何可信输入，继续跑只会产出更差的东西 */
        const rejected = failed.summary.startsWith('派发者拒收')
        const soft = rejected && failedBlock && (failedBlock.kind === 'agent' || failedBlock.kind === 'review')
        if (soft) {
          degraded.push({ label: failedBlock.label, reason: failed.summary })
          ctx.outputs.set(
            `${failed.nodeId}@${failed.round ?? 1}`,
            `（「${failedBlock.label}」未通过验收：${failed.summary}\n下游请按现有信息继续，并在交付里写明这个缺口。）`,
          )
          registry.emit(runId, {
            type: 'task.note',
            taskId: runId,
            text: `「${failedBlock.label}」未通过验收，按缺口继续下游 —— 最终结果会标为部分完成`,
          })
          continue
        }

        await persist('failed', index)
        registry.fail(runId, 'upstream', `节点「${byId.get(failed.nodeId)?.label ?? failed.nodeId}」失败：${failed.summary}`)
        return
      }
    }

    const done = outcomes
      .filter((outcome) => outcome.status === 'done')
      .map((outcome) => {
        const label = byId.get(outcome.nodeId)?.label ?? outcome.nodeId
        return `- ${label}${outcome.round > 1 ? `（第 ${outcome.round} 轮）` : ''}：${outcome.summary}`
      })
      .join('\n')

    const summary = degraded.length
      ? [
        `部分完成：${degraded.length} 个节点未通过验收（下游已按缺口继续）。`,
        ...degraded.map((item) => `- 缺口 · ${item.label}：${item.reason}`),
        '',
        done,
      ].join('\n')
      : done

    await persist('done', waves.length)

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
        /* 报给用户的是总量（含续跑前的历史），不是本轮 */
        spend: { tokens: spentBefore + ctx.spent.tokens, ms: Date.now() - startedAt },
      },
    })
  } catch (error) {
    if (signal.aborted) {
      await persist('interrupted', -1)
      registry.finish(runId, { type: 'cancelled', reason: '用户停止' })
      return
    }
    const code: ErrorCode = error instanceof ModelError ? error.code : 'internal'
    registry.fail(runId, code, scrub(error instanceof Error ? error.message : String(error)))
  }
}

/**
 * 节点执行：带工具循环。
 *
 * 之前节点只把「目标 + 上游文本」发给模型、拿回一段文字 —— 它没法核实任何事，
 * 只能照着上游的描述写字。现在它至少能自己去读文件、搜代码，把结论说在证据上。
 *
 * 权限与对话一致：只读工具始终可用，写类工具要 `fullAccess`。
 * MCP 工具暂不给 —— 它们可能改外部系统，而节点里没有审批界面。
 */
async function streamNode(
  ctx: NodeContext,
  taskId: string,
  messages: ChatMessage[],
  allowed: { name: string; description: string; parameters: Record<string, unknown> }[],
): Promise<{ text: string; tokens: number; toolRuns: { name: string; ok: boolean; summary: string }[] }> {
  const toolCtx: ToolContext = {
    workspaceDir: ctx.request.workspaceDir,
    fullAccess: Boolean(ctx.request.fullAccess),
    signal: ctx.signal,
    /* 整条工作流共用一个台账：节点写的东西能一起撤，不用逐个节点找 */
    taskId: ctx.runId,
  }

  let seen = ''
  let finalText = ''
  let tokens = 0
  const toolRuns: { name: string; ok: boolean; summary: string }[] = []

  /* 步数用尽时，最后一条正文通常还是「我先看一下工作区」这种过场话。
     以前直接把它当交付，验收就判「没有实质成果」—— 活干了，却被自己人拒收。
     这条线就是为这一刻准备的：补一次不带工具的收口调用。 */
  let exhausted = false

  for (let step = 0; step < NODE_MAX_STEPS; step++) {
    if (ctx.overBudget?.()) throw new BudgetExceeded()
    let roundText = ''
    let reason: 'stop' | 'tool_calls' | 'length' | 'unknown' = 'stop'
    const pending = new Map<number, ToolCall>()

    for await (const chunk of ctx.client.stream({
      baseUrl: ctx.provider.baseUrl,
      apiKey: ctx.apiKey,
      model: ctx.request.model,
      messages,
      temperature: NODE_TEMPERATURE,
      tools: allowed.length ? allowed : undefined,
      signal: ctx.signal,
    })) {
      if (chunk.type === 'text') {
        roundText += chunk.text
        seen += chunk.text
        ctx.registry.emit(ctx.runId, { type: 'text.delta', taskId, text: chunk.text })
      } else if (chunk.type === 'tool_call') {
        const current = pending.get(chunk.index) ?? { id: '', name: '', args: '' }
        pending.set(chunk.index, {
          id: chunk.id ?? current.id,
          name: chunk.name ?? current.name,
          args: current.args + (chunk.argsDelta ?? ''),
        })
      } else if (chunk.type === 'usage') {
        tokens += chunk.inputTokens + chunk.outputTokens
        /* 边流边记账：中途抛错时，上面那次 `const { tokens } = await` 根本不会执行，
           这几千 token 就白花了不记账。记在 ctx 上，抛错也留得下。 */
        ctx.spent.tokens += chunk.inputTokens + chunk.outputTokens
      } else if (chunk.type === 'done') {
        reason = chunk.reason
      }
    }

    if (roundText.trim()) finalText = roundText

    const calls = [...pending.values()].filter((call) => call.name)
    if (reason !== 'tool_calls' || !calls.length) break

    messages.push({ role: 'assistant', content: roundText, toolCalls: calls })

    for (const call of calls) {
      const tool = builtinTools.find((item) => item.name === call.name)
      const args = parseArgs(call.args)
      const callId = call.id || `${call.name}-${Date.now()}-${toolRuns.length}`
      const summary = describeCall(call.name, args)

      ctx.registry.emit(ctx.runId, { type: 'tool.call', taskId, callId, tool: call.name, text: summary })
      const startedAt = Date.now()
      const result: { ok: boolean; content: string } = tool
        ? await tool.run(args, toolCtx).catch((error: unknown) => ({
          ok: false,
          content: error instanceof Error ? error.message : String(error),
        }))
        : { ok: false, content: `这一步没有这个工具：${call.name}` }

      ctx.registry.emit(ctx.runId, {
        type: 'tool.result',
        taskId,
        callId,
        ok: result.ok,
        summary: result.ok ? '完成' : '失败',
        detail: result.content.slice(0, 400),
        durationMs: Date.now() - startedAt,
      })

      toolRuns.push({ name: call.name, ok: result.ok, summary })
      messages.push({ role: 'tool', toolCallId: callId, content: result.content.slice(0, MAX_TOOL_RESULT_CHARS) })
    }

    /* 这是最后一步：下一轮不会再来，必须让它在收口里把话说完 */
    if (step === NODE_MAX_STEPS - 1) exhausted = true
  }

  /* 收口：不给工具，只让它把已经做过的事写成交付。
     代价是一次调用；不做的代价是一整条流水线被误判成「没交付」。 */
  if (exhausted) {
    messages.push({
      role: 'user',
      content: '工具步数用完了，不能再调用工具。用你已有的信息写出这一步的交付：'
        + '做了什么、依据是什么（文件 / 命令 / 输出）、结果如何。不要复述过程里的过场话，直接给结论。',
    })
    let closing = ''
    for await (const chunk of ctx.client.stream({
      baseUrl: ctx.provider.baseUrl,
      apiKey: ctx.apiKey,
      model: ctx.request.model,
      messages,
      temperature: NODE_TEMPERATURE,
      signal: ctx.signal,
    })) {
      if (chunk.type === 'text') {
        closing += chunk.text
        ctx.registry.emit(ctx.runId, { type: 'text.delta', taskId, text: chunk.text })
      } else if (chunk.type === 'usage') {
        tokens += chunk.inputTokens + chunk.outputTokens
        ctx.spent.tokens += chunk.inputTokens + chunk.outputTokens
      }
    }
    if (closing.trim()) finalText = closing
  }

  return { text: finalText || seen, tokens, toolRuns }
}

async function runNode(
  ctx: NodeContext,
  step: PlanStep,
  byId: Map<string, { id: string; kind: string; roleId?: string; label: string }>,
  attempt = 1,
  rework?: string,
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
    title: `${block.label}${step.round > 1 ? ` · 第 ${step.round} 轮` : ''}${attempt > 1 ? ' · 重做' : ''}`,
    /* 画布上的节点都由根任务派发；deps 是执行依赖，两回事（见 ORCHESTRATION §6.1） */
    parentId: ctx.runId,
    dependsOn: step.deps,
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
  /* 节点能用工具时，提示词里要说明白 —— 否则它不知道可以自己去看 */
  const toolEnabled = block.kind === 'agent' || block.kind === 'review'
  const messages: ChatMessage[] = buildNodeMessages(ctx.request, block, role, upstream, retryNote, rework, toolEnabled, ctx.request.fullAccess)

  try {
    const allowed = toolEnabled
      ? builtinTools
        .filter((tool) => !tool.needsWrite || ctx.request.fullAccess)
        .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
      : []

    const { text, tokens, toolRuns } = await streamNode(ctx, taskId, messages, allowed)

    /* 派发者验收：由另一次模型调用按标准逐条核，不再数字数 */
    const summaryText = text.trim()

    if (summaryText.length < MIN_NODE_CHARS) {
      const verdict = {
        accepted: false,
        reason: `产出只有 ${summaryText.length} 字，等于没有交付`,
        evidence: [] as string[],
        missing: '需要这一步的实际成果：做了什么、依据、结论',
      }
      if (attempt < 2) {
        ctx.registry.emit(ctx.runId, {
          type: 'task.note',
          taskId: ctx.runId,
          text: `验收：「${block.label}」产出过短，退回重做`,
        })
        return runNode(ctx, step, byId, attempt + 1, `${verdict.reason}。${verdict.missing}`)
      }
      return rejectNode(ctx, step, block, taskId, verdict, startedAt, tokens)
    }

    const judged = await judgeDelivery(
      ctx.client,
      ctx.provider,
      ctx.apiKey,
      ctx.request.model,
      {
        label: block.label,
        kind: block.kind,
        goal: ctx.request.goal,
        text: summaryText,
        /* 把工具记录交给验收员：它才能发现「说测试通过、实际退出码 1」 */
        evidence: toolRuns,
        fullAccess: ctx.request.fullAccess,
      },
      ctx.signal,
    )
    /* 验收本身也是一次模型调用：它花掉的 token 一样算进预算。
       以前这里写的是 += 0，注释说「不属于交付成本」—— 但预算是「这次运行总共花多少」，
       不记它就会在超出预算时才知道，诊断时又找不到钱花在哪。
       单独记 judgeTokens：实测验收能占到总用量三分之一，出问题时要能一眼看出来。 */
    if (judged.tokens) {
      ctx.spent.tokens += judged.tokens
      ctx.spent.judgeTokens += judged.tokens
    }

    if (!judged.accepted && attempt < 2) {
      ctx.registry.emit(ctx.runId, {
        type: 'task.note',
        taskId: ctx.runId,
        text: `验收：「${block.label}」退回重做 —— ${judged.reason}${judged.missing ? `；缺：${judged.missing}` : ''}`,
      })
      return runNode(ctx, step, byId, attempt + 1,
        `${judged.reason}${judged.missing ? `。需要补：${judged.missing}` : ''}。不要重复上一版，给新的实质内容。`)
    }

    if (!judged.accepted) {
      return rejectNode(ctx, step, block, taskId, judged, startedAt, tokens)
    }

    ctx.outputs.set(taskId, summaryText)
    /* 落一次盘：这一波的其余节点就算全挂，这个产出也不用重跑 */
    ctx.onNodeDone?.()

    ctx.registry.emit(ctx.runId, {
      type: 'task.returned',
      taskId,
      /* 交回派发者：不是「发出去就算完」，要带验收结论与依据 */
      to: ctx.runId,
      verdict: { accepted: true, reason: judged.reason },
      result: {
        taskId,
        status: 'done',
        summary: summaryText.slice(0, 400),
        artifacts: [],
        evidence: [
          ...judged.evidence.map((detail) => ({ kind: 'citation' as const, result: 'pass' as const, detail })),
          /* 节点自己读过的文件、搜过的代码：这是「看过事实」的凭据，比模型自述可靠 */
          ...toolRuns.map((run) => ({
            kind: 'tool' as const,
            result: run.ok ? 'pass' as const : 'fail' as const,
            detail: run.summary,
          })),
        ],
        criteria: [{ id: 'output', met: Boolean(text.trim()) }],
        risks: [],
        spend: { tokens, ms: Date.now() - startedAt },
      },
    })

    return { nodeId: step.id, round: step.round, status: 'done', summary: summaryText.slice(0, 200), tokens, ms: Date.now() - startedAt }
  } catch (error) {
    if (ctx.signal.aborted) {
      return { nodeId: step.id, round: step.round, status: 'skipped', summary: '已取消', tokens: 0, ms: Date.now() - startedAt }
    }
    const message = scrub(error instanceof Error ? error.message : String(error))
    return { nodeId: step.id, round: step.round, status: 'failed', summary: message, tokens: 0, ms: Date.now() - startedAt }
  }
}

/** 派发者拒收：留一条可核对的记录，然后中止整条流水线，不让下游基于空壳继续 */
function rejectNode(
  ctx: NodeContext,
  step: PlanStep,
  block: { label: string },
  taskId: string,
  verdict: { accepted: boolean; reason: string; evidence: string[]; missing?: string },
  startedAt: number,
  tokens: number,
): NodeOutcome {
  ctx.registry.emit(ctx.runId, {
    type: 'task.returned',
    taskId,
    to: ctx.runId,
    verdict: { accepted: false, reason: verdict.reason },
    result: {
      taskId,
      status: 'rejected',
      summary: `派发者拒收：${verdict.reason}`,
      artifacts: [],
      evidence: verdict.evidence.map((detail) => ({ kind: 'citation' as const, result: 'pass' as const, detail })),
      criteria: [{ id: 'output', met: false }],
      risks: [],
      spend: { tokens, ms: Date.now() - startedAt },
    },
  })
  return {
    nodeId: step.id, round: step.round, status: 'failed',
    summary: `派发者拒收：${verdict.reason}`, tokens, ms: Date.now() - startedAt,
  }
}

export function buildNodeMessages(
  request: WorkflowRequest,
  block: { id: string; kind: string; label: string },
  role: WorkflowSeat | undefined,
  upstream: { label: string; text: string }[],
  retryNote?: string,
  /* 验收退回时给的具体理由：没有它，重做只会换个说法再交一次空壳 */
  rework?: string,
  /* 这个节点能不能调用工具：能的话要告诉它「可以自己去看」 */
  withTools?: boolean,
  /* 只读还是完全访问：节点得知道自己能不能写，否则会交一份「假装已写入」的代码 */
  fullAccess?: boolean,
): { role: 'system' | 'user'; content: string }[] {
  const isInput = block.kind === 'input'
  const isOutput = block.kind === 'output'
  const writable = Boolean(fullAccess)

  const system = [
    nodeIdentity(block.label),
    role ? `你的职责：${role.brief ?? role.name}` : '',
    '',
    `整个工作流的目标：${request.goal}`,
    '',
    `权限：${writable ? '完全访问（可以写文件、执行命令）' : '只读（不能写文件、不能执行命令）'}`,
    '',
    '要求：',
    '- 只做这一步，不要替下游做决定，也不要复述上游说过的话',
    '- 输出就是这一步的成果，直接可用',
    '- 有需要下游注意的约束、假设、风险，写清楚',
    isOutput ? '- 这是最后一步：把前面所有产出收敛成最终交付，不要再提出新问题' : '',
    isInput ? '- 这是第一步：把目标拆成这一层要处理的要点，不要展开细节' : '',
    withTools ? '- 你可以用工具查证：读文件、搜代码、看目录。**先看清事实再写结论**，不要凭上游的描述猜文件内容。' : '',
    !writable ? '- 只读模式下不要声称「已写入 / 已运行 / 测试通过」—— 你做不到，写了就是编造。' : '',
    !writable ? '- 交付写方案、设计或审查意见，需要落地的部分标明「需要完全访问才能执行」，不要贴一整份假装已保存的代码。' : '',
    withTools && writable ? '- 命令环境是 Windows cmd.exe：用 dir / type / findstr / del；不要用 ls / head / grep / $?。' : '',
    withTools ? '- 工具调用要克制：读你真正需要的几个文件就够，不要为了「看得全」把整个仓库翻一遍。' : '',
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

  if (rework) {
    parts.push('派发者拒收了你上一次的交付，理由：', rework, '')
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
