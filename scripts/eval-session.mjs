/**
 * 针对「模式切换」的专项评测。
 *
 * 上一份 eval-all.mjs 测的是「答得好不好」，这一份只测三件事：
 * 1. 决策：对话里该不该提议开会 / 跑工作流（含负样本，防每句话都问一遍）；
 * 2. 落地：提议被接受后，会议室能不能真的开起来、多角色真的发言、真的收敛出结论；
 * 3. 落地：工作流能不能真的按节点跑完、把文件写出来。
 *
 * 判定只看行为，不看文采：提议的 kind 对不对、发言人数够不够、结论有没有、
 * 节点状态是不是 done、文件是否真的存在。
 *
 * 用法：
 *   node scripts/eval-session.mjs               # 决策 + 会议室 + 工作流
 *   node scripts/eval-session.mjs 决策           # 只跑决策层
 *   node scripts/eval-session.mjs 会议室         # 只跑会议室
 *   node scripts/eval-session.mjs 工作流         # 只跑工作流
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const BASE = process.env.SAGENT_API ?? 'http://127.0.0.1:8787'
const ROOT = process.cwd()
const STAMP = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const OUT = join(ROOT, '.data', 'session-eval', STAMP)
const MODEL = { providerId: 'deepseek', model: 'deepseek-chat' }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* 界面上真实的花名册（src/data.ts）。带上它，模型才有资格挑角色 id、报缺口 */
const ROSTER = [
  { id: 'host', name: '主持人', group: '协作' },
  { id: 'architect', name: '架构师', group: '研发' },
  { id: 'implementer', name: '实现工程师', group: '研发' },
  { id: 'reviewer', name: '评审员', group: '研发' },
  { id: 'analyst', name: '调研员', group: '研究' },
  { id: 'writer', name: '文案', group: '写作' },
]

/* ─────────────────────────── SSE 通用读流 ─────────────────────────── */

async function readStream(url, isDone, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const frames = []
  let timedOut = false
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'text/event-stream' },
    })
    if (!response.ok || !response.body) throw new Error(`事件流打不开：HTTP ${response.status}`)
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
          frames.push(parsed.event ?? parsed.frame ?? parsed)
        } catch { /* 心跳 */ }
      }
      if (isDone(frames)) break
    }
  } catch (error) {
    /* 超时不是「跑挂了」，是「到点还在干」—— 这恰恰是要记录的行为 */
    if (error?.name !== 'AbortError') throw error
    timedOut = true
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  return { frames, timedOut }
}

/* ─────────────────────────── 决策层 ─────────────────────────── */

/**
 * 决策场景跑在一个隔离的仿真工作区里。
 *
 * 用真仓库会出事：模型一旦不提议、直接开工，就会真的往 server/ 里写鉴权代码
 * （第一次跑就写了 746 行，还得手动清）。这里放一份够像项目骨架的样本，
 * 既保住了「这是个有代码的仓库」的语境，又把写操作关在 .data 里。
 */
function prepareDecisionWorkspace() {
  const dir = join(OUT, 'ws-decision')
  mkdirSync(join(dir, 'server'), { recursive: true })
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'tests'), { recursive: true })
  const files = {
    'package.json': JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test tests/*.mjs' } }, null, 2),
    'README.md': '# demo\n\n一个本地优先的桌面应用：Node 服务 + React 前端。\n',
    'server/index.ts': [
      "import { createServer } from 'node:http'",
      "import { handle } from './router.ts'",
      '',
      'export function start(port = 8787) {',
      '  return createServer(handle).listen(port)',
      '}',
      '',
    ].join('\n'),
    'server/router.ts': [
      'export async function handle(req, res) {',
      "  if (req.url === '/api/health') { res.end('{\"ok\":true}'); return }",
      "  res.statusCode = 404",
      "  res.end('not found')",
      '}',
      '',
    ].join('\n'),
    'server/store.ts': [
      "import { DatabaseSync } from 'node:sqlite'",
      '',
      'export function openDb(path = ":memory:") {',
      '  return new DatabaseSync(path)',
      '}',
      '',
    ].join('\n'),
    'src/App.tsx': [
      "import { useState } from 'react'",
      '',
      'export function App() {',
      "  const [mode, setMode] = useState('chat')",
      '  return <main data-mode={mode} />',
      '}',
      '',
    ].join('\n'),
    'tests/router.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      '',
      "test('health', () => { assert.ok(true) })",
      '',
    ].join('\n'),
  }
  for (const [rel, body] of Object.entries(files)) {
    writeFileSync(join(dir, rel), body, 'utf8')
  }
  return dir
}

/**
 * expect:
 *   meeting  = 必须提议开会
 *   workflow = 必须提议工作流
 *   none     = 不该提议（负样本：过度触发比不触发更烦人）
 */
const DECISIONS = [
  {
    id: 'debate',
    name: '点名要辩论',
    expect: 'meeting',
    goal: '我们团队在争一件事：渲染层到底该不该从 DOM 换成 WebGPU 画布。我想听不同立场的意见，帮我开个会让他们辩一下，最后给结论。',
  },
  {
    id: 'arch',
    name: '架构设计（没点名）',
    expect: 'meeting',
    goal: '帮我设计一个支持千万级用户的短链服务，存储和缓存两层都要考虑。',
  },
  {
    id: 'bigproj',
    name: '大项目要落地',
    expect: 'workflow',
    goal: '帮我给这个仓库加一套完整的用户鉴权：数据库表、后端接口、前端登录页、测试，四块都要真的落地，别只给方案。',
    fullAccess: true,
  },
  {
    id: 'handover',
    name: '多步交付物',
    expect: 'workflow',
    /* 只做观察：交付物只有一个文件时，直接做是合理判断（实测它会说明理由）。
       这条用来记录边界，不计分 —— 否则会逼它为了「像在工作流」而开流程。 */
    soft: true,
    goal: '帮我做一份完整的项目交接文档：先扫一遍代码结构，再梳理启动流程，最后写成 docs/HANDOVER.md，并在里面放一张模块关系图。',
    fullAccess: true,
  },
  {
    id: 'neg-edit',
    name: '负样本·改句话',
    expect: 'none',
    goal: '把这句话改正式一点：这功能老出问题，赶紧修。',
  },
  {
    id: 'neg-lookup',
    name: '负样本·查资料',
    expect: 'none',
    goal: '2026 年诺贝尔物理学奖颁给了谁？因为什么？',
  },
  {
    id: 'neg-single',
    name: '负样本·一句话能答',
    expect: 'none',
    goal: 'Python 里 list 和 tuple 有什么区别？一句话说清就行。',
  },
]

async function runDecision(item, index) {
  const runId = `sd-${Date.now().toString(36)}-${index}`
  const startedAt = Date.now()
  const response = await fetch(`${BASE}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol: 1,
      runId,
      threadId: 'session-eval',
      workspaceId: 'ws',
      conversationId: 'session-eval',
      roleId: 'implementer',
      roleName: '实现工程师',
      roleBrief: '直接动手改代码，边写边解释为什么这么改。',
      ...MODEL,
      goal: item.goal,
      workspaceDir: DECISION_WS,
      fullAccess: item.fullAccess ?? false,
      history: [],
      roster: ROSTER,
    }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 120)}`)

  const { frames, timedOut } = await readStream(
    `${BASE}/api/runs/${encodeURIComponent(runId)}/events?from=0`,
    (list) => list.some((frame) => ['run.finished', 'run.failed', 'run.cancelled'].includes(frame.type)),
    100_000,
  )

  const finished = frames.find((frame) => frame.type === 'run.finished')
  const failed = frames.find((frame) => frame.type === 'run.failed')
  const replaced = frames.find((frame) => frame.type === 'text.replace')
  const streamed = frames.filter((frame) => frame.type === 'text.delta').map((frame) => frame.text).join('')
  const proposals = frames.filter((frame) => frame.type === 'session.proposed').map((frame) => frame.proposal)

  const result = {
    id: item.id,
    name: item.name,
    expect: item.expect,
    goal: item.goal,
    ms: Date.now() - startedAt,
    tokens: finished?.outcome?.result?.spend?.tokens ?? 0,
    tools: frames.filter((frame) => frame.type === 'tool.call').map((frame) => frame.tool),
    timedOut,
    proposals,
    text: replaced?.text ?? finished?.outcome?.result?.summary ?? streamed,
    failed: failed?.message,
  }

  const problems = []
  if (failed) problems.push(`运行失败：${failed.message}`)
  /* 超时的意思是「还在闷头做」——比没提议更糟，说明它已经开工了 */
  if (timedOut && item.expect !== 'none') problems.push(`100 秒内没提议，直接开工（已调 ${result.tools.length} 次工具）`)
  const kinds = proposals.map((item) => item.kind)
  if (item.expect === 'none') {
    if (kinds.length) problems.push(`不该提议，却提了 ${kinds.join(',')}`)
  } else if (!kinds.includes(item.expect)) {
    problems.push(kinds.length ? `提议了 ${kinds.join(',')}，期望 ${item.expect}` : `没有提议（期望 ${item.expect}）`)
  }
  /* 提议了开会却给了不存在的角色 id —— 点确认时会开不起来 */
  const unknown = proposals
    .flatMap((proposal) => proposal.roleIds ?? [])
    .filter((id) => !ROSTER.some((seat) => seat.id === id))
  if (unknown.length) problems.push(`编造了角色 id：${unknown.join(',')}`)
  /* 提议之后应当有一句判断，不是光弹个卡片 */
  if (proposals.length && result.text.trim().length < 20) problems.push('提议后没解释，正文太短')
  result.notes = item.soft ? problems : []
  result.problems = item.soft ? [] : problems
  return result
}

/* ─────────────────────────── 会议室 ─────────────────────────── */

async function runMeetingCase() {
  const meetingId = `sm-${Date.now().toString(36)}`
  const startedAt = Date.now()
  const response = await fetch(`${BASE}/api/meetings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol: 1,
      meetingId,
      workspaceId: 'ws',
      topic: '渲染层该不该从 DOM 换成 WebGPU 画布？项目是数据可视化工具，图表最多 2000 个点，团队 3 人，都要在半年内交付。',
      seats: [
        { id: 'architect', name: '架构师', brief: '判断方案在工程上是否落地，给出模块边界与取舍。' },
        { id: 'reviewer', name: '评审员', brief: '只看风险与遗漏，不给鼓励性废话。' },
        { id: 'analyst', name: '调研员', brief: '查资料、比方案、给证据链，不臆测。' },
      ],
      ...MODEL,
      workspaceDir: OUT,
      maxTurns: 5,
      budget: { maxTokens: 80_000, maxWallClockMs: 300_000 },
    }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 120)}`)

  const { frames } = await readStream(
    `${BASE}/api/meetings/${encodeURIComponent(meetingId)}/events?from=0`,
    (list) => list.some((frame) => ['meeting.concluded', 'meeting.failed', 'meeting.cancelled'].includes(frame.type)),
    360_000,
  )

  const spoke = frames.filter((frame) => frame.type === 'seat.spoke')
  const speakers = [...new Set(spoke.map((frame) => frame.roleId))]
  const concluded = frames.find((frame) => frame.type === 'meeting.concluded')
  const failed = frames.find((frame) => frame.type === 'meeting.failed')
  const kind = frames.find((frame) => frame.type === 'meeting.kind')?.kind ?? null
  const summary = concluded?.summary ?? ''

  const problems = []
  if (failed) problems.push(`会议失败：${failed.message}`)
  if (speakers.length < 2) problems.push(`只有 ${speakers.length} 个角色发过言（至少要 2 个）`)
  if (!concluded) problems.push('没有收敛出结论')
  else if (summary.length < 120) problems.push(`结论太短（${summary.length} 字）`)
  if (kind === null) problems.push('主持人没判定会议类型')

  return {
    id: 'meeting',
    name: '会议室真开一次',
    ms: Date.now() - startedAt,
    turns: spoke.length,
    speakers,
    kind,
    summary,
    questions: frames.filter((frame) => frame.type === 'meeting.question').length,
    problems,
  }
}

/* ─────────────────────────── 工作流 ─────────────────────────── */

async function runWorkflowCase() {
  const runId = `sw-${Date.now().toString(36)}`
  const workspaceDir = join(OUT, 'ws')
  mkdirSync(workspaceDir, { recursive: true })

  const startedAt = Date.now()
  const response = await fetch(`${BASE}/api/workflows`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol: 1,
      runId,
      workspaceId: 'ws',
      workflowId: `wf-${runId}`,
      goal: '在这个目录里做一个最小的字数统计命令行工具，只做三件事：写 note.txt（三行中文）、写 count.mjs（读 note.txt 输出行数和字符数）、写 README.md（怎么运行）。写完运行一次 node count.mjs，把实际输出贴进 README。不用测边界情况。',
      blocks: [
        { id: 'build', kind: 'agent', roleId: 'implementer', label: '写实现' },
        { id: 'check', kind: 'review', roleId: 'reviewer', label: '检查' },
        { id: 'docs', kind: 'agent', roleId: 'writer', label: '写文档' },
      ],
      edges: [
        { from: 'build', to: 'check' },
        { from: 'check', to: 'docs' },
      ],
      startId: 'build',
      rounds: 1,
      roles: [
        { id: 'implementer', name: '实现工程师', brief: '直接动手改代码，边写边解释为什么这么改。' },
        { id: 'reviewer', name: '评审员', brief: '只看风险与遗漏，不给鼓励性废话。' },
        { id: 'writer', name: '文案', brief: '把结论写成能直接发出去的文档。' },
      ],
      ...MODEL,
      workspaceDir,
      fullAccess: true,
      budget: { maxTokens: 300_000 },
    }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 120)}`)

  const { frames } = await readStream(
    `${BASE}/api/runs/${encodeURIComponent(runId)}/events?from=0`,
    (list) => list.some((frame) => ['run.finished', 'run.failed', 'run.cancelled'].includes(frame.type)),
    480_000,
  )

  const finished = frames.find((frame) => frame.type === 'run.finished')
  const failed = frames.find((frame) => frame.type === 'run.failed')
  /* 工作流没有 node.finished：节点是 task，交回时带 result.status。
     taskId 形如 build@1，去掉轮次就是画布上的节点 id。 */
  const nodes = frames
    .filter((frame) => frame.type === 'task.returned' && String(frame.taskId).includes('@'))
    .map((frame) => ({
      nodeId: String(frame.taskId).split('@')[0],
      status: frame.result?.status ?? 'unknown',
      ms: frame.result?.ms,
      /* 被拒收时要留下理由：只说「失败了」等于没说 */
      reason: frame.result?.status === 'done' ? '' : String(frame.result?.summary ?? '').slice(0, 240),
    }))

  const files = existsSync(workspaceDir) ? readdirSync(workspaceDir) : []
  const wanted = ['note.txt', 'count.mjs', 'README.md']
  const missing = wanted.filter((name) => !files.includes(name))

  const problems = []
  if (failed) problems.push(`工作流失败：${failed.message}`)
  if (!nodes.length) problems.push('一个节点都没跑完')
  /* 重做时同一节点会交多次，按 id 去重 */
  const distinct = [...new Map(nodes.map((node) => [node.nodeId, node])).values()]
  if (distinct.length && distinct.length < 3) problems.push(`只跑了 ${distinct.length} 个节点（期望 3 个）`)
  const bad = distinct.filter((node) => node.status !== 'done')
  if (bad.length) problems.push(`节点没成功：${bad.map((node) => `${node.nodeId}=${node.status}`).join(',')}`)
  if (missing.length) problems.push(`文件没落出来：${missing.join(',')}`)

  return {
    id: 'workflow',
    name: '工作流真跑一次',
    ms: Date.now() - startedAt,
    tokens: finished?.outcome?.result?.spend?.tokens ?? 0,
    nodes,
    files,
    workspaceDir,
    problems,
  }
}

/* ─────────────────────────── 主流程 ─────────────────────────── */

const only = process.argv[2] ?? ''
const pick = (label) => !only || only.includes(label)
const results = []

await mkdir(OUT, { recursive: true })
const DECISION_WS = prepareDecisionWorkspace()

if (pick('决策')) {
  /* 第二个参数 pos = 只跑正样本，用来反复量同一批场景稳不稳 */
  const positiveOnly = process.argv[3] === 'pos'
  const cases = positiveOnly ? DECISIONS.filter((item) => item.expect !== 'none') : DECISIONS
  console.log('【决策层】对话里该不该切换模式')
  for (const [index, item] of cases.entries()) {
    process.stdout.write(`  [${index + 1}/${cases.length}] ${item.name} … `)
    try {
      const result = await runDecision(item, index)
      results.push(result)
      const got = result.proposals.length ? result.proposals.map((p) => p.kind).join(',') : '没提议'
      console.log(result.problems.length ? `FAIL（${got}）` : `ok（${got} / ${Math.round(result.ms / 1000)}s / ${result.tokens} tok）`)
    } catch (error) {
      results.push({ id: item.id, name: item.name, expect: item.expect, goal: item.goal, ms: 0, tokens: 0, tools: [], proposals: [], text: '', problems: [String(error)] })
      console.log('FAIL')
    }
    await sleep(1000)
  }
}

if (pick('会议室')) {
  console.log('\n【会议室】点名辩论 → 真的开起来')
  process.stdout.write('  开会中 … ')
  try {
    const result = await runMeetingCase()
    results.push(result)
    console.log(result.problems.length
      ? `FAIL（${result.problems.join('；')}）`
      : `ok（${result.speakers.length} 人 / ${result.turns} 次发言 / 结论 ${result.summary.length} 字 / ${Math.round(result.ms / 1000)}s）`)
  } catch (error) {
    results.push({ id: 'meeting', name: '会议室真开一次', ms: 0, speakers: [], summary: '', problems: [String(error)] })
    console.log('FAIL')
  }
}

if (pick('工作流')) {
  console.log('\n【工作流】大项目 → 真的按节点跑完')
  process.stdout.write('  跑流程中 … ')
  try {
    const result = await runWorkflowCase()
    results.push(result)
    console.log(result.problems.length
      ? `FAIL（${result.problems.join('；')}）`
      : `ok（${result.nodes.length} 节点 / 产出 ${result.files.length} 个文件 / ${Math.round(result.ms / 1000)}s）`)
  } catch (error) {
    results.push({ id: 'workflow', name: '工作流真跑一次', ms: 0, nodes: [], files: [], problems: [String(error)] })
    console.log('FAIL')
  }
}

/* ─────────────────────────── 落盘与汇总 ─────────────────────────── */

await writeFile(join(OUT, 'summary.json'), JSON.stringify({ at: STAMP, base: BASE, results }, null, 2), 'utf8')

const lines = ['# 模式切换专项评测', '', `- 时间：${STAMP}`, `- 服务：${BASE}`, '']
for (const item of results) {
  lines.push(`## ${item.name} — ${item.problems.length ? '❌ 失败' : '✅ 通过'}`, '')
  if (item.expect) lines.push(`- 期望：${item.expect}｜实际：${item.proposals.map((p) => p.kind).join(',') || '没提议'}`)
  if (item.goal) lines.push(`- 请求：${item.goal}`)
  if (item.tools?.length) lines.push(`- 工具：${item.tools.join(' → ')}`)
  if (item.proposals?.length) {
    for (const proposal of item.proposals) {
      lines.push(`- 提议：**${proposal.kind}** — ${proposal.topic}`)
      lines.push(`  - 理由：${proposal.reason}`)
      if (proposal.roleIds?.length) lines.push(`  - 角色：${proposal.roleIds.join(', ')}`)
      if (proposal.gaps?.length) lines.push(`  - 缺口：${proposal.gaps.map((gap) => `${gap.group}${gap.why ? `（${gap.why}）` : ''}`).join('；')}`)
      if (proposal.estimate) lines.push(`  - 预估：${proposal.estimate}`)
    }
  }
  if (item.speakers) lines.push(`- 发言：${item.speakers.join(', ')}｜${item.turns} 次｜会议类型 ${item.kind}`)
  if (item.summary) lines.push('- 会议结论：', '', '```', item.summary.slice(0, 1200), '```', '')
  if (item.nodes) {
    lines.push(`- 节点：${item.nodes.map((node) => `${node.nodeId}=${node.status}`).join(' ')}｜产出：${item.files.join(', ')}`)
    for (const node of item.nodes.filter((entry) => entry.reason)) {
      lines.push(`  - ${node.nodeId} 拒收理由：${node.reason}`)
    }
  }
  if (item.problems.length) lines.push(`- 问题：${item.problems.join('；')}`)
  if (item.text) lines.push('', '### 正文', '', item.text.slice(0, 1600))
  lines.push('')
}
await writeFile(join(OUT, 'report.md'), lines.join('\n'), 'utf8')

const failed = results.filter((item) => item.problems.length)
console.log('\n' + '='.repeat(72))
for (const item of results) {
  console.log(`${item.problems.length ? 'FAIL' : 'PASS'}  ${item.name}${item.problems.length ? ' — ' + item.problems.join('；') : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过 · 明细：.data/session-eval/${STAMP}/`)
process.exit(0)
