import { useEffect, useRef, useState } from 'react'
import { Download, Plus, Send, X } from './icons'
import { RoleAvatar } from './RoleAvatar'
import { roles as seedRoles } from './data'
import type { Role } from './data'
import type { MeetingState } from './runtime/meetingState'
import { Markdown } from './MarkdownView'
import type { MeetingKind } from '../shared/protocol'

export type { MeetingLine, MeetingState } from './runtime/meetingState'

const KIND_LABEL: Record<MeetingKind, string> = {
  review: '评审',
  debate: '辩论',
  decision: '抉择',
  brainstorm: '发散',
  planning: '规划',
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

export function MeetingView({ state, onChange, onStart, onAnswer, onStop, onReset, onPlan, roles = seedRoles }: {
  state: MeetingState
  onChange: (next: MeetingState | ((current: MeetingState) => MeetingState)) => void
  onStart: (topic: string) => void
  onAnswer: (value: string) => void
  onStop: () => void
  onReset: () => void
  /** 结论排成画布并切过去；返回 false 表示没排出来 */
  onPlan?: (meetingId: string) => Promise<boolean>
  roles?: Role[]
}) {
  const [planning, setPlanning] = useState(false)
  const [planFailed, setPlanFailed] = useState(false)
  const [invite, setInvite] = useState(false)
  const [picker, setPicker] = useState(false)
  const [other, setOther] = useState('')
  const [topic, setTopic] = useState(state.topic)
  const typed = useTypewriter(state.result ?? '')
  const askRef = useRef<HTMLDivElement>(null)
  const resultRef = useRef<HTMLDivElement>(null)
  const streamRef = useRef<HTMLDivElement>(null)

  /* 发言流跟着最新一条走：会议的主产出是发言，不能只在侧栏里 */
  useEffect(() => {
    const box = streamRef.current
    if (box) box.scrollTop = box.scrollHeight
  }, [state.log.length, state.streaming?.text, state.hostThinking])

  /* 只有坐在桌边的人才会发言；主持人例外 */
  useEffect(() => {
    if (state.asking) askRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [state.asking])

  useEffect(() => {
    if (state.result) resultRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [state.result])

  const start = () => {
    if (!topic.trim()) return
    onStart(topic.trim())
  }

  const answer = (value: string) => {
    if (!value.trim()) return
    onAnswer(value.trim())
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
    const body = [`# 会议纪要`, '', `- 议题：${state.topic || '（未记录）'}`, `- 与席：${state.seats.length} 位（含主持人）`, `- 轮次：${state.round}`, '', '## 记录', ...lines, '', '## 结论', state.result ?? '（无）'].join('\n')
    const blob = new Blob([body], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `会议纪要-${new Date().toISOString().slice(0, 10)}.md`
    link.click()
    URL.revokeObjectURL(url)
  }

  const statusText = state.error ? '会议出错'
    : state.result ? '会议结束'
      : state.asking ? '等待你的补充'
        : state.speaking ? `${roles.find((role) => role.id === state.speaking)?.name ?? '有人'} 正在发言`
          : state.hostThinking ? '主持人在判断'
            : state.running ? '主持人协调中'
              : '等待开始'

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
            <span className="round-badge">
              {state.kind ? KIND_LABEL[state.kind] : state.round === 0 ? '尚未开始' : `第 ${state.round} 轮`}
            </span>
            <strong>{statusText}</strong>
            <small>{state.round > 0 && state.kind ? `第 ${state.round} 轮 · ` : ''}{state.seats.length} 位与会 · 主持人自动参与</small>
          </div>
        </div>

        <div className="meeting-controls">
          {!state.result && !state.error && state.round === 0 && (
            <button className="primary" onClick={start} disabled={state.running || !topic.trim()}>
              开始会议
            </button>
          )}
          {!state.result && !state.error && state.round === 0 && (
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
          {!state.result && state.round > 0 && <button className="danger" onClick={onStop}><X size={14} />结束会议</button>}
          {(state.result || state.error) && <button onClick={onReset}><X size={14} />重置</button>}
          {state.result && <button onClick={exportMinutes}><Download size={14} />导出纪要</button>}
        </div>
      </div>

      {/* 发言流：会议的主要产出。圆桌是「谁在说」，这里是「说了什么」 */}
      {state.round > 0 && (
        <div className="meeting-stream" ref={streamRef}>
          {/* 主区域只放要点，全文在右侧栏 —— 一屏能扫完谁说了什么 */}
          {state.log.filter((line) => line.kind !== 'ask' && line.kind !== 'result').map((line) => (
            <div key={line.id} className={`mline ${line.roleId === 'you' ? 'you' : ''} ${line.kind}`}>
              <span className="mline-who">
                {line.name}
                {line.independent && <em className="mline-tag">独立判断</em>}
                {line.kind === 'talk' && (line.evidence?.length
                  ? <em className="mline-tag verified" title={line.evidence.map((item) => `${item.tool}${item.ok ? '' : '（失败）'}`).join('、')}>已查证 {line.evidence.length}</em>
                  : <em className="mline-tag unverified">未查证</em>)}
                <span className="mline-round">第 {line.round} 轮</span>
              </span>
              <div className="mline-body">
                <Markdown text={line.digest || line.text} />
              </div>
            </div>
          ))}
          {state.streaming && (
            <div className="mline live">
              <span className="mline-who">
                {roles.find((role) => role.id === state.streaming?.roleId)?.name ?? '发言中'}
                <span className="mline-round">正在说</span>
              </span>
              <div className="mline-body">
                <Markdown text={state.streaming.text} />
                <i className="type-caret" aria-hidden />
              </div>
            </div>
          )}
          {state.hostThinking && !state.streaming && (
            <p className="trace-wait"><i />主持人在判断下一步…</p>
          )}
        </div>
      )}

      {picker && (
        <div className="modal-wrap" onClick={() => setPicker(false)}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <header>
              <h2>从角色库选择</h2>
              <button className="icon-btn" onClick={() => setPicker(false)}><X size={16} /></button>
            </header>
            <div className="picker-list">
              {roles.filter((role) => role.id !== 'host').map((role) => {
                const isSeated = state.seats.includes(role.id)
                return (
                  <button key={role.id} className="picker-item" disabled={isSeated}
                    onClick={() => { inviteRole(role.id); setPicker(false) }}>
                    <RoleAvatar value={role.avatar} name={role.name} size={22} />
                    <span className="picker-text"><strong>{role.name}</strong><small>{role.description}</small></span>
                    <span className="picker-state">{isSeated ? '在座' : '邀请'}</span>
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

      {state.error && (
        <div className="result-card">
          <div className="assistant-heading">
            <span className="agent-avatar">主</span>
            <h3>会议中断</h3>
          </div>
          <p>{state.error}</p>
        </div>
      )}

      {state.result && (
        <div className="result-card" ref={resultRef}>
          <div className="assistant-heading">
            <span className="agent-avatar">主</span>
            <h3>会议结论</h3>
            <small className="meta">{typed.typing ? '正在整理…' : '主持人整理'}</small>
          </div>
          <div className="assistant-body">
            {/* 未决项单独渲染成带负责人的清单，别在正文里再列一遍 */}
            <Markdown text={typed.text.replace(/\n##\s*未决项[\s\S]*?(?=\n##\s|$)/, '')} />
            {typed.typing && <i className="type-caret" aria-hidden />}
          </div>
          {!typed.typing && state.openItems?.length ? (
            <div className="meeting-open">
              <h4>未决项 <small>{state.openItems.length} 条</small></h4>
              <ul>
                {state.openItems.map((item, index) => (
                  <li key={index}>
                    <span className="open-text">{item.text}</span>
                    {item.owner && <em className="open-owner">{item.owner}</em>}
                    {item.due && <time className="open-due">{item.due}</time>}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {!typed.typing && (
            <div className="result-actions">
              {onPlan && state.meetingId && (
                <button
                  className="primary"
                  disabled={planning}
                  onClick={async () => {
                    setPlanning(true)
                    setPlanFailed(false)
                    const ok = await onPlan(state.meetingId!).catch(() => false)
                    setPlanning(false)
                    if (!ok) setPlanFailed(true)
                  }}
                >
                  {planning ? '正在搭建…' : '确认搭建工作流'}
                </button>
              )}
              {state.minutesPath && <span className="meta">纪要已存：{state.minutesPath}</span>}
              {planFailed && <span className="meta warn">没排出来，可以重试或手动搭</span>}
            </div>
          )}
        </div>
      )}

      {!state.round && !state.result && (
        <div className="meeting-brief">
          <input
            value={topic}
            placeholder="这次要解决什么？例如：第一版会议室做到什么程度才算可用"
            onChange={(event) => setTopic(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') start() }}
          />
          <p className="meeting-hint">先写下议题、邀请角色，再点「开始会议」。主持人固定参与，负责派活、判断收敛与整理结论。</p>
        </div>
      )}
    </div>
  )
}

export function MeetingLog({ state, roles = seedRoles }: { state: MeetingState; roles?: Role[] }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight, behavior: 'smooth' })
  }, [state.log.length, state.streaming?.text])

  return (
    <div className="meeting-log">
      <div className="inspector-head">
        <h2>完整记录</h2>
        <span className="log-round">{state.round ? `第 ${state.round} 轮` : '未开始'}</span>
      </div>
      <div className="log-body" ref={box}>
        {!state.log.length && !state.streaming && <p className="empty-note">会议开始后，这里按轮次记录每位发言。</p>}
        {state.log.map((line) => (
          <div key={line.id} className={`log-line ${line.roleId === 'you' ? 'you' : ''} ${line.kind}`}>
            <div className="log-meta">
              <span className="log-avatar">{line.name.slice(0, 1)}</span>
              <strong>{line.name}</strong>
              <span className="log-round-tag">第 {line.round} 轮</span>
            </div>
            <div className="log-text"><Markdown text={line.text} /></div>
          </div>
        ))}
        {state.streaming && (
          <div className="log-line talk live">
            <div className="log-meta">
              <span className="log-avatar">
                {roles.find((role) => role.id === state.streaming?.roleId)?.name.slice(0, 1) ?? '?'}
              </span>
              <strong>{roles.find((role) => role.id === state.streaming?.roleId)?.name ?? '发言中'}</strong>
              <span className="log-round-tag">正在说</span>
            </div>
            <div className="log-text"><Markdown text={state.streaming.text} /><i className="type-caret" aria-hidden /></div>
          </div>
        )}
        {state.hostThinking && !state.streaming && (
          <p className="trace-wait"><i />主持人在判断下一步…</p>
        )}
        {state.asking && <div className="log-line ask"><div className="log-meta"><span className="log-avatar">主</span><strong>主持人</strong><span className="log-round-tag">等你回答</span></div><p>{state.asking.question}</p></div>}
      </div>
    </div>
  )
}
