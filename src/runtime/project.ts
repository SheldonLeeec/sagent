import type { Entry, Part, TraceItem } from '../data'
import type { RunEvent } from '../../shared/contracts'

/**
 * 事件 → 界面的投影层。
 *
 * 这里是 runtime 与 UI 的唯一接触面：界面不再知道「定时器」或「模型 chunk」，
 * 只把 RunEvent 折进 Entry。以后加层级、加节点，改的是这里，不是 ChatView。
 *
 * 关键约定：正文不再是一个越拼越长的字符串，而是按事件顺序排列的 parts。
 * 模型和工具是交替说话的，只有保序才能把「过程」和「结论」分开。
 */

let seq = 0
const nextId = () => `t-${Date.now().toString(36)}-${seq++}`

function withTrace(entry: Entry, item: TraceItem): Entry {
  return { ...entry, trace: [...(entry.trace ?? []), item] }
}

function patchTrace(entry: Entry, id: string, patch: (item: TraceItem) => TraceItem): Entry {
  return { ...entry, trace: (entry.trace ?? []).map((item) => (item.id === id ? patch(item) : item)) }
}

/** parts 里所有正文片段拼起来：运行中给流式正文用，等价于旧版的 entry.text */
function textOf(parts: Part[]): string {
  return parts
    .map((part) => {
      if (part.kind === 'answer') return part.text
      /* 被打回、被替代的草稿不进正文 —— 否则运行中会把旧答案和过程话术混在一起显示 */
      if (part.kind === 'text') return part.retracted || part.superseded ? '' : part.text
      return ''
    })
    .join('')
}

/** 末尾是同一轮的 text 片段就接着写，否则新起一段（跨轮/工具打断都会断开） */
function appendText(parts: Part[], text: string, round?: number): Part[] {
  const last = parts[parts.length - 1]
  if (last && last.kind === 'text' && last.round === round) {
    return [...parts.slice(0, -1), { ...last, text: last.text + text }]
  }
  return [...parts, { kind: 'text', id: nextId(), text, round }]
}

/**
 * 把一段正文按「产物围栏」切开，保持原有顺序。
 *
 * 为什么必须切开：产物和文字在同一段 markdown 里，而 `text.retract` 是按整段撤回的。
 * 一句数字没证据被打回，整块产物就跟着消失 —— 而模型重写时往往不再带产物，
 * 用户永远看不到那个已经画出来的模型（2026-12-11 实测：月食交互模型被折叠）。
 *
 * 规则：**产物是已经渲染出来的成果，不随文字撤回。**
 */
const ARTIFACT_BLOCK = /^:::(?:artifact|canvas|viz|figure|widget)\b[\s\S]*?\n:::[ \t]*(?=\n|$)/gm

function sliceArtifacts(text: string): { text: string; keep: boolean }[] {
  const out: { text: string; keep: boolean }[] = []
  let last = 0
  ARTIFACT_BLOCK.lastIndex = 0
  for (let match = ARTIFACT_BLOCK.exec(text); match; match = ARTIFACT_BLOCK.exec(text)) {
    if (match.index > last) out.push({ text: text.slice(last, match.index), keep: false })
    out.push({ text: match[0], keep: true })
    last = match.index + match[0].length
  }
  if (last < text.length) out.push({ text: text.slice(last), keep: false })
  return out.filter((piece) => piece.text.trim())
}

/** 含产物围栏的正文：里面有一块不能折的东西 */
const hasArtifact = (text: string): boolean => /^:::(?:artifact|canvas|viz|figure|widget)\b/m.test(text)

/** 最后一段正文的下标：注意末尾可能是 tool/note（收尾时服务端会先补几条节点） */
function lastTextIndex(parts: Part[]): number {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const kind = parts[index].kind
    if (kind === 'text' || kind === 'answer') return index
  }
  return -1
}

/** 整段替换：服务端发来的始终是「最后一轮」的完整正文（图片修正时用） */
function replaceLastText(parts: Part[], text: string): Part[] {
  const index = lastTextIndex(parts)
  if (index < 0) return [...parts, { kind: 'text', id: nextId(), text }]
  return [...parts.slice(0, index), { ...parts[index], text } as Part, ...parts.slice(index + 1)]
}

function appendPart(entry: Entry, part: Part): Entry {
  return { ...entry, parts: [...(entry.parts ?? []), part] }
}

/**
 * 收尾定案：把最后一段正文标成结论。
 *
 * 没有这一步，过程话术和结论永远是同一堆文字 —— 用户得自己从里面找答案。
 * 定案后：answer 常显，前面的 text/tool/note 折叠。
 *
 * 关键：不能只看数组末尾。收尾时服务端会先发几条 task.note（临时文件、改动统计），
 * 末尾往往不是文字。只看末尾就会新加一个 answer，把结论原文留在过程区，
 * 造成「自言自语又出现在交付里」。所以要从后往前找第一段正文。
 */
function settleAnswer(parts: Part[], answerText: string): Part[] {
  const index = lastTextIndex(parts)
  if (index < 0) return [...parts, { kind: 'answer', id: nextId(), text: answerText }]

  const target = parts[index]
  /* 只有 text 带 round；answer 是自己刚造出来的，不带 */
  const answerRound = target.kind === 'text' ? target.round : undefined
  /**
   * 这一轮被打回过吗（存在 retracted 草稿）。
   *
   * 只有被打回过的会话才动更早轮次的正文 —— 那时它们已经被重写替代，
   * 是「过程」。没被打回的会话保持原位常显（中间轮次的长文就是成果，不能折）。
   */
  const rewritten = parts.some((part) => part.kind === 'text' && part.retracted)

  return parts.flatMap((part, at): Part[] => {
    if (at === index) return [{ kind: 'answer', id: part.id, text: answerText }]
    if (part.kind !== 'text') return [part]

    const supersededNow = rewritten
      && !part.retracted
      && part.round !== undefined
      && answerRound !== undefined
      && part.round < answerRound

    /**
     * 含产物的段要拆开：产物是已经渲染出来的成果，不跟着文字走。
     * 两种情形都兜住 —— 刚被撤回的（retracted），和定案时发现的过渡话（superseded）。
     */
    if (hasArtifact(part.text) && (part.retracted || supersededNow)) {
      return sliceArtifacts(part.text).map((piece): Part => (
        piece.keep
          ? { kind: 'text', id: nextId(), text: piece.text, round: part.round }
          : part.retracted
            ? { kind: 'text', id: nextId(), text: piece.text, round: part.round, retracted: true }
            : { kind: 'text', id: nextId(), text: piece.text, round: part.round, superseded: true }
      ))
    }

    if (supersededNow) return [{ ...part, superseded: true }]
    return [part]
  })
}

/** 最后一段正文（失败 / 中断时拿它拼结论） */
function lastText(parts: Part[]): string {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]
    if (part.kind === 'text' || part.kind === 'answer') return part.text
  }
  return ''
}

export function applyEvent(entry: Entry, event: RunEvent): Entry {
  switch (event.type) {
    case 'tool.call': {
      /* 用 callId 当行 id，后面的 tool.result 才能补耗时与结果 */
      const next = withTrace(entry, {
        id: event.callId,
        kind: 'progress',
        text: event.text ?? [event.tool, event.target].filter(Boolean).join('：'),
        detail: event.detail,
        command: event.command,
        files: event.files,
      })
      /* 工具也进 parts：它把前后两段正文隔开，顺序才留得住 */
      return appendPart(next, { kind: 'tool', id: event.callId })
    }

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

    case 'task.note': {
      const id = nextId()
      const next = withTrace(entry, { id, kind: 'note', text: event.text })
      return appendPart(next, { kind: 'note', id, text: event.text })
    }

    case 'context.compacted': {
      const id = nextId()
      const next = withTrace(entry, {
        id,
        kind: 'progress',
        text: `压缩上下文，丢弃 ${event.dropped} 条`,
        detail: event.summary,
      })
      return appendPart(next, { kind: 'note', id, text: `压缩上下文，丢弃 ${event.dropped} 条` })
    }

    case 'text.delta': {
      const parts = appendText(entry.parts ?? [], event.text, event.round)
      return { ...entry, parts, text: textOf(parts) }
    }

    /**
     * 这一轮被服务端判定不能用（真实性守卫 / 交付前自查打回重写）。
     * 标成 retracted，界面把它放进折叠区，不参与交付。
     */
    case 'text.retract': {
      const parts = (entry.parts ?? []).flatMap((part): Part[] => {
        if (part.kind !== 'text' || part.round !== event.round || part.retracted) return [part]
        /* 一块都没切出来（没有产物）就整段撤回，跟原来一样 */
        if (!hasArtifact(part.text)) return [{ ...part, retracted: true }]
        return sliceArtifacts(part.text).map((piece): Part => ({
          kind: 'text',
          id: nextId(),
          text: piece.text,
          round: piece.keep ? part.round : undefined,
          ...(piece.keep ? {} : { retracted: true }),
        }))
      })
      return { ...entry, parts }
    }

    /* 服务端核出正文里有不存在的图片地址，整段换成修正后的版本 */
    case 'text.replace': {
      const parts = replaceLastText(entry.parts ?? [], event.text)
      return { ...entry, parts, text: textOf(parts) }
    }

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
    case 'memory.remembered': {
      const text = `已记住（${event.kind === 'profile' ? '长期偏好' : '项目事实'}）：${event.text}`
        + (event.superseded ? `（旧说法「${event.superseded}」已失效）` : '')
      const id = nextId()
      const next = withTrace(entry, { id, kind: 'note', text })
      return appendPart(next, { kind: 'note', id, text })
    }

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
      /**
       * 定案：成功的结论用服务端给的 summary（它就是收尾轮的正文，权威）；
       * 失败/中断没有完整结论，用最后一段正文 + 提示，避免把过程话术也当成结论。
       */
      const parts = entry.parts ?? []
      const answerText = outcome.type === 'success'
        ? tail
        : `${lastText(parts)}${note}`.trim() || tail
      const settled = parts.length ? settleAnswer(parts, answerText) : parts
      return {
        ...entry,
        running: false,
        stopped: outcome.type === 'cancelled',
        failed: outcome.type === 'failed',
        elapsed: spent,
        ms: spent,
        text: answerText,
        parts: settled.length ? settled : undefined,
      }
    }

    default:
      return entry
  }
}

/**
 * 折叠计划：哪些片段常显、哪些进「已完成」折叠区。
 *
 * 规则很简单，而且是**结构性的**：正文全部常显，折叠区只放工具行、系统提示
 * 和被服务端打回的草稿。判据不再看「这段字多长」「有没有出现某个词」——
 * 那种做法会把一篇完整的论证因为里面有一句「上一轮我」就折起来，
 * 用户要看的答案恰好藏进折叠区（2026-12-11 实测复现）。
 *
 * 对照过的实现一致：assistant-ui「其它类型的 part 打断分组、原位渲染」，
 * Vercel AI SDK 只折叠 reasoning，中文工程方案明确不做「中间叙述折叠进完成摘要」。
 */
export function splitParts(parts: Part[]): { content: Part[]; process: Part[] } {
  return {
    content: parts.filter((part) => part.kind === 'text' && !part.retracted && !part.superseded),
    process: parts.filter((part) =>
      part.kind === 'tool'
      || part.kind === 'note'
      || (part.kind === 'text' && (part.retracted || part.superseded))),
  }
}

/**
 * 外部恢复场景用：刷新时正在跑的回复、服务端补回的历史运行。
 *
 * 它们没有经过 run.finished，parts 里最后一段还停在 text。
 * 这里补一次定案，免得「过程」和「结论」又混在一起。
 */
export function settleEntry(entry: Entry, answerText: string): Entry {
  const parts = entry.parts ?? []
  return {
    ...entry,
    text: answerText,
    parts: parts.length ? settleAnswer(parts, answerText) : undefined,
  }
}
