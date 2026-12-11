import { validateBranchEdges, validateDispatchParents, validateFlow } from '../../shared/flow.ts'
import { parsePlanRoleGaps, planReviewSettings } from '../workflowPlan.ts'
import type { WorkflowRequest, WorkflowRoleGap } from '../../shared/protocol.ts'
import type { ModelClient } from '../model.ts'
import type { ProviderRecord } from '../config.ts'

/**
 * 把会议结论翻成一张能跑的画布。
 *
 * 为什么要模型再写一次：结论是给人看的（「契约定稿 → 单源跑通 → …」），
 * 画布要的是节点、角色、连边。用规则去猜结论里的步骤会经常猜歪，
 * 一次小调用换来一张结构正确的图，比让用户手工搭十分钟划算。
 *
 * 产出必须先过 validateFlow：宁可退回默认四段线，也不要把一张跑不动的图交出去。
 */

export type PlanBlock = WorkflowRequest['blocks'][number]
export type PlanEdge = WorkflowRequest['edges'][number]
export type MeetingPlan = {
  goal: string
  blocks: PlanBlock[]
  edges: PlanEdge[]
  startId: string
  rounds: number
  roleGaps?: WorkflowRoleGap[]
}

const KINDS = ['input', 'agent', 'review', 'gate', 'approval', 'output']

export function buildPlanPrompt(
  topic: string,
  result: string,
  seats: { id: string; name: string; brief?: string }[],
): string {
  const roster = seats.map((seat) => `- ${seat.id}：${seat.name}${seat.brief ? `（${seat.brief}）` : ''}`).join('\n')
  return [
    '把下面这份会议结论排成一条可执行的工作流画布。',
    '',
    `议题：${topic}`,
    '',
    '结论：',
    result.slice(0, 6000),
    '',
    '优先使用可用角色：',
    roster,
    '',
    '输出一个 JSON 对象，不要任何解释、不要代码围栏：',
    '{"goal":"整条流水线要做成什么，一句话",',
    ' "blocks":[{"id":"b1","kind":"input","label":"需求"},',
    '           {"id":"b2","kind":"agent","roleId":"implementer","label":"写实现"},',
    '           {"id":"b3","kind":"review","roleId":"reviewer","label":"检查"},',
    '           {"id":"b4","kind":"output","label":"交付"}],',
    ' "edges":[{"from":"b1","to":"b2"},{"from":"b2","to":"b3"},{"from":"b3","to":"b4"}],',
    ' "startId":"b1","rounds":1}',
    '',
    '规则：',
    '- 3–6 个节点；必须恰好一个 input 作为起点，一个 output 作为终点；',
    '- kind 只能是 input / agent / review / gate / approval / output；agent 和 review 必须带 roleId；审批节点可带 approvalPrompt。',
    '- 有明确的分层派发时，子任务用 parentId 标记直属派发者，并用 edges 连接执行依赖。',
    '- 缺少必要职责时，用 roleGaps 声明 id（gap- 开头）、group（角色名称）与 why（缺角原因）；节点可引用这个待确认 id。',
    '- 按结论里的执行步骤拆节点，每步是「能验收的产出」，不是「一个抽象阶段」；',
    '- 只用单向边，不要环；需要返工时用 review 节点，不要用 loop；',
    '- label 不超过 8 个字，用动词开头。',
  ].join('\n')
}

/** 模型经常把 JSON 包在围栏里，或在前后加一句解释 */
export function parsePlan(text: string, seats: { id: string }[]): MeetingPlan | null {
  const cleaned = text
    .replace(/^```(?:json)?/gm, '')
    .replace(/```$/gm, '')
    .trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null

  let raw: unknown
  try {
    raw = JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>

  const blocks: PlanBlock[] = Array.isArray(data.blocks)
    ? (data.blocks as unknown[])
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item, index) => ({
        id: typeof item.id === 'string' && item.id ? item.id : `b${index + 1}`,
        kind: typeof item.kind === 'string' && KINDS.includes(item.kind) ? item.kind : 'agent',
        roleId: typeof item.roleId === 'string' ? item.roleId : undefined,
        parentId: typeof item.parentId === 'string' ? item.parentId : undefined,
        ...planReviewSettings(item),
        label: typeof item.label === 'string' ? item.label.slice(0, 12) : `步骤 ${index + 1}`,
      }))
    : []

  const ids = new Set(blocks.map((block) => block.id))
  const roles = new Set(seats.map((seat) => seat.id))
  /* 角色 id 编造的、缺角色的，都算结构错误：宁可退回默认图 */
  const roleGaps = parsePlanRoleGaps(data.roleGaps).filter((gap) => blocks.some((block) =>
    block.roleId === gap.id || block.reviews?.some((review) => review.roleId === gap.id)))
  roleGaps.forEach((gap) => roles.add(gap.id))
  for (const block of blocks) {
    if (block.reviews?.some((review) => !roles.has(review.roleId))) return null
    if ((block.kind === 'agent' || block.kind === 'review')) {
      if (!block.roleId || !roles.has(block.roleId)) return null
    }
  }

  const edges: PlanEdge[] = Array.isArray(data.edges)
    ? (data.edges as unknown[])
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map<PlanEdge>((item) => ({ from: String(item.from ?? ''), to: String(item.to ?? ''),
        when: item.when === 'approve' || item.when === 'reject' || item.when === 'timeout' ? item.when : undefined }))
      .filter((edge) => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to)
    : []

  const startId = typeof data.startId === 'string' && ids.has(data.startId)
    ? data.startId
    : (blocks.find((block) => block.kind === 'input')?.id ?? blocks[0]?.id ?? null)

  if (!startId) return null
  const verdict = validateFlow(blocks, edges, startId)
  if (!verdict.ok || validateDispatchParents(blocks) || validateBranchEdges(blocks, edges)) return null
  if (!blocks.some((block) => block.kind === 'output')) return null

  return {
    goal: typeof data.goal === 'string' && data.goal.trim() ? data.goal.trim().slice(0, 200) : '',
    blocks,
    edges,
    startId,
    /* 会已经决定过一轮了，画布默认不跑回环；要返工由 review 节点触发 */
    rounds: 1,
    ...(roleGaps.length ? { roleGaps } : {}),
  }
}

export async function generatePlan(input: {
  client: ModelClient
  provider: ProviderRecord
  apiKey: string
  model: string
  topic: string
  result: string
  seats: { id: string; name: string; brief?: string }[]
  signal?: AbortSignal
}): Promise<{ plan: MeetingPlan | null; tokens: number; raw: string }> {
  let text = ''
  let tokens = 0
  for await (const chunk of input.client.stream({
    baseUrl: input.provider.baseUrl,
    apiKey: input.apiKey,
    model: input.model,
    messages: [
      { role: 'system', content: '你是把讨论结论排成执行流水线的人。只输出 JSON。' },
      { role: 'user', content: buildPlanPrompt(input.topic, input.result, input.seats) },
    ],
    temperature: 0.2,
    signal: input.signal,
  })) {
    if (chunk.type === 'text') text += chunk.text
    else if (chunk.type === 'usage') tokens += chunk.inputTokens + chunk.outputTokens
  }

  return { plan: parsePlan(text, input.seats), tokens, raw: text }
}
