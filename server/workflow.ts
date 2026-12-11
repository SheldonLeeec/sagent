import { randomUUID } from 'node:crypto'
import type { ErrorCode, Evidence, RunOutcome } from '../shared/contracts.ts'
import type { NodeOutcome, WorkflowArtifact, WorkflowGate, WorkflowRequest, WorkflowRevision, WorkflowSeat } from '../shared/protocol.ts'
import { WORKFLOW_TOKEN_BUDGET } from '../shared/protocol.ts'
import { planFlow, validateBranchEdges, validateDispatchParents, validateFlow } from '../shared/flow.ts'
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
import { artifactOf, locateWorkflowEvidence, observeFile, versionOf } from './workflowEvidence.ts'
import { diffLines } from '../src/diff.ts'
import { proposeWorkflowRevision } from './workflowRevision.ts'
import { workflowHandoffBrief } from './workflowBrief.ts'
import type { WorkflowBriefInput } from './workflowBrief.ts'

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
const DEFAULT_WALL_CLOCK = 10 * 60 * 1000
const NODE_TEMPERATURE = 0.4
/* 上游产出给下游多少字：给少了下游判断会基于残缺输入，给多了挤爆上下文 */
/* 粗筛：低于这个字数连验收调用都不必发（「已完成」这类空壳） */
const MIN_NODE_CHARS = 24
/**
 * 节点内的工具步数上限。一个节点读几个文件、grep 几次就够；
 * 用满还不停，通常说明它没抓住这一步要做什么，不如让它交现有结论。
 */
const NODE_MAX_STEPS = 8
/* 工具返回进节点上下文前截断，和对话侧保持一致 */
const MAX_TOOL_RESULT_CHARS = 6000
const ARTIFACT_READER = {
  name: 'read_workflow_artifact',
  description: '按完整 ID 读取当前节点已收到的版本化产物。',
  parameters: { type: 'object', properties: { id: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, additionalProperties: false },
}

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

class WorkflowGap extends Error {
  readonly owner: string
  readonly reason: string
  readonly summary: string
  constructor(owner: string, reason: string, summary: string) {
    super(reason)
    this.owner = owner
    this.reason = reason
    this.summary = summary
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
  artifacts: Map<string, WorkflowArtifact>
  candidates: Map<string, NonNullable<WorkflowCheckpoint['candidates']>[string]>
  reviews: NonNullable<WorkflowCheckpoint['reviews']>
  checkpointAttempt?: () => Promise<void>
  roles: Map<string, WorkflowSeat>
  spent: { tokens: number; judgeTokens: number }
  /**
   * 某个节点刚跑完就落一次盘。
   *
   * 原来只在整波跑完后落盘：一波并行 4 个节点，跑完 3 个被 kill 的话，
   * 那 3 个的产出全丢，续跑得重花一遍钱。现在每完成一个就存一次。
   */
  recordWrite?: (taskId: string, operationId: string, summary: string, status: 'started' | 'succeeded' | 'failed') => Promise<void>
  recordAttempt?: (attempt: NonNullable<WorkflowCheckpoint['attempts']>[number]) => void
  /** 节点每轮工具循环前问一句：还够不够预算 */
  overBudget?: () => boolean
  remainingTokens?: (taskId: string) => number
  addNodeTokens?: (taskId: string, tokens: number) => void
}

export async function executeWorkflow(
  registry: RunRegistry,
  runId: string,
  request: WorkflowRequest,
  provider: ProviderRecord,
  apiKey: string,
  client: ModelClient,
  /* 恢复与落盘：不传就按默认目录存，测试可注入 */
  options: { resume?: WorkflowCheckpoint; store?: CheckpointStore; runId?: string; freshBudget?: boolean; onGate?: (gate: WorkflowGate) => void } = {},
): Promise<void> {
  const store = options.store ?? localCheckpoints
  const resumed = options.resume
  const checkpointId = options.runId ?? resumed?.runId ?? runId
  const run = registry.get(runId)
  if (!run) return
  const signal = run.controller.signal

  /* 服务端自己再校验一遍：不能信客户端说「能跑」 */
  const validation = validateFlow(request.blocks, request.edges, request.startId)
  const parentError = validateDispatchParents(request.blocks) ?? validateBranchEdges(request.blocks, request.edges)
  if (!validation.ok || parentError) {
    const message = parentError ?? validation.issues.filter((issue) => issue.level === 'error').map((issue) => issue.message).join('；')
    registry.fail(runId, 'internal', `画布结构有问题：${message}`)
    return
  }

  const graphSteps = planFlow(request.blocks, request.edges, request.rounds, request.startId)
  const parents = new Map(request.blocks.map((block) => [block.id, block.parentId]))
  const dispatchWaves = new Map<string, number>()
  const lastChildWave = new Map<string, number>()
  const dispatchPlan = graphSteps.map((step) => {
    const parentId = parents.get(step.id)
    const lookup = (id: string) => dispatchWaves.get(`${id}@${step.round}`) ?? dispatchWaves.get(`${id}@1`)
    const parentWave = parentId ? lookup(parentId) : undefined
    const parentKey = parentId && `${parentId}@${parentWave ?? 'missing'}`
    const wave = Math.max(
      step.wave,
      ...step.deps.map((id) => (lookup(id) ?? -1) + 1),
      (parentWave ?? -1) + 1,
      ((parentKey && lastChildWave.get(parentKey)) || -1) + 1,
      step.retryFrom ? (dispatchWaves.get(`${step.retryFrom}@${step.round - 1}`) ?? -1) + 1 : 0,
    )
    if (parentKey && parentWave !== undefined) lastChildWave.set(parentKey, wave)
    dispatchWaves.set(`${step.id}@${step.round}`, wave)
    return { ...step, wave, missingDispatcher: Boolean(parentId && parentWave === undefined) }
  }).sort((left, right) => left.wave - right.wave)
  if (dispatchPlan.some((step) => step.missingDispatcher)) {
    registry.fail(runId, 'internal', '派发者必须在其子任务之前执行，请检查画布连线')
    return
  }
  const steps = scheduleDispatchClosures(dispatchPlan, parents)
  if (!steps) {
    registry.fail(runId, 'internal', '派发顺序与画布依赖冲突：请检查同一派发者的子任务顺序')
    return
  }
  if (!steps.length) {
    registry.fail(runId, 'internal', '执行计划为空：起点可能没有连出任何东西')
    return
  }

  const startedAt = Date.now()
  const wallClock = Math.max(30_000, request.budget?.maxWallClockMs ?? DEFAULT_WALL_CLOCK)
  const deadline = AbortSignal.timeout(Math.min(wallClock, 2_147_483_647))
  const executionSignal = AbortSignal.any([signal, deadline])
  const tokenBudget = Math.max(10_000, request.budget?.maxTokens ?? WORKFLOW_TOKEN_BUDGET)
  const maxNodeTokens = request.maxNodeTokens ?? 60_000
  const nodeTokens = new Map<string, number>()
  const roles = new Map(request.roles.map((role) => [role.id, role]))
  const byId = new Map(request.blocks.map((block) => [block.id, block]))

  const ctx: NodeContext = {
    registry, runId, request, provider, apiKey, client, signal: executionSignal,
    outputs: new Map(),
    artifacts: new Map(Object.entries(resumed?.artifacts ?? {})),
    candidates: new Map(Object.entries(resumed?.candidates ?? {})),
    reviews: [...(resumed?.reviews ?? [])],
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
  const pendingWrites = { ...resumed?.pendingWrites }
  const attempts = [...(resumed?.attempts ?? [])]
  const operations = new Map((resumed?.operations ?? []).map((operation) => [operation.operationId, operation]))
  const decisions = { ...resumed?.decisions }
  const skipped = new Set(outcomes.filter((outcome) => outcome.status === 'skipped' && outcome.summary === '分支未选中')
    .map((outcome) => `${outcome.nodeId}@${outcome.round}`))
  const hasBranches = request.edges.some((edge) => edge.when !== undefined)
  const returned = new Set(resumed?.returned)
  let gate: WorkflowGate | undefined
  let revisionProposal: WorkflowRevision | undefined
  let terminal: RunOutcome | undefined
  const priorJudgeTokens = resumed?.judgeTokens ?? 0
  /* 被验收拒收、但按缺口继续的节点：最后要在结果里显式列出来 */
  const degraded = outcomes.filter((outcome) => outcome.status === 'failed'
    && Object.hasOwn(resumed?.outputs ?? {}, `${outcome.nodeId}@${outcome.round}`))
    .map((outcome) => ({ label: byId.get(outcome.nodeId)?.label ?? outcome.nodeId, reason: outcome.summary }))

  /* 恢复：把上次已完成的产出灌回去，这几步不会再跑，也就不会再花钱 */
  if (resumed) {
    for (const [taskId, text] of Object.entries(resumed.outputs)) ctx.outputs.set(taskId, text)
    spentBefore = resumed.tokens
    ctx.spent.tokens = freshBudget ? 0 : (resumed.budgetUsed ?? resumed.tokens)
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
  const priorBudgetUsed = ctx.spent.tokens
  const totalTokens = () => spentBefore + ctx.spent.tokens - priorBudgetUsed
  const persist = (status: WorkflowCheckpoint['status'], wavesDone = currentWave) => {
    currentWave = wavesDone
    const snapshot = {
      runId: checkpointId,
      at: Date.now(),
      status,
      request,
      outputs: Object.fromEntries(ctx.outputs),
      outcomes: [...outcomes],
      wavesDone,
      tokens: totalTokens(),
      budgetUsed: ctx.spent.tokens,
      judgeTokens: priorJudgeTokens + ctx.spent.judgeTokens,
      pendingWrites: Object.fromEntries(Object.entries(pendingWrites).map(([id, writes]) => [id, [...writes]])),
      attempts: [...attempts],
      operations: [...operations.values()],
      gate,
      revisionProposal,
      decisions,
      terminal,
      returned: [...returned],
      artifacts: Object.fromEntries(ctx.artifacts),
      candidates: Object.fromEntries(ctx.candidates),
      reviews: [...ctx.reviews],
    }
    saving = saving.then(() => store.save(snapshot)).catch((error: unknown) => {
      throw new Error(`检查点保存失败：${error instanceof Error ? error.message : String(error)}`)
    })
    return saving
  }
  ctx.recordWrite = (taskId, operationId, summary, status) => {
    if (status === 'started') pendingWrites[taskId] = [...(pendingWrites[taskId] ?? []), summary]
    operations.set(operationId, { taskId, operationId, summary, status })
    return persist('running')
  }
  ctx.recordAttempt = (attempt) => { attempts.push(attempt) }
  ctx.checkpointAttempt = () => persist('running')
  ctx.overBudget = () =>
    ctx.spent.tokens >= tokenBudget || Date.now() - startedAt > wallClock
  ctx.remainingTokens = (taskId) => Math.min(maxNodeTokens - (nodeTokens.get(taskId) ?? 0), tokenBudget - ctx.spent.tokens)
  ctx.addNodeTokens = (taskId, tokens) => nodeTokens.set(taskId, (nodeTokens.get(taskId) ?? 0) + tokens)
  const finish = async (status: WorkflowCheckpoint['status'], outcome: RunOutcome) => {
    terminal = outcome
    await persist(status)
    if (request.source?.conversationId) registry.emit(runId, {
      type: 'workflow.resulted', taskId: runId, workflowId: checkpointId, workspaceId: request.workspaceId,
      conversationId: request.source.conversationId, outcome,
    })
    registry.finish(runId, outcome)
  }

  try {
    await persist('running')
    registry.emit(runId, {
      type: 'task.started',
      taskId: runId,
      depth: 0,
      title: request.goal.slice(0, 40) || '工作流',
    })

    const waves = groupByWave(steps)
    for (const [index, wave] of waves.entries()) {
      if (signal.aborted) {
        await finish('interrupted', { type: 'cancelled', reason: '用户停止' })
        return
      }
      if (Date.now() - startedAt > wallClock) {
        await finish('interrupted', { type: 'failed', code: 'timeout', message: '工作流时长已用尽，进度已保存' })
        return
      }
      if (ctx.spent.tokens >= tokenBudget) {
        /* 和超时一样先落盘：不落的话检查点还停在上一次的状态，
           用户想「继续」都不知道从哪儿继续 */
        const judge = ctx.spent.judgeTokens
        const detail = judge
          ? `，其中验收 ${judge.toLocaleString('en-US')}（${Math.round(judge / ctx.spent.tokens * 100)}%）`
          : ''
        await finish('interrupted', { type: 'failed', code: 'internal', message: `token 预算用尽：已用 ${ctx.spent.tokens.toLocaleString('en-US')} / 上限 ${tokenBudget.toLocaleString('en-US')}${detail}。进度已保存` })
        return
      }

      registry.emit(runId, {
        type: 'task.note',
        taskId: runId,
        text: `第 ${index + 1} 波 · ${wave.length} 个节点并行`,
      })

      /* 恢复时跳过已完成节点（幂等键 = 节点@轮次） */
      const completed = doneTaskIds()
      const pending: PlanStep[] = []
      for (const step of wave) {
        const taskId = `${step.id}@${step.round}`
        if (completed.has(taskId) || skipped.has(taskId)) continue
        const parents = hasBranches ? request.edges.filter((edge) => edge.to === step.id && !edge.loop && step.deps.includes(edge.from)) : []
        const allowed = parents.filter((edge) => {
          const id = ctx.outputs.has(`${edge.from}@${step.round}`) || skipped.has(`${edge.from}@${step.round}`)
            ? `${edge.from}@${step.round}` : `${edge.from}@1`
          if (skipped.has(id)) return false
          return byId.get(edge.from)?.kind !== 'approval'
            || (edge.when ?? 'approve') === decisions[`${checkpointId}:${id}`]
        })
        if (parents.length && !allowed.length) {
          skipped.add(taskId)
          outcomes.push({ nodeId: step.id, round: step.round, status: 'skipped', summary: '分支未选中', tokens: 0, ms: 0 })
          registry.emit(runId, { type: 'task.skipped', taskId, reason: '分支未选中' })
        } else {
          pending.push(parents.length ? { ...step, deps: [...new Set(allowed.map((edge) => edge.from))] } : step)
        }
      }
      for (const step of pending.filter((item) => byId.get(item.id)?.kind === 'approval')) {
        const block = byId.get(step.id)!
        const taskId = `${step.id}@${step.round}`
        const gateId = `${checkpointId}:${taskId}`
        const decision = decisions[gateId]
        if (decision && decision !== 'cancel') {
          const summary = decision === 'approve' ? '用户已批准继续' : decision === 'reject' ? '用户拒绝，进入拒绝分支' : '关卡超时，进入超时分支'
          ctx.outputs.set(taskId, summary)
          outcomes.push({ nodeId: step.id, round: step.round, status: 'done', summary, tokens: 0, ms: 0 })
          await persist('running')
          continue
        }
        const choices = [{ id: 'approve', label: '批准并继续' }, { id: 'reject', label: '拒绝' }, { id: 'cancel', label: '取消' }]
        gate = { id: gateId, taskId, text: block.approvalPrompt?.trim() || `请审阅已有交付，是否批准继续「${block.label}」？`,
          expiresAt: block.approvalTimeoutMs ? Date.now() + block.approvalTimeoutMs : undefined }
        const question = { ...gate, options: choices }
        terminal = { type: 'interrupt', interrupts: [question] }
        await persist('waiting_input', index)
        registry.emit(runId, { type: 'task.blocked', taskId, question })
        registry.finish(runId, terminal)
        options.onGate?.(gate)
        return
      }
      for (const step of wave) {
        if (completed.has(`${step.id}@${step.round}`)) {
          registry.emit(runId, {
            type: 'task.note',
            taskId: runId,
            text: `跳过已完成：${byId.get(step.id)?.label ?? step.id}（沿用上次产出）`,
          })
        }
      }

      const concurrency = Math.max(1, Math.min(8, request.maxConcurrency ?? 3))
      const settled: NodeOutcome[] = []
      const runnable = pending.filter((item) => byId.get(item.id)?.kind !== 'approval')
      for (let offset = 0; offset < runnable.length && !signal.aborted; offset += concurrency) {
        const batch = await Promise.allSettled(runnable.slice(offset, offset + concurrency).map(async (step) => {
          if (ctx.overBudget?.()) throw new BudgetExceeded()
          const outcome = await runNode(ctx, step, byId)
          const previous = outcomes.findIndex((item) => item.nodeId === outcome.nodeId && item.round === outcome.round)
          if (previous >= 0) outcomes[previous] = outcome
          else outcomes.push(outcome)
          if (outcome.status === 'done') delete pendingWrites[`${step.id}@${step.round}`]
          await persist('running')
          return outcome
        }))
        for (const item of batch) {
          if (item.status === 'rejected') throw item.reason
          settled.push(item.value)
        }
      }
      if (signal.aborted) {
        await finish('interrupted', { type: 'cancelled', reason: '用户停止' })
        return
      }
      if (deadline.aborted) {
        await finish('interrupted', { type: 'failed', code: 'timeout', message: '工作流时长已用尽，进度已保存' })
        return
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

      for (const failed of settled.filter((outcome) => outcome.status === 'failed')) {
        /* 节点是因为撞预算才失败的？那就按预算的规矩处理（落盘 + 说明可续），
           而不是报成「某个节点挂了」，让用户以为是代码问题 */
        if (ctx.overBudget?.()) {
          const judge = ctx.spent.judgeTokens
          const detail = judge ? `，其中验收 ${judge.toLocaleString('en-US')}（${Math.round(judge / ctx.spent.tokens * 100)}%）` : ''
          await finish('interrupted', { type: 'failed', code: 'internal', message: `token 预算用尽：已用 ${ctx.spent.tokens.toLocaleString('en-US')} / 上限 ${tokenBudget.toLocaleString('en-US')}${detail}。进度已保存` })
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
        const soft = rejected && failedBlock && !failedBlock.parentId && (failedBlock.kind === 'agent' || failedBlock.kind === 'review')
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
          await persist('running', index + 1)
          continue
        }

        await finish('failed', { type: 'failed', code: 'upstream', message: `节点「${byId.get(failed.nodeId)?.label ?? failed.nodeId}」失败：${failed.summary}` })
        return
      }
      await settleDispatchers(ctx, steps, byId, returned, skipped)
      if (returned.size) await persist('running', index + 1)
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

    const finalTask = [...steps].reverse().find((step) => byId.get(step.id)?.kind === 'output')
    const finalText = finalTask && ctx.outputs.get(`${finalTask.id}@${finalTask.round}`)
    const narrative = await summarizeForConversation(ctx, finalText ?? '', summary)
    const finalSummary = degraded.length && narrative !== summary
      ? `${narrative}\n\n尚未通过的验收：\n${degraded.map((item) => `- ${item.label}：${item.reason}`).join('\n')}`
      : narrative
    signal.throwIfAborted()
    await finish('done', {
      type: 'success',
      result: {
        taskId: runId,
        status: degraded.length ? 'partial' : 'done',
        summary: finalSummary || '工作流已结束',
        artifacts: [...ctx.artifacts.values()].map(({ content: _content, taskId: _taskId, ...ref }) => ref),
        evidence: [],
        criteria: [{ id: 'nodes', met: outcomes.every((outcome) => outcome.status === 'done' || outcome.summary === '分支未选中') }],
        risks: [],
        /* 报给用户的是总量（含续跑前的历史），不是本轮 */
        spend: { tokens: totalTokens(), ms: Date.now() - startedAt },
      },
    })
  } catch (error) {
    if (error instanceof WorkflowGap && !signal.aborted) {
      let revised: WorkflowRevision | null = null
      if (!request.revision && !ctx.overBudget?.() && !Object.keys(pendingWrites).length && !ctx.signal.aborted) {
        const generated = await proposeWorkflowRevision({
          request, owner: error.owner, reason: error.reason, summary: error.summary, client, provider, apiKey,
          signal: ctx.signal, completed: new Set(outcomes.filter((item) => item.status === 'done').map((item) => item.nodeId)),
        }).catch(() => null)
        if (generated) {
          ctx.spent.tokens += generated.tokens
          if (!ctx.overBudget?.()) revised = generated.revision
        }
      }
      if (revised) {
        revisionProposal = revised
        gate = { id: `${checkpointId}:revision-1`, taskId: error.owner, text: `整体复核仍有缺口：${error.reason}。请审阅补派方案。`, revision: true }
        const question = { ...gate, options: [{ id: 'approve', label: '确认补派' }, { id: 'reject', label: '保留现有成果' }] }
        terminal = { type: 'interrupt', interrupts: [question] }
        try {
          await persist('waiting_input')
          registry.emit(runId, { type: 'task.blocked', taskId: error.owner, question })
          registry.finish(runId, terminal)
        } catch (saveError) {
          registry.fail(runId, 'internal', scrub(String(saveError)))
        }
        return
      }
      if (signal.aborted) {
        await finish('interrupted', { type: 'cancelled', reason: '用户停止' })
          .catch((saveError) => registry.fail(runId, 'internal', scrub(String(saveError))))
        return
      }
      const artifacts = [...ctx.artifacts.values()].map(({ content: _content, taskId: _taskId, ...ref }) => ref)
      await finish('done', { type: 'success', result: {
        taskId: runId, status: 'partial', summary: `部分完成。尚未满足：${error.reason}\n\n${error.summary}`, artifacts,
        evidence: [], criteria: [{ id: 'overall', met: false, note: error.reason }],
        risks: [error.reason], spend: { tokens: totalTokens(), ms: Date.now() - startedAt },
      } }).catch((saveError) => registry.fail(runId, 'internal', scrub(String(saveError))))
      return
    }
    const code: ErrorCode = error instanceof ModelError ? error.code : 'internal'
    const outcome: RunOutcome = signal.aborted
      ? { type: 'cancelled', reason: '用户停止' }
      : { type: 'failed', code, message: scrub(error instanceof Error ? error.message : String(error)) }
    await finish(error instanceof BudgetExceeded || signal.aborted ? 'interrupted' : 'failed', outcome)
      .catch(() => registry.finish(runId, outcome))
  }
}

function scheduleDispatchClosures(steps: PlanStep[], parents: Map<string, string | undefined>): PlanStep[] | null {
  const key = (step: PlanStep) => `${step.id}@${step.round}`
  const byKey = new Map(steps.map((step) => [key(step), step]))
  const find = (id: string, round: number) => byKey.get(`${id}@${round}`) ?? byKey.get(`${id}@1`)
  const children = new Map<string, PlanStep[]>()
  for (const step of steps) {
    const id = parents.get(step.id)
    const parent = id && find(id, step.round)
    if (parent) children.set(key(parent), [...(children.get(key(parent)) ?? []), step])
  }
  const descendants = new Map<string, PlanStep[]>()
  const subtree = (node: PlanStep): PlanStep[] => {
    const nodeKey = key(node)
    const cached = descendants.get(nodeKey)
    if (cached) return cached
    const result = (children.get(nodeKey) ?? []).flatMap((child) => [child, ...subtree(child)])
    descendants.set(nodeKey, result)
    return result
  }
  const blockers = new Map<string, Set<string>>()
  for (const step of steps) {
    const needed = new Set<string>()
    const parentId = parents.get(step.id)
    const parent = parentId && find(parentId, step.round)
    if (parent) needed.add(key(parent))
    if (step.retryFrom && step.round > 1) {
      const previous = find(step.retryFrom, step.round - 1)
      if (previous) needed.add(key(previous))
    }
    for (const dep of step.deps.map((id) => find(id, step.round))) {
      if (!dep) continue
      needed.add(key(dep))
      const subtreeOfDep = subtree(dep)
      if (!subtreeOfDep.includes(step)) subtreeOfDep.forEach((child) => needed.add(key(child)))
    }
    blockers.set(key(step), needed)
  }
  for (const siblings of children.values()) {
    for (const [index, step] of siblings.entries()) {
      if (!index) continue
      const previous = siblings[index - 1]
      const needed = blockers.get(key(step))!
      for (const toWait of [previous, ...subtree(previous)]) needed.add(key(toWait))
    }
  }
  const scheduled = new Map<string, PlanStep>()
  while (scheduled.size < steps.length) {
    const before = scheduled.size
    for (const step of steps) {
      const id = key(step)
      if (scheduled.has(id)) continue
      const needed = [...(blockers.get(id) ?? [])]
      if (needed.some((dep) => !scheduled.has(dep))) continue
      const wave = Math.max(step.wave, ...needed.map((dep) => scheduled.get(dep)!.wave + 1))
      scheduled.set(id, { ...step, wave })
    }
    if (scheduled.size === before) return null
  }
  return [...scheduled.values()].sort((a, b) => a.wave - b.wave)
}

async function settleDispatchers(
  ctx: NodeContext,
  steps: PlanStep[],
  blocks: Map<string, WorkflowRequest['blocks'][number]>,
  returned: Set<string>,
  skipped: Set<string>,
) {
  for (const step of [...steps].reverse()) {
    const block = blocks.get(step.id)!
    const taskId = `${step.id}@${step.round}`
    if (!ctx.outputs.has(taskId) || returned.has(taskId)) continue
    const assigned = steps.filter((child) => blocks.get(child.id)?.parentId === step.id
      && (child.round === step.round || (step.round === 1 && !steps.some((parent) => parent.id === step.id && parent.round === child.round))))
    const children = assigned.filter((child) => !skipped.has(`${child.id}@${child.round}`))
    if (!assigned.length || children.some((child) =>
      !ctx.outputs.has(`${child.id}@${child.round}`)
      || (steps.some((descendant) => blocks.get(descendant.id)?.parentId === child.id)
        && !returned.has(`${child.id}@${child.round}`)))) continue
    const childIds = new Set(children.map((child) => `${child.id}@${child.round}`))
    const bundle = children.map((child) =>
      `【${blocks.get(child.id)?.label}】${ctx.outputs.get(`${child.id}@${child.round}`)?.slice(0, 1800)}`).join('\n')
      || '该派发者的所有子任务均在未选分支中，没有执行产物。'
    if (ctx.overBudget?.()) throw new BudgetExceeded()
    const role = block.roleId ? ctx.roles.get(block.roleId) : undefined
    const verdict = await judgeDelivery(ctx.client, ctx.provider, ctx.apiKey, ctx.request.model, {
      label: block.label,
      kind: block.parentId ? 'gate' : 'output',
      goal: ctx.request.goal,
      text: bundle,
      dispatcher: role?.name,
      criterion: block.parentId ? '确认本层子任务均已交付，列出仍有的缺口' : '对照用户原始目标，确认全部要求是否满足',
      workspaceEvidence: await locateWorkflowEvidence(ctx.request.workspaceDir, bundle,
        [...ctx.artifacts.values()].flatMap((artifact) => childIds.has(artifact.taskId) && artifact.path ? [artifact.path] : [])),
    }, ctx.signal, 1024)
    ctx.spent.tokens += verdict.tokens ?? 0
    ctx.spent.judgeTokens += verdict.tokens ?? 0
    if (!verdict.accepted) {
      if (verdict.unavailable) throw new Error(`${block.label}整体复核暂不可用，可继续验收`)
      const owner = children.find((child) => steps.some((descendant) => blocks.get(descendant.id)?.parentId === child.id))?.id ?? block.id
      throw new WorkflowGap(owner, `${block.label}：${verdict.missing || verdict.reason}`, bundle)
    }
    const artifact = artifactOf(ctx.request.workflowId, taskId, 'doc', scrub(bundle), '逐级回传')
    ctx.artifacts.set(artifact.id, artifact)
    ctx.outputs.set(taskId, bundle)
    returned.add(taskId)
    await ctx.checkpointAttempt?.()
    const parent = steps.find((item) => item.id === block.parentId && item.round === step.round)
      ?? steps.find((item) => item.id === block.parentId)
    const to = parent ? `${parent.id}@${parent.round}` : ctx.runId
    ctx.registry.emit(ctx.runId, {
      type: 'task.returned', taskId, to, verdict: { accepted: true, reason: verdict.reason },
      result: {
        taskId, status: 'done', summary: bundle.slice(0, 400),
        artifacts: [...ctx.artifacts.values()].filter((item) => item.id === artifact.id || childIds.has(item.taskId))
          .map(({ content: _content, taskId: _taskId, ...ref }) => ref),
        evidence: verdict.evidence.map((detail) => ({ kind: 'citation', result: 'pass', detail })),
        criteria: [{ id: 'dispatch', met: true }], risks: [], spend: { tokens: verdict.tokens ?? 0, ms: 0 },
      },
    })
  }
}

async function summarizeForConversation(ctx: NodeContext, delivery: string, summary: string) {
  const source = ctx.request.source
  const report = [delivery, summary].filter(Boolean).join('\n\n')
  if (!source || ctx.overBudget?.() || ctx.signal.aborted) return report
  let text = ''
  try {
    for await (const chunk of ctx.client.stream({
      baseUrl: ctx.provider.baseUrl, apiKey: ctx.apiKey, model: ctx.request.model,
      messages: [
        { role: 'system', content: `你是原对话的交付角色${source.roleName ? `「${source.roleName}」` : ''}。${source.roleBrief ?? ''}\n根据实际结果总结交付，保留所有未完成项，不得把缺口说成通过。` },
        { role: 'user', content: `用户目标：${ctx.request.goal}\n\n工作流结果：\n${report.slice(0, 9000)}` },
      ],
      signal: ctx.signal, maxTokens: 1200,
    })) {
      if (chunk.type === 'text') text += chunk.text
      else if (chunk.type === 'usage') ctx.spent.tokens += chunk.inputTokens + chunk.outputTokens
    }
  } catch {
    return report
  }
  return scrub(text.trim()) || report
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
  node: WorkflowRequest['blocks'][number],
  upstreamArtifacts: WorkflowArtifact[],
): Promise<{ text: string; tokens: number; toolRuns: { name: string; ok: boolean; summary: string; command?: string; path?: string; before?: Awaited<ReturnType<typeof observeFile>>; file?: Awaited<ReturnType<typeof observeFile>> }[] }> {
  const toolCtx: ToolContext = {
    workspaceDir: ctx.request.workspaceDir,
    fullAccess: Boolean(ctx.request.fullAccess && !node.readOnly),
    signal: ctx.signal,
    /* 整条工作流共用一个台账：节点写的东西能一起撤，不用逐个节点找 */
    taskId: ctx.runId,
  }

  let seen = ''
  let finalText = ''
  let tokens = 0
  const toolRuns: Awaited<ReturnType<typeof streamNode>>['toolRuns'] = []

  /* 步数用尽时，最后一条正文通常还是「我先看一下工作区」这种过场话。
     以前直接把它当交付，验收就判「没有实质成果」—— 活干了，却被自己人拒收。
     这条线就是为这一刻准备的：补一次不带工具的收口调用。 */
  let exhausted = false

  for (let step = 0; step < NODE_MAX_STEPS; step++) {
    for (const previous of messages.filter((message) => message.role === 'tool').slice(0, -4)) {
      previous.content = '较早的工具观察已省略。关键结果已记入本节点证据，需要时再定向读取。'
    }
    if (ctx.overBudget?.()) throw new BudgetExceeded()
    const remaining = ctx.remainingTokens?.(taskId)
    if (remaining !== undefined && remaining <= 0) throw new Error('节点 token 额度已用尽')
    let roundText = ''
    let reason: 'stop' | 'tool_calls' | 'length' | 'unknown' = 'stop'
    const pending = new Map<number, ToolCall>()

    for await (const chunk of ctx.client.stream({
      baseUrl: ctx.provider.baseUrl,
      apiKey: ctx.apiKey,
      model: node.model ?? ctx.request.model,
      messages,
      temperature: NODE_TEMPERATURE,
      tools: allowed.length ? allowed : undefined,
      maxTokens: Math.min(node.maxOutputTokens ?? 4096, remaining ?? Infinity),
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
        ctx.addNodeTokens?.(taskId, chunk.inputTokens + chunk.outputTokens)
      } else if (chunk.type === 'done') {
        reason = chunk.reason
      }
    }

    if (roundText.trim()) finalText = roundText

    const calls = [...pending.values()].filter((call) => call.name)
    if (reason !== 'tool_calls' || !calls.length) break

    messages.push({ role: 'assistant', content: roundText, toolCalls: calls })

    for (const call of calls) {
      if (ctx.overBudget?.()) throw new BudgetExceeded()
      const tool = allowed.some((item) => item.name === call.name)
        ? builtinTools.find((item) => item.name === call.name)
        : undefined
      const args = parseArgs(call.args)
      const callId = call.id || `${call.name}-${Date.now()}-${toolRuns.length}`
      const summary = describeCall(call.name, args)

      ctx.registry.emit(ctx.runId, { type: 'tool.call', taskId, callId, tool: call.name, text: summary })
      const startedAt = Date.now()
      const operationId = `${ctx.runId}:${taskId}:${randomUUID()}`
      const path = tool && ['read_file', 'write_file', 'edit_file'].includes(call.name) && typeof args.path === 'string' ? args.path : undefined
      const writesFile = path && call.name !== 'read_file'
      const before = writesFile ? await observeFile(ctx.request.workspaceDir, path) : null
      if (tool?.needsWrite) await ctx.recordWrite?.(taskId, operationId, summary, 'started')
      ctx.signal.throwIfAborted()
      const result: { ok: boolean; content: string } = tool
        ? await tool.run(args, toolCtx).catch((error: unknown) => ({
          ok: false,
          content: error instanceof Error ? error.message : String(error),
        }))
        : call.name === ARTIFACT_READER.name
          ? readUpstreamArtifact(upstreamArtifacts, args.id, args.offset)
        : { ok: false, content: `这一步没有这个工具：${call.name}` }
      if (tool?.needsWrite) await ctx.recordWrite?.(taskId, operationId, summary, result.ok ? 'succeeded' : 'failed')

      ctx.registry.emit(ctx.runId, {
        type: 'tool.result',
        taskId,
        callId,
        ok: result.ok,
        summary: result.ok ? '完成' : '失败',
        detail: result.content.slice(0, 400),
        durationMs: Date.now() - startedAt,
      })

      const file = writesFile && result.ok ? await observeFile(ctx.request.workspaceDir, path) : null
      toolRuns.push({
        name: call.name, ok: result.ok, summary, path, before, file,
        command: call.name === 'run_command' && typeof args.command === 'string' ? args.command : undefined,
      })
      messages.push({ role: 'tool', toolCallId: callId, content: result.content.slice(0, MAX_TOOL_RESULT_CHARS) })
    }

    /* 这是最后一步：下一轮不会再来，必须让它在收口里把话说完 */
    if (step === NODE_MAX_STEPS - 1) exhausted = true
  }

  /* 收口：不给工具，只让它把已经做过的事写成交付。
     代价是一次调用；不做的代价是一整条流水线被误判成「没交付」。 */
  if (exhausted) {
    if (ctx.overBudget?.()) throw new BudgetExceeded()
    const remaining = ctx.remainingTokens?.(taskId)
    if (remaining !== undefined && remaining <= 0) throw new Error('节点 token 额度已用尽')
    messages.push({
      role: 'user',
      content: '工具步数用完了，不能再调用工具。用你已有的信息写出这一步的交付：'
        + '做了什么、依据是什么（文件 / 命令 / 输出）、结果如何。不要复述过程里的过场话，直接给结论。',
    })
    let closing = ''
    for await (const chunk of ctx.client.stream({
      baseUrl: ctx.provider.baseUrl,
      apiKey: ctx.apiKey,
      model: node.model ?? ctx.request.model,
      messages,
      temperature: NODE_TEMPERATURE,
      maxTokens: Math.min(node.maxOutputTokens ?? 4096, remaining ?? Infinity),
      signal: ctx.signal,
    })) {
      if (chunk.type === 'text') {
        closing += chunk.text
        ctx.registry.emit(ctx.runId, { type: 'text.delta', taskId, text: chunk.text })
      } else if (chunk.type === 'usage') {
        tokens += chunk.inputTokens + chunk.outputTokens
        ctx.spent.tokens += chunk.inputTokens + chunk.outputTokens
        ctx.addNodeTokens?.(taskId, chunk.inputTokens + chunk.outputTokens)
      }
    }
    if (closing.trim()) finalText = closing
  }

  return { text: finalText || seen, tokens, toolRuns }
}

function readUpstreamArtifact(artifacts: WorkflowArtifact[], id: unknown, offset: unknown) {
  if (id === undefined) {
    const start = Number.isSafeInteger(offset) ? Math.max(0, Number(offset)) : 0
    const page = artifacts.slice(start, start + 20)
    return { ok: true, content: page.map((item) => `${item.kind} ${item.id}`).join('\n')
      + (start + page.length < artifacts.length ? `\n下一页 offset=${start + page.length}` : '') }
  }
  const artifact = artifacts.find((item) => item.id === id)
  if (!artifact) return { ok: false, content: '当前任务没有获得这个版本的产物' }
  const start = Number.isSafeInteger(offset) ? Math.max(0, Number(offset)) : 0
  const end = start + 5400
  return { ok: true, content: artifact.content.slice(start, end) + (end < artifact.content.length ? `\n下一页 offset=${end}` : '') }
}

async function runNode(
  ctx: NodeContext,
  step: PlanStep,
  byId: Map<string, WorkflowRequest['blocks'][number]>,
  attempt = 1,
  rework?: string,
): Promise<NodeOutcome> {
  const block = byId.get(step.id)
  const taskId = `${step.id}@${step.round}`
  const startedAt = Date.now()

  if (!block) {
    return { nodeId: step.id, round: step.round, status: 'skipped', summary: '积木已删除', tokens: 0, ms: 0 }
  }
  const parent = block.parentId ? byId.get(block.parentId) : undefined
  const parentRound = parent && ctx.outputs.has(`${parent.id}@${step.round}`) ? step.round : 1
  const dispatcherId = parent ? `${parent.id}@${parentRound}` : ctx.runId
  let depth = 1
  for (let ancestor = parent; ancestor; ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined) depth++

  ctx.registry.emit(ctx.runId, {
    type: 'task.started',
    taskId,
    depth,
    title: `${block.label}${step.round > 1 ? ` · 第 ${step.round} 轮` : ''}${attempt > 1 ? ' · 重做' : ''}`,
    /* 画布上的节点都由根任务派发；deps 是执行依赖，两回事（见 ORCHESTRATION §6.1） */
    parentId: dispatcherId,
    dependsOn: step.deps,
  })

  /* 上游产出：按「本轮优先、没有就取第 1 轮」找，和 planFlow 的依赖解析保持一致 */
  const inputTaskIds = new Set<string>()
  const upstream = [...new Set([...step.deps, ...(parent ? [parent.id] : [])])]
    .map((id) => {
      const instance = ctx.outputs.has(`${id}@${step.round}`) ? `${id}@${step.round}` : `${id}@1`
      const text = ctx.outputs.get(instance)
      if (!text) return null
      inputTaskIds.add(instance)
      return { label: byId.get(id)?.label ?? id, text, refs: [...ctx.artifacts.values()].filter((item) => item.taskId === instance) }
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))

  /* 回环轮次要带上「上一轮被退回的意见」，否则第二轮会和第一轮一模一样 */
  const retryNote = step.retryFrom
    ? ctx.outputs.get(`${step.retryFrom}@${step.round - 1}`)
    : undefined

  const role = block.roleId ? ctx.roles.get(block.roleId) : undefined
  /* 节点能用工具时，提示词里要说明白 —— 否则它不知道可以自己去看 */
  const toolEnabled = block.kind === 'agent' || block.kind === 'review'
  const fullAccess = ctx.request.fullAccess && !block.readOnly
  const messages: ChatMessage[] = buildNodeMessages(ctx.request, block, role, upstream, retryNote, rework, toolEnabled, fullAccess)
  const upstreamArtifacts = [...ctx.artifacts.values()].filter((artifact) => inputTaskIds.has(artifact.taskId))
  if (upstreamArtifacts.length) {
    messages.push({
      role: 'user',
      content: '可用 read_workflow_artifact 读取所需的上游产物。省略 id 可分页列出允许读取的版本。',
    })
  }

  try {
    const allowed = toolEnabled
      ? builtinTools
        .filter((tool) => !tool.needsWrite || fullAccess)
        .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
      : []
    if (upstreamArtifacts.length) allowed.push(ARTIFACT_READER)

    let candidate = ctx.candidates.get(taskId)
    if (!candidate) {
      const { text, tokens, toolRuns } = await streamNode(ctx, taskId, messages, allowed, block, upstreamArtifacts)
      const evidence: Evidence[] = toolRuns.map((record) => ({
        kind: 'tool', result: record.ok ? 'pass' : 'fail', detail: scrub(record.summary),
      }))
      const artifacts = [artifactOf(ctx.request.workflowId, taskId, 'doc', scrub(text.trim()))]
      for (const item of toolRuns) {
        if (!item.ok || !item.path || !item.file || item.file.hash === item.before?.hash) continue
        const ref = artifactOf(ctx.request.workflowId, taskId, 'file', item.file.excerpt, `${item.path}:${item.file.hash}`)
        artifacts.push({ ...ref, path: item.path, hash: item.file.hash, content: `${item.path}\n${item.file.excerpt}` })
        const lines = diffLines(item.before?.excerpt ?? '', item.file.excerpt)
          .filter((line) => line.type !== 'same').map((line) => (line.type === 'add' ? '+ ' : '- ') + line.text).join('\n')
        artifacts.push(artifactOf(ctx.request.workflowId, taskId, 'diff', `${item.path}: ${item.before?.hash ?? '无原始快照'} → ${item.file.hash}\n${lines.slice(0, 8000)}`, item.path))
      }
      const lastFileChange = toolRuns.findLastIndex((item) => item.ok && item.file && item.file.hash !== item.before?.hash)
      for (const check of block.checks ?? []) {
        const records = toolRuns.filter((item) => check.kind === 'command' ? item.command === check.command : item.path === check.path)
        const last = records.at(-1)
        const staleCommand = check.kind === 'command' && last && toolRuns.indexOf(last) < lastFileChange
        const verified = last?.ok && (check.kind === 'command' ? !staleCommand : (last.file && last.file.hash !== records[0]?.before?.hash))
        evidence.push({
          kind: check.kind === 'command' ? 'test' : 'diff-review',
          result: verified ? 'pass' : last ? 'fail' : 'skipped',
          detail: `必验 · ${check.kind === 'command' ? check.command : check.path}：${verified ? '已核实' : staleCommand ? '最后一次改动后未重新执行' : last ? '未通过' : '缺少执行证据'}`,
        })
        if (check.kind === 'command' && last) {
          artifacts.push(artifactOf(ctx.request.workflowId, taskId, 'doc',
            scrub(`命令验证：${check.command}\n${verified ? '成功退出' : '执行失败'}\n${last.summary}`), check.command))
        }
      }
      candidate = { text, tokens, evidence, artifacts, paths: toolRuns.flatMap((item) => item.path ? [item.path] : []) }
      ctx.candidates.set(taskId, candidate)
      await ctx.checkpointAttempt?.()
    }
    const { text, tokens, evidence, artifacts } = candidate
    const toolEvidence = evidence.map((item) => ({ name: item.kind, ok: item.result === 'pass', summary: item.detail ?? '' }))

    /* 派发者验收：由另一次模型调用按标准逐条核，不再数字数 */
    const summaryText = text.trim()
    const workspaceEvidence = await locateWorkflowEvidence(ctx.request.workspaceDir, summaryText, [
      ...artifacts.flatMap((artifact) => artifact.path ? [artifact.path] : []),
      ...(block.checks ?? []).flatMap((check) => check.kind === 'changed' ? [check.path] : []),
      ...(candidate.paths ?? []),
    ])

    const latestFiles = new Map(artifacts.flatMap((artifact) => artifact.path ? [[artifact.path, artifact] as const] : []))
    const stale = [...latestFiles].find(([path, artifact]) => workspaceEvidence.some((file) =>
      file.path === scrub(path) && file.hash !== artifact.hash))?.[1]
    const missingEvidence = evidence.find((item) => item.detail?.startsWith('必验 ·') && item.result !== 'pass')
    if (summaryText.length < MIN_NODE_CHARS || missingEvidence || stale) {
      const verdict = {
        accepted: false,
        reason: missingEvidence?.detail ?? (stale ? `文件版本已变化或无法验证：${scrub(stale.path ?? '')}`
          : `产出只有 ${summaryText.length} 字，等于没有交付`),
        evidence: [] as string[],
        missing: '需要这一步的实际成果：做了什么、依据、结论',
      }
      ctx.recordAttempt?.({ taskId, attempt, executionId: ctx.runId, ...verdict })
      ctx.candidates.delete(taskId)
      if (attempt < 2) {
        ctx.registry.emit(ctx.runId, {
          type: 'task.note',
          taskId: ctx.runId,
          text: `验收：「${block.label}」产出过短，退回重做`,
        })
        return runNode(ctx, step, byId, attempt + 1, `${verdict.reason}。${verdict.missing}`)
      }
      return rejectNode(ctx, step, taskId, dispatcherId, verdict, startedAt, tokens)
    }

    const remaining = ctx.remainingTokens?.(taskId)
    if (remaining !== undefined && remaining <= 0) {
      if (ctx.overBudget?.()) throw new BudgetExceeded()
      throw new Error('节点 token 额度已用尽')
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
        dispatcher: parent ? [parent.label, parent.roleId && ctx.roles.get(parent.roleId)?.brief].filter(Boolean).join('。') : undefined,
        /* 把工具记录交给验收员：它才能发现「说测试通过、实际退出码 1」 */
        evidence: toolEvidence,
        workspaceEvidence,
        fullAccess,
      },
      ctx.signal,
      remaining === undefined ? undefined : Math.min(2048, remaining),
    )
    ctx.recordAttempt?.({
      taskId, attempt, executionId: ctx.runId, accepted: judged.accepted, reason: judged.reason, evidence: judged.evidence,
    })
    /* 验收本身也是一次模型调用：它花掉的 token 一样算进预算。
       以前这里写的是 += 0，注释说「不属于交付成本」—— 但预算是「这次运行总共花多少」，
       不记它就会在超出预算时才知道，诊断时又找不到钱花在哪。
       单独记 judgeTokens：实测验收能占到总用量三分之一，出问题时要能一眼看出来。 */
    if (judged.tokens) {
      ctx.spent.tokens += judged.tokens
      ctx.spent.judgeTokens += judged.tokens
      ctx.addNodeTokens?.(taskId, judged.tokens)
    }
    if (judged.unavailable) throw new Error('验收服务暂不可用，交付已保存，可继续验收')

    let rejection = judged
    if (judged.accepted && block.reviews?.length) {
      const version = versionOf(artifacts.map((artifact) => `${artifact.id}:${artifact.hash}`).join('\n'))
      const submitted = `${summaryText.slice(0, 2800)}\n\n产物版本 ${version}\n${artifacts
        .filter((artifact) => artifact.kind !== 'doc')
        .map((artifact) => artifact.content.slice(0, 800)).join('\n').slice(0, 2800)}`
      const reviews = await Promise.allSettled(block.reviews.map(async (review) => {
        const saved = ctx.reviews.findLast((item) => item.taskId === taskId && item.version === version
          && item.roleId === review.roleId && item.criterion === review.criterion && item.status !== 'unavailable')
        if (saved) return saved
        const reviewer = ctx.roles.get(review.roleId)
        if (ctx.overBudget?.()) throw new BudgetExceeded()
        const result = await judgeDelivery(ctx.client, ctx.provider, ctx.apiKey, ctx.request.model, {
          label: block.label, kind: 'review', goal: ctx.request.goal, text: submitted,
          dispatcher: [reviewer?.name, reviewer?.brief].filter(Boolean).join('。'), criterion: review.criterion, evidence: toolEvidence, workspaceEvidence,
        }, ctx.signal, 1024)
        const receipt = {
          taskId, roleId: review.roleId, criterion: review.criterion, version,
          status: result.unavailable ? 'unavailable' as const : result.accepted ? 'passed' as const : 'rejected' as const,
          reason: result.reason, tokens: result.tokens ?? 0,
        }
        ctx.spent.tokens += receipt.tokens
        ctx.spent.judgeTokens += receipt.tokens
        ctx.addNodeTokens?.(taskId, receipt.tokens)
        ctx.reviews.push(receipt)
        await ctx.checkpointAttempt?.()
        ctx.registry.emit(ctx.runId, { type: 'task.note', taskId,
          text: `${reviewer?.name ?? review.roleId} · ${review.criterion} · ${version.slice(0, 8)}：${receipt.reason}` })
        return receipt
      }))
      const settled = reviews.map((item) => {
        if (item.status === 'rejected') throw item.reason
        return item.value
      })
      if (settled.some((item) => item.status === 'unavailable')) throw new Error('专项审核服务暂不可用，交付和已完成回执已保存')
      const rejected = settled.filter((item) => item.status === 'rejected')
      if (rejected.length) rejection = { ...judged, accepted: false, reason: rejected.map((item) => `${item.criterion}：${item.reason}`).join('；') }
    }

    if (!rejection.accepted) ctx.candidates.delete(taskId)
    if (!rejection.accepted && attempt < 2) {
      ctx.registry.emit(ctx.runId, {
        type: 'task.note',
        taskId: ctx.runId,
        text: `验收：「${block.label}」退回重做 —— ${rejection.reason}`,
      })
      return runNode(ctx, step, byId, attempt + 1,
        `${rejection.reason}。请提交修订后的交付。`)
    }

    if (!rejection.accepted) {
      return rejectNode(ctx, step, taskId, dispatcherId, rejection, startedAt, tokens)
    }

    ctx.outputs.set(taskId, summaryText)
    ctx.candidates.delete(taskId)
    for (const artifact of artifacts) ctx.artifacts.set(artifact.id, artifact)

    if (!ctx.request.blocks.some((item) => item.parentId === block.id)) ctx.registry.emit(ctx.runId, {
      type: 'task.returned',
      taskId,
      /* 交回派发者：不是「发出去就算完」，要带验收结论与依据 */
      to: dispatcherId,
      verdict: { accepted: true, reason: judged.reason },
      result: {
        taskId,
        status: 'done',
        summary: summaryText.slice(0, 400),
        artifacts: artifacts.map(({ content: _content, taskId: _taskId, ...ref }) => ref),
        evidence: [
          ...judged.evidence.map((detail) => ({ kind: 'citation' as const, result: 'pass' as const, detail })),
          /* 节点自己读过的文件、搜过的代码：这是「看过事实」的凭据，比模型自述可靠 */
          ...evidence,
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
  taskId: string,
  dispatcherId: string,
  verdict: { accepted: boolean; reason: string; evidence: string[]; missing?: string },
  startedAt: number,
  tokens: number,
): NodeOutcome {
  ctx.registry.emit(ctx.runId, {
    type: 'task.returned',
    taskId,
    to: dispatcherId,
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
  block: { id: string; kind: string; label: string; instruction?: string },
  role: WorkflowSeat | undefined,
  upstream: WorkflowBriefInput[],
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
    block.instruction ? `本节点任务要求：${block.instruction}` : '',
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
    parts.push('上游产出简报：', workflowHandoffBrief(upstream), '')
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
