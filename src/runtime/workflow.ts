import type { SseFrame, WorkflowRequest } from '../../shared/protocol'
import { readSseFrames } from './transport'

/**
 * 工作流客户端。和对话共用同一套 SSE 解析 ——
 * 工作流的一次执行就是一个 run，事件按 `taskId`（`节点@轮次`）区分。
 */
export type WorkflowClient = {
  start(request: WorkflowRequest): Promise<{ runId: string }>
  events(runId: string, from: number, signal: AbortSignal): AsyncIterable<SseFrame>
  cancel(runId: string): Promise<void>
  /** 检查点状态：status 不是 done 就能续跑 */
  checkpoint(workflowId: string): Promise<{ runId: string; status: string; done: number; tokens?: number; budget?: number }>
  /** 从检查点继续：新开一条 run，只跑剩下的节点 */
  resume(workflowId: string, maxTokens?: number): Promise<{ runId: string; resumedFrom: string; done: number }>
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
  return {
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

    async *events(runId, from, signal) {
      let cursor = from
      let attempt = 0

      while (!signal.aborted) {
        try {
          for await (const frame of readSseFrames(
            `${base}/api/runs/${encodeURIComponent(runId)}/events?from=${cursor}`,
            signal,
          )) {
            cursor = Math.max(cursor, frame.event.seq)
            attempt = 0
            yield frame
          }
          return
        } catch (error) {
          if (signal.aborted) return
          attempt += 1
          if (attempt > 3) throw error
          await sleep(300 * attempt, signal)
        }
      }
    },

    async cancel(runId) {
      await fetch(`${base}/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }).catch(() => {})
    },

    async checkpoint(workflowId) {
      const response = await fetch(`${base}/api/workflows/${encodeURIComponent(workflowId)}/checkpoint`)
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`)
      return {
        runId: String(body.runId),
        status: String(body.status),
        done: Number(body.done ?? 0),
      }
    },

    async resume(workflowId, maxTokens) {
      const response = await fetch(`${base}/api/workflows/${encodeURIComponent(workflowId)}/resume`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        /* 传了额度就是「再给一份」，服务端据此重置本轮用量（见 ORCHESTRATION §5） */
        body: JSON.stringify(maxTokens ? { budget: { maxTokens } } : {}),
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
