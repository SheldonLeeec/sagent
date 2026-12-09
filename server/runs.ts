import type { Question, RunEvent, RunOutcome, TaskResult } from '../shared/contracts.ts'
import type { SseFrame } from '../shared/protocol.ts'

/**
 * 服务端 run 注册表。
 *
 * 三条不变量（对应 ORCHESTRATION 2.1 与 ROADMAP 第 5 节）：
 * 1. **每个 run 有且只有一个终态**，终态之后不再产生任何事件；
 * 2. `seq` 在单个 run 内从 1 单调递增，SSE 的 `id:` 直接用它；
 * 3. 订阅可以带游标补放，补完再切实时，切换点按 seq 去重。
 *
 * 事件先落内存环形缓冲，再广播给订阅者 —— 落盘留给下一步的 checkpoint。
 */

export type RunStatus = 'running' | 'waiting_input' | 'done' | 'failed' | 'cancelled'

export type StoredEvent = { seq: number; frame: SseFrame }

export type RunSnapshot = {
  runId: string
  status: RunStatus
  startedAt: number
  endedAt?: number
  lastSeq: number
  outcome?: RunOutcome
}

type Subscriber = (frame: SseFrame) => void

type Run = {
  id: string
  status: RunStatus
  startedAt: number
  endedAt?: number
  lastSeq: number
  events: StoredEvent[]
  outcome?: RunOutcome
  subscribers: Set<Subscriber>
  controller: AbortController
}

const MAX_EVENTS = 2000

export type FinishHook = (info: {
  runId: string
  status: RunStatus
  startedAt: number
  endedAt: number
  outcome: RunOutcome
}) => void

/**
 * @param options.onFinish 终态回调。服务端用它把结果落盘（刷新/重启后能查），
 *   测试不传就什么都不做。
 */
export function createRunRegistry(options: { onFinish?: FinishHook } = {}) {
  const runs = new Map<string, Run>()
  /* 等用户点「允许」的命令：超时按拒绝处理，避免 run 永远挂着 */
  const approvals = new Map<string, { resolve: (allow: boolean) => void; timer: ReturnType<typeof setTimeout> }>()

  const get = (id: string): Run | undefined => runs.get(id)

  const create = (id: string): Run => {
    const run: Run = {
      id,
      status: 'running',
      startedAt: Date.now(),
      lastSeq: 0,
      events: [],
      subscribers: new Set(),
      controller: new AbortController(),
    }
    runs.set(id, run)
    return run
  }

  /** 广播一条事件。终态之后一律丢弃 —— 保证「一个 run 只有一个终态」。 */
  const emit = (id: string, event: RunEvent) => {
    const run = runs.get(id)
    if (!run) return
    if (run.status !== 'running' && run.status !== 'waiting_input') return

    run.lastSeq += 1
    const frame: SseFrame = { kind: 'run', event: { seq: run.lastSeq, ts: Date.now(), runId: id, ...event } }
    run.events.push({ seq: run.lastSeq, frame })
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS)

    run.subscribers.forEach((send) => send(frame))
  }

  /**
   * 发起一次审批：发事件、挂起等待。
   * 没有界面订阅时也会超时拒绝 —— 工作流节点拿不到用户确认，就不能跑危险命令。
   */
  const requestApproval = (
    id: string,
    input: { command: string; level?: string; reason: string; timeoutMs?: number },
  ): Promise<boolean> => {
    const approvalId = `ap-${Math.random().toString(36).slice(2, 10)}`
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        approvals.delete(approvalId)
        resolve(false)
      }, input.timeoutMs ?? (Number(process.env.SAGENT_APPROVAL_TIMEOUT_MS) || 120_000))
      approvals.set(approvalId, { resolve, timer })
      emit(id, {
        type: 'approval.requested',
        taskId: id,
        approvalId,
        command: input.command,
        level: input.level ?? 'danger',
        reason: input.reason,
      })
    })
  }

  /** 用户点了允许/拒绝；返回 false 表示这个审批已过期或不存在 */
  const resolveApproval = (approvalId: string, allow: boolean): boolean => {
    const pending = approvals.get(approvalId)
    if (!pending) return false
    clearTimeout(pending.timer)
    approvals.delete(approvalId)
    pending.resolve(allow)
    return true
  }

  /** 收尾：写终态、广播、清订阅。重复调用无副作用。 */
  const finish = (id: string, outcome: RunOutcome) => {
    const run = runs.get(id)
    if (!run || run.status !== 'running' && run.status !== 'waiting_input') return

    run.outcome = outcome
    run.status = outcome.type === 'success' ? 'done'
      : outcome.type === 'interrupt' ? 'waiting_input'
        : outcome.type === 'cancelled' ? 'cancelled'
          : 'failed'
    run.endedAt = Date.now()

    run.lastSeq += 1
    const frame: SseFrame = {
      kind: 'run',
      event: { seq: run.lastSeq, ts: Date.now(), runId: id, type: 'run.finished', outcome },
    }
    run.events.push({ seq: run.lastSeq, frame })
    run.subscribers.forEach((send) => send(frame))
    run.subscribers.clear()

    /* 落盘放在广播之后：先让界面拿到终态，再写文件 */
    try {
      options.onFinish?.({
        runId: id,
        status: run.status,
        startedAt: run.startedAt,
        endedAt: run.endedAt ?? Date.now(),
        outcome,
      })
    } catch {
      /* 回调失败不影响终态 */
    }
  }

  const fail = (id: string, code: 'auth' | 'rate_limit' | 'context_overflow' | 'timeout' | 'upstream' | 'cancelled' | 'internal', message: string) => {
    finish(id, { type: 'failed', code, message })
  }

  const cancel = (id: string) => {
    const run = runs.get(id)
    if (!run) return
    run.controller.abort()
    finish(id, { type: 'cancelled', reason: '用户停止' })
  }

  /** 订阅：先补放 `from` 之后的历史，再挂实时。返回取消订阅函数。 */
  const subscribe = (id: string, from: number, send: Subscriber): (() => void) => {
    const run = runs.get(id)
    if (!run) return () => {}

    for (const item of run.events) {
      if (item.seq > from) send(item.frame)
    }

    if (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled') {
      return () => {}
    }

    run.subscribers.add(send)
    return () => run.subscribers.delete(send)
  }

  const snapshot = (id: string): RunSnapshot | undefined => {
    const run = runs.get(id)
    if (!run) return undefined
    return {
      runId: run.id,
      status: run.status,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      lastSeq: run.lastSeq,
      outcome: run.outcome,
    }
  }

  /** 进程内清理：只留最近 50 个已结束的 run，避免长跑之后内存涨上去 */
  const prune = () => {
    const finished = [...runs.values()].filter((run) => run.status !== 'running' && run.status !== 'waiting_input')
    finished
      .sort((left, right) => (left.endedAt ?? 0) - (right.endedAt ?? 0))
      .slice(0, Math.max(0, finished.length - 50))
      .forEach((run) => runs.delete(run.id))
  }

  return { create, get, emit, finish, fail, cancel, subscribe, snapshot, prune, requestApproval, resolveApproval }
}

export type RunRegistry = ReturnType<typeof createRunRegistry>

/** 把模型错误码映射成 run 的失败码，两套词汇保持一致 */
export function toFailureCode(code: string): 'auth' | 'rate_limit' | 'context_overflow' | 'timeout' | 'upstream' | 'cancelled' | 'internal' {
  switch (code) {
    case 'auth':
    case 'rate_limit':
    case 'context_overflow':
    case 'timeout':
    case 'upstream':
    case 'cancelled':
      return code
    default:
      return 'internal'
  }
}

export type { Question, TaskResult }
