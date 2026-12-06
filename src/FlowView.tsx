import { useRef, useState } from 'react'
import { Play, Stop, Trash, Flag, Link } from './icons'
import { RoleAvatar } from './RoleAvatar'
import type { Role } from './data'

export type FlowBlock = { id: string; roleId: string; x: number; y: number; note?: string }
export type FlowEdge = { id: string; from: string; to: string }
export type FlowState = {
  blocks: FlowBlock[]
  edges: FlowEdge[]
  running: boolean
  activeId: string | null
  startId: string | null
  endId: string | null
  log: string[]
}

export const blockWidth = 178
export const blockHeight = 62

export const initialFlow: FlowState = { blocks: [], edges: [], running: false, activeId: null, startId: null, endId: null, log: [] }

const categoryColor: Record<string, string> = {
  协作: '#8a7cf0',
  研发: '#57a6e0',
  研究: '#7fbe6a',
  写作: '#d8a15c',
}

let seq = 0
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${seq++}`

export function FlowView({ state, onChange, roles, onPickRole }: {
  state: FlowState
  onChange: (next: FlowState | ((current: FlowState) => FlowState)) => void
  roles: Role[]
  onPickRole: (roleId: string) => void
}) {
  const canvas = useRef<HTMLDivElement>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number; moved: boolean } | null>(null)
  const timer = useRef<number | null>(null)

  const roleOf = (roleId: string) => roles.find((role) => role.id === roleId)

  const toCanvas = (clientX: number, clientY: number) => {
    const rect = canvas.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return {
      x: Math.max(8, Math.min(rect.width - blockWidth - 8, clientX - rect.left - blockWidth / 2)),
      y: Math.max(8, Math.min(rect.height - blockHeight - 8, clientY - rect.top - blockHeight / 2)),
    }
  }

  const addBlock = (roleId: string, x: number, y: number) => {
    const block = { id: nextId('b'), roleId, x, y }
    onChange((current) => ({
      ...current,
      blocks: [...current.blocks, block],
      startId: current.startId ?? block.id,
    }))
  }

  const removeBlock = (id: string) => onChange((current) => ({
    ...current,
    blocks: current.blocks.filter((block) => block.id !== id),
    edges: current.edges.filter((edge) => edge.from !== id && edge.to !== id),
    startId: current.startId === id ? null : current.startId,
    endId: current.endId === id ? null : current.endId,
  }))

  const connect = (from: string, to: string) => {
    if (from === to) return
    onChange((current) => current.edges.some((edge) => edge.from === from && edge.to === to)
      ? current
      : { ...current, edges: [...current.edges, { id: nextId('e'), from, to }] })
  }

  const run = () => {
    if (!state.blocks.length) return
    const start = state.startId ?? state.blocks[0].id
    const order: string[] = []
    const seen = new Set<string>()
    let cursor: string | null = start
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      order.push(cursor)
      cursor = state.edges.find((edge) => edge.from === cursor)?.to ?? null
    }
    onChange((current) => ({ ...current, running: true, log: [], activeId: order[0] ?? null }))
    order.forEach((id, index) => {
      window.setTimeout(() => {
        const role = roleOf(state.blocks.find((block) => block.id === id)?.roleId ?? '')
        onChange((current) => ({
          ...current,
          activeId: id,
          log: [...current.log, `${index + 1}/${order.length} · ${role?.name ?? '角色'} 完成一步`],
        }))
      }, index * 900)
    })
    window.setTimeout(() => {
      onChange((current) => ({ ...current, running: false, activeId: null, endId: order.at(-1) ?? null }))
    }, order.length * 900 + 300)
  }

  const stop = () => {
    if (timer.current) window.clearTimeout(timer.current)
    onChange((current) => ({ ...current, running: false, activeId: null }))
  }

  const path = (from: FlowBlock, to: FlowBlock) => {
    const x1 = from.x + blockWidth
    const y1 = from.y + blockHeight / 2
    const x2 = to.x
    const y2 = to.y + blockHeight / 2
    const bend = Math.max(40, Math.abs(x2 - x1) / 2)
    return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
  }

  return (
    <div className="flow-shell">
      <div className="flow-toolbar">
        <button className="primary" onClick={run} disabled={state.running || !state.blocks.length}><Play size={13} />启动</button>
        <button onClick={stop} disabled={!state.running}><Stop size={12} />停止</button>
        <span className="flow-count">{state.blocks.length} 个积木 · {state.edges.length} 条连线</span>
        <button className="icon-btn" title="清空画布" onClick={() => onChange(initialFlow)} disabled={state.running}><Trash size={14} /></button>
      </div>

      <div className="flow-canvas-wrap"
        ref={canvas}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault()
          const roleId = event.dataTransfer.getData('role')
          if (!roleId) return
          const { x, y } = toCanvas(event.clientX, event.clientY)
          addBlock(roleId, x, y)
        }}
        onClick={(event) => { if (event.target === event.currentTarget) setPending(null) }}>
        <svg className="flow-paths">
          {state.edges.map((edge) => {
            const from = state.blocks.find((block) => block.id === edge.from)
            const to = state.blocks.find((block) => block.id === edge.to)
            if (!from || !to) return null
            return (
              <g key={edge.id} className={state.activeId === edge.from ? 'flow-path on' : 'flow-path'}>
                <path d={path(from, to)} />
                <circle cx={to.x} cy={to.y + blockHeight / 2} r={3} />
              </g>
            )
          })}
        </svg>

        {!state.blocks.length && (
          <div className="flow-empty">
            <strong>把右边的角色拖进来</strong>
            <span>每个角色是一块积木。从积木右侧的圆点连到下一块的左侧圆点，就形成一条流程。</span>
          </div>
        )}

        {state.blocks.map((block) => {
          const role = roleOf(block.roleId)
          const isStart = state.startId === block.id
          const isEnd = state.endId === block.id
          const active = state.activeId === block.id
          return (
            <div key={block.id}
              className={`flow-block${active ? ' active' : ''}${isStart ? ' is-start' : ''}${isEnd ? ' is-end' : ''}`}
              style={{ left: block.x, top: block.y, borderLeftColor: categoryColor[role?.category ?? '研发'] ?? '#57a6e0' }}
              onPointerDown={(event) => {
                if ((event.target as HTMLElement).closest('.port, .block-btn')) return
                const rect = event.currentTarget.getBoundingClientRect()
                setDrag({ id: block.id, dx: event.clientX - rect.left, dy: event.clientY - rect.top, moved: false })
                event.currentTarget.setPointerCapture(event.pointerId)
              }}
              onPointerMove={(event) => {
                if (!drag || drag.id !== block.id) return
                const rect = canvas.current?.getBoundingClientRect()
                if (!rect) return
                const x = Math.max(4, Math.min(rect.width - blockWidth - 4, event.clientX - rect.left - drag.dx))
                const y = Math.max(4, Math.min(rect.height - blockHeight - 4, event.clientY - rect.top - drag.dy))
                setDrag({ ...drag, moved: true })
                onChange((current) => ({ ...current, blocks: current.blocks.map((item) => item.id === block.id ? { ...item, x, y } : item) }))
              }}
              onPointerUp={() => setDrag(null)}
              onClick={() => {
                if (drag?.moved) return
                if (pending && pending !== block.id) { connect(pending, block.id); setPending(null) }
              }}>
              <span className="block-notch" />
              <span className="block-icon"><RoleAvatar value={role?.avatar} name={role?.name ?? '?'} size={22} /></span>
              <span className="block-text">
                <strong>{role?.name ?? '未知角色'}</strong>
                <small>{role?.category ?? ''} · {role?.model ?? ''}</small>
              </span>
              <button className="block-btn start" title={isStart ? '取消起点' : '设为起点'}
                onClick={() => onChange((current) => ({ ...current, startId: isStart ? null : block.id }))}>
                <Flag size={11} />
              </button>
              <button className={pending === block.id ? 'block-btn link on' : 'block-btn link'} title="从这里连到下一块"
                onClick={() => setPending(pending === block.id ? null : block.id)}>
                <Link size={11} />
              </button>
              <button className="block-btn" title="删除" onClick={() => removeBlock(block.id)}><Trash size={11} /></button>

              <button className={`port in${pending ? ' live' : ''}`} title="输入"
                onClick={() => { if (pending) { connect(pending, block.id); setPending(null) } }} />
              <button className="port out" title="从此处连线"
                onClick={() => setPending(pending === block.id ? null : block.id)} />
            </div>
          )
        })}

        {pending && <div className="flow-hint">已选中起点积木，点击另一块的左侧圆点完成连线（Esc 取消）</div>}
      </div>

      <div className="flow-log">
        {state.log.length ? state.log.map((line, index) => <span key={index}>{line}</span>) : <span className="muted">运行后这里显示每一步的进度。</span>}
      </div>

      <div className="flow-tip">
        点击积木右侧圆点 → 再点另一块左侧圆点即可连线；旗子按钮把积木设为起点，最后一块就是终点。
        <button className="link-back" onClick={() => onPickRole(roles[0]?.id ?? '')}>从角色库选人</button>
      </div>
    </div>
  )
}
