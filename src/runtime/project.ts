import type { Entry, TraceItem } from '../data'
import type { RunEvent } from '../../shared/contracts'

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

function patchTrace(entry: Entry, id: string, patch: (item: TraceItem) => TraceItem): Entry {
  return { ...entry, trace: (entry.trace ?? []).map((item) => (item.id === id ? patch(item) : item)) }
}

export function applyEvent(entry: Entry, event: RunEvent): Entry {
  switch (event.type) {
    case 'tool.call':
      /* 用 callId 当行 id，后面的 tool.result 才能补耗时与结果 */
      return withTrace(entry, {
        id: event.callId,
        kind: 'progress',
        text: event.text ?? [event.tool, event.target].filter(Boolean).join('：'),
        detail: event.detail,
        command: event.command,
        files: event.files,
      })

    case 'tool.result':
      return patchTrace(entry, event.callId, (item) => ({
        ...item,
        duration: event.durationMs ?? item.duration,
        detail: event.ok ? (event.detail ?? item.detail) : `${event.summary}${event.detail ? ` · ${event.detail}` : ''}`,
      }))

    case 'approval.requested':
      return {
        ...entry,
        approval: { id: event.approvalId, command: event.command, reason: event.reason, level: event.level },
      }

    case 'task.note':
      return withTrace(entry, { id: nextId(), kind: 'note', text: event.text })

    case 'context.compacted':
      return withTrace(entry, {
        id: nextId(),
        kind: 'progress',
        text: `压缩上下文，丢弃 ${event.dropped} 条`,
        detail: event.summary,
      })

    case 'text.delta':
      return { ...entry, text: (entry.text ?? '') + event.text }

    /* 服务端核出正文里有不存在的图片地址，整段换成修正后的版本 */
    case 'text.replace':
      return { ...entry, text: event.text }

    /* 模型提议开会/开工：挂到消息上，等用户点确认 */
    case 'session.proposed':
      return { ...entry, proposal: event.proposal }

    /**
     * 检测到「这套步骤值得做成技能」。
     *
     * 挂成卡片而不是一行提示：这是一次「要不要留下」的决定，
     * 埋进 trace 里用户根本不会展开看。点确认后仍由模型写代码，界面不碰文件。
     */
    case 'skill.proposed':
      return { ...entry, skillProposal: event.proposal }

    /* 用户说了「记住：…」，已经写进去了。这条要留痕，否则用户不知道记住了什么 */
    case 'memory.remembered':
      return withTrace(entry, {
        id: nextId(),
        kind: 'note',
        text: `已记住（${event.kind === 'profile' ? '长期偏好' : '项目事实'}）：${event.text}`
          + (event.superseded ? `（旧说法「${event.superseded}」已失效）` : ''),
      })

    /* 提炼出的候选：逐条确认，不自动入库 */
    case 'memory.proposed':
      return { ...entry, memoryProposal: { items: event.items.map((item) => ({ text: item.text })) } }

    case 'run.finished': {
      /* 终态只认这一个事件，且只收尾一次 */
      if (!entry.running) return entry
      const spent = entry.startedAt ? Date.now() - entry.startedAt : 0
      const outcome = event.outcome
      const tail = outcome.type === 'success'
        ? outcome.result.summary
        : outcome.type === 'interrupt'
          ? (outcome.interrupts[0] ? `需要你确认：${outcome.interrupts[0].text}` : '等待你确认。')
          : outcome.type === 'cancelled'
            ? '已停止。已经跑完的步骤留在上面。'
            : `运行失败：${outcome.message}`
      /* 失败原因必须露出来。之前只在没有正文时才写原因，
         结果「写了文件但撞到步数上限」这种半成功，界面上只剩「失败」两个字 */
      const note = outcome.type === 'failed'
        ? `\n\n> 运行中止：${outcome.message}`
        : ''
      return {
        ...entry,
        running: false,
        stopped: outcome.type === 'cancelled',
        failed: outcome.type === 'failed',
        elapsed: spent,
        ms: spent,
        text: entry.text ? `${entry.text}${note}` : (note.trim() || tail),
      }
    }

    default:
      return entry
  }
}
