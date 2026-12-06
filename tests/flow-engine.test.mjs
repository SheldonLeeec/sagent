/**
 * 工作流引擎断言：用公司式流程（入口 → 理解 → 拆解 → 循环[执行 → 双路复核 → 汇聚 → 回派] → 终审 → 交付）
 * 检查轮次、并行与汇聚的顺序。
 * 运行：node --experimental-strip-types tests/flow-engine.test.mjs
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { planFlow, groupByWave } from '../src/flowEngine.ts'

const blocks = [
  { id: 'in' },      // 接到需求
  { id: 'spec' },    // 理解 · 写成规格
  { id: 'split' },   // 拆成小任务
  { id: 'work' },    // 执行一个任务
  { id: 'rev-a' },   // 复核 · 风险
  { id: 'rev-b' },   // 复核 · 架构
  { id: 'gate' },    // 全部确认
  { id: 'report' },  // 回派单人确认
  { id: 'all-done' },// 小任务全部完成
  { id: 'final' },   // 终审
  { id: 'ship' },    // 交给你
]

const edge = (from, to, loop = false) => ({ from, to, loop })
const edges = [
  edge('in', 'spec'), edge('spec', 'split'), edge('split', 'work'),
  edge('work', 'rev-a'), edge('work', 'rev-b'),
  edge('rev-a', 'gate'), edge('rev-b', 'gate'), edge('gate', 'report'),
  edge('report', 'work', true),
  edge('report', 'all-done'), edge('all-done', 'final'), edge('final', 'ship'),
]

const order = (steps) => steps.map((step) => `${step.round}:${step.id}`)

test('轮次用尽前一直重复环体，环外上游只跑一次', () => {
  const steps = planFlow(blocks, edges, 3, 'in')
  const ids = steps.map((step) => step.id)

  for (const once of ['in', 'spec', 'split', 'all-done', 'final', 'ship']) {
    assert.equal(ids.filter((id) => id === once).length, 1, `${once} 只应执行一次`)
  }
  assert.equal(ids.filter((id) => id === 'work').length, 3, '执行一个任务应跑 3 轮')
  assert.deepEqual(
    steps.filter((step) => step.id === 'work').map((step) => step.round),
    [1, 2, 3],
  )
})

test('接在回派之后的积木在最后一轮之后才出现', () => {
  const steps = planFlow(blocks, edges, 3, 'in')
  const lastBodyWave = Math.max(...steps.filter((step) => ['work', 'rev-a', 'rev-b', 'gate', 'report'].includes(step.id)).map((step) => step.wave))
  const gateStep = steps.find((step) => step.id === 'all-done')
  assert.ok(gateStep.wave > lastBodyWave, '小任务全部完成必须晚于最后一次回派')
  assert.equal(gateStep.round, 3)
})

test('多路复核与汇聚：两路检查同波次，汇聚在其后', () => {
  const waves = groupByWave(planFlow(blocks, edges, 1, 'in'))
  const waveOf = (id) => waves.findIndex((group) => group.some((step) => step.id === id))
  assert.equal(waveOf('rev-a'), waveOf('rev-b'), '两条复核应并行')
  assert.ok(waveOf('gate') > waveOf('rev-a'), '汇聚要等两路复核')
  assert.ok(waveOf('report') > waveOf('gate'))
})

test('轮次为 1 时不走回环', () => {
  const steps = planFlow(blocks, edges, 1, 'in')
  assert.equal(steps.filter((step) => step.id === 'work').length, 1)
  assert.equal(steps.at(-1).id, 'ship')
})

test('起点缺失或不存在时返回空计划', () => {
  assert.deepEqual(planFlow(blocks, edges, 3, null), [])
  assert.deepEqual(planFlow(blocks, edges, 3, 'missing'), [])
})

test('孤立积木不参与执行', () => {
  const steps = planFlow([...blocks, { id: 'orphan' }], edges, 2, 'in')
  assert.ok(!order(steps).some((value) => value.endsWith(':orphan')))
})
