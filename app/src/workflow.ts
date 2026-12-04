import type { Edge, Node } from '@xyflow/react'
import { describeRole, structured } from './model.ts'
import type { Ask, Publish, Role } from './model.ts'
import { holdMeeting } from './meeting.ts'

export const phaseLabels = { before: '任务准备', each: '逐项执行', after: '最终交付' }
export const kindLabels = { brief: '需求转译', plan: '拆分任务', work: '执行', review: '审核', accept: '验收', meeting: '会议', final: '交付' }
export type Phase = keyof typeof phaseLabels
export type Kind = keyof typeof kindLabels
export type FlowNode = Node<{ label: string; phase: Phase; kind: Kind; role: string; instruction: string; tools: boolean }>
export type Graph = { nodes: FlowNode[]; edges: Edge[] }
export type WorkflowCategory = '软件开发' | '研究与信息' | '文档与内容' | '计划与决策'
export type WorkflowTemplate = {
  id: string; name: string; category: WorkflowCategory; description: string; steps: string[]
  graph: Graph; messages: Array<{ from: string; to: string; text: string }>
}

export function exampleGraph(): Graph {
  const node = (id: string, label: string, kind: Kind, phase: Phase, role: string, x: number, y: number, instruction = ''): FlowNode =>
    ({ id, position: { x, y }, data: { label, kind, phase, role, instruction, tools: false } })
  const nodes = [
    node('brief', '理解需求', 'brief', 'before', 'product', 0, 95),
    node('kickoff', '任务讨论', 'meeting', 'before', 'host', 190, 95),
    node('plan', '拆分任务', 'plan', 'before', 'product', 380, 95),
    node('work', '实现当前任务', 'work', 'each', 'engineer', 570, 95),
    node('review-quality', '质量检查', 'review', 'each', 'reviewer', 760, 0),
    node('review-scope', '需求检查', 'review', 'each', 'product', 760, 190),
    node('retro', '迭代会议', 'meeting', 'each', 'host', 950, 95),
    node('accept', '任务分配者验收', 'accept', 'each', 'product', 1140, 95),
    node('final', '整体验收与交付', 'final', 'after', 'host', 1330, 95),
  ]
  const edges = [
    ['brief', 'kickoff'], ['kickoff', 'plan'], ['plan', 'work'],
    ['work', 'review-quality'], ['work', 'review-scope'], ['review-quality', 'retro'], ['review-scope', 'retro'],
    ['retro', 'accept'], ['accept', 'final'],
  ].map(([source, target]) => ({ id: `${source}-${target}`, source, target }))
  return { nodes, edges }
}

function templateGraph(steps: Array<[string, string, Kind, Phase, string]>, parallelFrom?: number): Graph {
  const nodes = steps.map(([nodeId, label, kind, phase, role], index): FlowNode => ({
    id: nodeId, position: { x: index * 215, y: index === parallelFrom ? 0 : 100 },
    data: { label, kind, phase, role, instruction: '', tools: false },
  }))
  const edges = steps.slice(1).map((step, index) => ({ id: `${steps[index][0]}-${step[0]}`, source: steps[index][0], target: step[0] }))
  if (parallelFrom !== undefined && parallelFrom > 0 && parallelFrom < steps.length - 1) {
    const from = steps[parallelFrom - 1][0]
    const to = steps[parallelFrom][0]
    const target = steps[parallelFrom + 1][0]
    edges.splice(parallelFrom, 1, { id: `${from}-${to}`, source: from, target: to }, { id: `${from}-${target}`, source: from, target })
    if (parallelFrom + 2 < steps.length) edges.push({ id: `${to}-${steps[parallelFrom + 2][0]}`, source: to, target: steps[parallelFrom + 2][0] })
  }
  return { nodes, edges }
}

const definition = (id: string, name: string, category: WorkflowCategory, description: string,
  steps: string[], graph: Graph, messages: Array<[string, string, string]>): WorkflowTemplate => ({
  id, name, category, description, steps, graph, messages: messages.map(([from, to, text]) => ({ from, to, text })),
})

export const workflowTemplates: WorkflowTemplate[] = [
  definition('agile', '敏捷小步交付', '软件开发', '先澄清需求，再拆成小批次实现、并行检查、复盘和验收。适用于持续迭代的小型功能。',
    ['澄清目标', '迭代计划', '实现功能', '并行质量检查', '回顾改进', '验收交付'],
    templateGraph([['brief','澄清目标','brief','before','product'],['plan','迭代计划','plan','before','scrum-master'],['work','实现功能','work','each','engineer'],['review','并行质量检查','review','each','reviewer'],['retro','回顾改进','meeting','each','host'],['final','验收交付','final','after','product']]),
    [['用户','需求分析','描述目标和验收条件'],['需求分析','迭代计划','清晰需求与优先级'],['迭代计划','实现功能','一个可独立验证的小任务'],['实现功能','质量检查','实现产物和验证记录'],['质量检查','回顾改进','通过项与待改进点'],['回顾改进','验收交付','迭代记录及最终交付']]),
  definition('waterfall', '瀑布阶段交付', '软件开发', '按需求、设计、实施、测试、验收顺序逐阶段交接。适用于范围稳定且阶段产物需评审的项目。',
    ['需求规格', '系统设计', '阶段实施', '测试审查', '正式验收'],
    templateGraph([['brief','需求规格','brief','before','product'],['design','系统设计','work','before','architect'],['work','阶段实施','work','each','engineer'],['review','测试审查','review','each','test'],['final','正式验收','final','after','product']]),
    [['用户','需求规格','范围、约束、验收标准'],['需求规格','系统设计','已确认需求基线'],['系统设计','阶段实施','设计方案和接口约束'],['阶段实施','测试审查','阶段产物及验证'],['测试审查','正式验收','测试结果和遗留问题']]),
  definition('tdd', '测试驱动开发', '软件开发', '按测试定义、实现、独立验证和验收推进。适用于行为边界清楚的代码变更。',
    ['澄清行为', '定义测试', '实现变更', '回归检查', '验收交付'],
    templateGraph([['brief','澄清行为','brief','before','product'],['plan','定义测试','plan','before','test'],['work','实现变更','work','each','engineer'],['review','回归检查','review','each','reviewer'],['final','验收交付','final','after','architect']]),
    [['用户','澄清行为','预期输入与输出'],['澄清行为','定义测试','需求和边界条件'],['定义测试','实现变更','可验证的小任务'],['实现变更','回归检查','代码和实际检查结果'],['回归检查','验收交付','通过情况与风险']]),
  definition('parallel-research', '并行研究与综合', '研究与信息', '多个研究员独立搜集不同维度的资料，再由核查员交叉验证、分析师综合。适用于开放式议题。',
    ['拆解研究问题', '并行搜集资料', '交叉核验', '综合报告'],
    templateGraph([['brief','拆解研究问题','brief','before','research-lead'],['research','并行搜集资料','work','each','librarian'],['verify','交叉核验','review','each','fact-checker'],['final','综合报告','final','after','analyst']]),
    [['用户','拆解研究问题','明确问题与资料边界'],['拆解研究问题','并行搜集资料','彼此独立的子问题'],['并行搜集资料','交叉核验','发现、来源和不确定性'],['交叉核验','综合报告','已核实证据与争议']]),
  definition('document', '文档编写与编辑', '文档与内容', '把目标读者、内容依据和交付格式交给写作者，经过编辑与事实核验后产出文档。',
    ['明确读者与目标', '撰写初稿', '编辑与核查', '交付文档'],
    templateGraph([['brief','明确读者与目标','brief','before','writer'],['work','撰写初稿','work','each','writer'],['review','编辑与核查','review','each','editor'],['final','交付文档','final','after','fact-checker']]),
    [['用户','明确读者与目标','受众、目标、材料和格式'],['明确读者与目标','撰写初稿','写作任务说明'],['撰写初稿','编辑与核查','初稿和来源清单'],['编辑与核查','交付文档','修改建议和事实问题']]),
  definition('debate', '议题辩论与核验', '计划与决策', '主持人整理议题，正反方分别论证，批评者检查推理，事实核查后形成带有分歧说明的结论。',
    ['澄清议题', '正反观点', '批评与核验', '综合结论'],
    templateGraph([['brief','澄清议题','brief','before','host'],['meeting','正反观点','meeting','each','facilitator'],['review','批评与核验','review','each','critic'],['final','综合结论','final','after','host']]),
    [['用户','澄清议题','待判断主张与决策背景'],['澄清议题','正反观点','辩论问题与公平规则'],['正反观点','批评与核验','立论、证据和反驳'],['批评与核验','综合结论','核实结果、共识与未决分歧']]),
  definition('project-plan', '项目计划与风险审查', '计划与决策', '把目标转为阶段计划，梳理负责人、依赖和风险，再检查计划是否可执行。',
    ['确认目标和约束', '拆解阶段任务', '风险分析', '计划评审'],
    templateGraph([['brief','确认目标和约束','brief','before','project-manager'],['plan','拆解阶段任务','plan','before','scrum-master'],['review','风险分析','review','each','risk-manager'],['final','计划评审','final','after','project-manager']]),
    [['用户','确认目标和约束','期限、资源和成功条件'],['确认目标和约束','拆解阶段任务','工作范围与依赖'],['拆解阶段任务','风险分析','任务、负责人建议和里程碑'],['风险分析','计划评审','风险缓解和应急建议']]),
]

export const userWorkflowTemplates: WorkflowTemplate[] = []

export function validateWorkflowTemplate(template: WorkflowTemplate, roles: Role[]): string[] {
  const errors: string[] = []
  const nodeIds = new Set(template.graph.nodes.map((node) => node.id))
  if (!template.id || !template.name.trim()) errors.push('模板必须有 ID 和名称')
  if (!template.graph.nodes.length) errors.push('模板至少需要一个节点')
  if (template.graph.nodes.some((node) => !roles.some((role) => role.id === node.data.role))) errors.push('模板包含未定义的角色')
  if (template.graph.edges.some((edge) => !nodeIds.has(edge.source) || !nodeIds.has(edge.target))) errors.push('模板连线引用了不存在的节点')
  try { flowLayers(template.graph) } catch (error) { errors.push(error instanceof Error ? error.message : String(error)) }
  return errors
}

export function flowLayers(graph: Graph) {
  const phases = Object.keys(phaseLabels) as Phase[]
  const lookup = new Map(graph.nodes.map((node) => [node.id, node]))
  if (!graph.nodes.length) throw new Error('请先添加工作流节点')
  for (const edge of graph.edges) {
    const from = lookup.get(edge.source)
    const to = lookup.get(edge.target)
    if (!from || !to || phases.indexOf(from.data.phase) > phases.indexOf(to.data.phase)) {
      throw new Error('连线必须按准备、逐项执行、最终交付的顺序连接')
    }
  }
  const completed = new Set<string>()
  const layers = new Map<Phase, FlowNode[][]>()
  for (const phase of phases) {
    let pending = graph.nodes.filter((node) => node.data.phase === phase)
    const batches: FlowNode[][] = []
    while (pending.length) {
      const ready = pending.filter((node) => graph.edges.every((edge) => edge.target !== node.id || completed.has(edge.source)))
      if (!ready.length) throw new Error('画布上有循环连线。逐项执行阶段会自动循环处理任务。')
      batches.push(ready)
      ready.forEach((node) => completed.add(node.id))
      pending = pending.filter((node) => !completed.has(node.id))
    }
    layers.set(phase, batches)
  }
  const planners = graph.nodes.filter((node) => node.data.kind === 'plan')
  if (planners.length > 1 || planners.some((node) => node.data.phase !== 'before')) throw new Error('任务拆分节点须唯一，并位于任务准备阶段')
  if (graph.nodes.some((node) => node.data.kind === 'final' && node.data.phase !== 'after')) throw new Error('交付节点须位于最终交付阶段')
  return layers
}

type Run = { graph: Graph; goal: string; roles: Role[]; host: Role; participants: Role[]; rounds: number; ask: Ask; emit: Publish; legacyIdentity?: boolean }
type Task = { title: string; details: string }

export async function runFlow({ graph, goal, roles, host, participants, rounds, ask, emit, legacyIdentity }: Run) {
  const layers = flowLayers(graph)
  const outputs = new Map<string, string[]>()
  const lookup = new Map(graph.nodes.map((node) => [node.id, node]))
  const planDocuments = new Map<string, Task[]>()
  const prompts: Record<Exclude<Kind, 'meeting'>, string> = {
    brief: '把需求转成可执行的技术或文档规格，明确范围、交付物、约束和验收标准。',
    plan: '按依赖顺序拆成小任务。只输出 JSON 数组，每项含 title 和 details 两个非空字符串，details 包含验收标准。',
    work: '完成当前任务。写出产出、验证情况与下一环节需要的信息。需要产出文档时提供完整文档内容。',
    review: '独立核查实际交接产出。只输出 JSON 对象，包含布尔值 passed 和非空字符串 report，列明依据、问题和修改建议。发现缺失或无法核实时标记未通过。',
    accept: '以任务分配者身份依据验收标准核查当前任务和上游交接。只输出含布尔值 passed 和非空字符串 report 的 JSON 对象。',
    final: '核对全部已验收任务是否解决最初目标。只输出含布尔值 passed 和非空字符串 report 的 JSON 对象。通过时 report 是完整 Markdown 交付文档，写明成果及验证情况。',
  }

  async function phase(name: Phase, task: Task, prior: string) {
    for (const batch of layers.get(name) || []) {
      const results = await Promise.allSettled(batch.map(async (node) => {
        const { role: roleId, kind, label, instruction, tools } = node.data
        const role = roles.find((candidate) => candidate.id === roleId)
        if (!role) throw new Error(`节点「${label}」没有有效角色`)
        const incoming = graph.edges.filter((edge) => edge.target === node.id).flatMap((edge) =>
          (outputs.get(edge.source) || []).map((doc, index) => `### ${lookup.get(edge.source)?.data.label} → ${label} · ${index + 1}\n${doc}`)).join('\n\n')
        const parents = graph.edges.filter((edge) => edge.target === node.id).map((edge) => edge.source)
        const ancestors = new Set<string>()
        const queue = [...parents]
        for (const parent of queue) {
          if (ancestors.has(parent)) continue
          ancestors.add(parent)
          queue.push(...graph.edges.filter((edge) => edge.target === parent).map((edge) => edge.source))
        }
        const earlier = [...ancestors].filter((ancestor) => !parents.includes(ancestor))
          .flatMap((ancestor) => outputs.get(ancestor) || []).join('\n\n')
        const context = `总目标：${goal}\n当前任务：${task.title}\n验收与细节：${task.details}\n上一轮退回意见：${prior || '无'}\n\n直接交接：\n${incoming || '无'}\n\n更早的交接依据：\n${earlier || '无'}`
        emit({ title: label, text: `${task.title} · ${role.name}开始处理`, kind: 'agenda' })
        let text: string
        let passed = true
        if (kind === 'meeting') {
          const report = await holdMeeting({ topic: context + '\n' + instruction, host: role, participants: participants.filter((seat) => seat.id !== role.id), rounds, ask, emit, legacyIdentity })
          if (report.needsUserInput) throw new Error(label + "需要用户补充信息\n\n" + report.summary)
          text = report.summary
          passed = report.resolved
        } else {
          const raw = await ask(role, [
            { role: 'system', content: describeRole(role) + prompts[kind] + '\n' + instruction },
            { role: 'user', content: context },
          ], tools && ['work', 'review', 'accept', 'final'].includes(kind), kind)
          text = raw
          if (kind === 'plan') {
            const parsed = structured(raw)
            if (!Array.isArray(parsed) || !parsed.length || parsed.some((item) =>
              !item || typeof item.title !== 'string' || !item.title.trim() || typeof item.details !== 'string' || !item.details.trim())) {
              throw new Error('任务拆分没有返回有效任务列表')
            }
            planDocuments.set(node.id, parsed)
            text = parsed.map((item, index) => `## ${index + 1}. ${item.title}\n${item.details}`).join('\n\n')
          }
          if (kind === 'review' || kind === 'accept' || kind === 'final') {
            const value = structured(raw)
            if (!value || typeof value !== 'object' || !('passed' in value) || typeof value.passed !== 'boolean'
              || !('report' in value) || typeof value.report !== 'string' || !value.report.trim()) throw new Error(`${label}未返回有效的验收报告`)
            passed = value.passed
            text = value.report
          }
        }
        const document = `# ${label}\n\n任务：${task.title}\n\n${text}`
        const outgoing = graph.edges.filter((edge) => edge.source === node.id)
        if (outgoing.length) outgoing.forEach((edge) => emit({ title: `${label} → ${lookup.get(edge.target)?.data.label}`, text: document, kind: 'handoff' }))
        else emit({ title: label, text: document, kind: 'handoff' })
        return { node, document, passed }
      }))
      const failures: string[] = []
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason
        const { node, document, passed } = result.value
        if (!passed) failures.push(document)
        outputs.set(node.id, [document])
      }
      if (failures.length) return failures.join('\n\n')
    }
    return ''
  }

  const overall = { title: '整体任务', details: goal }
  const prepFailure = await phase('before', overall, '')
  if (prepFailure) throw new Error('准备阶段未通过\n' + prepFailure)
  const tasks = [...planDocuments.values()][0] || [overall]
  const accumulated = new Map<string, string[]>()
  for (const task of tasks) {
    let feedback = ''
    for (let attempt = 1; attempt <= 3; attempt++) {
      for (const node of graph.nodes) if (node.data.phase === 'each') outputs.delete(node.id)
      feedback = await phase('each', task, feedback)
      if (!feedback) break
      emit({ title: `${task.title} · 第 ${attempt} 次验收未通过`, text: feedback, kind: 'decision' })
    }
    if (feedback) throw new Error(`任务「${task.title}」三次验收未通过\n\n${feedback}`)
    for (const [node, docs] of outputs) {
      if (lookup.get(node)?.data.phase !== 'each') continue
      accumulated.set(node, [...(accumulated.get(node) || []), ...docs])
    }
  }
  for (const [node, docs] of accumulated) outputs.set(node, docs)
  const failure = await phase('after', overall, '')
  if (failure) throw new Error('整体验收未通过\n' + failure)
  const sinks = graph.nodes.filter((node) => !graph.edges.some((edge) => edge.source === node.id))
  const text = sinks.flatMap((node) => outputs.get(node.id) || []).join('\n\n')
  emit({ title: `${host.name} · 工作流交付`, text, kind: 'result' })
}






