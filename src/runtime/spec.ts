import { defaultBudget } from '../../shared/contracts'
import type { TaskOrigin, TaskSpec } from '../../shared/contracts'

/**
 * 把「一条用户消息」包装成一次任务。
 *
 * 对话轮次目前没有机器可验收的产物，所以验收条件只有一条 rubric；
 * 等 P3 接上工具，派发节点会换成 command / artifact 型条件。
 */
export function chatSpec(input: {
  id: string
  goal: string
  roleId: string
  roleName?: string
  roleBrief?: string
  provider: string
  model: string
  parentId?: string | null
  title?: string
  origin?: TaskOrigin
  history?: { role: 'user' | 'assistant'; text: string; images?: string[] }[]
  images?: string[]
}): TaskSpec {
  return {
    id: input.id,
    parentId: input.parentId ?? null,
    title: input.title ?? input.goal.slice(0, 24),
    goal: input.goal,
    doneCriteria: [
      {
        id: 'answer',
        kind: 'rubric',
        text: '直接回答了用户的问题，结论在前，过程可折叠',
        reviewer: 'self',
      },
    ],
    constraints: [],
    inputs: [],
    budget: defaultBudget,
    assignee: {
      roleId: input.roleId,
      provider: input.provider,
      model: input.model,
      roleName: input.roleName,
      roleBrief: input.roleBrief,
    },
    origin: input.origin,
    history: input.history,
    images: input.images,
  }
}
