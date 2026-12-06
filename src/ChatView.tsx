import { Copy, Pencil, Refresh, Clock, Chevron } from './icons'
import type { Conversation, Entry } from './data'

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

function AssistantEntry({ entry }: { entry: Entry }) {
  return (
    <article className="entry">
      <div className="assistant-heading">
        <span className="agent-avatar">{entry.title.slice(0, 1)}</span>
        <h3>{entry.title}</h3>
        {entry.ms ? <small className="meta">已处理 {(entry.ms / 1000).toFixed(1)}s</small> : null}
      </div>

      <div className="assistant-body"><Rich text={entry.text} /></div>

      {entry.activities?.length ? (
        <details className="activity">
          <summary><Chevron size={11} />{entry.activities.length} 项执行记录</summary>
          {entry.activities.map((activity) => (
            <div className="activity-row" key={activity.id}>
              <span className="dot" />
              <div>
                <strong>{activity.title}</strong>
                {activity.detail && <pre title={activity.detail}>{activity.detail.replace(/\s*\n\s*/g, ' · ')}</pre>}
              </div>
            </div>
          ))}
        </details>
      ) : null}

      <div className="msg-actions">
        <button><Copy size={12} />复制</button>
        <button><Refresh size={12} />重新生成</button>
        {entry.model && <span className="meta">{entry.model}</span>}
        {entry.at && <time>{entry.at}</time>}
      </div>
    </article>
  )
}

export function ChatView({ conversation, roleName }: { conversation: Conversation; roleName: string }) {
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
    </div>
  )
}
