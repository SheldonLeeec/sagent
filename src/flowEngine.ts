/**
 * 工作流的执行计划：把「积木 + 连线 + 轮次」算成一串按波次排好的步骤。
 * 纯函数，不碰 React 和 DOM，方便在 Node 里直接断言。
 *
 * 语义：
 * - 一块积木等齐所有入边（回环边除外）才激活，所以「汇聚」就是等齐上游；
 * - 一块积木可以连出多条，它们落在同一波次，就是并行；
 * - loop 边表示回环：轮次没用完就开下一轮，用完才走普通出边；
 * - 环体只包含「回环目标到回环起点」之间的积木，环外的上游不会重复执行。
 */

export type EngineBlock = { id: string }
export type EngineEdge = { from: string; to: string; loop?: boolean }
export type PlanStep = { id: string; round: number; wave: number }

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

  const schedule = (id: string, round: number, minWave: number): number => {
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
    steps.push({ id, round, wave })

    const loops = loopOut(id)
    if (loops.length && round < maxRounds) {
      for (const edge of loops) schedule(edge.to, round + 1, wave + 1)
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
