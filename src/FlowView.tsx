import { useRef, useState } from 'react'
import { Check, Copy, Flag, Link, Play, Plus, Stop, Trash } from './icons'
import { RoleAvatar } from './RoleAvatar'
import { ContextMenu } from './ContextMenu'
import type { MenuItem } from './ContextMenu'
import type { Role } from './data'

export type BlockKind = 'input' | 'agent' | 'review' | 'gate' | 'output'
export type FlowBlock = { id: string; kind: BlockKind; roleId?: string; label: string; x: number; y: number }
export type FlowEdge = { id: string; from: string; to: string }
export type FlowState = {
  blocks: FlowBlock[]
  edges: FlowEdge[]
  zoom: number
  running: boolean
  activeId: string | null
  startId: string | null
  log: string[]
}

export const blockWidth = 186
export const blockHeight = 64

const kindMeta: Record<BlockKind, { label: string; color: string }> = {
  input: { label: '入口', color: '#8a7cf0' },
  agent: { label: '执行', color: '#57a6e0' },
  review: { label: '检查', color: '#d8a15c' },
  gate: { label: '汇聚', color: '#6fbf9a' },
  output: { label: '交付', color: '#e07a7a' },
}

export const initialFlow: FlowState = { blocks: [], edges: [], zoom: 1, running: false, activeId: null, startId: null, log: [] }

let seq = 0
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${seq++}`

function templates(roles: Role[]): Record<string, FlowBlock[]> {
  const find = (name: string) => roles.find((role) => role.name === name)?.id
  const mk = (kind: BlockKind, label: string, x: number, y: number, roleName?: string): FlowBlock => ({
    id: nextId('b'), kind, label, x, y, roleId: roleName ? find(roleName) : undefined,
  })
  return {
    pipeline: [
      mk('input', '接到任务', 40, 80),
      mk('agent', '理解并写成规格', 280, 80, '架构师'),
      mk('agent', '拆成小任务', 520, 80, '主持人'),
      mk('agent', '实现', 760, 80, '实现工程师'),
      mk('review', '评审', 1000, 80, '评审员'),
      mk('output', '交付给你', 1240, 80),
    ],
    parallel: [
      mk('input', '接到任务', 40, 150),
      mk('agent', '实现', 280, 150, '实现工程师'),
      mk('review', '检查 · 风险', 520, 40, '评审员'),
      mk('review', '检查 · 架构', 520, 150, '架构师'),
      mk('review', '检查 · 资料', 520, 260, '调研员'),
      mk('gate', '全部通过', 760, 150),
      mk('output', '交付给你', 1000, 150),
    ],
    company: [
      mk('input', '接到需求', 40, 120),
      mk('agent', '理解 · 写成规格', 260, 120, '架构师'),
      mk('agent', '拆成小任务', 480, 120, '主持人'),
      mk('agent', '执行一个任务', 700, 40, '实现工程师'),
      mk('review', '复核 · 风险', 920, -40, '评审员'),
      mk('review', '复核 · 架构', 920, 40, '架构师'),
      mk('gate', '全部确认', 1140, 40),
      mk('agent', '回派单人确认', 1360, 60, '主持人'),
      mk('gate', '小任务全部完成', 1580, 60),
      mk('agent', '终审', 1800, 60, '架构师'),
      mk('output', '交给你', 2020, 60),
    ],
  }
}

export function FlowView({ state, onChange, roles, onOpenLibrary }: {
  state: FlowState
  onChange: (next: FlowState | ((current: FlowState) => FlowState)) => void
  roles: Role[]
  onOpenLibrary: () => void
}) {
  const canvas = useRef<HTMLDivElement>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number; moved: boolean } | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; block: FlowBlock } | null>(null)
  const timers = useRef<number[]>([])

  const roleOf = (id?: string) => roles.find((role) => role.id === id)

  const toLocal = (clientX: number, clientY: number) => {
    const rect = canvas.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return { x: (clientX - rect.left) / state.zoom, y: (clientY - rect.top) / state.zoom }
  }

  const addBlock = (roleId: string, x: number, y: number) => {
    const role = roleOf(roleId)
    const block: FlowBlock = { id: nextId('b'), kind: 'agent', roleId, label: role?.name ?? '任务', x, y }
    onChange((current) => ({ ...current, blocks: [...current.blocks, block], startId: current.startId ?? block.id }))
  }

  const removeBlock = (id: string) => onChange((current) => ({
    ...current,
    blocks: current.blocks.filter((block) => block.id !== id),
    edges: current.edges.filter((edge) => edge.from !== id && edge.to !== id),
    startId: current.startId === id ? null : current.startId,
  }))

  const duplicate = (block: FlowBlock) => onChange((current) => ({
    ...current,
    blocks: [...current.blocks, { ...block, id: nextId('b'), x: block.x + 26, y: block.y + 26 }],
  }))

  const connect = (from: string, to: string) => {
    if (from === to) return
    onChange((current) => current.edges.some((edge) => edge.from === from && edge.to === to)
      ? current
      : { ...current, edges: [...current.edges, { id: nextId('e'), from, to }] })
  }

  const applyTemplate = (key: string) => {
    const blocks = templates(roles)[key]
    if (!blocks) return
    const link = (from: number, to: number) => ({ id: nextId('e'), from: blocks[from].id, to: blocks[to].id })
    const edges: FlowEdge[] = key === 'pipeline'
      ? blocks.slice(0, -1).map((_, index) => link(index, index + 1))
      : key === 'parallel'
        ? [link(0, 1), link(1, 2), link(1, 3), link(1, 4), link(2, 5), link(3, 5), link(4, 5), link(5, 6)]
        : [link(0, 1), link(1, 2), link(2, 3), link(3, 4), link(3, 5), link(4, 6), link(5, 6),
          link(6, 7), link(7, 8), link(8, 9), link(9, 10)]
    onChange({ ...initialFlow, zoom: state.zoom, blocks, edges, startId: blocks[0].id })
  }

  const run = () => {
    if (!state.blocks.length || state.running) return
    timers.current.forEach((timer) => window.clearTimeout(timer))
    timers.current = []

    const start = state.startId ?? state.blocks[0].id
    const done = new Set<string>()
    const order: string[] = []
    const incoming = (id: string) => state.edges.filter((edge) => edge.to === id)

    const visit = (id: string) => {
      if (done.has(id)) return
      const parents = incoming(id)
      if (parents.length && !parents.every((edge) => done.has(edge.from))) return
      done.add(id)
      order.push(id)
      state.edges.filter((edge) => edge.from === id).forEach((edge) => visit(edge.to))
    }
    visit(start)
    // 未被起点连通的部分不参与运行

    onChange((current) => ({ ...current, running: true, log: [], activeId: order[0] ?? null }))
    order.forEach((id, index) => {
      const timer = window.setTimeout(() => {
        const block = state.blocks.find((item) => item.id === id)
        const name = block?.roleId ? roleOf(block.roleId)?.name : block?.label
        onChange((current) => ({
          ...current,
          activeId: id,
          log: [...current.log, `${index + 1}/${order.length} · ${name ?? '节点'}${block?.kind === 'gate' ? '（汇聚确认）' : ''}`],
        }))
      }, index * 820)
      timers.current.push(timer)
    })
    timers.current.push(window.setTimeout(() => {
      onChange((current) => ({ ...current, running: false, activeId: null }))
    }, order.length * 820 + 400))
  }

  const stop = () => {
    timers.current.forEach((timer) => window.clearTimeout(timer))
    timers.current = []
    onChange((current) => ({ ...current, running: false, activeId: null }))
  }

  const path = (from: FlowBlock, to: FlowBlock) => {
    const x1 = from.x + blockWidth
    const y1 = from.y + blockHeight / 2
    const x2 = to.x
    const y2 = to.y + blockHeight / 2
    const bend = Math.max(36, Math.abs(x2 - x1) / 2)
    return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
  }

  const blockMenu = (block: FlowBlock): MenuItem[] => [
    { id: 'copy', label: '复制积木', icon: <Copy size={14} />, onSelect: () => duplicate(block) },
    {
      id: 'start', label: state.startId === block.id ? '取消起点' : '设为起点', icon: <Flag size={14} />,
      onSelect: () => onChange((current) => ({ ...current, startId: current.startId === block.id ? null : block.id })),
    },
    {
      id: 'kind', label: '切换类型', icon: <Check size={14} />,
      children: (Object.keys(kindMeta) as BlockKind[]).map((kind) => ({
        id: kind, label: kindMeta[kind].label, disabled: block.kind === kind,
        onSelect: () => onChange((current) => ({
          ...current, blocks: current.blocks.map((item) => item.id === block.id ? { ...item, kind } : item),
        })),
      })),
    },
    { id: 'sep', label: '', separator: true },
    { id: 'delete', label: '删除积木', icon: <Trash size={14} />, danger: true, onSelect: () => removeBlock(block.id) },
  ]

  return (
    <div className="flow-shell">
      <div className="flow-toolbar">
        <button className="primary" onClick={run} disabled={state.running || !state.blocks.length}><Play size={13} />启动</button>
        <button onClick={stop} disabled={!state.running}><Stop size={12} />停止</button>
        <span className="flow-count">{state.blocks.length} 个积木 · {state.edges.length} 条连线</span>
        <div className="flow-zoom">
          <button className="icon-btn" onClick={() => onChange((current) => ({ ...current, zoom: Math.max(0.5, Number((current.zoom - 0.1).toFixed(2))) }))} title="缩小">−</button>
          <span>{Math.round(state.zoom * 100)}%</span>
          <button className="icon-btn" onClick={() => onChange((current) => ({ ...current, zoom: Math.min(1.8, Number((current.zoom + 0.1).toFixed(2))) }))} title="放大">＋</button>
        </div>
        <select className="flow-template" defaultValue=""
          onChange={(event) => { if (event.target.value) applyTemplate(event.target.value); event.target.value = '' }}>
          <option value="">套用模板…</option>
          <option value="pipeline">部门流水线</option>
          <option value="parallel">并行检查</option>
          <option value="company">全自动交付（含复核）</option>
        </select>
        <button className="icon-btn" title="清空画布" onClick={() => onChange(initialFlow)} disabled={state.running}><Trash size={14} /></button>
      </div>

      <div className="flow-canvas-wrap" ref={canvas}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault()
          const roleId = event.dataTransfer.getData('role')
          if (!roleId) return
          const point = toLocal(event.clientX, event.clientY)
          addBlock(roleId, Math.max(8, point.x - blockWidth / 2), Math.max(8, point.y - blockHeight / 2))
        }}>
        <div className="flow-stage" style={{ transform: `scale(${state.zoom})` }}>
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

          {state.blocks.map((block) => {
            const role = roleOf(block.roleId)
            const meta = kindMeta[block.kind]
            const active = state.activeId === block.id
            const gates = state.edges.filter((edge) => edge.to === block.id).length
            return (
              <div key={block.id}
                className={`flow-block${active ? ' active' : ''}${state.startId === block.id ? ' is-start' : ''}`}
                style={{ left: block.x, top: block.y, borderLeftColor: meta.color }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  setMenu({ x: event.clientX, y: event.clientY, block })
                }}
                onPointerDown={(event) => {
                  if ((event.target as HTMLElement).closest('button')) return
                  const rect = event.currentTarget.getBoundingClientRect()
                  setDrag({ id: block.id, dx: (event.clientX - rect.left) / state.zoom, dy: (event.clientY - rect.top) / state.zoom, moved: false })
                  event.currentTarget.setPointerCapture(event.pointerId)
                }}
                onPointerMove={(event) => {
                  if (!drag || drag.id !== block.id) return
                  const point = toLocal(event.clientX, event.clientY)
                  if (!drag.moved) setDrag({ ...drag, moved: true })
                  onChange((current) => ({
                    ...current,
                    blocks: current.blocks.map((item) => item.id === block.id
                      ? { ...item, x: Math.max(4, point.x - drag.dx), y: Math.max(4, point.y - drag.dy) }
                      : item),
                  }))
                }}
                onPointerUp={() => setDrag(null)}
                onClick={() => {
                  if (drag?.moved) return
                  if (pending && pending !== block.id) { connect(pending, block.id); setPending(null) }
                }}>
                <span className="block-kind" style={{ background: meta.color }}>{meta.label}</span>
                <span className="block-body">
                  <span className="block-icon"><RoleAvatar value={role?.avatar} name={block.label} size={20} /></span>
                  <span className="block-text">
                    <strong>{block.label}</strong>
                    <small>{role ? role.name : block.kind === 'gate' ? `${gates} 路汇入` : meta.label}</small>
                  </span>
                </span>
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
        </div>

        {!state.blocks.length && (
          <div className="flow-empty">
            <strong>把右边的角色拖进来，或套用模板</strong>
            <span>每个角色是一块积木。链接按钮 → 点下一块形成流程；一块积木可以连出多条，形成并行；汇聚积木会等所有上游完成。</span>
            <button onClick={onOpenLibrary}><Plus size={13} />角色库</button>
          </div>
        )}
        {pending && <div className="flow-hint">已选中起点，点击目标积木完成连线（Esc 取消）</div>}
      </div>

      <div className="flow-log">
        {state.log.length ? state.log.map((line, index) => <span key={index}>{line}</span>) : <span className="muted">运行后这里显示每一步的进度。</span>}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={blockMenu(menu.block)} onClose={() => setMenu(null)} />}
    </div>
  )
}
