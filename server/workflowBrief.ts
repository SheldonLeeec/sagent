export type WorkflowBriefInput = { label: string; text: string; refs?: { id: string; kind: string }[] }

const BRIEF_CHARS = 2600
const SECTION_KEYS = [
  ['结论', /结论|成果|摘要|deliverable|summary/i],
  ['依据', /依据|证据|验证|测试|evidence|verification/i],
  ['交接', /交接|下游|下一步|风险|约束|handoff|risk/i],
] as const

function extractSections(text: string, limit: number): string {
  const sections = text.split(/^(?:#{1,6}\s+)(.+)$/m)
  const fields = SECTION_KEYS.flatMap(([label, pattern]) => {
    const index = sections.findIndex((value, position) => position % 2 === 1 && pattern.test(value))
    if (index < 0) return []
    const value = sections[index + 1]?.trim().replace(/\s+/g, ' ')
    return value ? [`${label}：${value.slice(0, Math.floor(limit / 3))}`] : []
  })
  if (fields.length) return fields.join('\n').slice(0, limit)
  const first = text.trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, ' ') ?? ''
  return `结论：${first.slice(0, Math.max(0, limit - 3))}`
}

export function workflowHandoffBrief(upstream: WorkflowBriefInput[]): string {
  const included = upstream.slice(0, 12)
  const budget = Math.min(650, Math.floor((BRIEF_CHARS - 100) / Math.max(1, included.length)))
  const blocks = included.map((item) => {
    const title = `【${item.label.slice(0, 45)}】`
    const refs = item.refs?.slice(0, 3).map((ref) => `${ref.kind}:${ref.id}`)
      .reduce((line, reference) => line.length + reference.length + 1 <= budget - title.length - 52
        ? [line, reference].filter(Boolean).join(' ') : line, '')
    const refLine = refs ? `\n产物：${refs}` : ''
    return `${title}\n${extractSections(item.text, Math.max(44, budget - title.length - refLine.length - 4))}${refLine}`.slice(0, budget)
  })
  const omitted = upstream.length - included.length
  return [blocks.join('\n\n').slice(0, BRIEF_CHARS - 65), omitted ? `另有 ${omitted} 个上游，请用产物读取工具按需查看。` : ''].filter(Boolean).join('\n')
}
