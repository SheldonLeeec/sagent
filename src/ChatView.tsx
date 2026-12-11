import { useEffect, useMemo, useRef, useState } from 'react'
import { DiffPanel } from './DiffPanel'
import { Chevron, Copy, Pencil, Refresh, Clock, Folder, Spark, Cpu, Check } from './icons'
import type { Conversation, Entry, Part, TraceItem } from './data'
import { splitParts } from './runtime/project'
import { Markdown } from './MarkdownView'
import { ArtifactContext } from './artifactContext'
import { thumbSrc } from './img'

const fmtDuration = (ms?: number) => {
  if (!ms || ms < 0) return '0s'
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m${seconds}s`
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/** 运行中每 500ms 走一次表，让「已处理 19m30s」自己往上走。 */
function useClock(active?: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

function traceIcon(item: TraceItem) {
  if (item.command) return <Cpu size={13} />
  if (item.files?.length) return <Pencil size={13} />
  return <Folder size={13} />
}

/** 一条过程记录：灰字是工具动作、白字是关键节点；有细节的右侧带箭头，点了才展开。 */
function TraceRow({ item, live }: { item: TraceItem; live?: boolean }) {
  const [open, setOpen] = useState(false)
  const hasMore = Boolean(item.command || item.detail || item.files?.length || item.duration)

  const head = (
    <>
      <span className="trace-icon" aria-hidden>
        {live ? <span className="trace-spin" /> : item.kind === 'note' ? <Spark size={13} /> : traceIcon(item)}
      </span>
      <span className="trace-text">{item.text}</span>
      {hasMore && <Chevron size={12} className="trace-chev" />}
    </>
  )

  return (
    <div className={`trace-row ${item.kind}${open ? ' open' : ''}${live ? ' live' : ''}`}>
      {hasMore ? (
        <button className="trace-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{head}</button>
      ) : (
        <div className="trace-head">{head}</div>
      )}
      {hasMore && (
        <div className="trace-more">
          {item.files?.map((file) => (
            <div className="trace-file" key={file.path}>
              <span className="trace-file-path">{file.path}</span>
              <span className="trace-diff">
                {typeof file.additions === 'number' && file.additions > 0 && <b className="add">+{file.additions}</b>}
                {typeof file.deletions === 'number' && file.deletions > 0 && <b className="del">−{file.deletions}</b>}
              </span>
            </div>
          ))}
          {item.command && <pre className="trace-cmd"><Cpu size={11} />{item.command}</pre>}
          {item.detail && <p className="trace-detail">{item.detail}</p>}
          {item.duration ? <span className="trace-cost">耗时 {fmtDuration(item.duration)}</span> : null}
        </div>
      )}
    </div>
  )
}

/** 折叠只留前 5 条：跑长任务时一屏都被工具行占满，正文反而看不见 */
const TRACE_FOLD_AT = 5

function TraceList({ items, live }: { items: TraceItem[]; live?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const folding = items.length > TRACE_FOLD_AT

  /* 不需要折叠，或已经展开：全量渲染，展开时给一个限高容器用滚轮看 */
  if (!folding || expanded) {
    return (
      <div className={folding ? 'trace trace-scroll' : 'trace'}>
        {items.map((item, index) => (
          <TraceRow key={item.id} item={item} live={live && index === items.length - 1 && item.kind === 'progress'} />
        ))}
        {folding && (
          <button className="trace-fold" onClick={() => setExpanded(false)}>
            收起，只看前 {TRACE_FOLD_AT} 条
          </button>
        )}
      </div>
    )
  }

  const head = items.slice(0, TRACE_FOLD_AT)
  const last = items[items.length - 1]
  /* 正在跑的那条必须露出来，否则用户不知道现在卡在哪。
     它通常不在前 5 条里，单独补一行。 */
  const showLast = Boolean(live) && last.kind === 'progress' && !head.includes(last)

  return (
    <div className="trace">
      {head.map((item) => <TraceRow key={item.id} item={item} />)}
      {showLast && <TraceRow key={last.id} item={last} live />}
      <button className="trace-fold" onClick={() => setExpanded(true)}>
        还有 {items.length - TRACE_FOLD_AT} 条 · 展开
      </button>
    </div>
  )
}

/**
 * 折叠谁：只折叠**工具行和系统提示**，正文一律原位显示。
 *
 * 这条规则来自对比过的四个实现：assistant-ui 的文档写得很直白 —— 「其它类型的
 * part 会打断过程分组，并在原来的位置渲染」；Vercel AI SDK 只有 reasoning 折叠；
 * 一份中文工程方案明确说他们**不做**「把中间叙述折叠进完成态摘要」。
 * 换句话说，业界折叠的是推理和工具，模型说出来的话始终可见。
 *
 * 我们之前反过来：拿长度和关键词猜哪段正文「算交付」，猜错的代价是——
 * 一篇 3000 字、带表格的完整论证，只因为里面有句「上一轮我给出的三个数字」，
 * 整段被折进「已完成」。用户要看的答案恰好藏在折叠里。关键词判正文这条路，
 * 两头都会错，已经删掉；被服务端打回的草稿（retracted）仍然折叠。
 */

/**
 * 跑完之后的过程：按 parts 的真实顺序铺开。
 *
 * 为什么不用 trace：trace 只有工具调用，模型中间说的话不在里面，
 * 顺序也被拆散了。parts 才是「说一句 → 调个工具 → 再说一句」的原始次序。
 * 工具行仍复用 TraceRow，去 trace 里查耗时和改动文件。
 */
function ProcessList({ rows, trace }: { rows: Part[]; trace: TraceItem[] }) {
  const byId = new Map(trace.map((item) => [item.id, item]))
  if (!rows.length) return null
  return (
    <div className="trace process">
      {rows.map((part) => {
        if (part.kind === 'text') {
          return (
            <div className="process-text" key={part.id}>
              <Markdown text={part.text} />
            </div>
          )
        }
        const item = byId.get(part.id)
          ?? (part.kind === 'note' ? { id: part.id, kind: 'note' as const, text: part.text } : undefined)
        return item ? <TraceRow key={part.id} item={item} /> : null
      })}
    </div>
  )
}

/**
 * 提议卡：模型说「这事该开个会 / 该跑个工作流」，等人点确认。
 *
 * 为什么不做成自动开始：开会要花几分钟和几万 token，判断错了代价太大；
 * 而提议被拒只花三秒。卡片把「为什么」和「缺什么人」一起摆出来，
 * 用户能纠正判断，而不是只能接受或拒绝。
 */
export function ProposalCard({ entry, onAccept, onDismiss, onEditRoles, busy }: {
  entry: Entry
  onAccept: (entryId: string) => void
  onDismiss: (entryId: string) => void
  onEditRoles: () => void
  busy?: boolean
}) {
  const proposal = entry.proposal
  if (!proposal || proposal.dismissed) return null

  const isMeeting = proposal.kind === 'meeting'
  const gaps = proposal.gaps.length
  /* 有缺口时把「补人」写进主按钮，别让用户以为点了会有人缺席 */
  const goLabel = gaps
    ? `审阅缺少的角色并${isMeeting ? '开会' : '搭建工作流'}`
    : (isMeeting ? '开会' : '确认搭建工作流')

  return (
    <section className="proposal" aria-label={isMeeting ? '建议开会议' : '建议跑工作流'}>
      <header className="proposal-head">
        <span className="proposal-kind">{isMeeting ? '建议开个会' : '建议跑工作流'}</span>
        <span className="proposal-topic">{proposal.topic}</span>
      </header>
      <p className="proposal-reason">{proposal.reason}</p>
      {proposal.gaps.length > 0 && (
        <ul className="proposal-gaps">
          {proposal.gaps.map((gap, index) => (
            <li key={index}><strong>缺 {gap.group}</strong>{gap.why ? `：${gap.why}` : ''}</li>
          ))}
        </ul>
      )}
      <footer className="proposal-foot">
        {proposal.estimate && <span className="proposal-estimate">{proposal.estimate}</span>}
        <div className="proposal-actions">
          <button className="proposal-go" disabled={busy} onClick={() => onAccept(entry.id)}>{goLabel}</button>
          <button disabled={busy} onClick={() => onDismiss(entry.id)}>留在对话继续</button>
          {proposal.gaps.length > 0 && <button onClick={onEditRoles}>改角色</button>}
        </div>
      </footer>
    </section>
  )
}

/**
 * 技能提议卡：这段步骤值得留下来。
 *
 * 按钮只有「做成 / 不用」：确认之后仍是同一轮对话（模型写代码、跑自测、入库），
 * 这里不提供改名字、改触发条件 —— 那些要看到代码才有意义，现在改是空想。
 */
export function SkillProposalCard({ entry, onAccept, onDismiss, disabled }: {
  entry: Entry
  onAccept: (entryId: string) => void
  onDismiss: (entryId: string) => void
  disabled?: boolean
}) {
  const proposal = entry.skillProposal
  if (!proposal || proposal.dismissed) return null
  return (
    <section className="proposal skill-proposal" aria-label="建议做成技能">
      <header className="proposal-head">
        <span className="proposal-kind">建议做成技能</span>
        <span className="proposal-topic">{proposal.topic}</span>
      </header>
      <p className="proposal-reason">{proposal.reason}</p>
      <p className="proposal-reason">触发条件：{proposal.when}</p>
      <footer className="proposal-foot">
        <div className="proposal-actions">
          <button className="proposal-go" disabled={disabled} onClick={() => onAccept(entry.id)}>做成技能</button>
          <button disabled={disabled} onClick={() => onDismiss(entry.id)}>不用了</button>
        </div>
      </footer>
    </section>
  )
}

/**
 * 偏好候选卡：模型觉得「这条像是长期习惯」，等用户点头。
 *
 * 为什么逐条确认而不是整卡接受：一次提炼里可能一条准一条不准，
 * 全收会把噪声也写进记忆，全拒又浪费了准的那条。
 */
export function MemoryProposalCard({ entry, onAccept, onDismiss, disabled }: {
  entry: Entry
  onAccept: (entryId: string, index: number) => void
  onDismiss: (entryId: string, index: number) => void
  disabled?: boolean
}) {
  const proposal = entry.memoryProposal
  if (!proposal || !proposal.items.length) return null
  return (
    <section className="proposal" aria-label="建议记住">
      <header className="proposal-head">
        <span className="proposal-kind">建议记住</span>
        <span className="proposal-topic">这几条看起来是长期偏好</span>
      </header>
      {proposal.items.map((item, index) => (
        <div className="mem-candidate" key={`${index}-${item.text}`}>
          <span>{item.text}</span>
          {item.state === 'accepted' ? <em className="candidate-done">已记住</em>
            : item.state === 'dismissed' ? <em className="candidate-done">已忽略</em>
              : (
                <div className="proposal-actions">
                  <button className="proposal-go" disabled={disabled} onClick={() => onAccept(entry.id, index)}>
                    {item.state === 'failed' ? '再试一次' : '记住'}
                  </button>
                  <button disabled={disabled} onClick={() => onDismiss(entry.id, index)}>不用</button>
                </div>
              )}
        </div>
      ))}
      {proposal.items.some((item) => item.state === 'failed') && (
        <p className="proposal-reason">刚才没写进去（服务可能没起）。可以再点一次，或到设置 → 记忆里手动加。</p>
      )}
    </section>
  )
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1400)
    return () => window.clearTimeout(timer)
  }, [copied])
  return (
    <button onClick={async () => { if (await copyText(text)) setCopied(true) }} title={label || '复制'}>
      {copied ? <Check size={12} /> : <Copy size={12} />}{copied ? '已复制' : label}
    </button>
  )
}

/** 这条回复动过几个文件：只有写操作才需要撤销按钮 */
function touchedFiles(entry: Entry): number {
  return (entry.trace ?? []).filter((item) => /^(write_file|edit_file)\s/.test(item.text)).length
}

/**
 * 会议结论落回对话。
 *
 * 这是「开完会回到对话，模型却说看不到」那件事的界面侧：结论不再是会议页的孤岛，
 * 而是一条带身份（meetingId）和纪要位置的条目 —— 能回看，也能直接按它开工。
 */
function MeetingEntry({ entry, onPlan }: {
  entry: Entry
  onPlan: (meetingId: string) => Promise<boolean>
}) {
  const meeting = entry.meeting
  const [planning, setPlanning] = useState(false)
  const [failed, setFailed] = useState(false)

  return (
    <article className="entry meeting-entry">
      <div className="assistant-heading">
        <span className="agent-avatar">会</span>
        <h3>会议结论</h3>
        {meeting?.turns ? <small className="meta">{meeting.turns} 次发言</small> : null}
        {entry.at && <time className="meta">{entry.at}</time>}
      </div>
      {meeting?.topic && <p className="meeting-topic">{meeting.topic}</p>}
      <div className="assistant-body"><Markdown text={entry.text} /></div>
      {meeting && <p className="meta">需要按这个方案搭建工作流吗？</p>}
      <div className="msg-actions">
        {meeting && (
          <button
            className="primary"
            disabled={planning}
            onClick={async () => {
              setPlanning(true)
              setFailed(false)
              const ok = await onPlan(meeting.id).catch(() => false)
              setPlanning(false)
              if (!ok) setFailed(true)
            }}
          >
            {planning ? '正在搭建…' : '确认搭建工作流'}
          </button>
        )}
        {meeting?.minutesPath && <span className="meta">纪要：{meeting.minutesPath}</span>}
        {failed && <span className="meta warn">没排出来，可以重试或手动搭</span>}
      </div>
    </article>
  )
}

/**
 * 危险命令的确认卡。
 *
 * 没有它，run_command 只能二选一：要么直接拒（模型没法完成需要删除/覆盖的任务），
 * 要么放行（一条 rm -rf 就跑掉了）。这里是第三种：暂停，等人点。
 */
function ApprovalCard({ entry, onApprove }: {
  entry: Entry
  onApprove: (entryId: string, approvalId: string, allow: boolean) => void
}) {
  const approval = entry.approval
  const [busy, setBusy] = useState(false)
  if (!approval) return null

  const done = approval.resolved
  return (
    <section className={done ? `approval ${approval.allowed ? 'allowed' : 'denied'}` : 'approval'}>
      <header className="approval-head">
        <span className="approval-tag">需要确认</span>
        <span className="approval-reason">{approval.reason}</span>
      </header>
      <pre className="approval-command">{approval.command}</pre>
      {done ? (
        <p className="approval-done">{approval.allowed ? '已允许，命令继续执行' : '已拒绝，命令没有执行'}</p>
      ) : (
        <div className="approval-actions">
          <button className="primary" disabled={busy} onClick={() => {
            setBusy(true)
            onApprove(entry.id, approval.id, true)
          }}>允许执行</button>
          <button disabled={busy} onClick={() => {
            setBusy(true)
            onApprove(entry.id, approval.id, false)
          }}>拒绝</button>
          <span className="meta">120 秒内不选就按拒绝处理</span>
        </div>
      )}
    </section>
  )
}

function AssistantEntry({ entry, onRegenerate, onProposal, onDismissProposal, onEditRoles, onUndo, onApprove, onSkillProposal, onDismissSkill, onMemoryAccept, onMemoryDismiss, busy }: {
  entry: Entry
  onRegenerate: (entryId: string) => void
  onProposal: (entryId: string) => void
  onDismissProposal: (entryId: string) => void
  onEditRoles: () => void
  onUndo: (entryId: string) => void
  onApprove: (entryId: string, approvalId: string, allow: boolean) => void
  onSkillProposal: (entryId: string) => void
  onDismissSkill: (entryId: string) => void
  onMemoryAccept: (entryId: string, index: number) => void
  onMemoryDismiss: (entryId: string, index: number) => void
  busy: boolean
}) {
  const [open, setOpen] = useState(false)
  const [diffOpen, setDiffOpen] = useState(false)
  const touched = touchedFiles(entry)
  const now = useClock(entry.running)
  const elapsed = entry.running && entry.startedAt ? now - entry.startedAt : entry.elapsed ?? entry.ms
  const trace = entry.trace ?? []
  const parts = entry.parts ?? []
  const { content: contentParts, process: processParts } = splitParts(parts)
  /* 有 parts 用 parts 铺过程（保序），老会话没有 parts 就退回 trace */
  const hasProcess = processParts.length > 0 || trace.length > 0

  return (
    <article className={entry.running ? 'entry running' : 'entry'}>
      <div className="assistant-heading">
        <span className="agent-avatar">{entry.title.slice(0, 1)}</span>
        <h3>{entry.title}</h3>
        {entry.running && <small className="meta live">已处理 {fmtDuration(elapsed)}</small>}
      </div>

      {entry.running ? (
        <>
          {trace.length > 0 && <TraceList items={trace} live />}
          {/* 运行中也要把已收到的文字画出来，否则用户只能干等，最后「一口气」蹦出来 */}
          {entry.text && (
            <div className="assistant-body streaming">
              <Markdown text={entry.text} streaming />
              <span className="type-caret" />
            </div>
          )}
          {/* 最下面常驻一条运行状态：小点在跳，用户才知道它还在干活，而不是卡住了 */}
          <div className="run-live" role="status" aria-live="polite">
            <span className="run-dots" aria-hidden><i /><i /><i /></span>
            <span>{entry.text ? '正在运行' : '正在思考'}</span>
          </div>
        </>
      ) : (
        <>
          {/* 结论在上、过程在下：展开过程时不该把答案挤出视野 */}
          {entry.text && <div className="assistant-body"><Markdown text={entry.text} /></div>}
          {/* 中间轮次做出来的卡片 / 图组 / 长文：是成果，不是过程，完整显示 */}
          {contentParts.map((part) => (
            <div className="assistant-body" key={part.id}>
              <Markdown text={part.kind === 'text' ? part.text : ''} />
            </div>
          ))}
          {(hasProcess || elapsed !== undefined) && (
            <button className={entry.failed ? 'run-summary failed' : 'run-summary'} aria-expanded={open} onClick={() => { if (hasProcess) setOpen((value) => !value) }}>
              <span>{entry.failed ? '失败' : entry.stopped ? '已停止' : '已完成'} {fmtDuration(elapsed)}</span>
              {hasProcess && <Chevron size={11} className="chev" />}
            </button>
          )}
          {open && hasProcess && (
            processParts.length > 0
              ? <ProcessList rows={processParts} trace={trace} />
              : <TraceList items={trace} />
          )}
        </>
      )}

      <ApprovalCard entry={entry} onApprove={onApprove} />
      {!entry.running && entry.proposal && (
        <ProposalCard entry={entry} onAccept={onProposal} onDismiss={onDismissProposal} onEditRoles={onEditRoles} busy={busy} />
      )}
      {!entry.running && entry.skillProposal && (
        <SkillProposalCard entry={entry} onAccept={onSkillProposal} onDismiss={onDismissSkill} disabled={busy} />
      )}
      {!entry.running && entry.memoryProposal && (
        <MemoryProposalCard entry={entry} onAccept={onMemoryAccept} onDismiss={onMemoryDismiss} disabled={busy} />
      )}
      {diffOpen && (
        <DiffPanel runId={entry.id} onClose={() => setDiffOpen(false)} onUndo={() => onUndo(entry.id)} />
      )}

      {!entry.running && (
        <div className="msg-actions">
          <CopyButton text={entry.text} label="复制" />
          <button onClick={() => onRegenerate(entry.id)} title="重新生成这条回复"><Refresh size={12} />重新生成</button>
          {touched > 0 && (
            <>
              <button onClick={() => setDiffOpen(true)} title="看看它到底改了哪几行">
                查看改动
              </button>
              <button onClick={() => onUndo(entry.id)} title="把这条回复改过的文件恢复原状；被手工改过的会跳过">
                撤销 {touched} 处修改
              </button>
            </>
          )}
          {entry.model && <span className="meta">{entry.model}</span>}
          {entry.at && <time>{entry.at}</time>}
        </div>
      )}
    </article>
  )
}

function UserEntry({ entry, onEdit, onRewind }: {
  entry: Entry
  onEdit: (entryId: string, text: string) => void
  onRewind: (entryId: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(entry.text)

  const save = () => {
    const body = value.trim()
    if (body && body !== entry.text) onEdit(entry.id, body)
    setEditing(false)
  }

  return (
    <article className="entry user">
      {editing ? (
        <div className="bubble-edit">
          <textarea rows={3} value={value} autoFocus onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); save() }
              if (event.key === 'Escape') { setValue(entry.text); setEditing(false) }
            }} />
          <div className="inline-actions">
            <button onClick={() => { setValue(entry.text); setEditing(false) }}>取消</button>
            <button className="primary" onClick={save}><Check size={13} />保存</button>
          </div>
        </div>
      ) : (
        <div className="bubble">
          {entry.images?.length ? (
            <div className="bubble-images">
              {entry.images.map((id) => (
                <img key={id} src={thumbSrc(`/api/file/${id}`, 480)} alt="附件图片" loading="lazy" />
              ))}
            </div>
          ) : null}
          {entry.text}
        </div>
      )}

      {!editing && (
        <div className="msg-actions">
          {entry.at && <time>{entry.at}</time>}
          <CopyButton text={entry.text} label="" />
          <button onClick={() => { setValue(entry.text); setEditing(true) }} title="编辑这条消息"><Pencil size={12} /></button>
          <button onClick={() => onRewind(entry.id)} title="回到这条之前，并把文字放回输入框"><Clock size={12} /></button>
        </div>
      )}
    </article>
  )
}

export function ChatView({ conversation, roleName, onRegenerate, onEditUser, onRewind, onPickSample, onProposal, onDismissProposal, onEditRoles, onUndo, onPlanMeeting, onApprove, onSkillProposal, onDismissSkill, onMemoryAccept, onMemoryDismiss, onOpenWorkflow, onOpenArtifact, onSend, busy }: {
  conversation: Conversation
  roleName: string
  onRegenerate: (entryId: string) => void
  onEditUser: (entryId: string, text: string) => void
  onRewind: (entryId: string) => void
  onPickSample: (text: string) => void
  onProposal: (entryId: string) => void
  onDismissProposal: (entryId: string) => void
  onEditRoles: () => void
  onUndo: (entryId: string) => void
  onPlanMeeting: (meetingId: string) => Promise<boolean>
  onOpenWorkflow?: (id: string) => void
  onApprove: (entryId: string, approvalId: string, allow: boolean) => void
  onSkillProposal: (entryId: string) => void
  onDismissSkill: (entryId: string) => void
  onMemoryAccept: (entryId: string, index: number) => void
  onMemoryDismiss: (entryId: string, index: number) => void
  /** 在对照台打开某个产物 */
  onOpenArtifact?: (slug: string) => void
  /** 表单提交：直接作为用户消息发出 */
  onSend?: (text: string) => void
  /** 有 run 在跑：技能卡不能点，点了也发不出去 */
  busy: boolean
}) {
  const end = useRef<HTMLDivElement>(null)
  /* 是否贴着底部：跟着用户的实际滚动意图走，而不是每次用距离现算 ——
     流式输出时内容长得比 effect 快，现算会一直判成「已经离开底部」 */
  const pinned = useRef(true)
  const last = conversation.entries[conversation.entries.length - 1]
  const follow = `${conversation.entries.length}:${last?.id ?? ''}:${last?.text?.length ?? 0}:${last?.trace?.length ?? 0}:${last?.running ? 1 : 0}`
  const lastUser = [...conversation.entries].reverse().find((entry) => entry.kind === 'user')?.id

  useEffect(() => {
    const scroller = end.current?.closest('.stage-body')
    if (!scroller) return
    const onScroll = () => {
      pinned.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [])

  /* 刚发出新消息/回退时一定跟到底：流式更新才需要「不抢滚动」 */
  useEffect(() => {
    pinned.current = true
    end.current?.scrollIntoView({ block: 'end', behavior: 'smooth' })
  }, [lastUser])

  // 用户翻历史时不被拽回去；回到底部就恢复跟随
  useEffect(() => {
    if (!pinned.current) return
    /* 流式时用 auto：smooth 会在高频更新下堆积动画，反而追不上 */
    end.current?.scrollIntoView({ block: 'end', behavior: last?.running ? 'auto' : 'smooth' })
  }, [follow])

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [conversation.id])

  /* 上下文里放的回调必须是稳定引用：卡片会把它们写进 useEffect 依赖，
     每次渲染都换一个新函数等于每帧重绑一次 message 监听。 */
  const pickRef = useRef(onPickSample)
  const openRef = useRef(onOpenArtifact)
  const sendRef = useRef(onSend)
  pickRef.current = onPickSample
  openRef.current = onOpenArtifact
  sendRef.current = onSend

  const artifactCtx = useMemo(() => ({
    conversationId: conversation.id,
    onAsk: (text: string) => pickRef.current(text),
    onOpen: (slug: string) => openRef.current?.(slug),
    onSend: (text: string) => sendRef.current?.(text),
    busy,
  }), [conversation.id, busy])

  if (!conversation.entries.length) {
    return (
      <div className="welcome">
        <div className="welcome-mark">S</div>
        <h2>要在工作区里做什么？</h2>
        <p>{roleName} 会直接动手，需要时通过 OpenCode 读写工作区文件。也可以切到会议室先讨论方案，或让工作流按节点自动交接。</p>
        <div className="welcome-chips">
          {['梳理这个目录的结构', '写一份发布说明', '检查最近的代码改动'].map((sample) => (
            <button key={sample} onClick={() => onPickSample(sample)}>{sample}</button>
          ))}
        </div>
      </div>
    )
  }

  return (
    <ArtifactContext.Provider value={artifactCtx}>
    <div className="thread">
      {conversation.entries.map((entry) => entry.kind === 'user' ? (
        <UserEntry key={entry.id} entry={entry} onEdit={onEditUser} onRewind={onRewind} />
      ) : entry.kind === 'meeting' ? (
        <MeetingEntry key={entry.id} entry={entry} onPlan={onPlanMeeting} />
      ) : entry.workflow ? (
        <article className="entry meeting-entry" key={entry.id}>
          <div className="assistant-heading"><h3>{entry.title}</h3></div>
          <div className="assistant-body"><Markdown text={entry.text} /></div>
          <button onClick={() => onOpenWorkflow?.(entry.workflow!.id)}>查看工作流记录</button>
        </article>
      ) : (
        <AssistantEntry entry={entry} key={entry.id} onRegenerate={onRegenerate}
          onProposal={onProposal} onDismissProposal={onDismissProposal} onEditRoles={onEditRoles}
          onUndo={onUndo} onApprove={onApprove} onSkillProposal={onSkillProposal} onDismissSkill={onDismissSkill}
          onMemoryAccept={onMemoryAccept} onMemoryDismiss={onMemoryDismiss} busy={busy} />
      ))}
      <div ref={end} className="thread-end" />
    </div>
    </ArtifactContext.Provider>
  )
}
