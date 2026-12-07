import type { Entry, TraceItem } from '../data'
import type { RunEvent } from './contracts'

/**
 * 事件 → 界面的投影层。
 *
 * 这里是 runtime 与 UI 的唯一接触面：界面不再知道「定时器」或「模型 chunk」，
 * 只把 RunEvent 折进 Entry。以后加层级、加节点，改的是这里，不是 ChatView。
 */

let seq = 0
const nextId = () => `t-${Date.now().toString(36)}-${seq++}`

function withTrace(entry: Entry, item: TraceItem): Entry {
  return { ...entry, trace: [...(entry.trace ?? []), item] }
}

export function applyEvent(entry: Entry, event: RunEvent): Entry {
  switch (event.type) {
    case 'tool.call':
      return withTrace(entry, {
        id: nextId(),
        kind: 'progress',
        text: event.text ?? [event.tool, event.target].filter(Boolean).join('：'),
        detail: event.detail,
        command: event.command,
        files: event.files,
        duration: event.durationMs,
      })

    case 'task.note':
      return withTrace(entry, { id: nextId(), kind: 'note', text: event.text })

    case 'text.delta':
      return { ...entry, text: (entry.text ?? '') + event.text }

    case 'run.finished': {
      /* 已经停止的条目不再被收尾事件改写，否则「已停止」会被覆盖成成功 */
      if (!entry.running) return entry
      const spent = entry.startedAt ? Date.now() - entry.startedAt : 0
      return {
        ...entry,
        running: false,
        stopped: false,
        elapsed: spent,
        ms: spent,
        text: entry.text || event.root.summary,
      }
    }

    case 'run.failed':
      if (!entry.running) return entry
      return {
        ...entry,
        running: false,
        stopped: false,
        text: entry.text || `运行失败：${event.message}`,
      }

    default:
      return entry
  }
}
