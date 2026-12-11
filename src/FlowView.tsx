import { useEffect, useRef, useState } from 'react'
import { Markdown } from './MarkdownView'
import { validateBranchEdges, validateDispatchParents, validateFlow } from '../shared/flow'
import { WORKFLOW_TOKEN_BUDGET } from '../shared/protocol'
import type { WorkflowCheck, WorkflowDecision, WorkflowRequest, WorkflowReview, WorkflowRoleGap } from '../shared/protocol'
import type { WorkflowCheckpointView } from './runtime/workflow'
import type { FlowIssue } from '../shared/flow'
import { Check, Chevron, Copy, Flag, Link, Play, Plus, Stop, Trash } from './icons'
import { RoleAvatar } from './RoleAvatar'
import { ContextMenu } from './ContextMenu'
import type { MenuItem } from './ContextMenu'
import type { Role } from './data'

export type BlockKind = 'input' | 'agent' | 'review' | 'gate' | 'approval' | 'output'
export type FlowBlock = WorkflowRequest['blocks'][number] & { kind: BlockKind; x: number; y: number }
export type FlowEdge = WorkflowRequest['edges'][number] & { id: string }
export type FlowLogEntry = {
  key: string
  text: string
  kind: BlockKind
  /** 第几轮（回环时 >1） */
  round?: number
  /** 完整产出，点开才看 */
  full?: string
  /** 节点 id，用来在画布上高亮 */
  nodeId?: string
  /** true 表示这是节点内部的工具调用（读文件、grep），不是节点产出 */
  tool?: boolean
  /** true 表示这是派发者的验收回执，不是节点产出 */
  receipt?: boolean
}
export type FlowState = {
  blocks: FlowBlock[]
  edges: FlowEdge[]
  zoom: number
  panX: number
  panY: number
  running: boolean
  activeIds: string[]
  doneIds: string[]
  skippedIds?: string[]
  startId: string | null
  log: FlowLogEntry[]
  progress: string
  goal?: string
  workspaceId?: string
  sourceConversationId?: string
  roleGaps?: WorkflowRoleGap[]
  rounds?: number
  maxConcurrency?: number
  /** 节点产出，按 `节点@轮次` 存；画布上点节点可以看 */
  outputs: Record<string, string>
}

export const blockWidth = 186
export const blockHeight = 64

const kindMeta: Record<BlockKind, { label: string; color: string }> = {
  input: { label: '入口', color: '#8a7cf0' },
  agent: { label: '执行', color: '#57a6e0' },
  review: { label: '检查', color: '#d8a15c' },
  gate: { label: '汇聚', color: '#6fbf9a' },
  approval: { label: '人工关卡', color: '#e4a55a' },
  output: { label: '交付', color: '#e07a7a' },
}

export const initialFlow: FlowState = {
  blocks: [], edges: [], zoom: 1, panX: 0, panY: 0,
  running: false, activeIds: [], doneIds: [], startId: null, log: [], progress: '', outputs: {},
}

let seq = 0
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${seq++}`

type Template = { blocks: FlowBlock[]; links: Array<{ from: number; to: number; loop?: boolean }> }

function templates(roles: Role[]): Record<string, Template> {
  const find = (name: string) => roles.find((role) => role.name === name)?.id
  const mk = (kind: BlockKind, label: string, x: number, y: number, roleName?: string): FlowBlock => ({
    id: nextId('b'), kind, label, x, y, roleId: roleName ? find(roleName) : undefined,
  })
  const dispatcher = mk('agent', 'A · 发布目标', 250, 80, '架构师')
  const coordinator = { ...mk('agent', 'B · 拆分并派发', 460, 80, '主持人'), parentId: dispatcher.id }
  return {
    delegated: {
      blocks: [
        mk('input', '接到需求', 40, 80), dispatcher, coordinator,
        { ...mk('agent', 'C · 执行第一项', 670, 80, '实现工程师'), parentId: coordinator.id },
        { ...mk('agent', 'C · 执行第二项', 880, 80, '实现工程师'), parentId: coordinator.id },
        mk('output', '交付', 1090, 80),
      ],
      links: [0, 1, 2, 3, 4].map((index) => ({ from: index, to: index + 1 })),
    },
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
    engineering: {
      blocks: [
        { ...mk('input', '需求与验收条件', 40, 80), instruction: '列出用户目标、边界、逐条可核验的通过条件与未知项。' },
        { ...mk('agent', '实现并提交变更', 250, 80, '实现工程师'), instruction: '按验收条件实现，交付改动路径、差异和剩余风险。' },
        { ...mk('review', '测试与复核', 460, 80, '评审员'), instruction: '根据项目实际验证入口核对变更。测试失败或缺证时明确拒收，不能自述通过。' },
        { ...mk('output', '交付结果', 670, 80), instruction: '逐条回收实现和测试结果，注明已验证项、未完成项和产物入口。' },
      ],
      links: [0, 1, 2].map((from) => ({ from, to: from + 1 })),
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

/** 一条执行记录：默认一行摘要，点开看这个节点的完整产出 */
function FlowLogRow({ entry }: { entry: FlowLogEntry }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={open ? 'flow-log-row open' : 'flow-log-row'}>
      <button className="flow-log-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Chevron size={11} className="chev" />
        <span className="flow-log-name">{entry.text.split('：')[0]}</span>
        {entry.round && entry.round > 1 && <em className="flow-log-round">第 {entry.round} 轮</em>}
        <span className="flow-log-brief">{entry.text.split('：').slice(1).join('：')}</span>
      </button>
      {open && <div className="flow-log-full"><Markdown text={entry.full ?? ''} /></div>}
    </div>
  )
}

export function FlowView({ state, onChange, roles, canUndo, onUndo, onOpenLibrary, onRun, onStop, resume, onResume, onReconnect, readOnly, executionGoal, details, onDecision, onArtifact, artifactPreview, onResolveRoleGaps }: {
  state: FlowState
  executionGoal?: string
  details?: WorkflowCheckpointView | null
  onDecision?: (decision: WorkflowDecision) => void
  onArtifact?: (id: string) => void
  artifactPreview?: string
  onResolveRoleGaps?: () => void
  onChange: (next: FlowState | ((current: FlowState) => FlowState)) => void
  roles: Role[]
  canUndo: boolean
  onUndo: () => void
  onOpenLibrary: () => void
  /** 结构校验通过后交给外部起跑：组件不直接发请求，好测也好换传输 */
  onRun: (issues: FlowIssue[]) => void
  /** 停止：取消服务端那次 run */
  onStop: () => void
  /** 上次跑挂了但还有检查点：已完成节点数与续跑入口 */
  resume?: { id: string; done: number } | null
  onResume?: () => void
  onReconnect?: () => void
  /** 工作区只读：节点能读不能写，交付只会是方案 —— 得提前说清，别等跑完才发现 */
  readOnly?: boolean
}) {
  const [reviewBlockId, setReviewBlockId] = useState<string>()
  const reviewBlock = state.blocks.find((block) => block.id === reviewBlockId)
  const editReview = (patch: Partial<Pick<FlowBlock, 'roleId' | 'reviews' | 'checks' | 'approvalPrompt' | 'approvalTimeoutMs' | 'readOnly' | 'model' | 'maxOutputTokens'>>) => {
    if (state.running) return
    onChange((current) => ({ ...current, blocks: current.blocks.map((block) => block.id === reviewBlockId ? { ...block, ...patch } : block) }))
  }
  const canvas = useRef<HTMLDivElement>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number; moved: boolean } | null>(null)
  const [pan, setPan] = useState<{ sx: number; sy: number; px: number; py: number } | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; block: FlowBlock } | null>(null)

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

  /* 切走模式只是离开视图：服务端还在跑，回来能接着看，所以不停 run */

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
    blocks: current.blocks.filter((block) => block.id !== id)
      .map((block) => block.parentId === id ? { ...block, parentId: undefined } : block),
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

  /**
   * 启动：把画布交给服务端跑，状态全部由事件驱动。
   *
   * 这里不再自己按波次播放 —— 之前那是「结构预览」，看起来像在执行，
   * 实际上一个模型都没调。现在「启动」是真的执行。
   */
  const run = () => {
    if (!state.blocks.length || state.running) return
    const missing = state.blocks.some((block) => block.roleId && !roles.some((role) => role.id === block.roleId)
      || block.reviews?.some((review) => !roles.some((role) => role.id === review.roleId)))
    if (missing) {
      onChange((item) => ({ ...item, progress: '请先创建或替换缺少的角色' }))
      return
    }
    const check = validateFlow(state.blocks, state.edges, state.startId)
    const parentError = validateDispatchParents(state.blocks) ?? validateBranchEdges(state.blocks, state.edges)
    if (!check.ok || parentError) {
      const first = check.issues.find((issue) => issue.level === 'error')
      onChange((item) => ({ ...item, progress: `画布有问题：${parentError ?? first?.message ?? '结构不合法'}` }))
      return
    }
    onRun(check.issues)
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
    { id: 'review-settings', label: '审核与验收设置', disabled: state.running, onSelect: () => setReviewBlockId(block.id) },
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
    {
      id: 'dispatcher', label: '直属派发者',
      children: [undefined, ...state.blocks.filter((candidate) => candidate.id !== block.id)].map((candidate) => ({
        id: candidate?.id ?? 'root', label: candidate?.label ?? '工作流根任务', disabled: block.parentId === candidate?.id,
        onSelect: () => onChange((item) => {
          const blocks = item.blocks.map((value) => value.id === block.id ? { ...value, parentId: candidate?.id } : value)
          const issue = validateDispatchParents(blocks)
          return issue ? { ...item, progress: issue } : { ...item, blocks }
        }),
      })),
    },
    { id: 'sep', label: '', separator: true },
    { id: 'delete', label: '删除积木', icon: <Trash size={14} />, danger: true, onSelect: () => removeBlock(block.id) },
  ]

  return (
    <div className="flow-shell">
      <div className="flow-toolbar">
        <button className="primary" onClick={run} disabled={state.running || Boolean(details?.gate) || !state.blocks.length}><Play size={13} />确认执行</button>
        <button onClick={onStop} disabled={!state.running}><Stop size={12} />停止</button>
        {onReconnect && <button onClick={onReconnect}>重新连接</button>}
          {resume && (
            <button className="flow-resume" disabled={state.running} onClick={onResume} title={`从检查点继续，已完成 ${resume.done} 个节点`}>
              <Play size={12} />继续（已完成 {resume.done}）
            </button>
          )}
        <button onClick={onUndo} disabled={!canUndo || state.running} title="撤销上一步（Ctrl/Cmd + Z）">撤销</button>
        <span className="flow-count">{state.blocks.length} 个积木 · {state.edges.length} 条连线</span>
        <label>并发 <select value={state.maxConcurrency ?? 3} disabled={state.running}
          onChange={(event) => onChange((current) => ({ ...current, maxConcurrency: Number(event.target.value) }))}>
          {Array.from({ length: 8 }, (_, index) => <option key={index + 1}>{index + 1}</option>)}
        </select></label>
        {state.edges.some((edge) => edge.loop) && <label>轮次 <select value={state.rounds ?? 2} disabled={state.running}
          onChange={(event) => onChange((current) => ({ ...current, rounds: Number(event.target.value) }))}>
          {Array.from({ length: 10 }, (_, index) => <option key={index + 1}>{index + 1}</option>)}
        </select></label>}
        {readOnly && (
          <span className="flow-warn" title="工作区是只读的：节点不能写文件、不能跑命令，交付只会是方案">
            只读工作区 · 节点不能写文件
          </span>
        )}
        <div className="flow-zoom">
          <button className="icon-btn" onClick={() => onChange((item) => ({ ...item, zoom: Math.max(0.15, Number((item.zoom - 0.1).toFixed(2))) }))} title="缩小">−</button>
          <button className="flow-zoom-value" title="复位视图"
            onClick={() => onChange((item) => ({ ...item, zoom: 1, panX: 0, panY: 0 }))}>{Math.round(state.zoom * 100)}%</button>
          <button className="icon-btn" onClick={() => onChange((item) => ({ ...item, zoom: Math.min(1.8, Number((item.zoom + 0.1).toFixed(2))) }))} title="放大">＋</button>
        </div>
        <button className="flow-fit" onClick={fit} disabled={!state.blocks.length} title="缩放并居中，让全部积木可见">适配</button>
        <select className="flow-template" defaultValue="" disabled={state.running}
          onChange={(event) => { if (event.target.value) applyTemplate(event.target.value); event.target.value = '' }}>
          <option value="">套用模板…</option>
          <option value="delegated">A / B / C 分层派发</option>
          <option value="pipeline">部门流水线</option>
          <option value="engineering">工程 SOP（需求 → 实现 → 测试 → 交付）</option>
          <option value="parallel">并行检查</option>
          <option value="company">全自动交付（含回派复核）</option>
        </select>
        <button className="icon-btn" title="清空画布" onClick={() => onChange(initialFlow)} disabled={state.running}><Trash size={14} /></button>
      </div>

      <div className={state.running ? 'flow-status live' : 'flow-status'}>
        <span className="flow-dot" />{state.progress || '就绪：滚轮缩放，拖空白处平移'}
      </div>
      {!!state.roleGaps?.length && <div className="flow-toolbar">
        <span>待确认角色 · {state.roleGaps.map((gap) => gap.group).join('、')}</span>
        <button disabled={state.running} onClick={onResolveRoleGaps}>审阅并创建角色</button>
      </div>}
      {details?.gate && <div className="flow-toolbar">
        <span>{details.gate.text}</span>
        {details.gate.expiresAt && <small>截止 {new Date(details.gate.expiresAt).toLocaleString('zh-CN')}</small>}
        <button className="primary" disabled={state.running} onClick={() => onDecision?.('approve')}>{details.gate.revision ? '确认补派' : '批准并继续'}</button>
        <button disabled={state.running} onClick={() => onDecision?.('reject')}>{details.gate.revision ? '保留现有成果' : '拒绝'}</button>
        <button disabled={state.running} onClick={() => onDecision?.('cancel')}>取消</button>
      </div>}
      {details?.revisionProposal && <section className="flow-status">
        <strong>补派方案 · 保留已完成的产物</strong>
        <ul>{details.revisionProposal.blocks.filter((block) => !details.plan?.blocks.some((item) => item.id === block.id)).map((block) =>
          <li key={block.id}>{block.label} · {roles.find((role) => role.id === block.roleId)?.name ?? block.roleId} · {block.instruction}</li>)}</ul>
      </section>}
      {details && <details className="flow-status">
        <summary>产物与审核 · {details.artifacts?.length ?? 0} 项</summary>
        <div>
          <a href={`/api/workflows/${encodeURIComponent(details.runId)}/trace`} download="workflow-trace.json">导出执行记录</a>
          {details.artifacts?.map((artifact) => <button key={artifact.id} onClick={() => onArtifact?.(artifact.id)}>
            {artifact.taskId} · {artifact.kind} · {artifact.hash.slice(0, 8)}
          </button>)}
          {details.reviews?.map((review, index) => <div key={`${review.taskId}-${index}`}>
            {review.taskId} · {roles.find((role) => role.id === review.roleId)?.name ?? review.roleId} · {review.criterion} · {review.version.slice(0, 8)} · {review.status === 'passed' ? '通过' : review.status === 'rejected' ? '退回' : '服务不可用'} · {review.reason} · {review.tokens} token
          </div>)}
          {artifactPreview && <pre>{artifactPreview}</pre>}
        </div>
      </details>}
      {reviewBlock && <section className="flow-status">
        <strong>{reviewBlock.label} · 审核与验收</strong>
        <button onClick={() => setReviewBlockId(undefined)}>关闭</button>
        <fieldset disabled={state.running}>
          {reviewBlock.kind === 'approval' ? <>
            <label>提问 <input value={reviewBlock.approvalPrompt ?? ''} maxLength={600} onChange={(event) => editReview({ approvalPrompt: event.target.value })} /></label>
            <label>超时（秒） <input type="number" min="1" max="604800" value={reviewBlock.approvalTimeoutMs ? reviewBlock.approvalTimeoutMs / 1000 : ''}
              onChange={(event) => editReview({ approvalTimeoutMs: event.target.value ? Number(event.target.value) * 1000 : undefined })} /></label>
            {state.edges.filter((edge) => edge.from === reviewBlock.id && !edge.loop).map((edge) => <label key={edge.id}>
              到 {state.blocks.find((block) => block.id === edge.to)?.label ?? edge.to}
              <select value={edge.when ?? ''} onChange={(event) => {
                const when = (event.target.value || undefined) as FlowEdge['when']
                onChange((current) => ({ ...current, edges: current.edges.map((item) => item.id === edge.id ? { ...item, when } : item) }))
              }}>
                <option value="">批准（默认）</option><option value="approve">批准</option><option value="reject">拒绝</option><option value="timeout">超时</option>
              </select>
            </label>)}
          </> : <>
            {(reviewBlock.kind === 'agent' || reviewBlock.kind === 'review') && <label>执行角色
              <select value={reviewBlock.roleId ?? ''} onChange={(event) => editReview({ roleId: event.target.value || undefined })}>
                {!roles.some((role) => role.id === reviewBlock.roleId) && <option value={reviewBlock.roleId ?? ''}>选择现有角色</option>}
                {roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
              </select>
            </label>}
            <label><input type="checkbox" checked={reviewBlock.readOnly ?? false} onChange={(event) => editReview({ readOnly: event.target.checked })} />节点只读</label>
            <label>节点模型 <input value={reviewBlock.model ?? ''} placeholder="继承工作流模型"
              onChange={(event) => editReview({ model: event.target.value || undefined })} /></label>
            <label>单次输出 token 上限 <input type="number" min="64" max="8192" value={reviewBlock.maxOutputTokens ?? 4096}
              onChange={(event) => editReview({ maxOutputTokens: event.target.value ? Number(event.target.value) : undefined })} /></label>
            {(reviewBlock.reviews ?? []).map((review, index, reviews) => {
              const save = (value: WorkflowReview) => editReview({ reviews: reviews.map((item, row) => row === index ? value : item) })
              return <div key={index}>
                <label>审核角色 <select value={review.roleId} onChange={(event) => save({ ...review, roleId: event.target.value })}>
                  {roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
                </select></label>
                <label>审核条件 <input value={review.criterion} maxLength={600} onChange={(event) => save({ ...review, criterion: event.target.value })} /></label>
                <button onClick={() => editReview({ reviews: reviews.filter((_, row) => row !== index) })}>移除审核</button>
              </div>
            })}
            <button disabled={!roles.length || (reviewBlock.reviews?.length ?? 0) >= 3}
              onClick={() => editReview({ reviews: [...(reviewBlock.reviews ?? []), { roleId: roles[0].id, criterion: '' }] })}>添加专项审核</button>
            {(reviewBlock.checks ?? []).map((check, index, checks) => {
              const save = (value: WorkflowCheck) => editReview({ checks: checks.map((item, row) => row === index ? value : item) })
              const value = check.kind === 'changed' ? check.path : check.command
              return <div key={index}>
                <select aria-label="核验类型" value={check.kind}
                  onChange={(event) => save(event.target.value === 'changed' ? { kind: 'changed', path: '' } : { kind: 'command', command: '' })}>
                  <option value="changed">文件已改动</option><option value="command">命令成功退出</option>
                </select>
                <input aria-label={check.kind === 'changed' ? '工作区文件路径' : '应执行的命令'} value={value}
                  onChange={(event) => save(check.kind === 'changed' ? { ...check, path: event.target.value } : { ...check, command: event.target.value })} />
                <button onClick={() => editReview({ checks: checks.filter((_, row) => row !== index) })}>移除条件</button>
              </div>
            })}
            <button disabled={(reviewBlock.checks?.length ?? 0) >= 8}
              onClick={() => editReview({ checks: [...(reviewBlock.checks ?? []), { kind: 'changed', path: '' }] })}>添加机器核验</button>
          </>}
        </fieldset>
      </section>}
      {state.blocks.length > 0 && <div className="flow-status" title={executionGoal}>
        任务目标 · {executionGoal || '按画布结构执行'} · {readOnly ? '只读权限' : '工作区完全访问'} · 默认总预算 {WORKFLOW_TOKEN_BUDGET / 10_000} 万 token
      </div>}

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
            const skipped = state.skippedIds?.includes(block.id) && !active && !done
            const gates = state.edges.filter((edge) => edge.to === block.id && !edge.loop).length
            const loops = state.edges.filter((edge) => edge.from === block.id && edge.loop).length > 0
            return (
              <div key={block.id}
                className={`flow-block${active ? ' active' : ''}${done ? ' done' : ''}${skipped ? ' skipped' : ''}${state.startId === block.id ? ' is-start' : ''}`}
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
                      {block.parentId && ` · 归 ${state.blocks.find((item) => item.id === block.parentId)?.label ?? block.parentId} 验收`}
                      {loops ? ' · 返回上级' : ''}
                      {skipped ? ' · 已跳过' : ''}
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
            entry.full
              ? <FlowLogRow key={entry.key} entry={entry} />
              : <span key={entry.key} className={`log-chip ${entry.kind}${entry.receipt ? ' receipt' : ''}${entry.tool ? ' tool' : ''}`}>{entry.text}</span>
          ))
          : <span className="muted">运行后这里显示每一步的进度。</span>}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={blockMenu(menu.block)} onClose={() => setMenu(null)} />}
    </div>
  )
}
