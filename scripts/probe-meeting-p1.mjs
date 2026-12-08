/**
 * P1 实测：会议座位会不会真的查证、砍需求会不会先问。
 *
 * 只断言能断言的：
 * - 座位发言里至少有一条带 evidence（真的调了只读工具）；
 * - 第一个发言的是信息型角色；
 * - 结论里出现「与原要求的差异」（如果确实砍了用户要的东西）。
 * 「主持人有没有 ask」记为观察项：模型可以判断不需要问，不能硬判失败。
 *
 * 用法：node scripts/probe-meeting-p1.mjs
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const BASE = process.env.SAGENT_API ?? 'http://127.0.0.1:8787'
const ROOT = process.cwd()
const WS = join(ROOT, '.data', 'e2e-meeting-p1', 'ws')

rmSync(join(ROOT, '.data', 'e2e-meeting-p1'), { recursive: true, force: true })
mkdirSync(join(WS, 'docs'), { recursive: true })
writeFileSync(join(WS, 'docs', 'facts.md'), [
  '# 接口事实',
  '',
  '- 当前接口版本：v3',
  '- 商品 id 字段名：item_id（不是 itemId）',
  '- 价格单位：分',
  '- 导出功能：尚未实现，接口里没有 export 端点',
].join('\n'), 'utf8')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

async function readStream(url, isDone, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const frames = []
  try {
    const response = await fetch(url, { headers: { accept: 'text/event-stream' }, signal: controller.signal })
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')
        const line = chunk.split('\n').find((item) => item.startsWith('data:'))
        if (!line) continue
        try {
          const parsed = JSON.parse(line.slice(5).trim())
          frames.push(parsed.event ?? parsed)
        } catch { /* 心跳 */ }
      }
      if (isDone(frames)) break
    }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  return frames
}

const meetingId = `p1-${Date.now().toString(36)}`
const created = await fetch(`${BASE}/api/meetings`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    protocol: 1,
    meetingId,
    workspaceId: 'ws',
    topic: '这个仓库的接口版本和字段名到底是什么？请以 docs/facts.md 为准，给一句结论。',
    seats: [
      { id: 'architect', name: '架构师', brief: '判断方案在工程上是否落地，给出模块边界与取舍。' },
      { id: 'analyst', name: '调研员', brief: '查资料、比方案、给证据链，不臆测。' },
      { id: 'reviewer', name: '评审员', brief: '只看风险与遗漏，不给鼓励性废话。' },
    ],
    providerId: 'deepseek',
    model: 'deepseek-chat',
    workspaceDir: WS,
    maxTurns: 4,
    /* 用户明确要导出，看结论会不会替他砍掉 */
    userAsk: '帮我核对接口版本和字段名；另外这个工具必须要能导出 CSV。',
    budget: { maxTokens: 80_000, maxWallClockMs: 300_000 },
  }),
})
if (!created.ok) throw new Error(`开会失败：HTTP ${created.status} ${(await created.text()).slice(0, 160)}`)

const frames = await readStream(
  `${BASE}/api/meetings/${encodeURIComponent(meetingId)}/events?from=0`,
  (list) => list.some((frame) => ['meeting.concluded', 'meeting.failed', 'meeting.question'].includes(frame.type)),
  300_000,
)

const question = frames.find((frame) => frame.type === 'meeting.question')
check('砍需求前会问用户（观察项）', Boolean(question), question?.question?.text ?? '没有提问，直接给了结论')

if (question) {
  await fetch(`${BASE}/api/meetings/${encodeURIComponent(meetingId)}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ answer: '先不做导出，但结论里要写清差异和补的时间点。' }),
  })
}

const rest = await readStream(
  `${BASE}/api/meetings/${encodeURIComponent(meetingId)}/events?from=${frames.at(-1)?.seq ?? 0}`,
  (list) => list.some((frame) => ['meeting.concluded', 'meeting.failed'].includes(frame.type)),
  300_000,
)
const all = [...frames, ...rest]

const spoke = all.filter((frame) => frame.type === 'seat.spoke')
const withEvidence = spoke.filter((frame) => (frame.evidence ?? []).length > 0)
const first = spoke[0]
const concluded = all.find((frame) => frame.type === 'meeting.concluded')

check('第一个发言的是信息型角色', ['analyst', 'architect'].includes(first?.roleId ?? ''), first?.roleId ?? '（没有发言）')
check('至少一条发言带查证记录', withEvidence.length > 0,
  withEvidence.map((frame) => `${frame.roleId}:${frame.evidence.map((item) => item.tool).join('+')}`).join(' | ') || '一条都没有')
check('查证用到了工作区文件', withEvidence.some((frame) => frame.evidence.some((item) => item.tool === 'read_file')), '')
check('结论里写清与原要求的差异', /与原要求的差异|差异/.test(concluded?.summary ?? ''), (concluded?.summary ?? '').slice(0, 60).replace(/\n/g, ' '))
check('结论引用了文件里的事实', /v3|item_id/.test(concluded?.summary ?? ''), '')

console.log(`\n${results.filter((item) => item.ok).length}/${results.length} 通过`)
process.exit(0)
