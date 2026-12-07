import { useEffect, useRef, useState } from 'react'
import { groupByWave, planFlow } from './flowEngine'
import { Check, Copy, Flag, Link, Play, Plus, Stop, Trash } from './icons'
import { RoleAvatar } from './RoleAvatar'
import { ContextMenu } from './ContextMenu'
import type { MenuItem } from './ContextMenu'
import type { Role } from './data'

export type BlockKind = 'input' | 'agent' | 'review' | 'gate' | 'output'
export type FlowBlock = { id: string; kind: BlockKind; roleId?: string; label: string; x: number; y: number }
export type FlowEdge = { id: string; from: string; to: string; loop?: boolean }
export type FlowLogEntry = { key: string; text: string; kind: BlockKind }
export type FlowState = {
  blocks: FlowBlock[]
  edges: FlowEdge[]
  zoom: number
  panX: number
  panY: number
  running: boolean
  activeIds: string[]
  doneIds: string[]
  startId: string | null
  log: FlowLogEntry[]
  progress: string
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

export const initialFlow: FlowState = {
  blocks: [], edges: [], zoom: 1, panX: 0, panY: 0,
  running: false, activeIds: [], doneIds: [], startId: null, log: [], progress: '',
}

let seq = 0
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${seq++}`

type Template = { blocks: FlowBlock[]; links: Array<{ from: number; to: number; loop?: boolean }> }

function templates(roles: Role[]): Record<string, Template> {
  const find = (name: string) => roles.find((role) => role.name === name)?.id
  const mk = (kind: BlockKind, label: string, x: number, y: number, roleName?: string): FlowBlock => ({
    id: nextId('b'), kind, label, x, y, roleId: roleName ? find(roleName) : undefined,
  })
  return {
    pipeline: {
      blocks: [
        mk('input', '接到任务', 40, 80),
        mk('agent', '理解并写成规格', 250, 80, '架构师'),
        mk('agent', '拆成小任务', 460, 80, '主持人'),
        mk('agent', '实现', 670, 80, '实现工程师'),
        mk('review', '评审', 880, 80, '评审员'),
        mk('output', '交付给你', 1090, 80),
      ],
      links: [0, 1, 2, 3, 4, 5].slice(0, -1).map((index) => ({ from: index, to: index + 1 })),
    },
    parallel: {
      blocks: [
        mk('input', '接到任务', 40, 150),
        mk('agent', '实现', 250, 150, '实现工程师'),
        mk('review', '检查 · 风险', 460, 40, '评审员'),
        mk('review', '检查 · 架构', 460, 150, '架构师'),
        mk('review', '检查 · 资料', 460, 260, '调研员'),
        mk('gate', '全部通过', 670, 150),
        mk('output', '交付给你', 880, 150),
      ],
      links: [
        { from: 0, to: 1 }, { from: 1, to: 2 }, { from: 1, to: 3 }, { from: 1, to: 4 },
        { from: 2, to: 5 }, { from: 3, to: 5 }, { from: 4, to: 5 }, { from: 5, to: 6 },
      ],
    },
    company: {
      blocks: [
        mk('input', '接到需求', 40, 80),
        mk('agent', '理解 · 写成规格', 250, 80, '架构师'),
        mk('agent', '拆成小任务', 460, 80, '主持人'),
        mk('agent', '执行一个任务', 670, 80, '实现工程师'),
        mk('review', '复核 · 风险', 880, 10, '评审员'),
        mk('review', '复核 · 架构', 880, 150, '架构师'),
        mk('gate', '全部确认', 1090, 80),
        mk('agent', '回派单人确认', 1300, 80, '主持人'),
        mk('gate', '小任务全部完成', 1510, 80),
        mk('agent', '终审', 1720, 80, '架构师'),
        mk('output', '交给你', 1930, 80),
      ],
      links: [
        { from: 0, to: 1 }, { from: 1, to: 2 }, { from: 2, to: 3 },
        { from: 3, to: 4 }, { from: 3, to: 5 },
        { from: 4, to: 6 }, { from: 5, to: 6 }, { from: 6, to: 7 },
        { from: 7, to: 3, loop: true },
        { from: 7, to: 8 }, { from: 8, to: 9 }, { from: 9, to: 10 },
      ],
    },
  }
}

export function FlowView({ state, onChange, roles, canUndo, onUndo, onOpenLibrary }: {
  state: FlowState
  onChange: (next: FlowState | ((current: FlowState) => FlowState)) => void
  roles: Role[]
  canUndo: boolean
  onUndo: () => void
  onOpenLibrary: () => void
}) {
  const canvas = useRef<HTMLDivElement>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number; moved: boolean } | null>(null)
  const [pan, setPan] = useState<{ sx: number; sy: number; px: number; py: number } | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; block: FlowBlock } | null>(null)
  const timers = useRef<number[]>([])
  const token = useRef(0)

  const roleOf = (id?: string) => roles.find((role) => role.id === id)

  /* 画布内容尺寸：积木能画多远，stage 就多大，否则长链会被裁掉 */
  const content = (() => {
    let w = 320
    let h = 240
    for (const block of state.blocks) {
      w = Math.max(w, block.x + blockWidth + 48)
      h = Math.max(h, block.y + blockHeight + (state.edges.some((edge) => edge.loop) ? 96 : 56))
    }
    return { w, h }
  })()

  /** 把全部积木缩放到可视区（长链也能一眼看全） */
  const fitTo = (blocks: FlowBlock[]) => {
    const rect = canvas.current?.getBoundingClientRect()
    if (!rect || !blocks.length) return null
    const w = Math.max(...blocks.map((block) => block.x + blockWidth)) + 28
    const h = Math.max(...blocks.map((block) => block.y + blockHeight)) + 96
    const zoom = Math.min(1, Math.max(0.15, Math.min((rect.width - 28) / w, (rect.height - 28) / h)))
    return {
      zoom: Number(zoom.toFixed(3)),
      panX: Math.round(Math.max(0, (rect.width - w * zoom) / 2)),
      panY: Math.round(Math.max(0, (rect.height - h * zoom) / 2)),
    }
  }

  const fit = () => {
    const next = fitTo(state.blocks)
    if (next) onChange((item) => ({ ...item, ...next }))
  }

  const toLocal = (clientX: number, clientY: number) => {
    const rect = canvas.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return { x: (clientX - rect.left - state.panX) / state.zoom, y: (clientY - rect.top - state.panY) / state.zoom }
  }

  /* 滚轮缩放：以光标为锚点，缩放前后光标下的点不动 */
  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const px = event.clientX - rect.left
      const py = event.clientY - rect.top
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
      onChange((current) => {
        const zoom = Math.min(1.8, Math.max(0.15, Number((current.zoom * factor).toFixed(3))))
        if (zoom === current.zoom) return current
        const ratio = zoom / current.zoom
        return {
          ...current,
          zoom,
          panX: px - (px - current.panX) * ratio,
          panY: py - (py - current.panY) * ratio,
        }
      })
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [onChange])

  /* 进入画布时，如果内容已经超出视口（比如长链/上次缩放到局部），自动适配一次 */
  const fitted = useRef(false)
  useEffect(() => {
    if (fitted.current) return
    fitted.current = true
    const rect = canvas.current?.getBoundingClientRect()
    if (!rect || !state.blocks.length) return
    const right = state.panX + content.w * state.zoom
    const bottom = state.panY + content.h * state.zoom
    if (right > rect.width + 2 || bottom > rect.height + 2 || right < 0 || bottom < 0) {
      const next = fitTo(state.blocks)
      if (next) onChange((item) => ({ ...item, ...next }))
    }
  }, [])

  /* 切走模式时把播放停下来：定时器会随组件卸载消失，状态必须一起归位 */
  useEffect(() => () => {
    token.current += 1
    timers.current.forEach((timer) => window.clearTimeout(timer))
    timers.current = []
    onChange((item) => item.running
      ? { ...item, running: false, activeIds: [], progress: '已离开画布，运行已停止' }
      : item)
  }, [])

  useEffect(() => {
    if (!pending) return
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setPending(null) }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [pending])

  const addBlock = (roleId: string, x: number, y: number) => {
    const role = roleOf(roleId)
    const block: FlowBlock = { id: nextId('b'), kind: 'agent', roleId, label: role?.name ?? '任务', x, y }
    onChange((current) => {
      const next = { ...current, blocks: [...current.blocks, block], startId: current.startId ?? block.id }
      /* 新积木落在可视区外时，把画布往它那边挪一点，免得「加了但看不见」 */
      const rect = canvas.current?.getBoundingClientRect()
      if (!rect) return next
      const right = current.panX + (x + blockWidth) * current.zoom
      const bottom = current.panY + (y + blockHeight) * current.zoom
      return {
        ...next,
        panX: right > rect.width - 10
          ? Math.min(current.panX, rect.width - (x + blockWidth) * current.zoom - 16)
          : current.panX,
        panY: bottom > rect.height - 10
          ? Math.min(current.panY, rect.height - (y + blockHeight) * current.zoom - 16)
          : current.panY,
      }
    })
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
    onChange((current) => {
      if (current.edges.some((edge) => edge.from === from && edge.to === to)) return current
      const source = current.blocks.find((block) => block.id === from)
      const target = current.blocks.find((block) => block.id === to)
      // 往左连 = 返回上级：不是重复执行，是把结果交回上面那个节点再判断
      const loop = Boolean(source && target && target.x < source.x)
      return { ...current, edges: [...current.edges, { id: nextId('e'), from, to, loop }] }
    })
  }

  const applyTemplate = (key: string) => {
    const template = templates(roles)[key]
    if (!template) return
    const { blocks, links } = template
    const edges: FlowEdge[] = links.map((link) => ({
      id: nextId('e'), from: blocks[link.from].id, to: blocks[link.to].id, loop: link.loop,
    }))
    const placement = fitTo(blocks) ?? { zoom: 1, panX: 0, panY: 0 }
    onChange({ ...initialFlow, ...placement, blocks, edges, startId: blocks[0].id })
  }

  const clearTimers = () => {
    timers.current.forEach((timer) => window.clearTimeout(timer))
    timers.current = []
  }

  const sleep = (ms: number) => new Promise<void>((resolve) => {
    const timer = window.setTimeout(resolve, ms)
    timers.current.push(timer)
  })

  /**
   * 运行：先由 flowEngine 算出「按波次排好的执行计划」，再照计划播放。
   * 计划是纯函数，语义（等齐所有入边、多条出边并行、返回边不当作下一步）在 tests/flow-engine.test.mjs 里有断言。
   * 这里只跑「一遍路径」做结构预览：真正的逐级回传由 docs/ORCHESTRATION.md 的调度器负责。
   */
  const run = () => {
    if (!state.blocks.length || state.running) return
    clearTimers()
    const current = ++token.current
    const alive = () => token.current === current
    const byId = new Map(state.blocks.map((block) => [block.id, block]))
    // 单次路径预览：回传/派发由调度器实现，画布不假装自己会循环
    const rounds = 1
    const pace = 900
    const steps = planFlow(state.blocks, state.edges, rounds, state.startId ?? state.blocks[0].id)
    if (!steps.length) {
      onChange((item) => ({ ...item, progress: '没有可执行的路径，检查起点和连线' }))
      return
    }
    const waves = groupByWave(steps)

    const detail = (id: string) => {
      const block = byId.get(id)
      const role = block?.roleId ? roleOf(block.roleId)?.name : undefined
      const suffix = block?.kind === 'review' ? ' · 给出结论' : block?.kind === 'gate' ? ' · 等齐入边' : role ? ` · ${role}` : ''
      return `${block?.label ?? id}${suffix}`
    }

    onChange((item) => ({ ...item, running: true, activeIds: [], doneIds: [], log: [], progress: '准备执行 · 预览一次路径' }))

    const play = async () => {
      for (const wave of waves) {
        if (!alive()) return
        const ids = wave.map((step) => step.id)
        onChange((item) => ({
          ...item,
          activeIds: ids,
          progress: wave.map((step) => detail(step.id)).join(' / '),
          log: [
            ...item.log,
            ...wave.map((step, index) => ({
              key: `${step.id}-${item.log.length + index}`,
              text: detail(step.id),
              kind: byId.get(step.id)?.kind ?? 'agent' as BlockKind,
            })),
          ],
        }))
        await sleep(pace)
        if (!alive()) return
        onChange((item) => ({ ...item, activeIds: [], doneIds: [...new Set([...item.doneIds, ...ids])] }))
      }
      if (!alive()) return
      clearTimers()
      onChange((item) => ({ ...item, running: false, activeIds: [], progress: '预览完成' }))
    }
    void play()
  }

  const stop = () => {
    token.current += 1
    clearTimers()
    onChange((item) => ({ ...item, running: false, activeIds: [], progress: '已手动停止' }))
  }

  const path = (from: FlowBlock, to: FlowBlock, loop?: boolean) => {
    const x1 = from.x + blockWidth
    const y1 = from.y + blockHeight / 2
    const x2 = to.x
    const y2 = to.y + blockHeight / 2
    if (loop) {
      const drop = Math.max(from.y, to.y) + blockHeight + 54
      return `M ${x1} ${y1} C ${x1 + 70} ${drop}, ${x2 - 70} ${drop}, ${x2} ${y2}`
    }
    const bend = Math.max(36, Math.abs(x2 - x1) / 2)
    return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
  }

  const blockMenu = (block: FlowBlock): MenuItem[] => [
    { id: 'copy', label: '复制积木', icon: <Copy size={14} />, onSelect: () => duplicate(block) },
    {
      id: 'start', label: state.startId === block.id ? '取消起点' : '设为起点', icon: <Flag size={14} />,
      onSelect: () => onChange((item) => ({ ...item, startId: item.startId === block.id ? null : block.id })),
    },
    {
      id: 'kind', label: '切换类型', icon: <Check size={14} />,
      children: (Object.keys(kindMeta) as BlockKind[]).map((kind) => ({
        id: kind, label: kindMeta[kind].label, disabled: block.kind === kind,
        onSelect: () => onChange((item) => ({
          ...item, blocks: item.blocks.map((value) => value.id === block.id ? { ...value, kind } : value),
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
        <button onClick={onUndo} disabled={!canUndo || state.running} title="撤销上一步（Ctrl/Cmd + Z）">撤销</button>
        <span className="flow-count">{state.blocks.length} 个积木 · {state.edges.length} 条连线</span>
        <div className="flow-zoom">
          <button className="icon-btn" onClick={() => onChange((item) => ({ ...item, zoom: Math.max(0.15, Number((item.zoom - 0.1).toFixed(2))) }))} title="缩小">−</button>
          <button className="flow-zoom-value" title="复位视图"
            onClick={() => onChange((item) => ({ ...item, zoom: 1, panX: 0, panY: 0 }))}>{Math.round(state.zoom * 100)}%</button>
          <button className="icon-btn" onClick={() => onChange((item) => ({ ...item, zoom: Math.min(1.8, Number((item.zoom + 0.1).toFixed(2))) }))} title="放大">＋</button>
        </div>
        <button className="flow-fit" onClick={fit} disabled={!state.blocks.length} title="缩放并居中，让全部积木可见">适配</button>
        <select className="flow-template" defaultValue=""
          onChange={(event) => { if (event.target.value) applyTemplate(event.target.value); event.target.value = '' }}>
          <option value="">套用模板…</option>
          <option value="pipeline">部门流水线</option>
          <option value="parallel">并行检查</option>
          <option value="company">全自动交付（含回派复核）</option>
        </select>
        <button className="icon-btn" title="清空画布" onClick={() => onChange(initialFlow)} disabled={state.running}><Trash size={14} /></button>
      </div>

      <div className={state.running ? 'flow-status live' : 'flow-status'}>
        <span className="flow-dot" />{state.progress || '就绪：滚轮缩放，拖空白处平移'}
      </div>

      <div className={pan ? 'flow-canvas-wrap panning' : 'flow-canvas-wrap'} ref={canvas}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault()
          const roleId = event.dataTransfer.getData('role')
          if (!roleId) return
          const point = toLocal(event.clientX, event.clientY)
          addBlock(roleId, Math.max(8, point.x - blockWidth / 2), Math.max(8, point.y - blockHeight / 2))
        }}
        onPointerDown={(event) => {
          if ((event.target as HTMLElement).closest('.flow-block, button')) return
          setPan({ sx: event.clientX, sy: event.clientY, px: state.panX, py: state.panY })
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          if (!pan) return
          onChange((item) => ({
            ...item,
            panX: pan.px + (event.clientX - pan.sx),
            panY: pan.py + (event.clientY - pan.sy),
          }))
        }}
        onPointerUp={() => setPan(null)}
        onPointerCancel={() => setPan(null)}>
        <div className="flow-stage"
          style={{ transform: `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`, width: content.w, height: content.h }}>
          <svg className="flow-paths" width={content.w} height={content.h} viewBox={`0 0 ${content.w} ${content.h}`}>
            {state.edges.map((edge) => {
              const from = state.blocks.find((block) => block.id === edge.from)
              const to = state.blocks.find((block) => block.id === edge.to)
              if (!from || !to) return null
              const live = state.activeIds.includes(edge.from) && state.activeIds.includes(edge.to)
              return (
                <g key={edge.id} className={`flow-path${live ? ' on' : ''}${edge.loop ? ' loop' : ''}`}>
                  {edge.loop && <path d={path(from, to, true)} />}
                  {!edge.loop && <path d={path(from, to)} />}
                  <circle cx={to.x} cy={to.y + blockHeight / 2} r={3} />
                  {edge.loop && <text x={(from.x + to.x) / 2 + blockWidth / 2} y={Math.max(from.y, to.y) + blockHeight + 46} className="flow-loop-label">返回上级</text>}
                </g>
              )
            })}
          </svg>

          {state.blocks.map((block) => {
            const role = roleOf(block.roleId)
            const meta = kindMeta[block.kind]
            const active = state.activeIds.includes(block.id)
            const done = state.doneIds.includes(block.id) && !active
            const gates = state.edges.filter((edge) => edge.to === block.id && !edge.loop).length
            const loops = state.edges.filter((edge) => edge.from === block.id && edge.loop).length > 0
            return (
              <div key={block.id}
                className={`flow-block${active ? ' active' : ''}${done ? ' done' : ''}${state.startId === block.id ? ' is-start' : ''}`}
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
                  onChange((item) => ({
                    ...item,
                    blocks: item.blocks.map((value) => value.id === block.id
                      ? { ...value, x: Math.max(4, point.x - drag.dx), y: Math.max(4, point.y - drag.dy) }
                      : value),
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
                    <small>
                      {role ? role.name : block.kind === 'gate' ? `${gates} 路汇入` : meta.label}
                      {loops ? ' · 返回上级' : ''}
                    </small>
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
            <span>滚轮缩放，按住空白处拖动画布。链接按钮 → 点下一块形成流程；一块可连出多条形成并行；汇聚积木等齐所有上游；往左连是「返回上级」，表示把结果交回上一层再判断。</span>
            <div className="flow-empty-actions">
              {[['pipeline', '部门流水线'], ['parallel', '并行检查'], ['company', '全自动交付']].map(([key, label]) => (
                <button key={key} onClick={() => applyTemplate(key)}>{label}</button>
              ))}
              <button onClick={onOpenLibrary}><Plus size={13} />角色库</button>
            </div>
          </div>
        )}
        {pending && <div className="flow-hint">已选中起点，点击目标积木完成连线（Esc 取消）</div>}
      </div>

      <div className="flow-log">
        {state.log.length
          ? state.log.map((entry) => (
            <span key={entry.key} className={`log-chip ${entry.kind}`}>{entry.text}</span>
          ))
          : <span className="muted">运行后这里显示每一步的进度。</span>}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={blockMenu(menu.block)} onClose={() => setMenu(null)} />}
    </div>
  )
}
