import type { SseFrame, WorkflowArtifact, WorkflowDecision, WorkflowGate, WorkflowRequest, WorkflowRevision } from '../../shared/protocol'
import type { RunOutcome } from '../../shared/contracts'
import { readSseFrames } from './transport'

/**
 * 工作流客户端。和对话共用同一套 SSE 解析 ——
 * 工作流的一次执行就是一个 run，事件按 `taskId`（`节点@轮次`）区分。
 */
export type WorkflowCheckpointView = {
  runId: string
  activeRunId: string
  status: string
  done: number
  at: number
  tokens?: number
  budget?: number
  outputs?: Record<string, string>
  skippedIds?: string[]
  pendingWrites?: Record<string, string[]>
  gate?: WorkflowGate
  revisionProposal?: WorkflowRevision
  revision?: number
  terminal?: RunOutcome
  workspaceId?: string
  source?: WorkflowRequest['source']
  plan?: Pick<WorkflowRequest, 'blocks' | 'edges' | 'startId' | 'goal' | 'rounds'>
  reviews?: { taskId: string; roleId: string; criterion: string; version: string; status: string; reason: string; tokens: number }[]
  artifacts?: Omit<WorkflowArtifact, 'content'>[]
}

export type WorkflowClient = {
  start(request: WorkflowRequest): Promise<{ runId: string }>
  events(runId: string, from: number, signal: AbortSignal, onGap?: () => Promise<void>): AsyncIterable<SseFrame>
  cancel(runId: string): Promise<void>
  decide(workflowId: string, gateId: string, decision: WorkflowDecision): Promise<{ runId: string; status: string }>
  artifact(workflowId: string, id: string): Promise<WorkflowArtifact>
  /** 检查点状态：status 不是 done 就能续跑 */
  checkpoint(workflowId: string): Promise<WorkflowCheckpointView>
  /** 从检查点继续：新开一条 run，只跑剩下的节点 */
  resume(workflowId: string, maxTokens?: number, reviewedAt?: number): Promise<{ runId: string; resumedFrom: string; done: number }>
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) {
    reject(new Error('aborted'))
    return
  }
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  const onAbort = () => {
    clearTimeout(timer)
    reject(new Error('aborted'))
  }
  signal.addEventListener('abort', onAbort, { once: true })
})

export function createWorkflowClient(base = ''): WorkflowClient {
  async function json<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${base}${path}`, init)
    const body = await response.json()
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
    return body as T
  }
  return {
    decide(workflowId, gateId, decision) {
      return json(`/api/workflows/${encodeURIComponent(workflowId)}/decide`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gateId, decision }),
      })
    },
    artifact(workflowId, id) {
      return json(`/api/workflows/${encodeURIComponent(workflowId)}/artifacts/${encodeURIComponent(id)}`)
    },
    async start(request) {
      const response = await fetch(`${base}/api/workflows`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
      })
      const text = await response.text()
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
      if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`)
      return { runId: String(body.runId) }
    },

    async *events(runId, from, signal, onGap) {
      let cursor = from
      let attempt = 0

      while (!signal.aborted) {
        try {
          for await (const frame of readSseFrames(
            `${base}/api/runs/${encodeURIComponent(runId)}/events?from=${cursor}`,
            signal,
          )) {
            if (frame.event.seq <= cursor) continue
            if (frame.event.seq > cursor + 1) await onGap?.()
            cursor = frame.event.seq
            attempt = 0
            yield frame
            if (frame.kind === 'run' && frame.event.type === 'run.finished') return
          }
          throw new Error('工作流事件流在终态前关闭')
        } catch (error) {
          if (signal.aborted) return
          attempt += 1
          if (attempt > 3) throw error
          await sleep(300 * attempt, signal)
        }
      }
    },

    async cancel(runId) {
      const response = await fetch(`${base}/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
    },

    async checkpoint(workflowId) {
      const response = await fetch(`${base}/api/workflows/${encodeURIComponent(workflowId)}/checkpoint`)
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`)
      return body as unknown as WorkflowCheckpointView
    },

    async resume(workflowId, maxTokens, reviewedAt) {
      const response = await fetch(`${base}/api/workflows/${encodeURIComponent(workflowId)}/resume`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        /* 传了额度就是「再给一份」，服务端据此重置本轮用量（见 ORCHESTRATION §5） */
        body: JSON.stringify({ budget: maxTokens ? { maxTokens } : undefined, reviewedAt }),
      })
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`)
      return {
        runId: String(body.runId),
        resumedFrom: String(body.resumedFrom ?? workflowId),
        done: Number(body.done ?? 0),
      }
    },
  }
}
