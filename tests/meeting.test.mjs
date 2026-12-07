import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildHostSystem, buildSeatSystem, parseDecision } from '../server/meeting/index.ts'

/**
 * 主持人的输出是模型自由生成的 JSON，格式一定会飘：
 * 包代码围栏、前后带解释、字段缺失、next 写成不存在的角色。
 * 这层解析是会议能不能收敛的唯一关卡，所以逐种脏输入都要断言。
 */

const seats = [
  { id: 'architect', name: '架构师' },
  { id: 'implementer', name: '实现工程师' },
  { id: 'reviewer', name: '评审员' },
]

test('parseDecision：干净 JSON', () => {
  const raw = JSON.stringify({
    converged: false,
    next: 'implementer',
    instruction: '说说落地路径',
    reason: '范围已定，需要实现视角',
    missing: ['工期'],
    ask: null,
  })
  const decision = parseDecision(raw, seats, 'architect')
  assert.equal(decision.converged, false)
  assert.equal(decision.next, 'implementer')
  assert.equal(decision.instruction, '说说落地路径')
  assert.deepEqual(decision.missing, ['工期'])
  assert.equal(decision.ask, null)
})

test('parseDecision：代码围栏包裹', () => {
  const raw = '```json\n{"converged":true,"next":null,"reason":"论据已经齐了"}\n```'
  const decision = parseDecision(raw, seats, 'architect')
  assert.equal(decision.converged, true)
  assert.equal(decision.next, null)
  assert.equal(decision.reason, '论据已经齐了')
})

test('parseDecision：前后带解释文字', () => {
  const raw = '我的判断是：{"converged":false,"next":"reviewer","instruction":"查风险"} 以上。'
  const decision = parseDecision(raw, seats, 'architect')
  assert.equal(decision.next, 'reviewer')
  assert.equal(decision.instruction, '查风险')
})

test('parseDecision：不是 JSON 时退回兜底发言者，不让会议崩掉', () => {
  const decision = parseDecision('我觉得可以让评审员看看。', seats, 'reviewer')
  assert.equal(decision.converged, false)
  assert.equal(decision.next, 'reviewer')
  assert.equal(decision.instruction, '')
})

test('parseDecision：next 不在与席里时换人，避免空转', () => {
  const raw = JSON.stringify({ converged: false, next: 'cto', instruction: '拍板' })
  const decision = parseDecision(raw, seats, 'implementer')
  assert.equal(decision.next, 'implementer')
})

test('parseDecision：已收敛时不接受 next', () => {
  const raw = JSON.stringify({ converged: true, next: 'reviewer' })
  const decision = parseDecision(raw, seats, 'architect')
  assert.equal(decision.converged, true)
  assert.equal(decision.next, null)
})

test('parseDecision：解析 ask，过滤掉空选项', () => {
  const raw = JSON.stringify({
    converged: false,
    next: 'architect',
    ask: { text: '先做哪个？', options: ['契约优先', '', '界面优先'] },
  })
  const decision = parseDecision(raw, seats, 'architect')
  assert.ok(decision.ask)
  assert.equal(decision.ask.text, '先做哪个？')
  assert.deepEqual(decision.ask.options, ['契约优先', '界面优先'])
})

test('parseDecision：ask 缺 text 视为没有提问', () => {
  const raw = JSON.stringify({ converged: false, next: 'architect', ask: { options: ['A'] } })
  assert.equal(parseDecision(raw, seats, 'architect').ask, null)
})

test('prompt：与席名单与角色职责都写进主持人提示', () => {
  const text = buildHostSystem('要不要做会议室', seats, 'Sagent 是多 agent 协作工作台')
  assert.match(text, /architect：架构师/)
  assert.match(text, /Sagent 是多 agent 协作工作台/)
  assert.match(text, /只输出一个 JSON/)
})

test('prompt：座位提示带职责与背景，且要求不复述别人', () => {
  const text = buildSeatSystem({ id: 'reviewer', name: '评审员', brief: '只看风险与遗漏' }, '要不要做会议室', '背景一段')
  assert.match(text, /只看风险与遗漏/)
  assert.match(text, /背景一段/)
  assert.match(text, /不要复述别人说过的话/)
})
