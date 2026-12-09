/**
 * 事件投影断言：RunEvent → Entry。
 * 这层错了，界面会把「执行中」显示成「已完成」，或者把停止覆盖成成功。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { applyEvent } from '../src/runtime/project.ts'

const base = { id: 'e1', kind: 'reply', title: '实现工程师', text: '', running: true, startedAt: Date.now() - 1200 }

test('tool.call 落成灰字行，用 callId 当行 id', () => {
  const entry = applyEvent(base, {
    type: 'tool.call', taskId: 'r1', callId: 'c1', tool: 'read_file', text: 'read_file a.ts', target: 'a.ts',
  })
  assert.equal(entry.trace.length, 1)
  assert.equal(entry.trace[0].id, 'c1')
  assert.equal(entry.trace[0].kind, 'progress')
  assert.equal(entry.trace[0].text, 'read_file a.ts')
})

test('tool.result 回填耗时与详情，不新增行', () => {
  const called = applyEvent(base, { type: 'tool.call', taskId: 'r1', callId: 'c1', tool: 'grep', text: 'grep /x/' })
  const done = applyEvent(called, {
    type: 'tool.result', taskId: 'r1', callId: 'c1', ok: true, summary: '完成', detail: '3 处命中', durationMs: 42,
  })
  assert.equal(done.trace.length, 1)
  assert.equal(done.trace[0].duration, 42)
  assert.equal(done.trace[0].detail, '3 处命中')
})

test('tool.result 失败时把原因写进详情', () => {
  const called = applyEvent(base, { type: 'tool.call', taskId: 'r1', callId: 'c1', tool: 'read_file', text: 'read_file a.ts' })
  const failed = applyEvent(called, {
    type: 'tool.result', taskId: 'r1', callId: 'c1', ok: false, summary: '拒绝访问工作区之外的路径',
  })
  assert.match(failed.trace[0].detail, /工作区之外/)
})

test('text.delta 追加到正文', () => {
  const a = applyEvent(base, { type: 'text.delta', taskId: 'r1', text: '你' })
  const b = applyEvent(a, { type: 'text.delta', taskId: 'r1', text: '好' })
  assert.equal(b.text, '你好')
})

test('text.replace 覆盖正文：服务端清洗假图片地址后界面要跟着变', () => {
  const a = applyEvent(base, { type: 'text.delta', taskId: 'r1', text: '![假图](/api/file/00000000000000000000)' })
  const b = applyEvent(a, { type: 'text.replace', taskId: 'r1', text: '（图片未取到：假图）', dropped: 1 })
  assert.equal(b.text, '（图片未取到：假图）')
})

test('context.compacted 留痕', () => {
  const entry = applyEvent(base, { type: 'context.compacted', taskId: 'r1', dropped: 9, summary: '省略 9 条' })
  assert.match(entry.trace[0].text, /丢弃 9 条/)
})

test('run.finished success：收尾并写入结论', () => {
  const result = {
    taskId: 'r1', status: 'done', summary: '答案是 42', artifacts: [], evidence: [],
    criteria: [], risks: [], spend: { tokens: 0, ms: 1 },
  }
  const entry = applyEvent(base, { type: 'run.finished', outcome: { type: 'success', result } })
  assert.equal(entry.running, false)
  assert.equal(entry.stopped, false)
  assert.equal(entry.failed, false)
  assert.equal(entry.text, '答案是 42')
  assert.ok(entry.elapsed >= 1000)
})

test('run.finished cancelled：标 stopped 且不被覆盖', () => {
  const entry = applyEvent(base, { type: 'run.finished', outcome: { type: 'cancelled' } })
  assert.equal(entry.stopped, true)
  assert.match(entry.text, /已停止/)

  const again = applyEvent(entry, {
    type: 'run.finished',
    outcome: { type: 'success', result: { taskId: 'r1', status: 'done', summary: '迟到的成功', artifacts: [], evidence: [], criteria: [], risks: [], spend: { tokens: 0, ms: 0 } } },
  })
  assert.equal(again.text, entry.text)
})

test('run.finished failed：标 failed 并带原因', () => {
  const entry = applyEvent(base, { type: 'run.finished', outcome: { type: 'failed', code: 'auth', message: '密钥无效' } })
  assert.equal(entry.failed, true)
  assert.match(entry.text, /密钥无效/)
})

test('session.proposed 把提议挂到消息上，正文不受影响', () => {
  const withText = applyEvent(base, { type: 'text.delta', taskId: 'r1', text: '我先说结论。' })
  const entry = applyEvent(withText, {
    type: 'session.proposed',
    taskId: 'r1',
    proposal: {
      kind: 'meeting',
      reason: '需要多角色互相拆台',
      topic: '离线记账 App 的架构取舍',
      roleIds: ['architect', 'implementer'],
      gaps: [{ group: '工程', why: '要有个人真写实现' }],
      estimate: '3 人 × 2 轮，约 2 分钟',
    },
  })
  assert.equal(entry.text, '我先说结论。', '提议不该覆盖正文')
  assert.equal(entry.proposal?.kind, 'meeting')
  assert.equal(entry.proposal?.topic, '离线记账 App 的架构取舍')
  assert.equal(entry.proposal?.gaps[0].group, '工程')
})

test('skill.proposed 挂成卡片，不覆盖正文、不进 trace', () => {
  const entry = applyEvent({ ...base, text: '这套步骤我做了三遍。' }, {
    type: 'skill.proposed',
    taskId: 'r1',
    proposal: {
      trigger: 'repeat',
      topic: '把按拍摄日期重命名这套步骤固化成技能',
      reason: '同一组参数已经用了 2 次',
      when: '当用户要再做一次按日期整理照片时使用',
    },
  })
  assert.equal(entry.text, '这套步骤我做了三遍。')
  assert.equal(entry.skillProposal?.trigger, 'repeat')
  assert.match(entry.skillProposal?.when ?? '', /按日期/)
  assert.equal(entry.trace, undefined, '卡片不该同时留一行灰字')
})

test('memory.remembered 落成一条「已记住」', () => {
  const entry = applyEvent({ ...base, text: '好' }, {
    type: 'memory.remembered',
    taskId: 'r1',
    kind: 'profile',
    text: '以后都用 pnpm',
  })
  assert.equal(entry.text, '好', '不该覆盖正文')
  assert.equal(entry.trace.length, 1)
  assert.match(entry.trace[0].text, /已记住/)
  assert.match(entry.trace[0].text, /pnpm/)
})

test('memory.proposed 挂成候选卡，不自动入库', () => {
  const entry = applyEvent(base, {
    type: 'memory.proposed',
    taskId: 'r1',
    items: [{ text: '用户偏好用 pnpm' }, { text: '回复尽量短' }],
  })
  assert.equal(entry.memoryProposal.items.length, 2)
  assert.equal(entry.memoryProposal.items[0].text, '用户偏好用 pnpm')
  assert.equal(entry.memoryProposal.items[0].state, undefined, '默认是待确认')
})

test('memory.remembered 带被取代的旧说法时，一行里说清', () => {
  const entry = applyEvent(base, {
    type: 'memory.remembered',
    taskId: 'r1',
    kind: 'profile',
    text: '项目改用 npm 管理依赖',
    superseded: '项目用 pnpm 管理依赖',
  })
  assert.match(entry.trace[0].text, /已记住/)
  assert.match(entry.trace[0].text, /旧说法/)
  assert.match(entry.trace[0].text, /pnpm/)
})
