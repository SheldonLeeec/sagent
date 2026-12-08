import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderMinutes, writeMinutes } from '../server/meeting/minutes.ts'
import { pickMeetingBriefs } from '../server/meetingStore.ts'
import { parsePlan } from '../server/meeting/plan.ts'

/**
 * 会议结论回流：纪要要落盘、结论要能被对话查到、结论要能排成画布。
 *
 * 三件事以前全断着：导出是浏览器下载、对话上下文没有会议、会开完只能手工搭流程。
 */

const seats = [
  { id: 'architect', name: '架构师' },
  { id: 'implementer', name: '实现工程师' },
  { id: 'reviewer', name: '评审员' },
]

const lines = [
  { id: 'l1', roleId: 'architect', name: '架构师', round: 1, kind: 'talk', text: '先定契约，不透明 cursor。' },
  { id: 'l2', roleId: 'implementer', name: '实现工程师', round: 2, kind: 'talk', text: '三值逻辑，缺字段不打分。' },
]

test('纪要正文：带议题、类型、轮次与逐条发言', () => {
  const text = renderMinutes({
    meetingId: 'm1',
    topic: '闲鱼雷达的架构',
    kind: 'decision',
    round: 2,
    seats,
    lines,
    result: '契约定稿，先跑单源。',
    workspaceDir: 'D:/x',
    endedAt: new Date('2026-12-08T20:03:00+08:00').getTime(),
  })

  assert.match(text, /^# 会议纪要/)
  assert.match(text, /议题：闲鱼雷达的架构/)
  assert.match(text, /类型：抉择/)
  assert.match(text, /轮次：2/)
  assert.match(text, /架构师（第 1 轮）：先定契约，不透明 cursor。/)
  assert.match(text, /## 结论\n\n契约定稿，先跑单源。/)
})

test('完全访问：纪要写进工作区 docs/，返回相对路径', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-minutes-'))
  try {
    const rel = await writeMinutes({
      meetingId: 'm2',
      /* 议题里带冒号：文件名只取前半段，别把半句话写进路径 */
      topic: '闲鱼雷达：要求随时搜索好物',
      kind: 'decision',
      round: 3,
      seats,
      lines,
      result: '先定契约。',
      workspaceDir: dir,
      fullAccess: true,
      endedAt: new Date('2026-12-08T20:03:00+08:00').getTime(),
    })

    assert.ok(rel, '应该返回路径')
    assert.match(rel, /^docs\/会议纪要-2026-12-08-\d{4}-闲鱼雷达\.md$/)
    const body = await readFile(join(dir, rel), 'utf8')
    assert.match(body, /先定契约。/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('同一分钟两场会：不覆盖上一份', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-minutes2-'))
  try {
    const at = new Date('2026-12-08T20:03:00+08:00').getTime()
    const base = { meetingId: 'm3', topic: '同名', kind: 'decision', round: 1, seats, lines, result: 'A', workspaceDir: dir, fullAccess: true, endedAt: at }
    const first = await writeMinutes(base)
    const second = await writeMinutes({ ...base, meetingId: 'm4', result: 'B' })
    assert.notEqual(first, second)
    assert.match(second, /-2\.md$/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('会议摘要：只取这条对话、已结束、按时间倒序', () => {
  const record = (id, conversationId, endedAt, result = '结论') => ({
    version: 1,
    request: { protocol: 1, meetingId: id, workspaceId: 'ws', topic: `议题 ${id}`, seats: [], providerId: 'p', model: 'm', workspaceDir: '.', origin: { conversationId } },
    status: 'concluded',
    round: 1,
    turns: 3,
    lines: [],
    transcript: [],
    question: null,
    result,
    startedAt: endedAt - 1000,
    endedAt,
  })

  const records = [
    record('old', 'c1', 1000),
    record('new', 'c1', 3000),
    record('other', 'c2', 4000),
    { ...record('running', 'c1', 5000), status: 'running' },
  ]

  const briefs = pickMeetingBriefs(records, 'c1', 2)
  assert.deepEqual(briefs.map((item) => item.meetingId), ['new', 'old'])
  assert.equal(pickMeetingBriefs(records, 'c2').length, 1)
  assert.equal(pickMeetingBriefs(records, '').length, 0)
})

test('画布草案：合法结构通过', () => {
  const plan = parsePlan(JSON.stringify({
    goal: '把雷达做出来',
    blocks: [
      { id: 'b1', kind: 'input', label: '需求' },
      { id: 'b2', kind: 'agent', roleId: 'implementer', label: '写采集器' },
      { id: 'b3', kind: 'review', roleId: 'reviewer', label: '检查契约' },
      { id: 'b4', kind: 'output', label: '交付' },
    ],
    edges: [{ from: 'b1', to: 'b2' }, { from: 'b2', to: 'b3' }, { from: 'b3', to: 'b4' }],
    startId: 'b1',
    rounds: 1,
  }), seats)

  assert.ok(plan)
  assert.equal(plan.blocks.length, 4)
  assert.equal(plan.startId, 'b1')
})

test('画布草案：包在代码围栏里也能解析', () => {
  const body = '```json\n{"goal":"x","blocks":[{"id":"b1","kind":"input","label":"需求"},{"id":"b2","kind":"output","label":"交付"}],"edges":[{"from":"b1","to":"b2"}],"startId":"b1"}\n```'
  assert.ok(parsePlan(body, seats))
})

test('画布草案：编造角色 / 缺交付 / 有环，一律退回', () => {
  const base = {
    goal: 'x',
    blocks: [
      { id: 'b1', kind: 'input', label: '需求' },
      { id: 'b2', kind: 'agent', roleId: 'ghost', label: '写' },
      { id: 'b3', kind: 'output', label: '交付' },
    ],
    edges: [{ from: 'b1', to: 'b2' }, { from: 'b2', to: 'b3' }],
    startId: 'b1',
  }
  /* 角色不在花名册里 */
  assert.equal(parsePlan(JSON.stringify(base), seats), null)

  /* 没有交付节点 */
  assert.equal(parsePlan(JSON.stringify({
    ...base,
    blocks: [{ id: 'b1', kind: 'input', label: '需求' }, { id: 'b2', kind: 'agent', roleId: 'implementer', label: '写' }],
    edges: [{ from: 'b1', to: 'b2' }],
  }), seats), null)

  /* 环 */
  assert.equal(parsePlan(JSON.stringify({
    ...base,
    blocks: [
      { id: 'b1', kind: 'input', label: '需求' },
      { id: 'b2', kind: 'agent', roleId: 'implementer', label: '写' },
      { id: 'b3', kind: 'review', roleId: 'reviewer', label: '查' },
      { id: 'b4', kind: 'output', label: '交付' },
    ],
    edges: [
      { from: 'b1', to: 'b2' }, { from: 'b2', to: 'b3' },
      { from: 'b3', to: 'b4' }, { from: 'b4', to: 'b2' },
    ],
  }), seats), null)
})
