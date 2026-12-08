import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRunRegistry } from '../server/runs.ts'
import { executeWorkflow } from '../server/workflow.ts'

/**
 * 工作流执行器：用假模型跑完整条流水线。
 *
 * 测的是调度而不是文笔 —— 顺序、并行、汇聚、回环、失败传播，
 * 这些都不该依赖网络和模型的心情。
 */

const provider = { id: 'fake', name: '假模型', baseUrl: 'https://e.com', models: ['m'], defaultModel: 'm' }
const roles = [
  { id: 'architect', name: '架构师', brief: '定结构' },
  { id: 'implementer', name: '实现工程师', brief: '写代码' },
  { id: 'reviewer', name: '评审员', brief: '挑问题' },
]

/** 正常交付该有的样子：太短会被派发者拒收，所以测试里的假回复都补到 80 字以上 */
const fill = (text) => `${text}。` + '这一步的实质成果、依据，以及需要下游注意的约束与假设。'.repeat(3)

function fakeClient(reply) {
  const seen = []
  let contentCalls = 0
  return {
    get seen() { return seen },
    get contentCalls() { return contentCalls },
    async *stream(request) {
      const system = request.messages[0]?.content ?? ''
      const prompt = request.messages.find((message) => message.role === 'user')?.content ?? ''

      /* 验收调用：从产出里摘一句当证据，模拟一个不会盖章的验收员 */
      if (system.includes('验收员')) {
        const body = prompt.split('---')[1]?.trim() ?? ''
        yield { type: 'text', text: JSON.stringify({ accepted: true, reason: '有具体成果与依据', evidence: [body.slice(0, 24)], missing: '' }) }
        yield { type: 'done', reason: 'stop' }
        return
      }

      seen.push(request.messages)
      contentCalls += 1
      const user = prompt
      const text = reply ? fill(reply(user, contentCalls)) : fill(`${contentCalls} 号节点的产出`)
      for (const piece of String(text).match(/.{1,20}/gs) ?? []) {
        yield { type: 'text', text: piece }
      }
      yield { type: 'usage', inputTokens: 10, outputTokens: 20 }
      yield { type: 'done', reason: 'stop' }
    },
  }
}

function makeRequest(patch = {}) {
  return {
    protocol: 1,
    runId: 'wf-1',
    workspaceId: 'ws',
    workflowId: 'w1',
    goal: '把需求变成可交付的方案',
    blocks: [],
    edges: [],
    startId: null,
    rounds: 1,
    roles,
    providerId: 'fake',
    model: 'm',
    workspaceDir: 'D:/__none__',
    fullAccess: false,
    ...patch,
  }
}

async function run(request, client) {
  const registry = createRunRegistry()
  registry.create(request.runId)
  const frames = []
  const unsubscribe = registry.subscribe(request.runId, 0, (frame) => frames.push(frame))
  await executeWorkflow(registry, request.runId, request, provider, 'k', client)
  unsubscribe()
  return { registry, frames, snapshot: registry.snapshot(request.runId) }
}

const block = (id, kind = 'agent', roleId = 'implementer', label = id) => ({ id, kind, roleId, label })
const edge = (from, to, loop) => ({ from, to, loop })

test('线性链：按顺序跑，每个节点拿到上游产出', async () => {
  const client = fakeClient((user) => user.includes('上游产出') ? '收到上游，继续' : '第一版方案')
  const request = makeRequest({
    blocks: [block('a', 'input', undefined, '需求'), block('b'), block('c', 'output', undefined, '交付')],
    edges: [edge('a', 'b'), edge('b', 'c')],
    startId: 'a',
  })

  const { snapshot, frames } = await run(request, client)

  assert.equal(snapshot.status, 'done')
  assert.equal(client.contentCalls, 3, '三个节点各调一次模型')

  /* 第二、三个节点的提示里要带上游产出 */
  assert.match(client.seen[1].find((m) => m.role === 'user').content, /上游产出/)
  assert.match(client.seen[1].find((m) => m.role === 'user').content, /第一版方案/)

  const started = frames.map((f) => f.event).filter((e) => e.type === 'task.started')
  assert.ok(started.some((e) => e.taskId === 'a@1'))
  assert.ok(started.some((e) => e.taskId === 'c@1'))
})

test('并行：同一波次的两个节点都会跑', async () => {
  const client = fakeClient()
  const request = makeRequest({
    blocks: [block('a', 'input', undefined, '需求'), block('b'), block('c'), block('d', 'output', undefined, '汇总')],
    edges: [edge('a', 'b'), edge('a', 'c'), edge('b', 'd'), edge('c', 'd')],
    startId: 'a',
  })

  const { snapshot } = await run(request, client)
  assert.equal(snapshot.status, 'done')
  /* a + b + c + d = 4 次 */
  assert.equal(client.contentCalls, 4)
})

test('汇聚：下游同时拿到两个上游的产出', async () => {
  const client = fakeClient((user) => {
    if (user.includes('【左】') && user.includes('【右】')) return '两个都收到了'
    return '某个上游的产出'
  })
  const request = makeRequest({
    blocks: [block('a', 'input', undefined, '需求'), block('l', 'agent', 'architect', '左'), block('r', 'agent', 'reviewer', '右'), block('m', 'output', undefined, '合并')],
    edges: [edge('a', 'l'), edge('a', 'r'), edge('l', 'm'), edge('r', 'm')],
    startId: 'a',
  })

  const { snapshot } = await run(request, client)
  assert.equal(snapshot.status, 'done')

  const mergePrompt = client.seen[client.seen.length - 1].find((m) => m.role === 'user').content
  assert.match(mergePrompt, /【左】/)
  assert.match(mergePrompt, /【右】/)
})

test('回环：跑满轮次，第二轮带上被退回的意见', async () => {
  const client = fakeClient((user) => user.includes('上一轮被退回') ? '按意见改过' : '初版')
  const request = makeRequest({
    blocks: [block('plan', 'input', undefined, '拆解'), block('do'), block('check', 'review', 'reviewer', '复核')],
    edges: [edge('plan', 'do'), edge('do', 'check'), edge('check', 'plan', true)],
    startId: 'plan',
    rounds: 2,
  })

  const { snapshot, frames } = await run(request, client)
  assert.equal(snapshot.status, 'done')

  const rounds = frames.map((f) => f.event)
    .filter((e) => e.type === 'task.started' && e.taskId.startsWith('plan@'))
    .map((e) => e.taskId)
  assert.deepEqual(rounds, ['plan@1', 'plan@2'], '拆解节点跑两轮')

  const secondPlan = client.seen[3]?.find((m) => m.role === 'user')?.content ?? ''
  assert.match(secondPlan, /上一轮被退回/)
})

test('结构有问题：直接失败，一次模型都不调', async () => {
  const client = fakeClient()
  const request = makeRequest({
    blocks: [block('a'), block('b')],
    edges: [edge('a', 'b'), edge('b', 'a')],
    startId: 'a',
  })

  const { snapshot } = await run(request, client)
  assert.equal(snapshot.status, 'failed')
  assert.match(snapshot.outcome.message, /画布结构有问题/)
  assert.equal(client.contentCalls, 0, '结构错了不该花钱')
})

test('节点抛错：整个工作流失败并指出是哪个节点', async () => {
  const client = {
    async *stream(request) {
      const system = request.messages[0]?.content ?? ''
      const prompt = request.messages[1]?.content ?? ''
      if (system.includes('验收员')) {
        yield { type: 'text', text: JSON.stringify({ accepted: true, reason: 'ok', evidence: ['节点产出'], missing: '' }) }
        yield { type: 'done', reason: 'stop' }
        return
      }
      /* 节点 b 这一步直接抛错，验证失败传播到哪个节点 */
      if (prompt.includes('「b」这一步')) throw new Error('上游 500')
      yield { type: 'text', text: fill('节点产出') }
      yield { type: 'done', reason: 'stop' }
    },
  }
  const request = makeRequest({
    blocks: [block('a', 'input', undefined, '需求'), block('b'), block('c', 'output', undefined, '交付')],
    edges: [edge('a', 'b'), edge('b', 'c')],
    startId: 'a',
  })

  const { snapshot } = await run(request, client)
  assert.equal(snapshot.status, 'failed')
  assert.match(snapshot.outcome.message, /节点「b」失败/)
})

test('验收：交付过短被退回重做一次，仍不合格就拒收', async () => {
  let calls = 0
  const client = {
    async *stream() {
      calls += 1
      /* 两次都只回「已完成」这种空壳 */
      yield { type: 'text', text: '已完成' }
      yield { type: 'done', reason: 'stop' }
    },
  }
  const request = makeRequest({
    blocks: [block('a', 'input', undefined, '需求'), block('b')],
    edges: [edge('a', 'b')],
    startId: 'a',
  })

  const { snapshot, frames } = await run(request, client)
  assert.equal(snapshot.status, 'failed')
  assert.match(snapshot.outcome.message, /拒收/)
  /* 第一个节点两次都被拒，第二个节点根本不该开始 */
  assert.equal(calls, 2)

  const returned = frames.map((f) => f.event).filter((e) => e.type === 'task.returned')
  assert.equal(returned.at(-1).result.status, 'rejected')
  assert.equal(returned.at(-1).verdict.accepted, false)
  assert.ok(returned.every((e) => e.to === 'wf-1'), '交付要写清交回给谁')
})

test('交付回执：每个节点的 returned 都带派发者与验收结论', async () => {
  const client = fakeClient()
  const request = makeRequest({
    blocks: [block('a', 'input', undefined, '需求'), block('b')],
    edges: [edge('a', 'b')],
    startId: 'a',
  })

  const { frames } = await run(request, client)
  const returned = frames.map((f) => f.event).filter((e) => e.type === 'task.returned')
  assert.equal(returned.length, 2)
  for (const event of returned) {
    assert.equal(event.to, 'wf-1')
    assert.equal(event.verdict.accepted, true)
    assert.ok(event.verdict.reason.length > 0)
    /* 通过必须带依据，否则等于盖章 */
    assert.ok(event.result.evidence.length > 0)
  }

  /* 每一波收完都有一次点名验收 */
  const notes = frames.map((f) => f.event).filter((e) => e.type === 'task.note')
  assert.ok(notes.some((e) => /派发者验收：收到 1\/1/.test(e.text)))
})

test('节点能调工具：先读文件，再基于文件内容交付', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const dir = await mkdtemp(join(tmpdir(), 'sagent-wf-'))
  try {
    await writeFile(join(dir, 'facts.txt'), '入口文件是 server/index.ts，所有路由集中在 handleRequest。', 'utf8')

    let round = 0
    const toolMsgs = []
    const client = {
      async *stream(request) {
        const system = request.messages[0]?.content ?? ''
        /* 验收员：只要看到「入口」就给通过 */
        if (system.includes('验收员')) {
          yield { type: 'text', text: JSON.stringify({ accepted: true, reason: '结论有文件依据', evidence: ['server/index.ts'], missing: '' }) }
          yield { type: 'done', reason: 'stop' }
          return
        }

        round += 1
        if (round === 1) {
          /* 第一轮：先要求读文件 */
          yield { type: 'tool_call', index: 0, id: 'c1', name: 'read_file', argsDelta: JSON.stringify({ path: 'facts.txt' }) }
          yield { type: 'done', reason: 'tool_calls' }
          return
        }

        /* 第二轮：把读到的东西写进交付 */
        const toolMsg = request.messages.find((m) => m.role === 'tool')
        toolMsgs.push(toolMsg?.content ?? '')
        yield { type: 'text', text: fill(`入口在 server/index.ts，依据是刚读到的：${String(toolMsg?.content ?? '').slice(0, 16)}`) }
        yield { type: 'done', reason: 'stop' }
      },
    }

    const request = makeRequest({
      blocks: [block('a', 'agent', 'implementer', '定位入口')],
      startId: 'a',
      workspaceDir: dir,
    })

    const { frames, snapshot } = await run(request, client)
    assert.equal(snapshot.status, 'done')

    const events = frames.map((f) => f.event)
    assert.ok(events.some((e) => e.type === 'tool.call' && e.tool === 'read_file'), '应发出工具调用事件')
    assert.ok(events.some((e) => e.type === 'tool.result' && e.ok), '工具执行成功')

    /* 关键：模型第二轮确实拿到了文件内容，不是凭空编的 */
    assert.match(toolMsgs[0] ?? '', /入口文件是 server\/index\.ts/)

    /* 证据里要留下「它读过这个文件」 */
    const returned = events.find((e) => e.type === 'task.returned' && e.verdict?.accepted)
    assert.ok(returned.result.evidence.some((item) => item.kind === 'tool' && item.detail.includes('read_file')))
  } finally {
    const { rm } = await import('node:fs/promises')
    await rm(dir, { recursive: true, force: true })
  }
})

test('单个节点跑太久也会被预算拦住，不会一路烧穿', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const dir = await mkdtemp(join(tmpdir(), 'sagent-wf-budget-'))
  try {
    await writeFile(join(dir, 'a.txt'), '内容', 'utf8')

    /* 每轮都报 3000 用量并再要一次工具调用：不拦的话能跑满 8 轮 */
    let rounds = 0
    const client = {
      async *stream(request) {
        if ((request.messages[0]?.content ?? '').includes('验收员')) {
          const body = (request.messages[1]?.content ?? '').split('---')[1]?.trim() ?? ''
          yield { type: 'usage', inputTokens: 100, outputTokens: 50 }
          yield { type: 'text', text: JSON.stringify({ accepted: true, reason: 'ok', evidence: [body.slice(0, 20)] }) }
          yield { type: 'done', reason: 'stop' }
          return
        }
        rounds += 1
        yield { type: 'usage', inputTokens: 1800, outputTokens: 1200 }
        yield { type: 'tool_call', index: 0, id: `c${rounds}`, name: 'read_file', argsDelta: JSON.stringify({ path: 'a.txt' }) }
        yield { type: 'done', reason: 'tool_calls' }
      },
    }

    const request = makeRequest({
      blocks: [block('a', 'agent', 'implementer', '一直读文件')],
      startId: 'a',
      workspaceDir: dir,
      budget: { maxTokens: 10_000 },
    })

    const { snapshot } = await run(request, client)
    assert.equal(snapshot.status, 'failed')

    assert.match(snapshot.outcome.message, /预算/, '报错要说清是预算，不是节点崩了')
    /* 关键：不能跑到 8 轮才停。每轮 3000，上限 10000，第 4 轮就该拦 */
    assert.ok(rounds <= 4, `应该在超限时立刻停，实际跑了 ${rounds} 轮`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('步数用尽：过场话不能当交付，要补一次收口调用', async () => {
  let rounds = 0
  let closingTools = 'unset'
  const client = {
    async *stream(request) {
      const system = request.messages[0]?.content ?? ''
      if (system.includes('验收员')) {
        yield { type: 'text', text: JSON.stringify({ accepted: true, reason: '有结论', evidence: ['收口'], missing: '' }) }
        yield { type: 'done', reason: 'stop' }
        return
      }

      const last = request.messages[request.messages.length - 1]
      if (last?.role === 'user' && String(last.content).includes('工具步数用完了')) {
        closingTools = request.tools
        yield { type: 'text', text: fill('收口：三个文件已经写出并跑通，依据是 count.mjs 与 node 的实际输出') }
        yield { type: 'done', reason: 'stop' }
        return
      }

      /* 每一步都只说过场话 + 调工具，永远不给结论 —— 这就是实测里出现的那种节点 */
      rounds += 1
      yield { type: 'text', text: '我先看一下工作区，然后再决定下一步，先读目录和关键文件。' }
      yield { type: 'tool_call', index: 0, id: `c${rounds}`, name: 'list_dir', argsDelta: JSON.stringify({ path: '.' }) }
      yield { type: 'done', reason: 'tool_calls' }
    },
  }

  const { frames, snapshot } = await run(makeRequest({ blocks: [block('a')], startId: 'a' }), client)

  assert.equal(rounds, 8, '应该把 8 步工具额度用满')
  assert.equal(closingTools, undefined, '收口调用不能再带工具')
  assert.equal(snapshot.status, 'done')

  const returned = frames.map((frame) => frame.event)
    .find((event) => event.type === 'task.returned' && event.verdict?.accepted)
  /* 关键：交出去的是收口里的结论，不是中途那句「我先看一下」 */
  assert.match(returned.result.summary, /收口/)
  assert.doesNotMatch(returned.result.summary, /我先看一下工作区/)
})

test('节点被拒收：按缺口继续下游，结果标为部分完成', async () => {
  /* b 节点的交付永远不合格；验收拒两次后应该带缺口继续，而不是整条中止 */
  const client = {
    async *stream(request) {
      const system = request.messages[0]?.content ?? ''
      const prompt = request.messages.find((message) => message.role === 'user')?.content ?? ''

      if (system.includes('验收员')) {
        const bad = prompt.includes('BAD')
        /* 证据必须是产出里真实出现的片段，否则验收侧会判「没有可核对依据」 */
        const quote = (prompt.split('---')[1] ?? prompt).trim().slice(0, 24)
        yield { type: 'text', text: JSON.stringify({ accepted: !bad, reason: bad ? '缺关键内容' : '有依据', evidence: bad ? [] : [quote], missing: bad ? '补上关键内容' : '' }) }
        yield { type: 'done', reason: 'stop' }
        return
      }

      /* 只认最后一行「请完成「X」这一步」——上游里也会出现「实现」，不能全文匹配 */
      const step = /请完成「([^」]+)」这一步/.exec(prompt)?.[1] ?? ''
      const text = step === '实现' ? fill('BAD 交付') : fill('正常产出')
      yield { type: 'text', text }
      yield { type: 'usage', inputTokens: 10, outputTokens: 20 }
      yield { type: 'done', reason: 'stop' }
    },
  }

  const request = makeRequest({
    blocks: [block('a', 'input', undefined, '需求'), block('b', 'agent', 'implementer', '实现'), block('c', 'output', undefined, '交付')],
    edges: [edge('a', 'b'), edge('b', 'c')],
    startId: 'a',
  })

  const { snapshot, frames } = await run(request, client)
  assert.equal(snapshot.outcome?.type, 'success')
  assert.match(snapshot.outcome.result.summary, /部分完成/)
  assert.match(snapshot.outcome.result.summary, /缺口 · 实现/)
  assert.ok(frames.some((frame) => frame.event?.type === 'task.note' && /按缺口继续下游/.test(frame.event.text)))
  /* 交付节点仍然跑了，并且拿到了「上游缺口」的说明 */
  assert.ok(snapshot.outcome.result.artifacts.some((item) => item.id.startsWith('c@')))
})
