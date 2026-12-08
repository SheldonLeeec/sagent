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

test('波次内部分完成也要留档：一个节点挂了，另一个的产出还在', async () => {
  const dir = await temp()
  const store = createCheckpointStore(dir)
  const registry = createRunRegistry()
  try {
    /* a 之后 b、c 并行，b 故意挂掉 */
    const req = {
      ...request,
      blocks: [
        block('a', 'input', '需求'),
        block('b', 'agent', '实现B'),
        block('c', 'agent', '实现C'),
        block('d', 'output', '交付'),
      ],
      edges: [
        { from: 'a', to: 'b' }, { from: 'a', to: 'c' },
        { from: 'b', to: 'd' }, { from: 'c', to: 'd' },
      ],
    }
    /* 记下每一次落盘的快照：光看最终文件不够 —— 整波收尾时也会写一次，
       就算没有节点级落盘，最终文件里照样有 c 的产出，测不出「中途被杀」的损失 */
    const snapshots = []
    const spy = {
      ...store,
      save: async (checkpoint) => {
        snapshots.push({ status: checkpoint.status, waves: checkpoint.wavesDone, outputs: { ...checkpoint.outputs } })
        return store.save(checkpoint)
      },
    }

    await drive(registry, 'wf-parallel', req, client({ failAt: '实现B' }), spy)

    const saved = await store.load('wf-x')
    assert.ok(saved, '检查点应该存在')
    assert.equal(saved.status, 'failed')
    assert.ok(saved.outputs['a@1'], '输入节点产出要在')
    assert.ok(saved.outputs['c@1'], '并行的另一个节点产出也要在')
    assert.ok(!saved.outputs['b@1'], '挂掉的节点不能有产出')

    /* 关键断言：c 跑完的那一刻就要落盘。
       注意 disambiguation —— 波次收尾那次 persist 也是 'running'，靠 wavesDone 分：
       第 1 波【进行中】写的是 1，第 1 波【跑完】写的是 2。只有节点级的会是 1。 */
    const perNode = snapshots.filter((item) => item.status === 'running' && item.waves === 1 && item.outputs['c@1'])
    assert.ok(perNode.length > 0, `c 完成时应该立刻落盘一次；实际快照：${JSON.stringify(snapshots)}`)
    assert.ok(!perNode[0].outputs['b@1'], '那一刻 b 还没成功，不该出现在快照里')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('执行权互斥：同一个检查点不能被两份续跑同时占', async () => {
  const dir = await temp()
  const store = createCheckpointStore(dir)
  try {
    assert.equal(store.acquire('wf-x'), true)
    assert.equal(store.acquire('wf-x'), false, '第二次必须被拦住')
    store.release('wf-x')
    assert.equal(store.acquire('wf-x'), true, '放开后能再抢')
    store.release('wf-x')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('原子写不留临时文件', async () => {
  const dir = await temp()
  const store = createCheckpointStore(dir)
  try {
    await store.save({
      runId: 'wf-x', at: Date.now(), status: 'running', request,
      outputs: { 'a@1': '产出' }, outcomes: [], wavesDone: 1, tokens: 0,
    })
    const { readdir } = await import('node:fs/promises')
    const names = await readdir(dir)
    assert.deepEqual(names, ['wf-x.json'], '只该有正式文件，不该有 .tmp 残留')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('预算把验收和失败的调用也算进去', async () => {
  const dir = await temp()
  const store = createCheckpointStore(dir)
  const registry = createRunRegistry()
  try {
    /* 每个模型的每轮都报用量；b 在报完用量后抛错 */
    const cli = {
      async *stream(req) {
        const system = req.messages[0]?.content ?? ''
        const isJudge = system.includes('验收员')
        yield { type: 'usage', inputTokens: 100, outputTokens: 50 }
        if (isJudge) {
          const body = (req.messages[1]?.content ?? '').split('---')[1]?.trim() ?? ''
          yield { type: 'text', text: JSON.stringify({ accepted: true, reason: 'ok', evidence: [body.slice(0, 20)] }) }
          yield { type: 'done', reason: 'stop' }
          return
        }
        if ((req.messages[1]?.content ?? '').includes('「实现B」')) throw new Error('上游 500')
        yield { type: 'text', text: '这是节点的实质产出与依据。'.repeat(4) }
        yield { type: 'done', reason: 'stop' }
      },
    }

    const req = {
      ...request,
      blocks: [block('a', 'input', '需求'), block('b', 'agent', '实现B'), block('d', 'output', '交付')],
      edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'd' }],
    }
    await drive(registry, 'wf-budget', req, cli, store)

    const saved = await store.load('wf-x')
    assert.ok(saved)
    /* a: 内容 150 + 验收 150；b: 内容报完 150 后抛错（也该记）；d 没跑到。
       以前实现里 b 那次抛错的用量完全不计，验收更是一分不记。 */
    assert.ok(saved.tokens >= 450, `预算要算上验收与失败调用，实际 ${saved.tokens}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('预算用尽也要落盘，续跑时重新计一轮预算', async () => {
  const dir = await temp()
  const store = createCheckpointStore(dir)
  const registry = createRunRegistry()
  try {
    /* 预算下限是 10000（防止被设成 1），所以每轮报 3000+3000：
       a、b 跑完累计 12000 超过上限，c 该被拦在半路 */
    const cli = {
      async *stream(req) {
        const isJudge = (req.messages[0]?.content ?? '').includes('验收员')
        yield { type: 'usage', inputTokens: 1800, outputTokens: 1200 }
        if (isJudge) {
          const body = (req.messages[1]?.content ?? '').split('---')[1]?.trim() ?? ''
          yield { type: 'text', text: JSON.stringify({ accepted: true, reason: 'ok', evidence: [body.slice(0, 20)] }) }
        } else {
          yield { type: 'text', text: '这是节点的实质产出与依据。'.repeat(4) }
        }
        yield { type: 'done', reason: 'stop' }
      },
    }

    const req = {
      ...request,
      budget: { maxTokens: 10_000 },
      blocks: [block('a', 'input', '需求'), block('b', 'agent', '实现'), block('c', 'output', '交付')],
      edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
    }

    const snapshot = await drive(registry, 'wf-budget-stop', req, cli, store)
    assert.equal(snapshot.status, 'failed')

    const saved = await store.load('wf-x')
    assert.ok(saved, '预算用尽时必须落盘 —— 否则用户不知道从哪儿继续')
    assert.equal(saved.status, 'interrupted')
    assert.ok(saved.outputs['a@1'], '已完成的节点产出要在')
    assert.ok(saved.outputs['b@1'], 'b 在超限之前已经跑完，也该留档')
    assert.ok(!saved.outputs['c@1'], 'c 被预算拦下，不该有产出')

    /* 续跑不带新额度：沿用旧额度 + 旧用量，会立刻再次中止（刻意的，见 ORCHESTRATION §5）。
       路由层就是这么传的：request.budget 取检查点里的那份 */
    const registry2 = createRunRegistry()
    const stillStuck = await drive(
      registry2, 'wf-budget-stuck',
      { ...req, budget: saved.request.budget },
      cli, store, { resume: saved },
    )
    assert.equal(stillStuck.status, 'failed', '没给新额度就不该偷偷重置')

    /* 续跑带新额度：这是重新授权，预算从 0 起算（路由层会把 freshBudget 置为 true） */
    const registry3 = createRunRegistry()
    const resumed = await drive(
      registry3, 'wf-budget-resume',
      { ...req, budget: { maxTokens: 30_000 } },
      cli, store, { resume: saved, freshBudget: true },
    )
    assert.equal(resumed.status, 'done', '给了新额度就该能接着跑完')
    /* 剩下两个节点跑完了 */
    const final = await store.load('wf-x')
    assert.ok(final?.outputs['b@1'] && final?.outputs['c@1'], 'b、c 都该有产出')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
