import { Download, Users } from './icons'
import { meetingEntries, meetingSeats } from './data'

export function MeetingView() {
  return (
    <>
      <section className="meeting-board">
        <div className="meeting-head">
          <Users size={15} />
          <h2>架构拆分方案评审</h2>
          <span className="round">第 2 轮 · 4 位与会</span>
        </div>
        <div className="seats">
          {meetingSeats.map((seat) => (
            <span className="seat" key={seat.id}>
              <span className="mark">{seat.mark}</span>{seat.name}
            </span>
          ))}
        </div>
      </section>

      <div className="thread">
        {meetingEntries.map((entry) => (
          <article className="entry" key={entry.id}>
            <div className="assistant-heading">
              <span className="agent-avatar">{entry.title.slice(0, 1)}</span>
              <h3>{entry.title}</h3>
              {entry.round ? <small className="meta">第 {entry.round} 轮</small> : null}
              {entry.kind === 'result' && <button className="icon-btn" style={{ marginInlineStart: 8 }}><Download size={13} /></button>}
            </div>
            <div className="assistant-body" style={{ whiteSpace: 'pre-wrap' }}>{entry.text}</div>
          </article>
        ))}
      </div>
    </>
  )
}
