import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCheckpointStore } from '../server/checkpoint.ts'
import { createRunRegistry } from '../server/runs.ts'
import { executeWorkflow } from '../server/workflow.ts'

/** 检查点：落盘、恢复、跳过已完成。断点续跑的核心不变量都在这里 */
const provider = { id: 'fake', name: '假模型', baseUrl: 'https://e.com', models: ['m'], defaultModel: 'm' }
const roles = [{ id: 'implementer', name: '实现', brief: '写代码' }]

const block = (id, kind = 'agent', label = id) => ({ id, kind, roleId: 'implementer', label })
const request = {
  protocol: 1, runId: 'wf-x', workspaceId: 'ws', workflowId: 'w1',
  goal: '把需求变成可交付方案',
  blocks: [block('a', 'input', '需求'), block('b', 'agent', '实现'), block('c', 'output', '交付')],
  edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
  startId: 'a', rounds: 1, roles,
  providerId: 'fake', model: 'm', workspaceDir: 'D:/__none__', fullAccess: false,
}

/** 内容调用 + 验收调用分开；验收永远通过并给出可检索证据 */
function client(options = {}) {
  const content = []
  return {
    content,
    async *stream(req) {
      const system = req.messages[0]?.content ?? ''
      const prompt = req.messages[1]?.content ?? ''
      if (system.includes('验收员')) {
        const body = prompt.split('---')[1]?.trim() ?? ''
        yield { type: 'text', text: JSON.stringify({ accepted: true, reason: 'ok', evidence: [body.slice(0, 20)] }) }
        yield { type: 'done', reason: 'stop' }
        return
      }
      content.push(prompt)
      if (options.failAt && prompt.includes(`「${options.failAt}」这一步`)) throw new Error('上游 500')
      yield { type: 'text', text: `这是 ${req.messages.length} 号节点的实质产出与依据。`.repeat(3) }
      yield { type: 'done', reason: 'stop' }
    },
  }
}

async function drive(registry, runId, req, cli, store, extra = {}) {
  registry.create(runId)
  await executeWorkflow(registry, runId, req, provider, 'k', cli, { store, runId: req.runId, ...extra })
  return registry.snapshot(runId)
}

const temp = () => mkdtemp(join(tmpdir(), 'sagent-ckpt-'))

test('落盘与读取：状态与产出原样回来', async () => {
  const dir = await temp()
  try {
    const store = createCheckpointStore(dir)
    await store.save({
      runId: 'wf-1', at: 1, status: 'running', request, outputs: { 'a@1': '需求产出' }, outcomes: [], wavesDone: 1, tokens: 10,
    })
    const loaded = await store.load('wf-1')
    assert.equal(loaded.status, 'running')
    assert.equal(loaded.outputs['a@1'], '需求产出')
    assert.equal((await store.list()).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('启动时把 running 标成 interrupted', async () => {
  const dir = await temp()
  try {
    const store = createCheckpointStore(dir)
    await store.save({ runId: 'wf-2', at: 1, status: 'running', request, outputs: {}, outcomes: [], wavesDone: 0, tokens: 0 })
    await store.save({ runId: 'wf-3', at: 1, status: 'done', request, outputs: {}, outcomes: [], wavesDone: 9, tokens: 0 })
    assert.equal(await store.markInterrupted(), 1)
    assert.equal((await store.load('wf-2')).status, 'interrupted')
    assert.equal((await store.load('wf-3')).status, 'done')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('跑到一半挂掉：检查点保留已完成的节点', async () => {
  const dir = await temp()
  try {
    const store = createCheckpointStore(dir)
    const registry = createRunRegistry()
    const cli = client({ failAt: '交付' })
    const snapshot = await drive(registry, 'wf-x', request, cli, store)

    assert.equal(snapshot.status, 'failed')
    const saved = await store.load('wf-x')
    assert.equal(saved.status, 'failed')
    assert.ok(saved.outputs['a@1'], 'a 应已完成')
    assert.ok(saved.outputs['b@1'], 'b 应已完成')
    assert.equal(saved.outputs['c@1'], undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('续跑：只跑剩下的节点，已完成的不再调用模型', async () => {
  const dir = await temp()
  try {
    const store = createCheckpointStore(dir)
    const first = createRunRegistry()
    await drive(first, 'wf-x', request, client({ failAt: '交付' }), store)

    const checkpoint = await store.load('wf-x')
    const second = createRunRegistry()
    const cli = client()
    const snapshot = await drive(second, 'wf-x-r', request, cli, store, { resume: checkpoint })

    assert.equal(snapshot.status, 'done')
    /* 只重跑 c；a、b 沿用上次产出 */
    assert.equal(cli.content.length, 1)
    assert.match(cli.content[0], /「交付」这一步/)

    const saved = await store.load('wf-x')
    assert.equal(saved.status, 'done')
    assert.ok(saved.outputs['c@1'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
