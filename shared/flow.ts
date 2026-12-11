/**
 * 工作流的结构校验。
 *
 * 客户端在点「启动」前跑一遍，服务端起跑前再跑一遍 —— 两边共用这一份，
 * 不然界面说「能跑」、服务端说「不能」，用户不知道该信谁。
 *
 * 只做结构判断，不碰执行：环、孤立节点、缺起点、回环边指错地方，
 * 这些都能在花掉第一个 token 之前发现。
 */

export type FlowBlockLike = { id: string; kind: string; roleId?: string; label?: string; parentId?: string; approvalTimeoutMs?: number }
export type BranchChoice = 'approve' | 'reject' | 'timeout'
export type FlowEdgeLike = { from: string; to: string; loop?: boolean; when?: BranchChoice }

export function validateBranchEdges(blocks: FlowBlockLike[], edges: FlowEdgeLike[]) {
  for (const edge of edges) {
    const source = blocks.find((block) => block.id === edge.from)
    if (edge.when !== undefined && (edge.loop || !['approve', 'reject', 'timeout'].includes(edge.when)
      || source?.kind !== 'approval')) {
      return '条件连线只能从人工关卡发出，且不能设为回环'
    }
    if (edge.when === 'timeout' && !source?.approvalTimeoutMs) return '使用超时分支前请设置人工关卡超时时间'
  }
}

export type FlowIssue = {
  level: 'error' | 'warn'
  code: string
  message: string
  blockIds?: string[]
}

export type FlowValidation = {
  ok: boolean
  issues: FlowIssue[]
}

/** 这些类型的积木需要指定角色，否则不知道该由谁执行 */
const NEEDS_ROLE = new Set(['agent', 'review'])

export function validateDispatchParents(blocks: FlowBlockLike[]): string | undefined {
  const byId = new Map(blocks.map((block) => [block.id, block]))
  if (byId.size !== blocks.length) return '画布包含重复节点标识'
  for (const block of blocks) {
    const visited = new Set([block.id])
    let parentId = block.parentId
    while (parentId) {
      const parent = byId.get(parentId)
      if (!parent || visited.has(parentId)) return `「${block.label ?? block.id}」的派发归属不存在或形成循环`
      visited.add(parentId)
      parentId = parent.parentId
    }
  }
}

export function validateFlow(blocks: FlowBlockLike[], edges: FlowEdgeLike[], startId: string | null): FlowValidation {
  const issues: FlowIssue[] = []
  const ids = new Set(blocks.map((block) => block.id))
  const byId = new Map(blocks.map((block) => [block.id, block]))

  if (!blocks.length) {
    return { ok: false, issues: [{ level: 'error', code: 'empty', message: '画布是空的，先放一块积木' }] }
  }

  if (!startId || !ids.has(startId)) {
    issues.push({
      level: 'error',
      code: 'no-start',
      message: startId ? `起点指向了不存在的积木（${startId}）` : '还没有设置起点：右键一块积木「设为起点」',
    })
  }

  /* 连线指向不存在的积木 */
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) {
      issues.push({
        level: 'error',
        code: 'dangling-edge',
        message: `有一条连线指向了已删除的积木（${edge.from} → ${edge.to}）`,
        blockIds: [edge.from, edge.to].filter((id) => ids.has(id)),
      })
    }
  }

  const valid = edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to))

  /* 非回环的环：会无限转下去，直接拦掉 */
  const cycle = findCycle(valid.filter((edge) => !edge.loop))
  if (cycle) {
    issues.push({
      level: 'error',
      code: 'cycle',
      message: `存在环路：${cycle.map((id) => labelOf(byId, id)).join(' → ')}。回环请用「返回上级」连线`,
      blockIds: cycle,
    })
  }

  /* 孤立节点：没有入边又不是起点，永远不会被激活 */
  if (startId && ids.has(startId)) {
    const hasIncoming = new Set(valid.filter((edge) => !edge.loop).map((edge) => edge.to))
    const orphans = blocks
      .filter((block) => block.id !== startId && !hasIncoming.has(block.id))
      .map((block) => block.id)
    if (orphans.length) {
      issues.push({
        level: 'error',
        code: 'orphan',
        message: `这些积木连不进来，永远不会执行：${orphans.map((id) => labelOf(byId, id)).join('、')}`,
        blockIds: orphans,
      })
    }
  }

  /* 回环边：目标必须是自己上游，否则「返回」没有接收方 */
  const outgoing = new Map<string, string[]>()
  for (const edge of valid) {
    if (edge.loop) continue
    const list = outgoing.get(edge.from) ?? []
    list.push(edge.to)
    outgoing.set(edge.from, list)
  }
  for (const edge of valid.filter((item) => item.loop)) {
    if (!reaches(outgoing, edge.to, edge.from)) {
      issues.push({
        level: 'warn',
        code: 'loop-unreachable',
        message: `「${labelOf(byId, edge.from)}」返回给「${labelOf(byId, edge.to)}」，但后者不在它的上游，回传结果没人接`,
        blockIds: [edge.from, edge.to],
      })
    }
  }

  /* 执行类积木没有角色 */
  const noRole = blocks
    .filter((block) => NEEDS_ROLE.has(block.kind) && !block.roleId)
    .map((block) => block.id)
  if (noRole.length) {
    issues.push({
      level: 'error',
      code: 'no-role',
      message: `这些积木没有指定角色：${noRole.map((id) => labelOf(byId, id)).join('、')}`,
      blockIds: noRole,
    })
  }

  /* 汇聚节点：首版按「等齐全部上游」处理，提醒一下语义 */
  const fanIn = blocks.filter((block) => valid.filter((edge) => !edge.loop && edge.to === block.id).length > 1)
  if (fanIn.length) {
    issues.push({
      level: 'warn',
      code: 'fan-in',
      message: `${fanIn.map((block) => labelOf(byId, block.id)).join('、')} 有多个上游，会等齐全部完成才开始`,
      blockIds: fanIn.map((block) => block.id),
    })
  }

  return { ok: !issues.some((issue) => issue.level === 'error'), issues }
}

const labelOf = (byId: Map<string, FlowBlockLike>, id: string) => byId.get(id)?.label || id

/** 三色 DFS 找环，返回环上的节点序列 */
function findCycle(edges: FlowEdgeLike[]): string[] | null {
  const next = new Map<string, string[]>()
  for (const edge of edges) {
    const list = next.get(edge.from) ?? []
    list.push(edge.to)
    next.set(edge.from, list)
  }

  const state = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []

  const walk = (id: string): string[] | null => {
    state.set(id, 1)
    stack.push(id)
    for (const to of next.get(id) ?? []) {
      const seen = state.get(to) ?? 0
      if (seen === 1) {
        const from = stack.indexOf(to)
        return stack.slice(from >= 0 ? from : 0).concat(to)
      }
      if (seen === 0) {
        const found = walk(to)
        if (found) return found
      }
    }
    state.set(id, 2)
    stack.pop()
    return null
  }

  for (const id of next.keys()) {
    if ((state.get(id) ?? 0) === 0) {
      const found = walk(id)
      if (found) return found
    }
  }
  return null
}

/** from 能不能顺着普通边走到 to */
function reaches(edges: Map<string, string[]>, from: string, to: string): boolean {
  const seen = new Set<string>()
  const stack = [from]
  while (stack.length) {
    const id = stack.pop()!
    if (id === to) return true
    if (seen.has(id)) continue
    seen.add(id)
    for (const next of edges.get(id) ?? []) stack.push(next)
  }
  return false
}

/* ───────────────────────── 执行计划 ───────────────────────── */

export type EngineBlock = { id: string }
export type EngineEdge = { from: string; to: string; loop?: boolean }
export type PlanStep = {
  id: string
  round: number
  wave: number
  /** 本轮要等的上游：普通入边的来源，按它们的产出拼上下文 */
  deps: string[]
  /** 回环边：本轮做完把结果交回给谁（下一轮由它开头） */
  returnsTo?: string
  /** 我是被谁退回来的：上一轮那个触发回环的节点，第二轮要带上它的意见 */
  retryFrom?: string
}

export function planFlow(
  blocks: EngineBlock[],
  edges: EngineEdge[],
  rounds: number,
  startId: string | null,
): PlanStep[] {
  const ids = new Set(blocks.map((block) => block.id))
  if (!startId || !ids.has(startId)) return []

  const incoming = (id: string) => edges.filter((edge) => edge.to === id && !edge.loop && ids.has(edge.from))
  const outgoing = (id: string) => edges.filter((edge) => edge.from === id && !edge.loop && ids.has(edge.to))
  const loopOut = (id: string) => edges.filter((edge) => edge.from === id && edge.loop && ids.has(edge.to))

  // 环体：从回环目标出发，遇到「带回环出边」的积木就停止扩散
  const body = new Set<string>()
  for (const edge of edges.filter((item) => item.loop)) {
    const stack = [edge.to]
    while (stack.length) {
      const id = stack.pop()!
      if (!ids.has(id) || body.has(id)) continue
      body.add(id)
      if (loopOut(id).length) continue
      for (const next of outgoing(id)) stack.push(next.to)
    }
  }

  const maxRounds = Math.max(1, Math.floor(rounds) || 1)
  const waves = new Map<string, number>()
  const steps: PlanStep[] = []
  const visiting = new Set<string>()
  let budget = 400

  const schedule = (id: string, round: number, minWave: number, retryFrom?: string): number => {
    const key = `${id}@${round}`
    const known = waves.get(key)
    if (known !== undefined) return known
    if (visiting.has(key) || budget-- <= 0) return minWave
    visiting.add(key)

    let wave = minWave
    for (const parent of incoming(id)) {
      // 上游要么在本轮已经算过（环体），要么停在第 1 轮（环外），两种都直接复用；
      // 都没有才现算，避免把环外的下游又按第 1 轮重跑一遍。
      const sameRound = waves.get(`${parent.from}@${round}`)
      const firstRound = waves.get(`${parent.from}@1`)
      const parentWave = sameRound !== undefined ? sameRound
        : firstRound !== undefined ? firstRound
          : schedule(parent.from, round, 0)
      wave = Math.max(wave, parentWave + 1)
    }
    waves.set(key, wave)
    steps.push({
      id,
      round,
      wave,
      deps: incoming(id).map((edge) => edge.from),
      returnsTo: loopOut(id)[0]?.to,
      retryFrom,
    })

    const loops = loopOut(id)
    if (loops.length && round < maxRounds) {
      for (const edge of loops) schedule(edge.to, round + 1, wave + 1, id)
    } else {
      for (const edge of outgoing(id)) schedule(edge.to, round, wave + 1)
    }
    visiting.delete(key)
    return wave
  }

  schedule(startId, 1, 0)
  return steps.sort((left, right) => left.wave - right.wave)
}

/** 把计划按波次分组：同一波次的积木同时点亮，即并行 */
export function groupByWave(steps: PlanStep[]): PlanStep[][] {
  const groups: PlanStep[][] = []
  for (const step of steps) {
    const last = groups[groups.length - 1]
    if (last && last[0].wave === step.wave) last.push(step)
    else groups.push([step])
  }
  return groups
}
