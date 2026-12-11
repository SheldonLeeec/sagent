import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeWorkflow } from '../server/workflow.ts'
import { workflowHandoffBrief } from '../server/workflowBrief.ts'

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

test('多路上游交接使用同一个预算，提取结论、证据和交接', () => {
  const item = {
    label: '上游', text: '无关前言'.repeat(1000) + '\n## 结论\n方案甲\n## 依据\n复核通过\n## 交接\n保留输入约束',
    refs: [{ id: 'doc-1', kind: 'doc' }],
  }
  const brief = workflowHandoffBrief(Array.from({ length: 16 }, () => item))
  assert.ok(brief.length <= 2600)
  assert.match(brief, /结论：方案甲/)
  assert.match(brief, /依据：复核通过/)
  assert.match(brief, /交接：保留输入约束/)
  assert.match(brief, /doc-1/)
  assert.doesNotMatch(brief, /无关前言/)
})

test('持久化后发来源会话结果事件，随后结束运行', async () => {
  const request = makeRequest({
    blocks: [block('a', 'input')], startId: 'a', source: { conversationId: 'origin' },
  })
  const { frames, snapshot } = await run(request, fakeClient())
  assert.equal(snapshot.status, 'done')
  const result = frames.findIndex(({ event }) => event.type === 'workflow.resulted')
  const finished = frames.findIndex(({ event }) => event.type === 'run.finished')
  assert.ok(result >= 0 && result < finished)
  assert.equal(frames[result].event.conversationId, 'origin')
  assert.equal(frames[result].event.outcome.type, 'success')
})

test('验收员独立读取工作区里引用的文件行，并能引用真实摘录', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-judge-read-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', 'sample.ts'), 'export const proof = "workspace-only-evidence"\n')
  const request = makeRequest({ blocks: [block('a', 'input')], startId: 'a', workspaceDir: root })
  let sawFile = false
  const client = { async *stream({ messages }) {
    if (messages[0].content.includes('验收员')) {
      const evidence = messages[1].content
      sawFile = evidence.includes('src/sample.ts:1') && evidence.includes('workspace-only-evidence')
      yield { type: 'text', text: JSON.stringify({
        accepted: true, reason: '文件证据核实', evidence: ['workspace-only-evidence'],
      }) }
    } else yield { type: 'text', text: fill('工作区实现证据见 src/sample.ts:1') }
    yield { type: 'done', reason: 'stop' }
  } }
  const { snapshot } = await run(request, client)
  assert.equal(sawFile, true)
  assert.equal(snapshot.status, 'done')
})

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

test('分层派发：B 的第二项须等第一项回给 B 后才能开始', async () => {
  const request = makeRequest({
    blocks: [block('a', 'input'), { ...block('b'), parentId: 'a' },
      { ...block('c1'), parentId: 'b' }, { ...block('c2'), parentId: 'b' }, block('d', 'output')],
    edges: [edge('a', 'b'), edge('b', 'c1'), edge('b', 'c2'), edge('c1', 'd'), edge('c2', 'd')],
    startId: 'a',
  })
  const { snapshot, frames } = await run(request, fakeClient())
  assert.equal(snapshot.status, 'done')
  const events = frames.map((frame) => frame.event)
  const firstReceipt = events.findIndex((event) => event.type === 'task.returned' && event.taskId === 'c1@1')
  const secondStart = events.findIndex((event) => event.type === 'task.started' && event.taskId === 'c2@1')
  assert.ok(firstReceipt >= 0 && secondStart > firstReceipt)
  assert.equal(events[firstReceipt].to, 'b@1')
  assert.equal(events[secondStart].parentId, 'b@1')
  assert.equal(events[secondStart].depth, 3)
  const bReturn = events.findIndex((event) => event.type === 'task.returned' && event.taskId === 'b@1')
  const aReturn = events.findIndex((event) => event.type === 'task.returned' && event.taskId === 'a@1')
  assert.ok(bReturn > secondStart && aReturn > bReturn)
  assert.equal(events[bReturn].to, 'a@1')
})

test('较深的子树回传之后，同一派发者才派下一项', async () => {
  const request = makeRequest({
    blocks: [
      block('a', 'input'), { ...block('b1'), parentId: 'a' }, { ...block('b2'), parentId: 'a' },
      { ...block('c'), parentId: 'b1' },
    ],
    edges: [edge('a', 'b1'), edge('a', 'b2'), edge('b1', 'c')],
    startId: 'a',
  })
  const result = await run(request, fakeClient())
  assert.equal(result.snapshot.status, 'done')
  const events = result.frames.map((frame) => frame.event)
  const returned = events.findIndex((event) => event.type === 'task.returned' && event.taskId === 'b1@1')
  assert.ok(returned >= 0)
  assert.ok(events.findIndex((event) => event.type === 'task.started' && event.taskId === 'b2@1') > returned)
})

test('专项审核使用同一版本，审核拒绝后保留旧回执并核验新交付', async () => {
  const base = fakeClient()
  let inspections = 0
  let checkpoint
  const client = {
    async *stream(request) {
      if (request.messages[0].content.includes('本次专项验收条件')) {
        inspections++
        if (inspections === 1) {
          yield { type: 'text', text: JSON.stringify({ accepted: false, reason: '需要修订', evidence: [] }) }
          return
        }
      }
      yield* base.stream(request)
    },
  }
  const request = makeRequest({
    blocks: [
      block('a', 'input'),
      { ...block('b'), parentId: 'a', reviews: [{ roleId: 'architect', criterion: '架构' }, { roleId: 'reviewer', criterion: '代码质量' }] },
    ],
    edges: [edge('a', 'b')],
    startId: 'a',
  })
  const registry = createRunRegistry()
  registry.create(request.runId)
  await executeWorkflow(registry, request.runId, request, provider, 'k', client, {
    store: { async save(value) { checkpoint = value } },
  })
  assert.equal(registry.snapshot(request.runId).status, 'done')
  const receipts = checkpoint.reviews
  assert.equal(receipts.length, 4)
  assert.equal(receipts[0].version, receipts[1].version)
  assert.equal(receipts[2].version, receipts[3].version)
  assert.notEqual(receipts[0].version, receipts[2].version)
  assert.ok(receipts.slice(2).every((item) => item.status === 'passed'))
})

test('验收服务中断后续跑保留产物，只重试验收', async () => {
  let checkpoint
  const store = { async save(value) { checkpoint = value } }
  const base = fakeClient()
  const request = makeRequest({ blocks: [block('a', 'input')], edges: [], startId: 'a' })
  const registry = createRunRegistry()
  registry.create(request.runId)
  await executeWorkflow(registry, request.runId, request, provider, 'k', {
    async *stream(input) {
      if (input.messages[0].content.includes('验收员')) throw new Error('暂时不可用')
      yield* base.stream(input)
    },
  }, { store })
  assert.equal(checkpoint.status, 'failed')
  const previous = checkpoint.candidates['a@1'].artifacts[0]
  const resumed = checkpoint
  registry.create('retry')
  await executeWorkflow(registry, 'retry', request, provider, 'k', base, { store, resume: resumed })
  assert.equal(checkpoint.status, 'done')
  assert.equal(base.contentCalls, 1)
  assert.deepEqual(checkpoint.artifacts[previous.id], previous)
})

test('拒绝分支跳过未选路径，合流读取实际执行分支', async () => {
  const request = makeRequest({
    blocks: [block('a', 'approval'), block('y', 'agent', 'implementer', '批准路径'), block('n', 'agent', 'reviewer', '拒绝路径'), block('z', 'output')],
    edges: [
      { from: 'a', to: 'y', when: 'approve' }, { from: 'a', to: 'n', when: 'reject' },
      edge('y', 'z'), edge('n', 'z'),
    ],
    startId: 'a',
  })
  let checkpoint
  const store = { async save(next) { checkpoint = next } }
  const registry = createRunRegistry()
  registry.create(request.runId)
  const client = fakeClient()
  await executeWorkflow(registry, request.runId, request, provider, 'k', client, { store })
  assert.equal(checkpoint.status, 'waiting_input')
  const resumed = { ...checkpoint, decisions: { [checkpoint.gate.id]: 'reject' } }
  registry.create('wf-reject')
  await executeWorkflow(registry, 'wf-reject', request, provider, 'k', client, { store, resume: resumed })
  assert.equal(checkpoint.status, 'done')
  assert.equal(checkpoint.outcomes.find((item) => item.nodeId === 'y').summary, '分支未选中')
  assert.ok(checkpoint.outputs['n@1'])
  assert.ok(checkpoint.outputs['z@1'])
  assert.equal(client.contentCalls, 2)
  assert.match(client.seen.at(-1).find((item) => item.role === 'user').content, /拒绝路径/)
})

test('A 发现缺口后由 B 提议补派，获批后保留已完成任务并再次复核', async () => {
  const request = makeRequest({
    blocks: [block('a', 'input', undefined, 'A'), { ...block('b', 'agent', 'architect', 'B'), parentId: 'a' },
      { ...block('c', 'agent', 'implementer', '第一项'), parentId: 'b' }, block('z', 'output', undefined, '交付')],
    edges: [edge('a', 'b'), edge('b', 'c'), edge('c', 'z')],
    startId: 'a',
  })
  let checkpoint
  const store = { async save(value) { checkpoint = value } }
  const registry = createRunRegistry()
  registry.create(request.runId)
  const base = fakeClient()
  let overallReviews = 0
  const client = { async *stream(input) {
    const system = input.messages[0].content
    if (system.includes('对照用户原始目标') && ++overallReviews === 1) {
      yield { type: 'text', text: JSON.stringify({ accepted: false, reason: '缺少边界验证', missing: '补一次边界验证', evidence: [] }) }
      return
    }
    if (system.includes('被退回的直属派发者')) {
      yield { type: 'text', text: JSON.stringify([{ label: '验证边界', roleId: 'implementer', instruction: '补齐边界验证证据' }]) }
      return
    }
    yield* base.stream(input)
  } }
  await executeWorkflow(registry, request.runId, request, provider, 'k', client, { store })
  assert.equal(checkpoint.status, 'waiting_input')
  assert.equal(checkpoint.gate.revision, true)
  assert.equal(checkpoint.revisionProposal.blocks.at(-1).parentId, 'b')
  const proposal = checkpoint.revisionProposal
  const originalOutput = checkpoint.outputs['c@1']
  const approved = { ...request, blocks: proposal.blocks, edges: proposal.edges, revision: 1 }
  const resume = { ...checkpoint, returned: checkpoint.returned.filter((id) => !proposal.reopen.includes(id.split('@')[0])) }
  registry.create('wf-revised')
  await executeWorkflow(registry, 'wf-revised', approved, provider, 'k', client, { store, resume })
  assert.equal(checkpoint.status, 'done')
  assert.equal(checkpoint.outputs['c@1'], originalOutput)
  assert.ok(checkpoint.outputs['revision-1-1@1'])
  assert.equal(checkpoint.terminal.result.status, 'done')
  assert.equal(overallReviews, 2)
})

test('声称写过文件或跑过测试不能满足机器核验', async () => {
  const client = fakeClient(() => '已经改了 sample.txt，且测试通过')
  const request = makeRequest({
    blocks: [block('a', 'input'), {
      ...block('b'), parentId: 'a',
      checks: [{ kind: 'changed', path: 'sample.txt' }, { kind: 'command', command: 'npm test' }],
    }],
    edges: [edge('a', 'b')],
    startId: 'a',
  })
  const { snapshot, frames } = await run(request, client)
  assert.equal(snapshot.status, 'failed')
  assert.ok(frames.some(({ event }) => event.type === 'task.returned' && event.taskId === 'b@1'
    && !event.verdict.accepted && event.result.summary.includes('缺少执行证据')))
})

test('并发上限覆盖节点的执行与验收', async () => {
  const base = fakeClient()
  let inflight = 0
  let peak = 0
  const client = {
    async *stream(request) {
      inflight++
      peak = Math.max(peak, inflight)
      try {
        await new Promise((resolve) => setTimeout(resolve, 5))
        yield* base.stream(request)
      } finally {
        inflight--
      }
    },
  }
  const { snapshot } = await run(makeRequest({
    blocks: [block('a', 'input'), block('b'), block('c'), block('d'), block('e', 'output')],
    edges: [edge('a', 'b'), edge('a', 'c'), edge('a', 'd'), edge('b', 'e'), edge('c', 'e'), edge('d', 'e')],
    startId: 'a',
    maxConcurrency: 2,
  }), client)
  assert.equal(snapshot.status, 'done')
  assert.equal(peak, 2)
})

test('检查点保存失败时不启动任何模型调用', async () => {
  const request = makeRequest({
    blocks: [block('a', 'input'), block('b', 'output')],
    edges: [edge('a', 'b')],
    startId: 'a',
  })
  const client = fakeClient()
  const registry = createRunRegistry()
  registry.create(request.runId)
  await executeWorkflow(registry, request.runId, request, provider, 'k', client, {
    store: { async save() { throw new Error('写入失败') } },
  })
  const snapshot = registry.snapshot(request.runId)
  assert.equal(snapshot.status, 'failed')
  assert.match(snapshot.outcome.message, /检查点保存失败/)
  assert.equal(client.contentCalls, 0)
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
