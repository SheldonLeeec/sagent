import { validateBranchEdges, validateDispatchParents, validateFlow } from '../shared/flow.ts'
import type { ModelClient } from './model.ts'
import type { ProviderRecord } from './config.ts'
import type { WorkflowRequest, WorkflowRoleGap } from '../shared/protocol.ts'

/**
 * 把目标拆成一张能跑的画布。
 *
 * 之前的固定四段线（目标→实现→检查→交付）对「九步任务」太粗：一个「实现」
 * 节点要背九步，8 次工具调用全花在读文件上，最后交不出东西。
 * 这里按目标拆成 5–8 个**可验收**的节点，每个节点只做一件事。
 *
 * 和会议结论排画布共用一套校验：编造角色、缺交付、有环，一律退回。
 */

export type PlanBlock = WorkflowRequest['blocks'][number]
export type PlanEdge = WorkflowRequest['edges'][number]
export type WorkflowPlan = {
  goal: string
  blocks: PlanBlock[]
  edges: PlanEdge[]
  startId: string
  rounds: number
  roleGaps?: WorkflowRoleGap[]
}

const KINDS = ['input', 'agent', 'review', 'gate', 'approval', 'output']

export function parsePlanRoleGaps(value: unknown): WorkflowRoleGap[] {
  if (!Array.isArray(value)) return []
  const gaps = new Map<string, WorkflowRoleGap>()
  for (const item of value.slice(0, 4)) {
    if (!item || typeof item.id !== 'string' || !/^gap-[a-z0-9-]{1,32}$/i.test(item.id)
      || typeof item.group !== 'string' || !item.group.trim() || typeof item.why !== 'string') continue
    gaps.set(item.id, { id: item.id, group: item.group.trim().slice(0, 60), why: item.why.trim().slice(0, 400) })
  }
  return [...gaps.values()]
}

export function planReviewSettings(item: Record<string, unknown>): Pick<PlanBlock, 'reviews' | 'checks' | 'approvalPrompt' | 'approvalTimeoutMs'> {
  const rows = (value: unknown) => Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object') : []
  return {
    reviews: rows(item.reviews).flatMap((row) => typeof row.roleId === 'string' && typeof row.criterion === 'string' && row.criterion.trim()
      ? [{ roleId: row.roleId, criterion: row.criterion.trim().slice(0, 600) }] : []).slice(0, 3),
    checks: rows(item.checks).flatMap<NonNullable<PlanBlock['checks']>[number]>((row) => {
      if (row.kind === 'changed' && typeof row.path === 'string' && row.path.trim()) return [{ kind: 'changed', path: row.path.trim() }]
      if (row.kind === 'command' && typeof row.command === 'string' && row.command.trim()) return [{ kind: 'command', command: row.command.trim() }]
      return []
    }).slice(0, 8),
    approvalPrompt: typeof item.approvalPrompt === 'string' ? item.approvalPrompt.slice(0, 600) : undefined,
    approvalTimeoutMs: Number.isInteger(item.approvalTimeoutMs) && Number(item.approvalTimeoutMs) >= 1000 && Number(item.approvalTimeoutMs) <= 604800000
      ? Number(item.approvalTimeoutMs) : undefined,
  }
}

export function buildWorkflowPlanPrompt(goal: string, roles: { id: string; name: string; brief?: string }[]): string {
  const roster = roles.slice(0, 12).map((role) => `- ${role.id}：${role.name}${role.brief ? `（${role.brief}）` : ''}`).join('\n')
  return [
    '把下面这个目标拆成一条可执行的工作流画布。',
    '',
    `目标：${goal.slice(0, 4000)}`,
    '',
    '优先使用可用角色：',
    roster,
    '',
    '输出一个 JSON 对象，不要解释、不要代码围栏：',
    '{"goal":"整条流水线要做成什么，一句话",',
    ' "blocks":[{"id":"b1","kind":"input","label":"需求"},',
    '           {"id":"b2","kind":"agent","roleId":"implementer","label":"建表"},',
    '           {"id":"b3","kind":"review","roleId":"reviewer","label":"验表结构"},',
    '           {"id":"b4","kind":"output","label":"交付"}],',
    ' "edges":[{"from":"b1","to":"b2"},{"from":"b2","to":"b3"},{"from":"b3","to":"b4"}],',
    ' "startId":"b1","rounds":1}',
    '',
    '规则：',
    '- 5–8 个节点；恰好一个 input 起点、一个 output 终点；',
    '- 每个节点是「一件能验收的事」，不是「一个阶段」：',
    '  好例子：定契约 / 建表 / 写采集器 / 写规则引擎 / 接 CLI / 跑通一次；',
    '  坏例子：实现 / 开发 / 优化 / 完善（太粗，节点会背不动）；',
    '- 有先后依赖就串行连边；互不依赖才并行；不要为了好看硬拆并行；',
    '- 可给被派发的节点添加 parentId，指向直接派发它的节点。edges 仍用于执行依赖，请明确连接派发节点到子任务；同一负责人要求逐项交付时用依赖边表达顺序。',
    '- kind 只能是 input / agent / review / gate / approval / output；agent 与 review 必须带 roleId；approval 可带 approvalPrompt。',
    '- 按需给被审核节点配置 reviews（最多三项，每项含 roleId 和 criterion）。只有原任务明确可验证时才用 checks（changed 加 path，或 command 加 command）。',
    '- 若现有角色缺少必要职责，加入 roleGaps 数组，每项含 id（gap- 开头）、group（角色名称）、why（缺角原因）。节点或审核可暂用该 id，用户同意创建后才执行。',
    '- 只用单向边，不要构造环；需要返工用 review 节点表达；',
    '- 人工关卡的条件边可用 when: approve / reject / timeout；需要超时分支时给关卡配置 approvalTimeoutMs（毫秒）。',
    '- label 不超过 8 个字，用动词开头。',
  ].join('\n')
}

export function parseWorkflowPlan(text: string, roles: { id: string }[]): WorkflowPlan | null {
  const cleaned = text.replace(/^```(?:json)?/gm, '').replace(/```$/gm, '').trim()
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
  const roleGaps = parsePlanRoleGaps(data.roleGaps).filter((gap) => blocks.some((block) =>
    block.roleId === gap.id || block.reviews?.some((review) => review.roleId === gap.id)))
  const allowed = new Set([...roles.map((role) => role.id), ...roleGaps.map((gap) => gap.id)])
  for (const block of blocks) {
    if (block.reviews?.some((review) => !allowed.has(review.roleId))) return null
    if ((block.kind === 'agent' || block.kind === 'review') && (!block.roleId || !allowed.has(block.roleId))) {
      return null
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
    rounds: 1,
    ...(roleGaps.length ? { roleGaps } : {}),
  }
}

export async function generateWorkflowPlan(input: {
  client: ModelClient
  provider: ProviderRecord
  apiKey: string
  model: string
  goal: string
  roles: { id: string; name: string; brief?: string }[]
  signal?: AbortSignal
}): Promise<{ plan: WorkflowPlan | null; tokens: number }> {
  let text = ''
  let tokens = 0
  for await (const chunk of input.client.stream({
    baseUrl: input.provider.baseUrl,
    apiKey: input.apiKey,
    model: input.model,
    messages: [
      { role: 'system', content: '你是把目标拆成执行流水线的人。只输出 JSON。' },
      { role: 'user', content: buildWorkflowPlanPrompt(input.goal, input.roles) },
    ],
    temperature: 0.2,
    signal: input.signal,
  })) {
    if (chunk.type === 'text') text += chunk.text
    else if (chunk.type === 'usage') tokens += chunk.inputTokens + chunk.outputTokens
  }

  return { plan: parseWorkflowPlan(text, input.roles), tokens }
}
