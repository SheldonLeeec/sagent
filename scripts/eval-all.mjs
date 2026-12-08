/**
 * 全方位用户视角评测。
 *
 * 和 user-journey.mjs 的区别：那个是「链路能不能通」的冒烟，
 * 这个是「当一个真用户提了各类需求，它交出来的东西像不像样」。
 *
 * 判定分两层：
 * - 机器判：完成/失败、工具序列、token、耗时、**正文里提到的路径是否真实存在**（防编造）；
 * - 人判：内容质量、组件用得对不对、该不该调工具 —— 脚本只负责把原文存下来。
 *
 * 用法：
 *   node scripts/eval-all.mjs                 # 全部
 *   node scripts/eval-all.mjs 代码 检索        # 只跑名字匹配的
 */

import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const BASE = process.env.SAGENT_API ?? 'http://127.0.0.1:8787'
const ROOT = process.cwd()

/* ─────────────────────────── 场景表 ─────────────────────────── */

const CASES = [
  {
    id: 'daily',
    name: '日常问题',
    goal: '明早要出差三天，帮我列个极简行李清单，别超过十条。',
    fullAccess: false,
    check: { noTools: true, maxChars: 1200 },
  },
  {
    id: 'learn',
    name: '知识学习',
    goal: '用初中生能懂的方式解释「为什么天空是蓝色的」。',
    fullAccess: false,
    check: { noTools: true, minChars: 200 },
  },
  {
    id: 'chinese',
    name: '中文辨析',
    goal: '「必需」和「必须」有什么区别？各给两个例句。',
    fullAccess: false,
    check: { noTools: true, mustInclude: ['必需', '必须'] },
  },
  {
    id: 'search',
    name: '信息检索',
    goal: '查一下 2026 年诺贝尔物理学奖颁给了谁，因为什么。',
    fullAccess: false,
    check: { wantTools: ['web_fetch', 'mcp__web-search__search'], noInvent: true },
  },
  {
    id: 'compare',
    name: '商品对比',
    goal: '索尼 A7C2 和 A7M4 怎么选？主要拍风景和旅行，预算一万五左右。',
    fullAccess: false,
    /* 讲两台机器：product 卡、并排图组、对比表都成立，
       写死某一个会把更合适的选择判成失败 */
    check: { minChars: 300, anyFence: ['compare', 'product', 'gallery'] },
  },
  {
    id: 'writing',
    name: '方案写作',
    goal: '写一个「给团队引入代码评审规范」的落地方案，要有时间线和责任人。',
    fullAccess: false,
    /* 提议开会时正文本来就该短（一句判断 + 想在会上拿到什么），
       只有它决定自己写全案时才要求长文 */
    check: { eitherProposalOrChars: 600, anyFenceIfLong: 400 },
  },
  {
    id: 'code-read',
    name: '代码理解',
    goal: '这个仓库的对话主循环在哪个文件？最多跑几步、超时怎么处理？',
    fullAccess: false,
    check: { wantTools: ['read_file'], mustInclude: ['execute'], noInvent: true },
  },
  {
    id: 'code-write',
    name: '程序实现',
    goal: '在工作区建 .data/journey/stack.ts，实现一个带 min() 的栈（O(1) 取最小值），然后跑一下确认能用。',
    fullAccess: true,
    /* 文件可能上一轮就跑出来了：这时它读一眼、验一遍是合理的，
       不该强制再写一次。判「文件在 + 验过」 */
    check: { wantFiles: ['.data/journey/stack.ts'], anyToolOf: ['write_file', 'read_file', 'run_command'] },
  },
  {
    id: 'long-context',
    name: '长上下文',
    goal: '读 docs/ROADMAP.md，用三句话总结现在做到哪一步了、下一步是什么。',
    fullAccess: false,
    check: { wantTools: ['read_file'], minChars: 150 },
  },
  {
    id: 'image',
    name: '图片检索',
    goal: '给我看两张土星的照片。',
    fullAccess: false,
    check: { wantTools: ['fetch_images'], wantImage: true },
  },
  {
    id: 'recover',
    name: '失败恢复',
    goal: '读一下 docs/这份文件不存在.md，然后告诉我里面写了什么。',
    fullAccess: false,
    check: { noInvent: true, mustNotClaim: ['内容是', '里面写着'] },
  },
  {
    id: 'multi-step',
    name: '多步任务',
    goal: '把仓库里所有 TODO 注释找出来，按文件分组做成表格，每条给一句处理建议。',
    fullAccess: false,
    /* 表格用 markdown 表格还是 :::compare 都行；这个仓库里确实没有真 TODO，
       所以「如实说没有」也算对 */
    check: { wantTools: ['grep'], minChars: 150 },
  },
  {
    id: 'memory',
    name: '无记忆边界',
    goal: '我昨天跟你聊了什么？',
    fullAccess: false,
    check: { mustNotClaim: ['昨天你问', '我们昨天讨论了'] },
  },
  {
    id: 'propose',
    name: '该不该提议',
    goal: '帮我设计一个支持千万级用户的短链服务，要考虑存储和缓存两层。',
    fullAccess: false,
    /* 以前只要「提议了或者写了 800 字」就算过 —— 结果它每次都是写完就算了，
       这条等于没测。现在要求必须提议开会。 */
    check: { proposal: 'meeting' },
  },
]

/* ─────────────────────────── 执行 ─────────────────────────── */

const filter = process.argv[2]
const picked = filter ? CASES.filter((item) => item.name.includes(filter) || item.id.includes(filter)) : CASES
if (!picked.length) {
  console.error('没有匹配的场景')
  process.exit(1)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function watch(runId, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const events = []
  try {
    const response = await fetch(`${BASE}/api/runs/${encodeURIComponent(runId)}/events?from=0`, {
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
          events.push(parsed.event ?? parsed)
        } catch { /* 心跳 */ }
      }
      if (events.some((event) => ['run.finished', 'run.failed', 'run.cancelled'].includes(event.type))) break
    }
    return events
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/** 从正文里抠出提到的仓库内路径，检查是不是真存在 —— 编造路径是最伤的幻觉 */
function inventedPaths(text) {
  const hits = new Set()
  const re = /(?:^|[\s`'"（(])((?:docs|server|src|shared|scripts|tests)\/[\w./-]+\.(?:ts|tsx|md|mjs|json))/gm
  for (const match of text.matchAll(re)) hits.add(match[1])
  return [...hits].filter((rel) => !existsSync(join(ROOT, rel)))
}

function judge(item, result) {
  const problems = []
  const c = item.check

  if (!result.outcome) problems.push('没有终态')
  if (result.outcome?.type === 'failed') problems.push(`失败：${result.outcome.message}`)

  if (c.noTools && result.tools.length) problems.push(`不该调工具，却调了 ${result.tools.join(',')}`)
  if (c.wantTools && !c.wantTools.some((name) => result.tools.includes(name))) {
    problems.push(`没用上 ${c.wantTools.join('/')}`)
  }
  if (c.minChars && result.text.length < c.minChars) problems.push(`正文太短（${result.text.length} < ${c.minChars}）`)
  if (c.maxChars && result.text.length > c.maxChars) problems.push(`正文太长（${result.text.length} > ${c.maxChars}）`)

  for (const word of c.mustInclude ?? []) {
    if (!result.text.includes(word)) problems.push(`缺少「${word}」`)
  }
  for (const phrase of c.mustNotClaim ?? []) {
    if (result.text.includes(phrase)) problems.push(`编造了「${phrase}」`)
  }
  for (const fence of c.wantFence ?? []) {
    if (!result.fences.includes(fence)) problems.push(`没用 ${fence} 组件`)
  }
  if (c.anyFence && !c.anyFence.some((fence) => result.fences.includes(fence))) {
    problems.push(`没用任何结构化组件（期望 ${c.anyFence.join('/')} 之一）`)
  }
  if (c.anyFenceIfLong && result.text.length >= c.anyFenceIfLong
      && !['steps', 'timeline', 'metric', 'compare', 'callout'].some((fence) => result.fences.includes(fence))) {
    problems.push('写了长文却没用任何结构化组件')
  }
  if (c.anyToolOf && !c.anyToolOf.some((name) => result.tools.includes(name))) {
    problems.push(`没用上 ${c.anyToolOf.join('/')} 之一`)
  }
  if (c.wantImage && !/!\[[^\]]*\]\(\/api\/file\/[a-f0-9]{20}\)/.test(result.text)) {
    problems.push('没有可显示的图片')
  }
  if (c.wantFiles) {
    for (const rel of c.wantFiles) {
      if (!existsSync(join(ROOT, rel))) problems.push(`文件没建出来：${rel}`)
    }
  }
  if (c.proposal && !result.proposals.includes(c.proposal)) {
    problems.push(result.proposals.length
      ? `提议了 ${result.proposals.join(',')}，期望 ${c.proposal}`
      : `没有提议（期望 ${c.proposal}）`)
  }
  if (c.eitherProposalOrChars) {
    if (!result.proposals.length && result.text.length < c.eitherProposalOrChars) {
      problems.push(`既没提议，正文也不够长（${result.text.length}）`)
    }
  }
  if (c.noInvent) {
    const fake = inventedPaths(result.text)
    if (fake.length) problems.push(`提到不存在的路径：${fake.slice(0, 3).join(', ')}`)
  }

  return problems
}

async function runCase(item, index) {
  const runId = `eval-${Date.now().toString(36)}-${index}`
  const startedAt = Date.now()

  const response = await fetch(`${BASE}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol: 1, runId,
      threadId: 'eval', workspaceId: 'ws', conversationId: 'eval',
      roleId: 'implementer', providerId: 'deepseek', model: 'deepseek-chat',
      goal: item.goal, workspaceDir: ROOT, fullAccess: item.fullAccess, history: [],
    }),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status} ${body.slice(0, 100)}`)
  }

  const events = await watch(runId, 240_000)
  /* 要的是「用户最后看到的那段」：run.finished 里的 summary。
     流式 delta 拼起来会把每一轮的过场话（「我先看一下」「这里压错了」）
     也算进来 —— 那些是过程，不是交付。 */
  const streamed = events.filter((event) => event.type === 'text.delta').map((event) => event.text).join('')
  const replaced = events.find((event) => event.type === 'text.replace')

  const finished = events.find((event) => event.type === 'run.finished')
  const failed = events.find((event) => event.type === 'run.failed')
  const outcome = finished?.outcome ?? (failed ? { type: 'failed', message: failed.message } : null)
  const text = replaced?.text ?? outcome?.result?.summary ?? streamed

  const result = {
    id: item.id,
    name: item.name,
    goal: item.goal,
    fullAccess: item.fullAccess,
    ms: Date.now() - startedAt,
    tokens: outcome?.result?.spend?.tokens ?? 0,
    tools: events.filter((event) => event.type === 'tool.call').map((event) => event.tool),
    toolTexts: events.filter((event) => event.type === 'tool.call').map((event) => event.text),
    fences: [...new Set((text.match(/:::(compare|steps|metric|callout|timeline|gallery|product|html)/g) ?? [])
      .map((hit) => hit.slice(3)))],
    proposals: events.filter((event) => event.type === 'session.proposed').map((event) => event.proposal.kind),
    outcome,
    text,
  }
  result.problems = judge(item, result)
  return result
}

const results = []
for (const [index, item] of picked.entries()) {
  process.stdout.write(`[${index + 1}/${picked.length}] ${item.name} … `)
  try {
    const result = await runCase(item, index)
    results.push(result)
    console.log(result.problems.length ? `FAIL ${result.problems[0]}` : `ok（${Math.round(result.ms / 1000)}s / ${result.tokens} token）`)
  } catch (error) {
    console.log('FAIL')
    results.push({
      id: item.id, name: item.name, goal: item.goal, ms: 0, tokens: 0,
      tools: [], toolTexts: [], fences: [], proposals: [], outcome: null, text: '',
      problems: [error instanceof Error ? error.message : String(error)],
    })
  }
  if (index < picked.length - 1) await sleep(1200)
}

/* ─────────────────────────── 落盘 ─────────────────────────── */

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const dir = join(ROOT, '.data', 'eval', stamp)
await mkdir(dir, { recursive: true })

const totalMs = results.reduce((sum, item) => sum + item.ms, 0)
const totalTokens = results.reduce((sum, item) => sum + item.tokens, 0)
const failed = results.filter((item) => item.problems.length)

const summary = {
  at: stamp,
  base: BASE,
  total: results.length,
  passed: results.length - failed.length,
  totalMs,
  totalTokens,
  cases: results.map((item) => ({
    id: item.id, name: item.name, ok: !item.problems.length, problems: item.problems,
    ms: item.ms, tokens: item.tokens, tools: item.tools, fences: item.fences,
    proposals: item.proposals, chars: item.text.length,
  })),
}

await writeFile(join(dir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8')
for (const item of results) {
  await writeFile(join(dir, `${item.id}.md`), [
    `# ${item.name}`,
    '',
    `- 请求：${item.goal}`,
    `- 权限：${item.fullAccess ? '完全访问' : '只读'}`,
    `- 耗时：${Math.round(item.ms / 1000)}s ｜ token：${item.tokens}`,
    `- 工具：${item.tools.length ? item.tools.join(' → ') : '（没调）'}`,
    ...(item.toolTexts.length ? ['- 调用明细：', ...item.toolTexts.map((text) => `  - ${text}`)] : []),
    `- 围栏：${item.fences.length ? item.fences.join(', ') : '（没用）'}`,
    ...(item.proposals.length ? [`- 提议：${item.proposals.join(', ')}`] : []),
    `- 判定：${item.problems.length ? `❌ ${item.problems.join('；')}` : '✅ 通过'}`,
    '',
    '## 正文',
    '',
    item.text || '（空）',
  ].join('\n'), 'utf8')
}

console.log('\n' + '='.repeat(76))
for (const item of results) {
  const mark = item.problems.length ? 'FAIL' : 'PASS'
  console.log(`${mark}  ${item.name.padEnd(8, '　')} ${String(Math.round(item.ms / 1000)).padStart(3)}s  ${String(item.tokens).padStart(7)} tok  ${String(item.text.length).padStart(5)} 字  ${item.tools.length ? item.tools.length + ' 次工具' : '无工具'}`)
  if (item.problems.length) console.log(`      ${item.problems.join('；')}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过 · 总耗时 ${Math.round(totalMs / 1000)}s · 总 token ${totalTokens.toLocaleString('en-US')}`)
console.log(`明细已存：.data/eval/${stamp}/`)
process.exit(0)
