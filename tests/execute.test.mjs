/**
 * 工具循环断言（假模型驱动，不联网、不花钱）。
 * 覆盖：调用→回填→继续、无权限拒绝、卡死检测、步数上限。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { compactToolHistory, executeRun, needsPlan } from '../server/execute.ts'

const provider = {
  id: 'deepseek',
  name: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com',
  models: ['deepseek-chat'],
  defaultModel: 'deepseek-chat',
}

/** 按步骤返回预设 chunk；用完后重复最后一步 */
function scripted(steps) {
  let index = 0
  return {
    async *stream() {
      const step = steps[Math.min(index, steps.length - 1)]
      index += 1
      for (const chunk of step) yield chunk
    },
  }
}

/** 内存记忆端口：记录注入与追加，不碰 .data */
function quietMemory(seed = '') {
  const appended = []
  const injected = []
  return {
    appended,
    injected,
    async digest(_workspaceId, _budget) { injected.push(_budget); return seed },
    async append(entry) { appended.push(entry); return entry },
    async list() { return [] },
    async forget() { return true },
    async clear() { return 0 },
  }
}

const call = (name, args, id = 'c1') => ({ type: 'tool_call', index: 0, id, name, argsDelta: JSON.stringify(args) })

async function run(workspaceDir, client, overrides = {}) {
  const { memory = quietMemory(), options, provider: providerOverride, ...rest } = overrides
  const registry = createRunRegistry()
  const events = []
  registry.create('r1')
  registry.subscribe('r1', 0, (frame) => events.push(frame.event))

  const request = {
    protocol: 1,
    runId: 'r1',
    threadId: 't1',
    workspaceId: 'ws',
    conversationId: 'c1',
    roleId: 'implementer',
    providerId: 'deepseek',
    model: 'deepseek-chat',
    goal: '看看目录',
    workspaceDir,
    fullAccess: false,
    history: [],
    ...rest,
  }

  await executeRun(registry, 'r1', request, providerOverride ?? provider, 'sk-test', client, memory, options)
  return { snapshot: registry.snapshot('r1'), events, memory }
}

const kinds = (events, type) => events.filter((event) => event.type === type)

test('工具调用 → 结果回填 → 继续作答', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    await writeFile(join(root, 'a.ts'), 'export const a = 1\n', 'utf8')
    const client = scripted([
      [call('list_dir', { path: '.' }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '目录里有 a.ts' }, { type: 'done', reason: 'stop' }],
    ])

    const { snapshot, events } = await run(root, client)

    assert.equal(snapshot.status, 'done')
    assert.equal(kinds(events, 'tool.call').length, 1)
    assert.equal(kinds(events, 'tool.result')[0].ok, true)
    assert.ok(kinds(events, 'text.delta').some((event) => event.text === '目录里有 a.ts'))
    assert.equal(kinds(events, 'run.finished').length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('没有完全访问时写文件被拒，模型拿到拒绝原因', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = scripted([
      [call('write_file', { path: 'x.txt', content: 'hi' }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '没有权限' }, { type: 'done', reason: 'stop' }],
    ])

    const { snapshot, events } = await run(root, client)
    const result = kinds(events, 'tool.result')[0]

    assert.equal(result.ok, false)
    assert.match(result.detail, /完全访问/)
    assert.equal(snapshot.status, 'done')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('同工具同参数连刷三次：转收口，不再继续执行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = scripted([[call('list_dir', { path: '.' }), { type: 'done', reason: 'tool_calls' }]])
    const { snapshot, events } = await run(root, client)

    /* 不再判失败：关掉工具，用现有信息收口 */
    assert.equal(snapshot.status, 'done')
    assert.ok(events.some((event) => event.type === 'task.note' && /收口/.test(event.text)))
    /* 第三次在发事件前就转收口，所以只看到两次调用 */
    assert.equal(kinds(events, 'tool.call').length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('步数上限：参数不同也会在预算处停下', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    let index = 0
    const client = {
      async *stream() {
        index += 1
        yield call('list_dir', { path: `dir-${index}` }, `c${index}`)
        yield { type: 'done', reason: 'tool_calls' }
      },
    }

    const { snapshot, events } = await run(root, client, { budget: { maxSteps: 2, maxWallClockMs: 30_000 } })

    assert.equal(snapshot.status, 'failed')
    assert.match(snapshot.outcome.message, /2 个工具步骤上限/)
    assert.match(snapshot.outcome.message, /已完成的写入保留/)
    /* 到顶要先留一条说明，不能只有终态里的原因（界面正文已被模型的话占满） */
    assert.equal(kinds(events, 'task.note').length, 1)
    assert.equal(kinds(events, 'tool.call').length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('模型直接回答时不会调用任何工具', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = scripted([[{ type: 'text', text: '你好' }, { type: 'done', reason: 'stop' }]])
    const { snapshot, events } = await run(root, client)

    assert.equal(snapshot.status, 'done')
    assert.equal(kinds(events, 'tool.call').length, 0)
    assert.equal(snapshot.outcome.result.summary, '你好')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('历史超预算时发 context.compacted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const history = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: '占位'.repeat(1000),
    }))
    const client = scripted([[{ type: 'text', text: 'ok' }, { type: 'done', reason: 'stop' }]])
    const { events } = await run(root, client, { history })

    const compacted = kinds(events, 'context.compacted')
    assert.equal(compacted.length, 1)
    assert.ok(compacted[0].dropped > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('记忆注入：开跑前把「我们之前做过的事」放进系统提示', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    let system = ''
    const client = {
      async *stream(request) {
        system = request.messages[0]?.content ?? ''
        yield { type: 'text', text: '好' }
        yield { type: 'done', reason: 'stop' }
      },
    }
    const memory = quietMemory('用户是学生，节奏紧')
    await run(root, client, { memory })
    assert.match(system, /我们之前做过的事/)
    assert.match(system, /用户是学生/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('收尾记一笔：写了文件才记，且只记事实', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = scripted([
      [call('write_file', { path: 'note.txt', content: 'hi' }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '写好了' }, { type: 'done', reason: 'stop' }],
    ])
    const memory = quietMemory()
    const { snapshot } = await run(root, client, { fullAccess: true, memory, goal: '创建 note.txt' })

    assert.equal(snapshot.status, 'done')
    const entry = memory.appended.find((item) => item.kind === 'daily')
    assert.ok(entry, '应当写入一条 daily 记忆')
    assert.match(entry.text, /note\.txt/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('收尾不写记忆：只聊两句、没动文件就不记', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = scripted([[{ type: 'text', text: '随便聊聊' }, { type: 'done', reason: 'stop' }]])
    const memory = quietMemory()
    await run(root, client, { memory })
    assert.equal(memory.appended.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('不设 token 上限：花过 60 万也继续跑完', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    let step = 0
    const client = {
      async *stream() {
        step += 1
        if (step <= 20) {
          /* 轮换工具：这是测 token 上限，不要撞到「同一工具最多 16 次」的熔断 */
          const name = ['list_dir', 'read_file', 'glob', 'grep'][step % 4]
          const args = name === 'grep' ? { pattern: `p${step}`, path: '.' } : { path: `n-${step}` }
          yield call(name, args, `c${step}`)
          yield { type: 'usage', inputTokens: 40_000, outputTokens: 0 }
          yield { type: 'done', reason: 'tool_calls' }
          return
        }
        yield { type: 'text', text: '跑完了' }
        yield { type: 'done', reason: 'stop' }
      },
    }

    const { snapshot } = await run(root, client)
    assert.equal(snapshot.status, 'done', '预算不该再拦人')
    const spent = snapshot.outcome?.result?.spend?.tokens ?? 0
    assert.ok(spent > 600_000, `应超过旧上限，实际 ${spent}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('同一个工具换着参数刷很多次：改为文字要求收口，且工具声明始终保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    let step = 0
    let sawClosing = false
    let toolsOnClosing = false
    let toolsMissing = 0
    const client = {
      async *stream(request) {
        if (!request.tools) toolsMissing += 1
        /* 收口轮：工具声明仍在，只是多了一条「不要再调用任何工具」的文字要求 */
        const last = String(request.messages.at(-1)?.content ?? '')
        if (last.includes('不要再调用任何工具')) {
          sawClosing = true
          toolsOnClosing = Boolean(request.tools)
          yield { type: 'text', text: '卡在抓页面上，建议改用 fetch_images 直接取图。' }
          yield { type: 'done', reason: 'stop' }
          return
        }
        step += 1
        /* 参数每次都不一样，靠「同签名」拦不住 —— 这正是上次搜图打转的形态 */
        yield call('list_dir', { path: `dir-${step}` }, `c${step}`)
        yield { type: 'done', reason: 'tool_calls' }
      },
    }

    const { snapshot, events } = await run(root, client, { options: { limits: { sameTool: 16 } } })

    assert.equal(snapshot.status, 'done', '不能只给用户一句失败')
    assert.equal(sawClosing, true, '换着参数刷够次数后应当进入收口')
    /**
     * 收口轮必须保留工具声明。
     *
     * 以前这里断言「不带工具」；真实 API 对照发现那正是乱码的来源：
     * 声明被撤掉后模型不会停手，而是把原生调用标记写进正文。
     */
    assert.equal(toolsOnClosing, true, '收口轮不能撤掉工具声明')
    assert.equal(toolsMissing, 0, '任何一轮都不该出现 request.tools === undefined')
    assert.match(snapshot.outcome.result.summary, /fetch_images/)
    assert.ok(events.some((event) => event.type === 'task.note' && /改为收口/.test(event.text)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('多轮思考分行：上一轮说明和下一轮结论之间要有段落分隔', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = scripted([
      [
        { type: 'text', text: '我先查一下目录。' },
        call('list_dir', { path: '.' }),
        { type: 'done', reason: 'tool_calls' },
      ],
      [
        { type: 'text', text: '查到了，只有一个文件。' },
        { type: 'done', reason: 'stop' },
      ],
    ])

    const { snapshot, events } = await run(root, client)
    /* 界面把 delta 逐条追加，拼起来就是分开的两段 */
    const shown = kinds(events, 'text.delta').map((event) => event.text).join('')
    assert.equal(shown, '我先查一下目录。\n\n查到了，只有一个文件。')
    /* 最终结论只保留最后一轮，不再带着上一轮的过场话 */
    assert.equal(snapshot.outcome?.result?.summary, '查到了，只有一个文件。')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('贴了图但解析不出来：明确告诉模型「图确实在」，并给出可重试的 id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    let seen = ''
    const client = {
      async *stream(request) {
        seen = request.messages.filter((message) => message.role === 'user').at(-1)?.content ?? ''
        yield { type: 'text', text: '图收到了，但看不清。' }
        yield { type: 'done', reason: 'stop' }
      },
    }

    await run(root, client, { goal: '你看看我拍的怎么样', images: ['deadbeefdeadbeef'] })
    assert.match(seen, /确实附带了 1 张图/)
    assert.match(seen, /不要说你没收到图片/)
    assert.match(seen, /look_at_image/)
    assert.match(seen, /deadbeefdeadbeef/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ---------- B1 / B2：记忆写入与候选 ---------- */

/** 带存储的记忆端口：B1 的去重要读回已写入的画像 */
function storeMemory() {
  const entries = []
  return {
    entries,
    async digest() { return '' },
    async append(entry) {
      const saved = { id: `m-${entries.length}`, at: Date.now(), ...entry }
      entries.push(saved)
      return saved
    },
    async list(kind) { return kind ? entries.filter((entry) => entry.kind === kind) : entries },
    async update() { return null },
    async invalidate(id) {
      const hit = entries.find((entry) => entry.id === id)
      if (!hit) return null
      hit.validTo = Date.now()
      return hit
    },
    async restore(id) {
      const hit = entries.find((entry) => entry.id === id)
      if (!hit) return null
      delete hit.validTo
      return hit
    },
    async forget() { return true },
    async clear() { return 0 },
  }
}

test('「记住：…」当场写进 profile，同一轮就发事件，重复说不重复存', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const memory = storeMemory()
    const client = scripted([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])

    const first = await run(root, client, { memory, goal: '记住：以后都用 pnpm，不要用 npm' })
    const saved = memory.entries.filter((entry) => entry.kind === 'profile')
    assert.equal(saved.length, 1)
    assert.equal(saved[0].text, '以后都用 pnpm，不要用 npm')
    const event = first.events.find((item) => item.type === 'memory.remembered')
    assert.ok(event, '要发一条「已记住」，否则用户不知道写进去了')
    assert.equal(event.kind, 'profile')

    /* 再说一遍同样的：不该多一条 */
    await run(root, client, { memory, goal: '记住：以后都用 pnpm，不要用 npm' })
    assert.equal(memory.entries.filter((entry) => entry.kind === 'profile').length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('没有「记住」就不写记忆：普通对话不该污染画像', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const memory = storeMemory()
    const client = scripted([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])
    await run(root, client, { memory, goal: '看看这个目录', history: [] })
    assert.equal(memory.entries.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('偏好候选：有历史时提炼出来，作为事件发在终态之前', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const memory = storeMemory()
    const main = scripted([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])
    const candidate = scripted([[{ type: 'text', text: '{"items":["用户偏好用 pnpm"]}' }, { type: 'done', reason: 'stop' }]])

    const { events } = await run(root, main, {
      memory,
      conversationId: 'conv-candidate',
      goal: '继续改这个页面',
      history: [
        { role: 'user', text: '以后都用 pnpm' },
        { role: 'assistant', text: '好，记下了' },
        { role: 'user', text: '再改一下标题' },
      ],
      options: { candidateClient: candidate },
    })

    const proposed = events.find((event) => event.type === 'memory.proposed')
    assert.ok(proposed, '应该发出候选')
    assert.deepEqual(proposed.items.map((item) => item.text), ['用户偏好用 pnpm'])
    /* 事件顺序：候选必须在 run.finished 之前，否则界面收不到 */
    const types = events.map((event) => event.type)
    assert.ok(types.indexOf('memory.proposed') < types.indexOf('run.finished'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('偏好候选：已经有同样的画像就不再提', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const memory = storeMemory()
    await memory.append({ kind: 'profile', text: '用户偏好用 pnpm' })
    const main = scripted([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])
    const candidate = scripted([[{ type: 'text', text: '{"items":["用户偏好用 pnpm"]}' }, { type: 'done', reason: 'stop' }]])

    const { events } = await run(root, main, {
      memory,
      conversationId: 'conv-dup',
      goal: '继续',
      history: [
        { role: 'user', text: 'a' },
        { role: 'assistant', text: 'b' },
      ],
      options: { candidateClient: candidate },
    })
    assert.equal(events.some((event) => event.type === 'memory.proposed'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('「记住：改用…」：旧说法失效，事件里带上被取代的那条', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const memory = storeMemory()
    await memory.append({ kind: 'profile', text: '项目用 pnpm 管理依赖' })
    const client = scripted([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])

    const { events } = await run(root, client, { memory, goal: '记住：项目改用 npm 管理依赖' })
    const event = events.find((item) => item.type === 'memory.remembered')
    assert.ok(event)
    assert.match(event.superseded, /pnpm/, '事件里要说清顶掉了哪条')

    const old = memory.entries.find((entry) => entry.text.includes('pnpm'))
    assert.ok(old.validTo, '旧的应该标为失效')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ---------- E 批：先想再做 ---------- */

/** 记录每次请求的 messages（跳过 system），用来断言提示有没有进去 */
function recorder(steps) {
  const seen = []
  const models = []
  const batches = []
  let index = 0
  return {
    seen,
    models,
    batches,
    async *stream(input) {
      models.push(input.model)
      /* 快照：messages 是同一个数组，边跑边改，存引用的话每条记录都会变成最终状态 */
      batches.push(input.messages.map((message) => ({ ...message })))
      seen.push(input.messages.filter((message) => message.role !== 'system').map((message) => message.content ?? '').join('\n---\n'))
      const step = steps[Math.min(index, steps.length - 1)]
      index += 1
      for (const chunk of step) yield chunk
    },
  }
}

test('要动手的多步任务：第一轮就带上「先给计划」的要求', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])
    await run(root, client, { goal: '把这个目录里的图片按拍摄日期重命名，并补一个说明文件' })
    assert.match(client.seen[0], /3–6 步计划/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('纯问答不塞计划：解释类问题保持轻', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])
    await run(root, client, { goal: '解释一下这个模块为什么这么设计，有哪些取舍' })
    assert.equal(/3–6 步计划/.test(client.seen[0]), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('改完不验：补一句「回读或跑命令」，而且只补一次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [call('write_file', { path: 'a.txt', content: 'hi' }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '写好了' }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { fullAccess: true, goal: '写一个 a.txt' })

    /* 它想收尾的那一轮之后才补提醒，所以是第三轮才看到 */
    assert.equal(client.seen.filter((item) => /但之后没有回读/.test(item)).length, 1, '只提醒一次')
    assert.match(client.seen[2] ?? '', /但之后没有回读/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('改完回读：不再补自检提醒', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [call('write_file', { path: 'a.txt', content: 'hi' }), { type: 'done', reason: 'tool_calls' }],
      [call('read_file', { path: 'a.txt' }, 'c2'), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '写好了，也看过了' }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { fullAccess: true, goal: '写一个 a.txt' })
    assert.equal(client.seen.some((item) => /但之后没有回读/.test(item)), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('depth: false 时两条机制都关掉（回滚用）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [call('write_file', { path: 'a.txt', content: 'hi' }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '写好了' }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, {
      fullAccess: true,
      goal: '把这个目录里的图片按拍摄日期重命名，并补一个说明文件',
      options: { depth: false },
    })
    assert.equal(/3–6 步计划/.test(client.seen[0]), false)
    assert.equal(client.seen.some((item) => /但之后没有回读/.test(item)), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('needsPlan：动手才要计划，纯问不问', () => {
  assert.equal(needsPlan('把这个目录里的图片按拍摄日期重命名，并补一个说明文件'), true)
  assert.equal(needsPlan('给 parseConfig 加一个默认值，然后跑一遍测试'), true)
  assert.equal(needsPlan('解释一下这个模块为什么这么设计，有哪些取舍'), false)
  assert.equal(needsPlan('看看这个目录'), false)
  assert.equal(needsPlan('什么是事件溯源？'), false)
  /* 短请求哪怕带「帮我修」，也不值得先写计划 —— 一句话能说完的事，计划就是噪音 */
  assert.equal(needsPlan('解释一下这个报错，然后帮我修一下'), false)
  assert.equal(needsPlan('解释一下这个报错的原因，然后帮我修一下这个函数里的空指针问题'), true)
})

/* ---------- F 批：证据别丢 ---------- */

test('压缩：旧的工具结果保留开头和结尾，结尾的结论不能丢', () => {
  const messages = []
  for (let i = 0; i < 12; i += 1) {
    messages.push({ role: 'tool', toolCallId: `c${i}`, content: `第 ${i} 条结果\n${'填充'.repeat(400)}\nTESTS ${i} PASSED` })
  }
  compactToolHistory(messages)

  assert.match(messages[0].content, /已压缩/)
  assert.match(messages[0].content, /TESTS 0 PASSED/, '结论在结尾，必须留住')
  assert.match(messages[0].content, /原文 \d+ 字/)
  assert.equal(messages[11].content.includes('已压缩'), false, '最近 8 条不动')

  /* 幂等：再压一次不该套第二层 */
  compactToolHistory(messages)
  assert.equal((messages[0].content.match(/已压缩/g) ?? []).length, 1)
})

test('压缩：短结果原样保留，不为省几十字丢信息', () => {
  const messages = []
  for (let i = 0; i < 10; i += 1) messages.push({ role: 'tool', toolCallId: `c${i}`, content: `exit ${i}` })
  compactToolHistory(messages)
  assert.equal(messages[0].content, 'exit 0')
})

test('改过文件就摆出来：验收条件里有 verified，trace 里说清验没验', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = scripted([
      [call('write_file', { path: 'a.txt', content: 'hi' }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '写好了' }, { type: 'done', reason: 'stop' }],
    ])
    const { snapshot, events } = await run(root, client, { fullAccess: true, goal: '写一个 a.txt', options: { review: false } })

    const criteria = snapshot.outcome.result.criteria
    const verified = criteria.find((item) => item.id === 'verified')
    assert.ok(verified, '改过文件就该有 verified 这一条')
    assert.equal(verified.met, false, '没验就是没验')
    assert.ok(events.some((event) => event.type === 'task.note' && /改了 1 处文件，没有验证/.test(event.text)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('自查：发现缺口就回灌给模型，只查一次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = scripted([
      [call('write_file', { path: 'a.txt', content: 'hi' }), { type: 'done', reason: 'tool_calls' }],
      [call('read_file', { path: 'a.txt' }, 'c2'), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '写好了，也看过了' }, { type: 'done', reason: 'stop' }],
    ])
    let reviewCalls = 0
    const reviewClient = {
      async *stream() {
        reviewCalls += 1
        yield { type: 'text', text: '{"issues":["回答没说清改的是哪一行"]}' }
        yield { type: 'done', reason: 'stop' }
      },
    }
    const seen = []
    const outer = client.stream.bind(client)
    client.stream = (input) => {
      seen.push(input.messages.filter((message) => message.role !== 'system').map((message) => message.content ?? '').join('\n---\n'))
      return outer(input)
    }

    await run(root, client, { fullAccess: true, goal: '写一个 a.txt', options: { reviewClient } })

    assert.equal(reviewCalls, 1, '自查只做一次')
    assert.ok(seen.some((item) => /交付前自查发现几处要处理/.test(item)), '问题要回灌给模型')
    assert.match(seen.join('\n'), /回答没说清改的是哪一行/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('自查：没有缺口就不打扰模型；review: false 时根本不调', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = scripted([
      [call('write_file', { path: 'a.txt', content: 'hi' }), { type: 'done', reason: 'tool_calls' }],
      [call('read_file', { path: 'a.txt' }, 'c2'), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '写好了' }, { type: 'done', reason: 'stop' }],
    ])
    let calls = 0
    const clean = {
      async *stream() {
        calls += 1
        yield { type: 'text', text: '{"issues":[]}' }
        yield { type: 'done', reason: 'stop' }
      },
    }
    const first = await run(root, client, { fullAccess: true, goal: '写一个 a.txt', options: { reviewClient: clean } })
    assert.equal(calls, 1)
    assert.equal(first.events.some((event) => event.type === 'text.delta' && /自查发现/.test(event.text)), false)

    calls = 0
    await run(root, client, { fullAccess: true, goal: '写一个 a.txt', options: { reviewClient: clean, review: false } })
    assert.equal(calls, 0, '关掉就一次都不该调')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ---------- G 批：分流与模型 ---------- */

test('depth: fast 时不塞计划，模型也不切', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])
    const withReasoner = { ...provider, reasoningModel: 'deepseek-reasoner' }
    await run(root, client, {
      goal: '把这个目录里的图片按拍摄日期重命名，并补一个说明文件',
      depth: 'fast',
      provider: withReasoner,
    })
    assert.equal(/3–6 步计划/.test(client.seen[0]), false)
    assert.equal(client.models[0], 'deepseek-chat', '快速模式不该换模型')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('深度模式：provider 配了推理模型就切过去，并在 trace 里说一声', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])
    const { events } = await run(root, client, {
      goal: '看看目录',
      depth: 'deep',
      provider: { ...provider, reasoningModel: 'deepseek-reasoner' },
    })
    assert.equal(client.models[0], 'deepseek-reasoner')
    assert.ok(events.some((event) => event.type === 'task.note' && /deepseek-reasoner/.test(event.text)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('深度模式：用户手动选了别的模型就不动他的选择', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])
    await run(root, client, {
      goal: '看看目录',
      depth: 'deep',
      model: 'deepseek-reasoner',
      provider: { ...provider, reasoningModel: 'deepseek-reasoner' },
    })
    /* 他选的就是 reasoner：不该被「切回」默认模型，也不该重复报切换 */
    assert.equal(client.models[0], 'deepseek-reasoner')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ---------- 回归：收口时也必须给每个 tool_call 回执 ---------- */

/**
 * 这条守的是一个曾经把整个 run 打断的协议错误：
 * assistant 消息里声明了 N 个 tool_calls，后面就必须有 N 条 tool 消息，
 * 中间不能插 user —— 否则下一轮请求被 API 以 400 拒掉，用户看到「运行中止」。
 */
function brokenPairing(messages) {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue
    const ids = message.toolCalls.map((item) => item.id)
    const following = messages.slice(index + 1, index + 1 + ids.length)
    if (following.length !== ids.length) return `第 ${index} 条 assistant 后面少了 tool 消息`
    if (following.some((item) => item.role !== 'tool')) return `第 ${index} 条 assistant 后面插了别的消息`
    const got = following.map((item) => item.toolCallId)
    if (got.join(',') !== ids.join(',')) return `tool_call_id 对不上：${got.join(',')} vs ${ids.join(',')}`
  }
  return ''
}

test('同一工具打转触发收口：每个 tool_call 都要有回执，下一轮才发得出去', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [
        { type: 'tool_call', index: 0, id: 'c1', name: 'list_dir', argsDelta: '{"path":"."}' },
        { type: 'tool_call', index: 1, id: 'c2', name: 'list_dir', argsDelta: '{"path":"src"}' },
        { type: 'done', reason: 'tool_calls' },
      ],
      [{ type: 'text', text: '卡住了，先给结论' }, { type: 'done', reason: 'stop' }],
    ])

    const { events } = await run(root, client, { goal: '看看这个项目', options: { limits: { sameTool: 1 } } })

    assert.equal(events.some((event) => event.type === 'task.note' && /收口/.test(event.text)), true)
    for (const [index, batch] of client.batches.entries()) {
      assert.equal(brokenPairing(batch), '', `第 ${index + 1} 次请求的消息序列坏了`)
    }
    /* 第二次请求里，两个调用都得有回执 */
    const toolIds = client.batches[1].filter((message) => message.role === 'tool').map((message) => message.toolCallId)
    assert.deepEqual(toolIds, ['c1', 'c2'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('没给 id 的 tool_call：补一个稳定 id，别让 tool 消息配不上', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [{ type: 'tool_call', index: 0, name: 'list_dir', argsDelta: '{"path":"."}' }, { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '好了' }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { goal: '看看目录' })
    for (const batch of client.batches) assert.equal(brokenPairing(batch), '')
    const assistant = client.batches[1].find((message) => message.toolCalls?.length)
    assert.ok(assistant.toolCalls[0].id, '空 id 会被 API 拒')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('同参数试三次触发收口：两个调用都要有回执', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const same = () => [
      { type: 'tool_call', index: 0, id: 'c1', name: 'list_dir', argsDelta: '{"path":"."}' },
      { type: 'tool_call', index: 1, id: 'c2', name: 'list_dir', argsDelta: '{"path":"."}' },
      { type: 'done', reason: 'tool_calls' },
    ]
    const client = recorder([same(), same(), same(), [{ type: 'text', text: '还是不行' }, { type: 'done', reason: 'stop' }]])

    const { events } = await run(root, client, { goal: '看看目录' })
    assert.ok(events.some((event) => event.type === 'task.note' && /同样的参数/.test(event.text)))

    for (const [index, batch] of client.batches.entries()) {
      assert.equal(brokenPairing(batch), '', `第 ${index + 1} 次请求的消息序列坏了`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('说做了却没做：没动过文件却说「已删除」，要被打回重说', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [{ type: 'text', text: '已删除 60 个文件，下载完成，共 31 张原图。' }, { type: 'done', reason: 'stop' }],
    ])
    const { events } = await run(root, client, { goal: '把旧的删掉重新下载' })

    assert.ok(client.batches.length >= 2, '应该被打回一次')
    assert.match(
      client.batches[1].map((message) => message.content ?? '').join('\n'),
      /一次工具都没调/,
    )
    assert.ok(events.some((event) => event.type === 'run.finished'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('正常说「已修复」但真的改过文件：不误伤', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [call('write_file', { path: 'a.txt', content: 'hi' }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '已修复 a.txt' }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { fullAccess: true, goal: '写一个 a.txt' })
    const joined = client.batches.flat().map((message) => message.content ?? '').join('\n')
    assert.equal(/没有改动任何文件/.test(joined), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ---------- 最后一道闸：发请求前修配对 ---------- */

test('配对闸：缺回执的调用会被补上，且补的是「没执行」不是「成功」', async () => {
  const { ensureToolPairing } = await import('../server/execute.ts')
  const messages = [
    { role: 'user', content: '开始' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'list_dir', args: '{}' }, { id: 'b', name: 'list_dir', args: '{}' }] },
    { role: 'tool', toolCallId: 'a', content: '结果 a' },
    { role: 'assistant', content: '继续' },
  ]
  const repaired = ensureToolPairing(messages)
  assert.equal(repaired, 1)
  assert.equal(messages[2].toolCallId, 'a')
  assert.equal(messages[3].role, 'tool')
  assert.equal(messages[3].toolCallId, 'b')
  assert.match(messages[3].content, /没有执行/)
  assert.equal(brokenPairing(messages), '')
})

test('配对闸：序列本来就完整时一个字都不改', async () => {
  const { ensureToolPairing } = await import('../server/execute.ts')
  const messages = [
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'list_dir', args: '{}' }] },
    { role: 'tool', toolCallId: 'a', content: '结果' },
    { role: 'user', content: '继续' },
  ]
  assert.equal(ensureToolPairing(messages), 0)
  assert.equal(messages.length, 3)
})

test('说「目录已建」但路径不存在：打回，别让编造滚下去', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const missing = join(root, '不存在的目录', 'apod_2026_03')
    const client = recorder([
      [{ type: 'text', text: `目录已建 ${missing}。先试 03-01。` }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { goal: '建目录然后下载' })

    assert.ok(client.batches.length >= 2, '应该被打回')
    const second = client.batches[1].map((message) => message.content ?? '').join('\n')
    assert.match(second, /这个路径现在不存在/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('说「已建」但目录真在：不误伤', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const real = join(root, 'apod_2026_03')
    await mkdir(real, { recursive: true })
    const client = recorder([
      [{ type: 'text', text: `目录已建 ${real}，接下来下载。` }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { goal: '建目录然后下载' })
    const joined = client.batches.flat().map((message) => message.content ?? '').join('\n')
    assert.equal(/这个路径现在不存在/.test(joined), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('这一轮一次工具都没调却说「已删除」：打回', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [{ type: 'text', text: '已删除 60 个文件，下载完成。' }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { goal: '清理目录' })
    assert.match(client.batches[1].map((message) => message.content ?? '').join('\n'), /一次工具都没调/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ---------- 证据核对：数字与计数 ---------- */

test('编造带千分位的数字：拦下（工具输出里没有）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [{ type: 'text', text: '探测通过：213,784 字节，路径正常。' }, { type: 'done', reason: 'stop' }],
    ])
    const { events } = await run(root, client, { goal: '探测一下这张图多大' })
    assert.match(client.batches[1].map((m) => m.content ?? '').join('\n'), /没有这个数字/)
    assert.ok(events.some((event) => event.type === 'task.note' && /没证据的完成声明/.test(event.text)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('数字真的在工具输出里：不拦', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    await writeFile(join(root, 'log.txt'), 'size=213,784 bytes', 'utf8')
    const client = recorder([
      [call('read_file', { path: 'log.txt' }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '日志里写的是 213,784 字节。' }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { fullAccess: true, goal: '看看日志里写了多大' })
    const joined = client.batches.flat().map((m) => m.content ?? '').join('\n')
    assert.equal(/没有这个数字/.test(joined), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('说「共 31 张」但目录里只有 2 个：按实际数量打回', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const dir = join(root, 'apod')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'a.jpg'), 'x', 'utf8')
    await writeFile(join(dir, 'b.jpg'), 'x', 'utf8')
    const client = recorder([
      [{ type: 'text', text: `下载完成，共 31 张，都在 ${dir}。` }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { goal: '把 31 天都下下来' })
    assert.match(client.batches[1].map((m) => m.content ?? '').join('\n'), /现在有 2 个/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('自相矛盾：说「已写好」但随后读到不存在，要立刻指出来', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [
        { type: 'text', text: '脚本已写好 fetch.ps1，现在跑一下。' },
        call('read_file', { path: 'fetch.ps1' }, 'c1'),
        { type: 'done', reason: 'tool_calls' },
      ],
      [{ type: 'text', text: '确认了，文件确实不存在，我先写它。' }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { fullAccess: true, goal: '写个下载脚本并运行' })

    const second = client.batches[1].map((message) => message.content ?? '').join('\n')
    assert.match(second, /但刚才的工具说它不存在/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ---------- 策略层：别在探测里把步数烧光 ---------- */

test('确定性失败两次：立刻换路，不等五次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    /* 每次读一个不存在的文件：ENOENT 属于「改参数也没用」，两次就该喊停 */
    const steps = Array.from({ length: 4 }, (_, index) => [
      call('read_file', { path: `nope-${index}.txt` }, `c${index}`),
      { type: 'done', reason: 'tool_calls' },
    ])
    steps.push([{ type: 'text', text: '换个做法' }, { type: 'done', reason: 'stop' }])
    const client = recorder(steps)

    await run(root, client, { goal: '读几个文件' })
    const joined = client.batches.flat().map((message) => message.content ?? '').join('\n')
    assert.match(joined, /连续 2 次遇到/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('步数过半还没产出文件：提醒先做最小闭环', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    /* 参数各不相同：否则第三次就触发「同参数打转」，走不到一半步数 */
    const steps = Array.from({ length: 6 }, (_, index) => [
      call('list_dir', { path: `./${index}` }, `c${index}`),
      { type: 'done', reason: 'tool_calls' },
    ])
    steps.push([{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }])
    const client = recorder(steps)

    await run(root, client, { goal: '看看目录结构', budget: { maxSteps: 5 } })
    const joined = client.batches.flat().map((message) => message.content ?? '').join('\n')
    assert.match(joined, /六成步数/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ---------- 收尾卫生：过程产物不该留在工作区 ---------- */

test('调试脚本与日志收尾时归拢进 .sagent/scratch，交付物留下', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [
        /* index 必须各不相同：同一个 index 会在 pending 里被合并成一个调用 */
        { type: 'tool_call', index: 0, id: 'c1', name: 'write_file', argsDelta: JSON.stringify({ path: 'probe2026.ps1', content: 'x' }) },
        { type: 'tool_call', index: 1, id: 'c2', name: 'write_file', argsDelta: JSON.stringify({ path: 'scan12.log', content: 'x' }) },
        { type: 'tool_call', index: 2, id: 'c3', name: 'write_file', argsDelta: JSON.stringify({ path: 'download.ps1', content: 'x' }) },
        { type: 'done', reason: 'tool_calls' },
      ],
      [{ type: 'text', text: '下载脚本是 download.ps1，已经写好。' }, { type: 'done', reason: 'stop' }],
    ])
    const { events } = await run(root, client, { fullAccess: true, goal: '写个下载脚本' })

    const left = (await readdir(root)).sort()
    assert.equal(left.includes('probe2026.ps1'), false, '调试脚本不该留在工作区')
    assert.equal(left.includes('scan12.log'), false, '日志不该留在工作区')
    assert.equal(left.includes('download.ps1'), true, '交付物必须留下')

    const scratch = (await readdir(join(root, '.sagent', 'scratch', 'r1'))).sort()
    assert.deepEqual(scratch, ['probe2026.ps1', 'scan12.log'])
    assert.ok(events.some((event) => event.type === 'task.note' && /临时文件/.test(event.text)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('回答里点名的文件即使像临时文件，也不动', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [
        call('write_file', { path: 'probe.ps1', content: 'x' }, 'c1'),
        { type: 'done', reason: 'tool_calls' },
      ],
      [{ type: 'text', text: '按你的要求写了 probe.ps1，可以直接跑。' }, { type: 'done', reason: 'stop' }],
    ])
    await run(root, client, { fullAccess: true, goal: '写一个 probe.ps1 给我' })
    assert.equal((await readdir(root)).includes('probe.ps1'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('run_script 算「验证」不算「改文件」：不该虚报改了 N 处', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    const client = recorder([
      [{ type: 'tool_call', index: 0, id: 'c1', name: 'run_script', argsDelta: JSON.stringify({ language: 'node', code: 'console.log(1)' }) }, { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '跑完了，输出是 1。' }, { type: 'done', reason: 'stop' }],
    ])
    const { events } = await run(root, client, { fullAccess: true, goal: '跑个脚本看看' })

    const notes = events.filter((event) => event.type === 'task.note').map((event) => event.text)
    assert.equal(notes.some((text) => /改了 .* 处文件/.test(text)), false, 'run_script 不写文件，不该报改动')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('工具标记被切成分片流出：不写进正文，重问一次后给出真答案', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    /**
     * 真实情形：模型在收口轮把 `run_script` 写成文本标记，而 `<` 和 `｜`
     * 落在两个分片里 —— 早先按单分片匹配永远判不中，乱码就漏到了屏幕上。
     */
    const client = scripted([
      [
        { type: 'text', text: '我直接补完。\n\n<' },
        { type: 'text', text: '｜｜DSML｜｜ calls>\n<' },
        { type: 'text', text: '｜｜DSML｜｜ invoke name="run_script">' },
        { type: 'done', reason: 'stop' },
      ],
      [{ type: 'text', text: '磁盘上现在有 28 张，还差 2 张。' }, { type: 'done', reason: 'stop' }],
    ])

    const { snapshot, events, memory } = await run(root, client)
    const summary = String(snapshot.outcome?.result?.summary ?? '')

    assert.equal(snapshot.status, 'done')
    assert.doesNotMatch(summary, /｜DSML｜/, '正文里不该留下原生工具标记')
    assert.doesNotMatch(summary, /invoke name=/, '参数名也不该出现')
    assert.match(summary, /磁盘上现在有 28 张/)
    assert.ok(events.some((event) => event.type === 'task.note' && /工具标记/.test(event.text)))
    assert.ok(events.some((event) => event.type === 'text.retract'))
    /* 这一轮什么都没做成，别把「补完」写进长期记忆 */
    assert.doesNotMatch(String(memory.appended.at(-1)?.text ?? ''), /｜DSML｜/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('写进正文的调用被还原并真的执行，而不是删掉重问', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    await writeFile(join(root, 'note.txt'), '一、摇卦\n二、视觉\n三、解卦\n', 'utf8')
    const B = '｜'
    const leaked = [
      '我先读一下清单。',
      '',
      `<${B}｜DSML｜${B} calls>`,
      `<${B}｜DSML｜${B} invoke name="read_file">`,
      `<${B}｜DSML｜${B} parameter name="path" string="true">note.txt</${B}｜DSML｜${B} parameter>`,
      `</${B}｜DSML｜${B} invoke>`,
      `</${B}｜DSML｜${B} calls>`,
    ].join('\n')

    const client = scripted([
      [{ type: 'text', text: leaked }, { type: 'done', reason: 'stop' }],
      [{ type: 'text', text: '清单里有三条。' }, { type: 'done', reason: 'stop' }],
    ])

    const { snapshot, events } = await run(root, client)
    const summary = String(snapshot.outcome?.result?.summary ?? '')

    /* 关键：这一轮的工具真的跑了，而不是被当成「没有调用」重问 */
    assert.equal(kinds(events, 'tool.call').length, 1)
    assert.equal(kinds(events, 'tool.call')[0].tool, 'read_file')
    assert.equal(kinds(events, 'tool.result')[0].ok, true)
    assert.ok(events.some((event) => event.type === 'task.note' && /已还原并执行/.test(event.text)))
    assert.doesNotMatch(summary, /｜DSML｜/)
    assert.match(summary, /清单里有三条/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
