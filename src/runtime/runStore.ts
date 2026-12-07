import type { AgentAdapter, RunEvent, TaskSpec } from '../../shared/contracts'

export type RunSink = { onEvent: (event: RunEvent) => void }

/**
 * 管住所有在跑的 run：启动、取消、卸载时统一收尾。
 * 不碰 React，也不碰 DOM —— App 只负责把事件投影到界面上。
 */
export function createRunStore(adapter: AgentAdapter) {
  const active = new Map<string, AbortController>()

  const start = (spec: TaskSpec, sink: RunSink): string => {
    const controller = new AbortController()
    active.set(spec.id, controller)

    void adapter
      .run(spec, sink.onEvent, controller.signal)
      .then((result) => {
        /* 已经取消的 run 不再收尾：界面那边已经标成「已停止」了 */
        if (controller.signal.aborted) return
        sink.onEvent({ type: 'run.finished', outcome: { type: 'success', result } })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        sink.onEvent({
          type: 'run.failed',
          taskId: spec.id,
          message: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => {
        if (active.get(spec.id) === controller) active.delete(spec.id)
      })

    return spec.id
  }

  const stop = (taskId: string) => {
    active.get(taskId)?.abort()
    active.delete(taskId)
  }

  const stopAll = () => {
    active.forEach((controller) => controller.abort())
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
