/**
 * 模拟真实用户走一遍：走完整的 HTTP 路由 + SSE，不看内部函数。
 *
 * 和 probe-*.mjs 的区别：那些直接调 executeRun（绕过路由与校验），
 * 只能验「模型会不会」，验不了「用户点发送之后整条链路对不对」。
 * 这个脚本发真请求、读真事件流，跑完给一张表。
 *
 * 用法：
 *   node scripts/user-journey.mjs            # 全部场景
 *   node scripts/user-journey.mjs 写文件     # 只跑名字匹配的
 */

const BASE = process.env.SAGENT_API ?? 'http://127.0.0.1:8787'

const CASES = [
  {
    name: '简单问答',
    goal: '用一句话说清 SSE 和 WebSocket 的区别。',
    fullAccess: false,
    expect: { noTools: true },
  },
  {
    name: '读代码',
    goal: '这个项目里 server/tools/index.ts 注册了哪些工具？只列名字，一句话说明各自用途。',
    fullAccess: false,
    /* 它用 grep + read_file 定位就够了，不强制用 glob —— 断言写死具体工具名
       会把「更聪明的做法」判成失败 */
    expect: { tools: ['read_file'] },
  },
  {
    name: '写文件',
    /* 写到 .data/ 下面：那里已在 .gitignore 里，跑测试不会污染工作区 */
    goal: '在工作区建 .data/journey/today.md，里面写三行今天的待办事项，用中文。',
    fullAccess: true,
    expect: { tools: ['write_file'] },
  },
  {
    name: '图片',
    goal: '给我看看 20mm 广角拍星空是什么样子，两张就够。',
    fullAccess: false,
    expect: { contains: '/api/file/' },
  },
  {
    name: '复杂设计',
    goal: '帮我设计一个本地优先的笔记应用，要考虑多设备同步的冲突处理，从存储格式和同步策略两层给方案。',
    fullAccess: false,
    /* 不强制「必须提议开会」：这类问题它自己能给出结构化的方案，
       提议是加分项不是必答项。真正该判的是「有没有给出实质内容」 */
    expect: { proposesOrSubstantial: 1500 },
  },
]

const filter = process.argv[2]
const picked = filter ? CASES.filter((item) => item.name.includes(filter)) : CASES
if (!picked.length) {
  console.error('没有匹配的场景')
  process.exit(1)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 读一条 run 的 SSE，直到终态或超时 */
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
        } catch {
          /* 心跳之类 */
        }
      }
      if (events.some((event) => ['run.finished', 'run.failed', 'run.cancelled'].includes(event.type))) break
    }
    return events
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

async function runCase(item, index) {
  const runId = `journey-${Date.now().toString(36)}-${index}`
  const startedAt = Date.now()

  const response = await fetch(`${BASE}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol: 1,
      runId,
      threadId: 'journey',
      workspaceId: 'ws',
      conversationId: 'journey',
      roleId: 'implementer',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      goal: item.goal,
      workspaceDir: process.cwd(),
      fullAccess: item.fullAccess,
      history: [],
    }),
  })

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    return { item, runId, ok: false, reason: `HTTP ${response.status} ${text.slice(0, 120)}`, ms: Date.now() - startedAt }
  }

  const events = await watch(runId, 240_000)
  const ms = Date.now() - startedAt

  const tools = events.filter((event) => event.type === 'tool.call').map((event) => event.tool)
  const text = events.filter((event) => event.type === 'text.delta').map((event) => event.text).join('')
  const replaced = events.find((event) => event.type === 'text.replace')
  const finalText = replaced ? replaced.text : text
  const finished = events.find((event) => event.type === 'run.finished')
  const failed = events.find((event) => event.type === 'run.failed')
  const proposals = events.filter((event) => event.type === 'session.proposed')
  const outcome = finished?.outcome ?? (failed ? { type: 'failed', message: failed.message } : null)

  /* 逐条对期望 */
  const problems = []
  if (!outcome) problems.push('没有收到终态')
  if (outcome?.type === 'failed') problems.push(`失败了：${outcome.message}`)
  if (item.expect.noTools && tools.length) problems.push(`本不该调工具，却调了 ${tools.join(', ')}`)
  if (item.expect.tools) {
    for (const want of item.expect.tools) {
      if (!tools.includes(want)) problems.push(`没用上 ${want}`)
    }
  }
  if (item.expect.contains && !finalText.includes(item.expect.contains)) {
    problems.push(`正文里没有 ${item.expect.contains}`)
  }
  if (item.expect.proposes && !proposals.length) problems.push('没有提议开会/开工')
  if (item.expect.proposesOrSubstantial) {
    const substantial = finalText.length >= item.expect.proposesOrSubstantial
    if (!proposals.length && !substantial) {
      problems.push(`既没提议开会，正文也不够长（${finalText.length} 字）`)
    }
  }

  return {
    item,
    runId,
    ok: problems.length === 0,
    problems,
    ms,
    tokens: outcome?.result?.spend?.tokens ?? 0,
    tools,
    proposals: proposals.map((event) => event.proposal.kind),
    chars: finalText.length,
    head: finalText.replace(/\s+/g, ' ').slice(0, 110),
    finalText,
  }
}

const results = []
for (const [index, item] of picked.entries()) {
  process.stdout.write(`\n[${index + 1}/${picked.length}] ${item.name} … `)
  try {
    const result = await runCase(item, index)
    results.push(result)
    console.log(result.ok ? `ok（${Math.round(result.ms / 1000)}s / ${result.tokens} token）` : 'FAIL')
  } catch (error) {
    console.log('FAIL')
    results.push({
      item, runId: '-', ok: false, problems: [error instanceof Error ? error.message : String(error)],
      ms: 0, tokens: 0, tools: [], proposals: [], chars: 0, head: '', finalText: '',
    })
  }
  /* 场景之间留一点间隔，别把图源和模型都打成限流 */
  if (index < picked.length - 1) await sleep(1500)
}

console.log('\n' + '='.repeat(78))
for (const result of results) {
  const mark = result.ok ? 'PASS' : 'FAIL'
  console.log(`\n${mark} ${result.item.name}  ·  ${Math.round(result.ms / 1000)}s  ·  ${result.tokens} token`)
  console.log(`  工具: ${result.tools.length ? result.tools.join(' → ') : '（没调）'}`)
  if (result.proposals.length) console.log(`  提议: ${result.proposals.join(', ')}`)
  console.log(`  正文: ${result.chars} 字`)
  if (result.head) console.log(`  开头: ${result.head}`)
  if (result.problems.length) console.log(`  问题: ${result.problems.join('；')}`)
}

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
