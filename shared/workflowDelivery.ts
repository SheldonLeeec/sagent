import type { RunOutcome } from './contracts.ts'

export function workflowDeliveryEntry(id: string, outcome: RunOutcome) {
  const text = outcome.type === 'success' ? outcome.result.summary
    : outcome.type === 'interrupt' ? (outcome.interrupts[0]?.text ?? '工作流等待人工决策')
      : outcome.type === 'failed' ? outcome.message : (outcome.reason ?? '工作流已取消')
  return {
    id: `workflow-${id}`, kind: 'result' as const,
    title: outcome.type === 'success' ? '工作流交付' : '工作流进度',
    text, workflow: { id },
  }
}
