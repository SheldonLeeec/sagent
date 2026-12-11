export type RouteAdvisory = 'chat' | 'meeting' | 'workflow' | 'decide'

/** Recognize explicit user choices. Ambiguous requests stay with the conversation model. */
export function workflowRouteAdvisory(goal: string): RouteAdvisory {
  const text = goal.trim()
  const direct = /只(?:回答|解释|告诉我)|直接(?:回答|做)|(?:不用|不要|别|无需)(?:开会|走工作流|搭工作流|搭建工作流)[，,。\s]*(?:也)?(?:不用|不要|别|无需)(?:开会|走工作流|搭工作流|搭建工作流)/i
  if (direct.test(text)) return 'chat'
  if (/^(?:请|帮我|先|需要)?\s*(?:开个会|开会|召开会议|进入会议室|start a meeting)/i.test(text)) return 'meeting'
  if (/^(?:请|帮我|先|需要)?\s*(?:搭建工作流|建立工作流|创建工作流|走工作流|build a workflow)/i.test(text)) return 'workflow'
  return 'decide'
}
