/**
 * 工具循环断言（假模型驱动，不联网、不花钱）。
 * 覆盖：调用→回填→继续、无权限拒绝、卡死检测、步数上限。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeRun } from '../server/execute.ts'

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
  const { memory = quietMemory(), ...rest } = overrides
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

  await executeRun(registry, 'r1', request, provider, 'sk-test', client, memory)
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

test('同一个工具换着参数刷 16 次：不再判失败，而是关掉工具逼它收口', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-exec-'))
  try {
    let step = 0
    let closingSawTools = true
    let bannedOnce = false
    const client = {
      async *stream(request) {
        /* 第 10 次之后，这个工具应该从列表里消失：不是劝，是让它调不到 */
        if (request.tools && !request.tools.some((tool) => tool.name === 'list_dir')) bannedOnce = true
        /* 收口那一轮必须不带工具 —— 这是「换方法」而不是「再试一次」的关键 */
        if (!request.tools) {
          closingSawTools = Boolean(request.tools)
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

    const { snapshot, events } = await run(root, client)
    assert.equal(snapshot.status, 'done', '不能只给用户一句失败')
    assert.equal(closingSawTools, false, '收口轮不能再给工具')
    assert.equal(bannedOnce, true, '第 10 次后应把工具从列表里移除')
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
