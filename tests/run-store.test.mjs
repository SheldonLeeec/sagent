/**
 * runStore 的不变量：**每个 run 有且只有一个终态**，且一定是 run.finished。
 *
 * 这条不变量支撑两件事：
 * - 重新订阅的客户端总能等到收尾（取消不能静默）；
 * - 界面不会先显示「已停止」再被「已完成」覆盖。
 *
 * 运行：node --experimental-strip-types --test tests/
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRunStore } from '../src/runtime/runStore.ts'

const spec = (id) => ({
  id,
  parentId: null,
  title: '测试任务',
  goal: '验证终态',
  doneCriteria: [],
  constraints: [],
  inputs: [],
  budget: { maxDepth: 1, maxChildren: 1, maxTotalDispatches: 1, maxWallClockMs: 1000 },
  assignee: { roleId: 'implementer', provider: 'deepseek', model: 'deepseek-chat' },
})

const result = (id) => ({
  taskId: id,
  status: 'done',
  summary: '做完了',
  artifacts: [],
  evidence: [],
  criteria: [],
  risks: [],
  spend: { tokens: 0, ms: 0 },
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const terminals = (events) => events.filter((event) => event.type === 'run.finished')

test('正常完成：只发一个 success 终态', async () => {
  const store = createRunStore({ id: 'fake', run: async () => ({ type: 'success', result: result('a') }) })
  const events = []
  store.start(spec('a'), { onEvent: (event) => events.push(event) })
  await tick()

  const ends = terminals(events)
  assert.equal(ends.length, 1)
  assert.equal(ends[0].outcome.type, 'success')
})

test('中途停止：只发一个 cancelled 终态，即使适配器不响应信号', async () => {
  /* 故意不监听 signal：验证 stop 自己就能发出终态，不依赖适配器配合 */
  const store = createRunStore({ id: 'fake', run: () => new Promise(() => {}) })
  const events = []
  const runId = store.start(spec('b'), { onEvent: (event) => events.push(event) })

  store.stop(runId)
  await tick()

  const ends = terminals(events)
  assert.equal(ends.length, 1)
  assert.equal(ends[0].outcome.type, 'cancelled')
})

test('重复停止不会发第二个终态', async () => {
  const store = createRunStore({ id: 'fake', run: () => new Promise(() => {}) })
  const events = []
  const runId = store.start(spec('c'), { onEvent: (event) => events.push(event) })

  store.stop(runId)
  store.stop(runId)
  await tick()

  assert.equal(terminals(events).length, 1)
})

test('适配器抛错：只发一个 failed 终态', async () => {
  const store = createRunStore({
    id: 'fake',
    run: async () => { throw new Error('上游 500') },
  })
  const events = []
  store.start(spec('d'), { onEvent: (event) => events.push(event) })
  await tick()

  const ends = terminals(events)
  assert.equal(ends.length, 1)
  assert.equal(ends[0].outcome.type, 'failed')
  assert.match(ends[0].outcome.message, /上游 500/)
})

test('先完成后停止：不会把 success 改成 cancelled', async () => {
  const store = createRunStore({ id: 'fake', run: async () => ({ type: 'success', result: result('e') }) })
  const events = []
  const runId = store.start(spec('e'), { onEvent: (event) => events.push(event) })
  await tick()

  store.stop(runId)
  await tick()

  const ends = terminals(events)
  assert.equal(ends.length, 1)
  assert.equal(ends[0].outcome.type, 'success')
})
