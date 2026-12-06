import { useEffect, useRef, useState } from 'react'
import { Chevron, Copy, Pencil, Play, Refresh, Clock, Folder, Spark, Cpu } from './icons'
import type { Conversation, Entry, TraceItem } from './data'

/** 极简 Markdown：段落、### 标题、- 列表、**加粗**。真实实现会接渲染库。 */
function Rich({ text }: { text: string }) {
  const blocks = text.split(/\n{2,}/)
  return (
    <>
      {blocks.map((block, index) => {
        const lines = block.split('\n')
        if (lines[0].startsWith('### ')) {
          return <h3 key={index}>{inline(lines[0].slice(4))}</h3>
        }
        if (lines.every((line) => line.startsWith('- '))) {
          return <ul key={index}>{lines.map((line, i) => <li key={i}>{inline(line.slice(2))}</li>)}</ul>
        }
        return <p key={index}>{inline(lines.join(' '))}</p>
      })}
    </>
  )
}

function inline(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g)
  return parts.map((part, index) => part.startsWith('**') && part.endsWith('**')
    ? <strong key={index}>{part.slice(2, -2)}</strong>
    : <span key={index}>{part}</span>)
}

const fmtDuration = (ms?: number) => {
  if (!ms || ms < 0) return '0s'
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m${seconds}s`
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

function AssistantEntry({ entry }: { entry: Entry }) {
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
          <p className="trace-wait"><i />等待模型响应…</p>
        </>
      ) : (
        <>
          {trace.length > 0 && (
            <button className="run-summary" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
              <span>{entry.stopped ? '已停止' : '已完成'} {fmtDuration(elapsed)}</span>
              <Chevron size={11} className="chev" />
            </button>
          )}
          {open && <TraceList items={trace} />}
        </>
      )}

      {!entry.running && entry.text && <div className="assistant-body"><Rich text={entry.text} /></div>}

      {!entry.running && (
        <div className="msg-actions">
          <button><Copy size={12} />复制</button>
          <button><Refresh size={12} />重新生成</button>
          {entry.model && <span className="meta">{entry.model}</span>}
          {entry.at && <time>{entry.at}</time>}
        </div>
      )}
    </article>
  )
}

export function ChatView({ conversation, roleName }: { conversation: Conversation; roleName: string }) {
  const end = useRef<HTMLDivElement>(null)
  const last = conversation.entries[conversation.entries.length - 1]
  const follow = `${conversation.entries.length}:${last?.id ?? ''}:${last?.trace?.length ?? 0}:${last?.running ? 1 : 0}`

  // 新消息或新的过程条目出现时跟到底部，和真实对话一样
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end', behavior: 'smooth' })
  }, [follow])

  if (!conversation.entries.length) {
    return (
      <div className="welcome">
        <div className="welcome-mark">S</div>
        <h2>要在工作区里做什么？</h2>
        <p>{roleName} 会直接动手，需要时通过 OpenCode 读写工作区文件。也可以切到会议室先讨论方案，或让工作流按节点自动交接。</p>
        <div className="welcome-chips">
          {['梳理这个目录的结构', '写一份发布说明', '检查最近的代码改动'].map((sample) => (
            <button key={sample}>{sample}</button>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="thread">
      {conversation.entries.map((entry) => entry.kind === 'user' ? (
        <article className="entry user" key={entry.id}>
          <div className="bubble">{entry.text}</div>
          <div className="msg-actions">
            {entry.at && <time>{entry.at}</time>}
            <button><Copy size={12} /></button>
            <button><Pencil size={12} /></button>
            <button><Clock size={12} /></button>
          </div>
        </article>
      ) : (
        <AssistantEntry entry={entry} key={entry.id} />
      ))}
      <div ref={end} className="thread-end" />
    </div>
  )
}
