import type { RunEvent } from '../../shared/contracts'
import type { FlowState } from '../FlowView'

/**
 * 工作流事件 → 画布状态。
 *
 * 节点用 `节点@轮次` 标识，但画布上的积木只认节点 id ——
 * 同一个积木的第二轮要重新点亮，而不是当成另一块。
 */
export function applyWorkflowEvent(state: FlowState, event: RunEvent): FlowState {
  switch (event.type) {
    case 'task.started': {
      /* depth 0 是整条工作流，只有 depth 1 才是画布上的节点 */
      if (event.depth !== 1) return { ...state, running: true }
      const nodeId = nodeOf(event.taskId)
      return {
        ...state,
        running: true,
        activeIds: [...new Set([...state.activeIds, nodeId])],
        doneIds: state.doneIds.filter((id) => id !== nodeId),
        progress: event.title,
      }
    }

    case 'text.delta': {
      const key = event.taskId
      if (!key.includes('@')) return state
      const previous = state.outputs[key] ?? ''
      return { ...state, outputs: { ...state.outputs, [key]: previous + event.text } }
    }

    case 'text.replace': {
      const key = event.taskId
      if (!key.includes('@')) return state
      return { ...state, outputs: { ...state.outputs, [key]: event.text } }
    }

    /* 节点内部的工具调用：留在日志里，用户才知道它不是在凭空写字 */
    case 'tool.call': {
      if (!event.taskId.includes('@')) return state
      return {
        ...state,
        log: [...state.log, {
          key: event.callId,
          text: event.text ?? `${event.tool}${event.target ? ` ${event.target}` : ''}`,
          kind: 'agent',
          nodeId: nodeOf(event.taskId),
          tool: true,
        }],
      }
    }

    case 'tool.result': {
      const index = state.log.findIndex((item) => item.key === event.callId)
      if (index < 0) return state
      const next = [...state.log]
      const cost = event.durationMs && event.durationMs > 400 ? ` · ${(event.durationMs / 1000).toFixed(1)}s` : ''
      next[index] = {
        ...next[index],
        text: `${next[index].text}${event.ok ? cost : ` · 失败：${event.summary}`}`,
      }
      return { ...state, log: next }
    }

    case 'task.returned': {
      const nodeId = nodeOf(event.taskId)
      return {
        ...state,
        activeIds: state.activeIds.filter((id) => id !== nodeId),
        doneIds: [...new Set([...state.doneIds, nodeId])],
        outputs: { ...state.outputs, [event.taskId]: event.result.summary },
        log: [...state.log, {
          key: `${event.taskId}-${state.log.length}`,
          text: `${labelOf(state, event.taskId)}：${event.result.summary.slice(0, 80).replace(/\n/g, ' ')}`,
          kind: 'agent',
          round: Number(event.taskId.split('@')[1] ?? 1),
          nodeId,
          full: state.outputs[event.taskId] ?? event.result.summary,
        }],
      }
    }

    case 'task.note': {
      /* 波次提示与「派发者验收：收到 N/N 份交付」都走这里。
         单列一条回执，用户才看得见交付有没有被收下 */
      return {
        ...state,
        log: [...state.log, {
          key: `note-${state.log.length}`,
          text: event.text,
          kind: 'agent',
          receipt: event.text.includes('验收'),
        }],
      }
    }

    case 'task.blocked': {
      const nodeId = nodeOf(event.taskId)
      return {
        ...state,
        activeIds: state.activeIds.filter((id) => id !== nodeId),
        progress: `等待你回答：${event.question.text}`,
      }
    }
    case 'task.skipped': {
      const nodeId = nodeOf(event.taskId)
      return { ...state, skippedIds: [...new Set([...(state.skippedIds ?? []), nodeId])] }
    }

    case 'run.finished': {
      const outcome = event.outcome
      const progress = outcome.type === 'cancelled' ? '已停止'
        : outcome.type === 'failed' ? `失败：${outcome.message}`
          : outcome.type === 'interrupt' ? '等待人工决策'
          : '执行完成'
      return {
        ...state,
        running: false,
        activeIds: [],
        progress,
        log: outcome.type === 'success' && outcome.result.summary
          ? [...state.log, { key: `final-${state.log.length}`, text: outcome.result.summary, kind: 'output' }]
          : state.log,
      }
    }

    default:
      return state
  }
}

const nodeOf = (taskId: string) => taskId.split('@')[0]

/** `b-xxx@2` → 画布上那块积木的名字；找不到就退回 id */
function labelOf(state: FlowState, taskId: string): string {
  const [id, round] = taskId.split('@')
  const label = state.blocks.find((block) => block.id === id)?.label ?? id
  return round && Number(round) > 1 ? `${label}（第 ${round} 轮）` : label
}
