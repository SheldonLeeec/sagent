import { useEffect, useRef, useState } from 'react'
import { Chevron, Copy, Pencil, Refresh, Clock, Folder, Spark, Cpu, Check } from './icons'
import type { Conversation, Entry, TraceItem } from './data'
import { parseBlocks } from './markdown'
import type { Block } from './markdown'

/** 极简 Markdown：标题、列表、表格、代码块、引用、**加粗**、`行内代码`。 */
function renderBlock(block: Block, key: number) {
  switch (block.kind) {
    case 'heading': {
      const Tag = (`h${Math.min(block.level + 2, 6)}`) as 'h3' | 'h4' | 'h5' | 'h6'
      return <Tag key={key}>{inline(block.text)}</Tag>
    }
    case 'ul':
      return <ul key={key}>{block.items.map((item, i) => <li key={i}>{inline(item)}</li>)}</ul>
    case 'ol':
      return <ol key={key}>{block.items.map((item, i) => <li key={i}>{inline(item)}</li>)}</ol>
    case 'table':
      return (
        <div className="md-table-wrap" key={key}>
          <table className="md-table">
            <thead>
              <tr>{block.header.map((cell, i) => <th key={i}>{inline(cell)}</th>)}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i}>{row.map((cell, j) => <td key={j}>{inline(cell)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    case 'code':
      return <pre className="md-code" key={key}><code>{block.text}</code></pre>
    case 'quote':
      return <blockquote className="md-quote" key={key}>{inline(block.text)}</blockquote>
    case 'hr':
      return <hr className="md-hr" key={key} />
    default:
      return <p key={key}>{inline(block.text)}</p>
  }
}

function Rich({ text }: { text: string }) {
  return <>{parseBlocks(text).map(renderBlock)}</>
}

function inline(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={index}>{part.slice(1, -1)}</code>
    return <span key={index}>{part}</span>
  })
}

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

function TraceList({ items, live }: { items: TraceItem[]; live?: boolean }) {
  return (
    <div className="trace">
      {items.map((item, index) => (
        <TraceRow key={item.id} item={item} live={live && index === items.length - 1 && item.kind === 'progress'} />
      ))}
    </div>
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

function AssistantEntry({ entry, onRegenerate }: { entry: Entry; onRegenerate: (entryId: string) => void }) {
  const [open, setOpen] = useState(false)
  const now = useClock(entry.running)
  const elapsed = entry.running && entry.startedAt ? now - entry.startedAt : entry.elapsed ?? entry.ms
  const trace = entry.trace ?? []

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
          {entry.text
            ? (
              <div className="assistant-body streaming">
                <Rich text={entry.text} />
                <span className="type-caret" />
              </div>
            )
            : <p className="trace-wait"><i />等待模型响应…</p>}
        </>
      ) : (
        <>
          {(trace.length > 0 || elapsed !== undefined) && (
            <button className={entry.failed ? 'run-summary failed' : 'run-summary'} aria-expanded={open} onClick={() => { if (trace.length) setOpen((value) => !value) }}>
              <span>{entry.failed ? '失败' : entry.stopped ? '已停止' : '已完成'} {fmtDuration(elapsed)}</span>
              {trace.length > 0 && <Chevron size={11} className="chev" />}
            </button>
          )}
          {open && trace.length > 0 && <TraceList items={trace} />}
        </>
      )}

      {!entry.running && entry.text && <div className="assistant-body"><Rich text={entry.text} /></div>}

      {!entry.running && (
        <div className="msg-actions">
          <CopyButton text={entry.text} label="复制" />
          <button onClick={() => onRegenerate(entry.id)} title="重新生成这条回复"><Refresh size={12} />重新生成</button>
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
        <div className="bubble">{entry.text}</div>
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

export function ChatView({ conversation, roleName, onRegenerate, onEditUser, onRewind, onPickSample }: {
  conversation: Conversation
  roleName: string
  onRegenerate: (entryId: string) => void
  onEditUser: (entryId: string, text: string) => void
  onRewind: (entryId: string) => void
  onPickSample: (text: string) => void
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
    <div className="thread">
      {conversation.entries.map((entry) => entry.kind === 'user' ? (
        <UserEntry key={entry.id} entry={entry} onEdit={onEditUser} onRewind={onRewind} />
      ) : (
        <AssistantEntry entry={entry} key={entry.id} onRegenerate={onRegenerate} />
      ))}
      <div ref={end} className="thread-end" />
    </div>
  )
}
