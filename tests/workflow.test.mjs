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

function fakeClient(reply) {
  const seen = []
  return {
    get seen() { return seen },
    async *stream(request) {
      seen.push(request.messages)
      const user = request.messages.find((message) => message.role === 'user')?.content ?? ''
      const text = reply ? reply(user, seen.length) : `产出${seen.length}`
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
  assert.equal(client.seen.length, 3, '三个节点各调一次模型')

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
  assert.equal(client.seen.length, 4)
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
  assert.equal(client.seen.length, 0, '结构错了不该花钱')
})

test('节点抛错：整个工作流失败并指出是哪个节点', async () => {
  let calls = 0
  const client = {
    async *stream() {
      calls += 1
      if (calls === 2) throw new Error('上游 500')
      yield { type: 'text', text: 'ok' }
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
