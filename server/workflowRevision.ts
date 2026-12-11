import type { WorkflowRequest, WorkflowRevision } from '../shared/protocol.ts'
import { validateDispatchParents, validateFlow } from '../shared/flow.ts'
import type { ModelClient } from './model.ts'
import type { ProviderRecord } from './config.ts'
import { scrub } from './config.ts'

export function createWorkflowRevision(
  request: WorkflowRequest,
  reason: string,
  owner: string,
  completed: Set<string>,
  tasks: { label: string; instruction: string; roleId: string }[],
): WorkflowRevision | null {
  const byId = new Map(request.blocks.map((block) => [block.id, block]))
  if (!byId.has(owner) || !tasks.length || tasks.length > 3 || request.revision) return null
  const roles = new Set(request.roles.map((role) => role.id))
  if (tasks.some((task) => !roles.has(task.roleId) || !task.label.trim() || !task.instruction.trim())) return null
  const additions = tasks.map((task, index) => ({
    id: `revision-1-${index + 1}`, kind: 'agent', parentId: owner, roleId: task.roleId,
    label: scrub(task.label.trim().slice(0, 60)), instruction: scrub(task.instruction.trim().slice(0, 1000)),
  }))
  if (additions.some((block) => byId.has(block.id))) return null
  const previous = request.blocks.filter((block) => block.parentId === owner && completed.has(block.id))
  const recipients = request.blocks.filter((block) => block.kind === 'output' && !completed.has(block.id))
  const addedEdges = [...new Set([owner, ...previous.map((block) => block.id)])]
    .map((from) => ({ from, to: additions[0].id }))
  for (let index = 1; index < additions.length; index++) addedEdges.push({ from: additions[index - 1].id, to: additions[index].id })
  for (const recipient of recipients) addedEdges.push({ from: additions.at(-1)!.id, to: recipient.id })
  const blocks = [...request.blocks, ...additions]
  const edges = [...request.edges, ...addedEdges]
  if (!validateFlow(blocks, edges, request.startId).ok || validateDispatchParents(blocks)) return null
  const reopen: string[] = []
  for (let node = byId.get(owner); node; node = node.parentId ? byId.get(node.parentId) : undefined) reopen.push(node.id)
  return { reason, blocks, edges, reopen }
}

export async function proposeWorkflowRevision(input: {
  request: WorkflowRequest; reason: string; owner: string; completed: Set<string>
  summary: string; provider: ProviderRecord; apiKey: string; client: ModelClient; signal: AbortSignal
}) {
  let raw = ''
  let tokens = 0
  const owner = input.request.blocks.find((block) => block.id === input.owner)
  for await (const chunk of input.client.stream({
    baseUrl: input.provider.baseUrl, apiKey: input.apiKey, model: input.request.model, signal: input.signal, maxTokens: 1200,
    messages: [
      { role: 'system', content: '你代表被退回的直属派发者。根据上级提出的缺口，只为未完成部分设计一到三个补充任务，保持已完成成果，不提升权限和预算。输出 JSON 数组，每项仅含 label、instruction、roleId，角色从输入名单选择。' },
      { role: 'user', content: JSON.stringify({ goal: input.request.goal, owner: owner?.label, reason: input.reason,
        summary: input.summary.slice(0, 6000), roles: input.request.roles.slice(0, 30) }) },
    ],
  })) {
    if (chunk.type === 'text') raw += chunk.text
    if (chunk.type === 'usage') tokens += chunk.inputTokens + chunk.outputTokens
  }
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return { revision: null, tokens }
  try {
    const tasks: unknown = JSON.parse(raw.slice(start, end + 1))
    if (!Array.isArray(tasks) || tasks.some((task) =>
      !task || typeof task.label !== 'string' || typeof task.instruction !== 'string' || typeof task.roleId !== 'string')) return { revision: null, tokens }
    return { revision: createWorkflowRevision(input.request, input.reason, input.owner, input.completed, tasks), tokens }
  } catch {
    return { revision: null, tokens }
  }
}
