import { useEffect, useRef, useState } from 'react'
import { Download, Plus, Send, X } from './icons'
import { RoleAvatar } from './RoleAvatar'
import { roles as seedRoles } from './data'
import type { Role } from './data'

export type MeetingLine = { id: string; roleId: string; name: string; round: number; text: string; kind: 'talk' | 'ask' | 'answer' | 'result' }

export type MeetingState = {
  seats: string[]
  round: number
  speaking: string | null
  running: boolean
  log: MeetingLine[]
  asking: null | { question: string; options: string[] }
  result: string | null
}


/**
 * 结论逐字出现：先按长度算每字间隔，短文本慢一点、长文本快一点，
 * 但都控制在 14–55ms，避免几十个字磨半天、几百个字瞬间吐完。
 */
const typedOnce = new Set<string>()

function useTypewriter(text: string) {
  const [shown, setShown] = useState(() => (text && typedOnce.has(text) ? text.length : 0))
  useEffect(() => {
    if (!text) { setShown(0); return }
    if (typedOnce.has(text)) { setShown(text.length); return }
    setShown(0)
    const delay = Math.min(55, Math.max(14, Math.round(2400 / text.length)))
    let index = 0
    const timer = window.setInterval(() => {
      index += 1
      setShown(index)
      if (index >= text.length) { typedOnce.add(text); window.clearInterval(timer) }
    }, delay)
    return () => window.clearInterval(timer)
  }, [text])
  return { text: text.slice(0, shown), typing: shown < text.length }
}

const hostRole = seedRoles.find((role) => role.id === 'host')!
const host = hostRole

export const initialMeeting: MeetingState = {
  seats: ['host', 'architect', 'implementer', 'reviewer'],
  round: 0,
  speaking: null,
  running: false,
  log: [],
  asking: null,
  result: null,
}

/** 演示用的发言脚本；接入模型后由主持人调度真实发言。 */
const script: { roleId: string; text: string }[] = [
  { roleId: 'host', text: '先把目标对齐：这一轮要确定渲染层的拆分方式，终点是不破坏会议室与工作流。' },
  { roleId: 'architect', text: '我倾向先定契约再动界面。契约没稳之前改界面，等于拆两次。' },
  { roleId: 'implementer', text: '同意。我可以先把 Entry / Conversation 定下来，界面只读契约，不反向改状态。' },
  { roleId: 'reviewer', text: '迁移期是最大风险：两套渲染并存时状态容易不同步。建议一次只切一个模式。' },
  { roleId: 'host', text: '归纳一下：先契约、再对话模式、最后会议室与工作流。还差一个信息我拿不准。' },
]

const tail: { roleId: string; text: string }[] = [
  { roleId: 'architect', text: '按你选的顺序，我会先出一份契约草案，字段不多但够用。' },
  { roleId: 'implementer', text: '我接着把对话模式接上去，跑通一条消息的完整链路。' },
]

export function MeetingView({ state, onChange, roles = seedRoles }: {
  state: MeetingState
  onChange: (next: MeetingState | ((current: MeetingState) => MeetingState)) => void
  roles?: Role[]
}) {
  const [invite, setInvite] = useState(false)
  const typed = useTypewriter(state.result ?? '')
  const [picker, setPicker] = useState(false)
  const [other, setOther] = useState('')
  const askRef = useRef<HTMLDivElement>(null)
  const resultRef = useRef<HTMLDivElement>(null)

  // 只有坐在桌边的人才会发言；主持人例外
  const seated = (roleId: string) => roleId === 'host' || state.seats.includes(roleId)

  const push = (line: Omit<MeetingLine, 'id'>) => onChange((current) => ({
    ...current,
    log: [...current.log, { ...line, id: `${line.roleId}-${Date.now()}-${current.log.length}` }],
  }))

  /* 进度从日志里推：切走视图 / 刷新后回来，不会重播开头，也不会卡在「运行中」 */
  const answered = state.log.some((line) => line.kind === 'answer')
  const answerText = state.log.find((line) => line.kind === 'answer')?.text ?? ''
  const spoken = state.log.filter((line) => line.kind === 'talk').length
  const tailSpoken = (() => {
    const index = state.log.findIndex((line) => line.kind === 'answer')
    if (index < 0) return 0
    return state.log.slice(index).filter((line) => line.kind === 'talk' && seated(line.roleId)).length
  })()

  useEffect(() => {
    if (!state.running || state.asking || state.result || answered || spoken === 0) return
    const timer = window.setTimeout(() => {
      const line = script.filter((item) => seated(item.roleId))[spoken - 1]
      if (!line) {
        onChange((current) => ({ ...current, running: false, speaking: null, asking: {
          question: '顺序上你更希望哪一种？我会按你的选择安排后续。',
          options: ['先定契约，再改对话模式', '先改对话模式，边做边定契约', '两个并行，我盯进度'],
        } }))
        return
      }
      const round = Math.floor(spoken / 2) + 1
      onChange((current) => ({ ...current, round, speaking: line.roleId }))
      push({ roleId: line.roleId, name: roles.find((role) => role.id === line.roleId)?.name ?? line.roleId, round, kind: 'talk', text: line.text })
    }, 1100)
    return () => window.clearTimeout(timer)
  }, [state.running, state.asking, state.result, answered, spoken, state.seats])

  /* 回答之后的收尾：补两条发言，再由主持人给结论 */
  useEffect(() => {
    if (!state.running || state.asking || state.result || !answered) return
    const timer = window.setTimeout(() => {
      const line = tail.filter((item) => seated(item.roleId))[tailSpoken]
      if (line) {
        onChange((current) => ({
          ...current,
          speaking: line.roleId,
          log: [...current.log, {
            id: `tail-${tailSpoken}-${Date.now()}`, roleId: line.roleId,
            name: roles.find((role) => role.id === line.roleId)?.name ?? line.roleId,
            round: current.round, kind: 'talk', text: line.text,
          }],
        }))
        return
      }
      onChange((current) => ({
        ...current,
        running: false,
        speaking: null,
        result: `结论：\n1. 先定 Entry / Conversation 契约，字段够用即可。\n2. 对话模式先迁移，会议室与工作流保持原样。\n3. 每迁移一个模式跑一次冒烟，不通过就回退。\n\n你选的「${answerText}」已并入执行顺序。`,
        log: [...current.log, { id: `result-${Date.now()}`, roleId: 'host', name: host.name, round: current.round, kind: 'result', text: '以上是本次结论，已写入会议记录。' }],
      }))
    }, tailSpoken === 0 ? 500 : 900)
    return () => window.clearTimeout(timer)
  }, [state.running, state.asking, state.result, answered, tailSpoken, state.seats])

  /* 切走时把会议停在当前位置，回来点「继续」接着开 */
  useEffect(() => () => {
    onChange((current) => current.running ? { ...current, running: false, speaking: null } : current)
  }, [])

  useEffect(() => {
    if (state.asking) askRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [state.asking])

  useEffect(() => {
    if (state.result) resultRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [state.result])

  const start = () => {
    if (state.round === 0) {
      onChange({ ...initialMeeting, seats: state.seats, running: true, round: 1, speaking: 'host' })
      push({ roleId: 'host', name: host.name, round: 1, kind: 'talk', text: '会议开始。今天要解决的是渲染层的拆分，先请各位把判断摆出来。' })
      return
    }
    onChange((current) => ({ ...current, running: true }))
  }

  const answer = (value: string) => {
    if (!value.trim()) return
    onChange((current) => ({
      ...current,
      asking: null,
      running: true,
      log: [...current.log, { id: `ans-${Date.now()}`, roleId: 'you', name: '你', round: current.round, kind: 'answer', text: value }],
    }))
    setOther('')
  }

  const inviteRole = (roleId: string) => {
    setInvite(false)
    onChange((current) => ({ ...current, seats: [...current.seats, roleId] }))
  }

  const removeSeat = (roleId: string) => {
    if (roleId === 'host') return
    onChange((current) => ({ ...current, seats: current.seats.filter((id) => id !== roleId) }))
  }

  const usage: Record<string, number> = { implementer: 24, architect: 18, reviewer: 12, analyst: 9, writer: 6 }
  const candidates = roles
    .filter((role) => role.id !== 'host' && !state.seats.includes(role.id))
    .sort((left, right) => (usage[right.id] ?? 0) - (usage[left.id] ?? 0))
  const topCandidates = candidates.slice(0, 5)

  const exportMinutes = () => {
    const lines = state.log.map((line) => `- ${line.name}（第 ${line.round} 轮）：${line.text}`)
    const body = [`# 会议纪要`, '', `- 与席：${state.seats.length} 位（含主持人）`, `- 轮次：${state.round}`, '', '## 记录', ...lines, '', '## 结论', state.result ?? '（无）'].join('\n')
    const blob = new Blob([body], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `会议纪要-${new Date().toISOString().slice(0, 10)}.md`
    link.click()
    URL.revokeObjectURL(url)
  }

  const finish = () => onChange((current) => ({
    ...current,
    running: false,
    speaking: null,
    asking: null,
    result: current.result ?? '会议已由你提前结束。已完成的部分保留在右侧记录里，需要结论可以再跑一轮，或让主持人接着整理。',
  }))

  return (
    <div className="meeting">
      <div className="roundtable-wrap">
        <div className="roundtable">
          <div className="table-disc" />
          {state.seats.map((roleId, index) => {
            const angle = -90 + (index * 360) / Math.max(state.seats.length, 1)
            const radius = 38
            const left = 50 + radius * Math.cos((angle * Math.PI) / 180)
            const top = 50 + radius * Math.sin((angle * Math.PI) / 180)
            const speaking = state.speaking === roleId
            return (
              <div key={roleId} className={speaking ? 'seat-card speaking' : 'seat-card'}
                style={{ left: `${left}%`, top: `${top}%` }}>
                <span className="seat-avatar">
                  <RoleAvatar value={roles.find((role) => role.id === roleId)?.avatar} name={roles.find((role) => role.id === roleId)?.name ?? '?'} size={38} />
                </span>
                <span className="seat-label">{roles.find((role) => role.id === roleId)?.name}</span>
                {speaking && <span className="seat-wave"><i /><i /><i /></span>}
                {roleId !== 'host' && state.round === 0 && (
                  <button className="seat-remove" title="移出席位" onClick={() => removeSeat(roleId)}><X size={11} /></button>
                )}
              </div>
            )
          })}

          <div className="table-center">
            <span className="round-badge">{state.round === 0 ? '尚未开始' : `第 ${state.round} 轮`}</span>
            <strong>
              {state.result ? '会议结束' : state.asking ? '等待你的补充' : state.speaking ? `${roles.find((role) => role.id === state.speaking)?.name} 正在发言` : state.running ? '主持人协调中' : '等待开始'}
            </strong>
            <small>{state.seats.length} 位与会 · 主持人自动参与</small>
          </div>
        </div>

        <div className="meeting-controls">
          {!state.result && (
            <button className="primary" onClick={start} disabled={state.running || Boolean(state.asking)}>
              {state.round === 0 ? '开始会议' : '继续'}
            </button>
          )}
          {!state.result && (
            <div className="invite-wrap">
              <button onClick={() => setInvite((open) => !open)} disabled={state.running}>
                <Plus size={14} />邀请角色
              </button>
              {invite && (
                <div className="popover invite-popover">
                  <span className="popover-label">常用</span>
                  {topCandidates.length ? topCandidates.map((role) => (
                    <button key={role.id} onClick={() => inviteRole(role.id)}>
                      <span><RoleAvatar value={role.avatar} name={role.name} size={22} />{role.name}</span>
                      <small>{role.model}</small>
                    </button>
                  )) : <span className="popover-empty">都已在座</span>}
                  <button className="popover-more" onClick={() => { setInvite(false); setPicker(true) }}>更多角色…</button>
                </div>
              )}
            </div>
          )}
          {!state.result && state.round > 0 && <button className="danger" onClick={finish}><X size={14} />结束会议</button>}
          {state.result && <button onClick={() => onChange({ ...initialMeeting, seats: state.seats })}><X size={14} />重置</button>}
          {state.result && <button onClick={exportMinutes}><Download size={14} />导出纪要</button>}
        </div>
      </div>

      {picker && (
        <div className="modal-wrap" onClick={() => setPicker(false)}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <header>
              <h2>从角色库选择</h2>
              <button className="icon-btn" onClick={() => setPicker(false)}><X size={16} /></button>
            </header>
            <div className="picker-list">
              {roles.filter((role) => role.id !== 'host').map((role) => {
                const seated = state.seats.includes(role.id)
                return (
                  <button key={role.id} className="picker-item" disabled={seated}
                    onClick={() => { inviteRole(role.id); setPicker(false) }}>
                    <RoleAvatar value={role.avatar} name={role.name} size={22} />
                    <span className="picker-text"><strong>{role.name}</strong><small>{role.description}</small></span>
                    <span className="picker-state">{seated ? '在座' : '邀请'}</span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      )}

      {state.asking && !state.result && (
        <div className="ask-card" ref={askRef}>
          <div className="ask-head"><span className="agent-avatar">主</span><strong>主持人需要你补充一点信息</strong></div>
          <p className="ask-question">{state.asking.question}</p>
          <div className="ask-options">
            {state.asking.options.map((option) => (
              <button key={option} onClick={() => answer(option)}>{option}</button>
            ))}
          </div>
          <div className="ask-other">
            <input value={other} placeholder="以上都不合适？写下你的安排"
              onChange={(event) => setOther(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') answer(other) }} />
            <button className="primary" disabled={!other.trim()} onClick={() => answer(other)}><Send size={13} />发送</button>
          </div>
        </div>
      )}

      {state.result && (
        <div className="result-card" ref={resultRef}>
          <div className="assistant-heading">
            <span className="agent-avatar">主</span>
            <h3>会议结论</h3>
            <small className="meta">{typed.typing ? '正在整理…' : '主持人整理'}</small>
          </div>
          <p>{typed.text}{typed.typing && <i className="type-caret" aria-hidden />}</p>
        </div>
      )}

      {!state.round && !state.result && (
        <p className="meeting-hint">先邀请角色入座，再点「开始会议」。主持人固定参与，负责串场、追问与最终结论。</p>
      )}
    </div>
  )
}

export function MeetingLog({ state, roles = seedRoles }: { state: MeetingState; roles?: Role[] }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight, behavior: 'smooth' })
  }, [state.log.length])

  return (
    <div className="meeting-log">
      <div className="inspector-head">
        <h2>会议记录</h2>
        <span className="log-round">{state.round ? `第 ${state.round} 轮` : '未开始'}</span>
      </div>
      <div className="log-body" ref={box}>
        {!state.log.length && <p className="empty-note">会议开始后，这里按轮次记录每位发言。</p>}
        {state.log.map((line) => (
          <div key={line.id} className={`log-line ${line.roleId === 'you' ? 'you' : ''} ${line.kind}`}>
            <div className="log-meta">
              <span className="log-avatar">{line.name.slice(0, 1)}</span>
              <strong>{line.name}</strong>
              <span className="log-round-tag">第 {line.round} 轮</span>
            </div>
            <p>{line.text}</p>
          </div>
        ))}
        {state.asking && <div className="log-line ask"><div className="log-meta"><span className="log-avatar">主</span><strong>主持人</strong><span className="log-round-tag">等你回答</span></div><p>{state.asking.question}</p></div>}
      </div>
    </div>
  )
}
