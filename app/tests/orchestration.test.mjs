import assert from 'node:assert/strict'
import test from 'node:test'
import { holdMeeting } from '../src/meeting.ts'
import { defaultRoles } from '../src/model.ts'
import { exampleGraph, flowLayers, runFlow } from '../src/workflow.ts'

const [host, product, engineer, reviewer] = defaultRoles

test('meeting distributes prior statements to later speakers and lets early speakers respond', async () => {
  const events = []
  const calls = []
  let judgments = 0
  const result = await holdMeeting({
    topic: '可选方案', host, participants: [product, engineer], rounds: 3,
    emit: (event) => events.push(event),
    ask: async (role, [system, user]) => {
      calls.push({ role: role.id, instructions: system.content, history: user.content })
      if (system.content.includes('字段 summary')) {
        judgments++
        return JSON.stringify({ summary: '本轮小结', resolved: judgments === 2, nextAgenda: '复核分歧' })
      }
      if (system.content.includes('撰写一份独立')) return '# 会议结果'
      return role.id === 'engineer' ? '工程意见' : role.id === 'product' ? '产品意见' : '初始议程'
    },
  })
  assert.equal(result.resolved, true)
  assert.equal(judgments, 2)
  assert.match(calls.find((call) => call.role === 'engineer').history, /产品意见/)
  assert.match(calls.find((call) => call.role === 'product' && call.instructions.includes('回应环节')).history, /工程意见/)
  assert.equal(events.find((entry) => entry.kind === 'agenda' && entry.round === 2).text, '复核分歧')
  assert.equal(events.at(-1).kind, 'result')
})

test('meeting keeps a round-limited result unresolved', async () => {
  const result = await holdMeeting({
    topic: '待确认', host, participants: [product], rounds: 1, emit: () => {},
    ask: async (_, [system]) => system.content.includes('字段 summary')
      ? '{"summary":"还有问题","resolved":false,"nextAgenda":"继续讨论"}'
      : '最终纪要',
  })
  assert.equal(result.resolved, false)
})

test('flow waits for both reviewers, retries a failed task, then delivers after every task', async () => {
  const graph = exampleGraph()
  const events = []
  const workers = []
  const checks = []
  let accepting = 0
  await runFlow({
    graph, goal: '交付两个功能', roles: defaultRoles, host, participants: [product, engineer, reviewer], rounds: 1,
    emit: (event) => events.push(event),
    ask: async (role, [system, user], _execute, scope) => {
      if (scope === 'brief') return '需求规格'
      if (scope === 'plan') return '[{"title":"任务 A","details":"验收 A"},{"title":"任务 B","details":"验收 B"}]'
      if (scope === 'work') {
        workers.push(user.content)
        return '执行产出'
      }
      if (scope === 'review') {
        const passed = !(workers.length === 1 && role.id === reviewer.id)
        checks.push([role.id, passed])
        assert.match(user.content, /执行产出/)
        return JSON.stringify({ passed, report: passed ? '审核通过' : '补齐边界检查' })
      }
      if (scope === 'accept') {
        accepting++
        assert.match(user.content, /会议纪要/)
        return '{"passed":true,"report":"验收成果"}'
      }
      if (scope === 'final') {
        assert.equal(accepting, 2)
        assert.match(user.content, /任务 A/)
        assert.match(user.content, /任务 B/)
        return '{"passed":true,"report":"总交付"}'
      }
      if (system.content.includes('字段 summary')) return '{"summary":"通过","resolved":true,"nextAgenda":""}'
      if (system.content.includes('撰写一份独立')) return '会议纪要'
      return '会议意见'
    },
  })
  assert.equal(checks.length, 6)
  assert.equal(workers.length, 3)
  assert.match(workers[1], /补齐边界检查/)
  assert.match(workers[2], /当前任务：任务 B/)
  assert.equal(events.at(-1).kind, 'result')
  assert.match(events.at(-1).text, /总交付/)
})

test('invalid workflow cycles are detected before dispatch', () => {
  const graph = exampleGraph()
  graph.edges.push({ id: 'cycle', source: 'accept', target: 'work' })
  assert.throws(() => flowLayers(graph), /循环/)
})

test('speakers recognize their own seat and use distinct character and skills in each round', async () => {
  const host = { ...defaultRoles[0], name: '李知晓' }
  const named = { ...engineer, name: '盛天琪', description: '直率，先说结论；擅长从监控证据判断故障范围' }
  const peer = { ...product, name: '凑热闹者', description: '爱玩笑，语气轻松；擅长提炼用户顾虑' }
  const events = []
  const calls = []
  const result = await holdMeeting({
    topic: '盛天琪的发布决定是否有充分依据？', host, participants: [peer, named], rounds: 4,
    emit: (entry) => events.push(entry),
    ask: async (role, [system, user]) => {
      calls.push({ id: role.id, instructions: system.content, history: user.content })
      if (system.content.includes('字段 summary')) {
        return '{"summary":"需要用户补充告警与发布记录","resolved":false,"needsUserInput":true,"nextAgenda":""}'
      }
      return role.id === named.id ? '我先看监控。' : '请补充发布日志。'
    },
  })
  const heard = calls.filter((call) => call.id === named.id)
  assert.equal(heard.length, 2)
  for (const call of heard) {
    assert.match(call.instructions, /你在这场会议中的身份就是「盛天琪」/)
    assert.match(call.instructions, /"name":"盛天琪","id":"engineer","duty":"与会者","self":true/)
    assert.match(call.instructions, /"name":"盛天琪","seats":\["engineer"\]/)
    assert.match(call.instructions, /直率，先说结论/)
    assert.match(call.instructions, /从监控证据判断故障范围/)
    assert.match(call.instructions, /第一人称/)
  }
  assert.match(heard[1].history, /【我此前的发言】第 1 轮 · 盛天琪/)
  assert.match(heard[1].history, /【其他席位】第 1 轮 · 凑热闹者/)
  const hostTurn = calls[0].instructions
  assert.match(hostTurn, /你在这场会议中的身份就是「李知晓」/)
  assert.match(hostTurn, /"name":"盛天琪","id":"engineer","duty":"与会者","self":false/)
  assert.match(calls.find((call) => call.id === peer.id).instructions, /爱玩笑，语气轻松/)
  assert.equal(result.resolved, false)
  assert.equal(events.at(-1).title, '会议纪要 · 待用户补充')
  assert.equal(events.filter((event) => event.kind === 'agenda').length, 1)
})

test('a workflow meeting that needs user facts stops before the next node', async () => {
  const events = []
  const scopes = []
  await assert.rejects(runFlow({
    graph: exampleGraph(), goal: '决定是否发布', roles: defaultRoles, host,
    participants: [product], rounds: 4, emit: (entry) => events.push(entry),
    ask: async (_, [system], _execute, scope) => {
      scopes.push(scope)
      if (system.content.includes('字段 summary')) {
        return '{"summary":"需要用户提供监控记录","resolved":false,"needsUserInput":true}'
      }
      return '需要用户提供监控记录'
    },
  }), /需要用户补充信息/)
  assert.ok(!scopes.includes('plan'))
  assert.equal(events.at(-1).title, '会议纪要 · 待用户补充')
})
