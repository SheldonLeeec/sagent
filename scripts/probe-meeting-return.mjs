/**
 * 端到端：开会 → 纪要落盘 → 结论回对话 → 一键出画布。
 *
 * 这条链路以前是断的：会议页开完会，对话里问「你能看到吗」，模型答「我没有通道」。
 * 脚本只做四件事，每步都断言真结果，不看日志猜：
 *   1. 开一场会，等它收敛；
 *   2. 检查纪要文件真的在工作区 docs/ 里；
 *   3. 用同一个 conversationId 跑一次对话，问「会上定了什么」；
 *   4. 让服务端把结论排成画布，检查结构能过校验。
 *
 * 用法：node scripts/probe-meeting-return.mjs
 */

import { mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const BASE = process.env.SAGENT_API ?? 'http://127.0.0.1:8787'
const ROOT = process.cwd()
const WS = join(ROOT, '.data', 'e2e-meeting-return', 'ws')
const CONVERSATION = 'e2e-meeting-return'
const MODEL = { providerId: 'deepseek', model: 'deepseek-chat' }

rmSync(join(ROOT, '.data', 'e2e-meeting-return'), { recursive: true, force: true })
mkdirSync(WS, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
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

/* ── 1. 开会 ── */
const meetingId = `e2e-${Date.now().toString(36)}`
const started = await fetch(`${BASE}/api/meetings`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    protocol: 1,
    meetingId,
    workspaceId: 'ws',
    topic: '小工具要不要拆成独立包：现在单文件 200 行，团队两人，下个月要加三个功能。',
    seats: [
      { id: 'architect', name: '架构师', brief: '判断方案在工程上是否落地，给出模块边界与取舍。' },
      { id: 'reviewer', name: '评审员', brief: '只看风险与遗漏，不给鼓励性废话。' },
    ],
    ...MODEL,
    workspaceDir: WS,
    origin: { conversationId: CONVERSATION },
    fullAccess: true,
    maxTurns: 4,
    budget: { maxTokens: 60_000, maxWallClockMs: 240_000 },
  }),
})
if (!started.ok) throw new Error(`开会失败：HTTP ${started.status} ${(await started.text()).slice(0, 200)}`)

const frames = await readStream(
  `${BASE}/api/meetings/${encodeURIComponent(meetingId)}/events?from=0`,
  (list) => list.some((frame) => ['meeting.concluded', 'meeting.failed'].includes(frame.type)),
  300_000,
)

const concluded = frames.find((frame) => frame.type === 'meeting.concluded')
check('会议收敛出结论', Boolean(concluded), concluded ? `${concluded.summary.length} 字` : '没结论')
if (!concluded) process.exit(1)

/* ── 2. 纪要落盘 ── */
const minutesPath = concluded.minutesPath
check('结论里带纪要路径', Boolean(minutesPath), minutesPath ?? '（空）')
if (minutesPath) {
  const full = join(WS, minutesPath)
  const exists = existsSync(full)
  check('纪要文件真的在 docs/ 下', exists, full)
  if (exists) {
    const body = readFileSync(full, 'utf8')
    check('纪要含议题与结论', body.includes('小工具要不要拆成独立包') && body.length > 400, `${body.length} 字`)
  }
}

/* ── 3. 回到对话：问「会上定了什么」 ── */
const runId = `e2e-run-${Date.now().toString(36)}`
const run = await fetch(`${BASE}/api/runs`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    protocol: 1,
    runId,
    threadId: CONVERSATION,
    workspaceId: 'ws',
    conversationId: CONVERSATION,
    roleId: 'implementer',
    roleName: '实现工程师',
    ...MODEL,
    goal: '刚才那场会定了什么？直接说结论，不用重新分析。',
    workspaceDir: WS,
    fullAccess: false,
    history: [],
  }),
})
if (!run.ok) throw new Error(`对话失败：HTTP ${run.status} ${(await run.text()).slice(0, 200)}`)

const runFrames = await readStream(
  `${BASE}/api/runs/${encodeURIComponent(runId)}/events?from=0`,
  (list) => list.some((frame) => ['run.finished', 'run.failed'].includes(frame.type)),
  180_000,
)
const finished = runFrames.find((frame) => frame.type === 'run.finished')
const replaced = runFrames.find((frame) => frame.type === 'text.replace')
const streamed = runFrames.filter((frame) => frame.type === 'text.delta').map((frame) => frame.text).join('')
const text = replaced?.text ?? finished?.outcome?.result?.summary ?? streamed

check('对话能引用会议结论（不是「看不到」）',
  !/看不到|没有.*通道|读不到会议/.test(text) && text.length > 30,
  text.slice(0, 80).replace(/\n/g, ' '))

/* 结论里的关键词至少命中一个，才算真的读到了内容 */
const keywords = ['拆', '独立包', '模块', '单文件', '包']
check('回答里出现结论关键词', keywords.some((word) => text.includes(word)),
  `命中：${keywords.filter((word) => text.includes(word)).join('/') || '无'}`)

/* ── 4. 结论 → 画布 ── */
const planned = await fetch(`${BASE}/api/meetings/${encodeURIComponent(meetingId)}/plan`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{}',
})
const planBody = await planned.json().catch(() => ({}))
const plan = planBody.plan
check('能排成画布草案', planned.ok && Boolean(plan?.blocks?.length),
  plan ? `${plan.blocks.length} 节点 / ${plan.edges.length} 条边` : `HTTP ${planned.status} ${String(planBody.error ?? '').slice(0, 60)}`)
if (plan) {
  check('草案结构完整（有起点和交付）',
    Boolean(plan.startId) && plan.blocks.some((block) => block.kind === 'output') && plan.blocks.length >= 3,
    plan.blocks.map((block) => `${block.label}(${block.kind})`).join(' → '))
}

await sleep(200)
const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
