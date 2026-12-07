/**
 * run 注册表断言：终态唯一、seq 单调、补放按游标、终态之后不再有事件。
 * 这四条错了，界面会卡在「运行中」或者重复收尾。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRunRegistry } from '../server/runs.ts'

const note = (text) => ({ type: 'task.note', taskId: 'r1', text })
const result = { taskId: 'r1', status: 'done', summary: 'ok', artifacts: [], evidence: [], criteria: [], risks: [], spend: { tokens: 0, ms: 1 } }

test('seq 从 1 开始单调递增', () => {
  const registry = createRunRegistry()
  registry.create('r1')
  registry.emit('r1', note('a'))
  registry.emit('r1', note('b'))

  const snapshot = registry.snapshot('r1')
  assert.equal(snapshot.lastSeq, 2)
})

test('终态只发一次，重复 finish 无效', () => {
  const registry = createRunRegistry()
  const frames = []
  registry.create('r1')
  registry.subscribe('r1', 0, (frame) => frames.push(frame))

  registry.finish('r1', { type: 'success', result })
  registry.finish('r1', { type: 'failed', code: 'internal', message: '再来一次' })

  const terminals = frames.filter((frame) => frame.event.type === 'run.finished')
  assert.equal(terminals.length, 1)
  assert.equal(terminals[0].event.outcome.type, 'success')
  assert.equal(registry.snapshot('r1').status, 'done')
})

test('终态之后不再接受新事件', () => {
  const registry = createRunRegistry()
  registry.create('r1')
  registry.finish('r1', { type: 'success', result })
  const before = registry.snapshot('r1').lastSeq

  registry.emit('r1', note('迟到的事件'))

  assert.equal(registry.snapshot('r1').lastSeq, before)
})

test('补放只给游标之后的事件', () => {
  const registry = createRunRegistry()
  registry.create('r1')
  registry.emit('r1', note('a'))
  registry.emit('r1', note('b'))
  registry.emit('r1', note('c'))

  const replayed = []
  registry.subscribe('r1', 1, (frame) => replayed.push(frame.event.seq))

  assert.deepEqual(replayed, [2, 3])
})

test('订阅后能收到实时事件', () => {
  const registry = createRunRegistry()
  registry.create('r1')
  const live = []
  registry.subscribe('r1', 0, (frame) => live.push(frame.event))

  registry.emit('r1', note('live'))

  assert.equal(live.length, 1)
  assert.equal(live[0].seq, 1)
})

test('取消：状态变 cancelled，且只发一个终态', () => {
  const registry = createRunRegistry()
  const frames = []
  registry.create('r1')
  registry.subscribe('r1', 0, (frame) => frames.push(frame))

  registry.cancel('r1')
  registry.cancel('r1')

  const terminals = frames.filter((frame) => frame.event.type === 'run.finished')
  assert.equal(terminals.length, 1)
  assert.equal(terminals[0].event.outcome.type, 'cancelled')
  assert.equal(registry.snapshot('r1').status, 'cancelled')
})

test('终态之后订阅：拿到补放，但不再挂实时', () => {
  const registry = createRunRegistry()
  registry.create('r1')
  registry.emit('r1', note('a'))
  registry.finish('r1', { type: 'success', result })

  const seen = []
  registry.subscribe('r1', 0, (frame) => seen.push(frame.event.type))
  assert.deepEqual(seen, ['task.note', 'run.finished'])

  registry.emit('r1', note('不该出现'))
  assert.equal(seen.length, 2)
})
