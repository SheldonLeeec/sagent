import type { AgentAdapter, RunEvent, RunOutcome, TaskSpec } from '../../shared/contracts'

export type RunSink = { onEvent: (event: RunEvent) => void }

type Active = {
  controller: AbortController
  /** 终态出口：保证一个 run 只发一次 run.finished */
  finish: (outcome: RunOutcome) => void
}

/**
 * 管住所有在跑的 run：启动、取消、卸载时统一收尾。
 * 不碰 React，也不碰 DOM —— App 只负责把事件投影到界面上。
 *
 * 不变量：**每个 run 有且只有一个终态**。取消与失败也走 run.finished，
 * 不再另发 run.failed，否则重新订阅的客户端可能一个终态都收不到。
 */
export function createRunStore(adapter: AgentAdapter) {
  const active = new Map<string, Active>()

  const start = (spec: TaskSpec, sink: RunSink): string => {
    const controller = new AbortController()
    let settled = false

    const finish = (outcome: RunOutcome) => {
      if (settled) return
      settled = true
      sink.onEvent({ type: 'run.finished', outcome })
    }

    active.set(spec.id, { controller, finish })

    void adapter
      .run(spec, sink.onEvent, controller.signal)
      .then((result) => finish({ type: 'success', result }))
      .catch((error: unknown) => {
        finish({
          type: 'failed',
          code: 'internal',
          message: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => {
        if (active.get(spec.id)?.controller === controller) active.delete(spec.id)
      })

    return spec.id
  }

  const stop = (taskId: string) => {
    const entry = active.get(taskId)
    if (!entry) return
    /* 先发终态再 abort：适配器就算不响应信号，客户端也一定能收到收尾 */
    entry.finish({ type: 'cancelled' })
    entry.controller.abort()
    active.delete(taskId)
  }

  const stopAll = () => {
    active.forEach((entry) => {
      entry.finish({ type: 'cancelled' })
      entry.controller.abort()
    })
    active.clear()
  }

  return {
    adapter,
    start,
    stop,
    stopAll,
    isRunning: (taskId: string) => active.has(taskId),
    runningIds: () => [...active.keys()],
  }
}

export type RunStore = ReturnType<typeof createRunStore>
