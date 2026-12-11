import type { SessionProposal } from '../shared/contracts.ts'
import { workflowRouteAdvisory } from '../shared/workflowRouting.ts'

export function createSessionTrigger(goal: string) {
  const route = workflowRouteAdvisory(goal)
  const signals = [
    /方案|选型|权衡|分歧|还没决定|不确定/.test(goal) && '方案或需求仍需确认，优先澄清；有明确分歧时再提会议',
    /并行|互相独立|分别|多角色/.test(goal) && '有独立分工，可以考虑工作流',
    /验收|审批|复核|交付|上线前/.test(goal) && '存在交付关卡，明确每个关卡的证据和责任人',
    /步骤|阶段|先.{1,40}再/.test(goal) && '有可数步骤，但仅当交接或复用有收益时才提议',
  ].filter(Boolean)
  let proposed = false
  return {
    route,
    get proposed() { return proposed },
    hint: [
      route === 'decide' ? '' : `用户本轮明确选择：${route === 'chat' ? '留在对话' : route === 'meeting' ? '先提会议并等确认' : '提搭建工作流并等确认'}`,
      ...signals,
      '提议前结合用户意图、并行度和交付关卡。没有可靠用量样本时，在草案展示配置上限，不预测实际花费。',
    ].filter(Boolean).join('\n'),
    accept(kind: SessionProposal['kind']) {
      if (proposed || route === 'chat' || (route !== 'decide' && route !== kind)) return false
      proposed = true
      return true
    },
  }
}
