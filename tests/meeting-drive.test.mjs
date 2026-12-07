import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMeetingRegistry, driveMeeting } from '../server/meeting/index.ts'

/**
 * 会议状态机的集成测试：用假模型驱动完整一场会。
 *
 * 真模型测的是「说得对不对」，这里测的是「调度对不对」——
 * 串行、提问挂起、一次性消费、上限收敛、取消保留内容。
 * 这些都不该依赖网络和模型的心情。
 */

const provider = { id: 'fake', name: '假模型', baseUrl: 'https://example.com', models: ['m'], defaultModel: 'm' }

/** 按调用顺序回放的假客户端：每次 stream 取脚本里的下一条 */
function fakeClient(script, stepMs = 0) {
  let index = 0
  let calls = 0
  const seen = []
  return {
    get calls() { return calls },
    /** 每次调用收到的 messages，用来断言提示词里到底给了什么 */
    get seen() { return seen },
    async *stream(request) {
      const item = script[Math.min(index, script.length - 1)]
      index += 1
      calls += 1
      seen.push(request.messages)
      /* 给取消留出插队的机会；真模型本来就有几秒延迟 */
      if (stepMs) await new Promise((resolve) => setTimeout(resolve, stepMs))
      if (request.signal?.aborted) throw new Error('已取消')
      /* 切成小块，验证流式增量事件也照常发 */
      for (const piece of String(item).match(/.{1,12}/gs) ?? []) {
        yield { type: 'text', text: piece }
      }
      yield { type: 'usage', inputTokens: 12, outputTokens: 34 }
      yield { type: 'done', reason: 'stop' }
    },
  }
}

const decision = (patch) => JSON.stringify({
  converged: false, next: null, instruction: '', reason: '', missing: [], ask: null, ...patch,
})

function makeMeeting(registry, overrides = {}) {
  const request = {
    protocol: 1,
    meetingId: 'm-test',
    workspaceId: 'ws',
    topic: '第一版会议室做到什么程度',
    seats: [
      { id: 'architect', name: '架构师', brief: '判断工程落地' },
      { id: 'implementer', name: '实现工程师', brief: '动手改代码' },
      { id: 'reviewer', name: '评审员', brief: '只看风险' },
    ],
    providerId: 'fake',
    model: 'm',
    workspaceDir: 'D:/__no_such_dir__',
    maxTurns: 4,
    ...overrides,
  }
  registry.create(request)
  return request
}

const until = async (predicate, timeoutMs = 3000) => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('等待超时')
}

test('串行推进：按主持人指定的顺序逐个发言，最后收敛', async () => {
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry)
  const client = fakeClient([
    decision({ next: 'architect', instruction: '给判断', reason: '先要边界' }),
    '架构师：先定契约。',
    decision({ next: 'implementer', instruction: '说落地', reason: '需要实现视角' }),
    '实现者：先落 streamMeeting 桩。',
    decision({ next: 'reviewer', instruction: '查风险', reason: '动手前钉风险' }),
    '评审员：契约没定形状就动手会返工。',
    decision({ converged: true, reason: '三条论据都齐了' }),
    '结论：先定契约，再落桩，最后接界面。',
  ])

  await driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client })

  const snapshot = registry.snapshot(request.meetingId)
  assert.equal(snapshot.status, 'concluded')
  assert.equal(snapshot.turns, 3)
  assert.equal(snapshot.result, '结论：先定契约，再落桩，最后接界面。')

  const talks = snapshot.lines.filter((line) => line.kind === 'talk' && line.roleId !== 'host')
  assert.deepEqual(talks.map((line) => line.roleId), ['architect', 'implementer', 'reviewer'])

  const spoke = snapshot.lines.filter((line) => line.kind === 'talk' && line.roleId !== 'host')
  assert.equal(spoke[0].round, 1)
  assert.equal(spoke[2].round, 3)
})

test('发言带成本：seat.spoke 事件里有 tokens 与耗时', async () => {
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry)
  const frames = []
  const client = fakeClient([
    decision({ next: 'architect' }),
    '架构师：一句话。',
    decision({ converged: true }),
    '结论。',
  ])

  registry.create(request)
  const unsubscribe = registry.subscribe(request.meetingId, 0, (frame) => frames.push(frame))
  await driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client })
  unsubscribe()

  const spoke = frames.map((frame) => frame.event).find((event) => event.type === 'seat.spoke')
  assert.ok(spoke)
  assert.equal(spoke.spend.tokens, 46)
  assert.equal(typeof spoke.spend.ms, 'number')
})

test('提问：状态转 waiting_input，回答后继续，重复回答被拒', async () => {
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry)
  const client = fakeClient([
    decision({ next: 'architect', instruction: '先给判断' }),
    '架构师：两个方案各有取舍。',
    decision({ ask: { text: '先保交付还是先保扩展？', options: ['保交付', '保扩展'] } }),
    /* 回答之后主持人才会继续 */
    decision({ converged: true, reason: '用户已拍板' }),
    '结论：按你选的路线排。',
  ])

  const driving = driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client })

  await until(() => registry.snapshot(request.meetingId).status === 'waiting_input')
  const waiting = registry.snapshot(request.meetingId)
  assert.equal(waiting.question.text, '先保交付还是先保扩展？')
  assert.equal(waiting.question.options.length, 2)
  /* 挂起时不该有结论 */
  assert.equal(waiting.result, null)

  assert.equal(registry.answer(request.meetingId, '保交付'), true)
  /* 一次性消费：同一个回答再提交一次不会让会议继续两次 */
  assert.equal(registry.answer(request.meetingId, '保交付'), false)

  await driving
  const done = registry.snapshot(request.meetingId)
  assert.equal(done.status, 'concluded')
  assert.equal(done.question, null)
  assert.ok(done.lines.some((line) => line.kind === 'answer' && line.text === '保交付'))
})

test('发言上限：到顶强制收敛，且不再多问一次主持人', async () => {
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry, { maxTurns: 2 })
  const client = fakeClient([
    decision({ next: 'architect' }),
    '架构师：A。',
    decision({ next: 'implementer' }),
    '实现者：B。',
    /* 到这里就该被上限截住，下面这条只给结论用 */
    '结论：到此为止。',
  ])

  await driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client })

  const snapshot = registry.snapshot(request.meetingId)
  assert.equal(snapshot.status, 'concluded')
  assert.equal(snapshot.turns, 2)
  /* 开场判断 + 第 1 次发言 + 判断 + 第 2 次发言 + 结论 = 5 次。
     到顶后不再问主持人，所以不是 6 次。 */
  assert.equal(client.calls, 5)
})

test('主持人连续点同一人时改派，避免重复劳动', async () => {
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry)
  const client = fakeClient([
    decision({ next: 'architect' }),
    '架构师：第一版边界。',
    /* 主持人第二次又点架构师 —— AutoGen 的 allow_repeated_speaker 默认就是禁止的 */
    decision({ next: 'architect' }),
    '实现工程师：我来补充落地。',
    decision({ converged: true }),
    '结论。',
  ])

  await driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client })

  const snapshot = registry.snapshot(request.meetingId)
  const talks = snapshot.lines.filter((line) => line.kind === 'talk' && line.roleId !== 'host')
  assert.equal(talks.length, 2)
  assert.notEqual(talks[1].roleId, talks[0].roleId, '第二个人不能和第一个相同')
})

test('开场独立作答：每个座位第一次发言都看不到别人，第二次才看得到', async () => {
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry, { maxTurns: 4 })
  const client = fakeClient([
    decision({ next: 'architect' }),
    '架构师：先定契约。',
    decision({ next: 'implementer' }),
    '实现者：补落地。',
    decision({ next: 'reviewer' }),
    '评审员：先说风险。',
    /* 第四位：架构师第二次说话，这次该看到前面三个人 */
    decision({ next: 'architect' }),
    '架构师：综合三条，我改一下顺序。',
    decision({ converged: true }),
    '结论。',
  ])

  const frames = []
  registry.create(request)
  const unsubscribe = registry.subscribe(request.meetingId, 0, (frame) => frames.push(frame))
  await driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client })
  unsubscribe()

  const userPrompt = (index) => client.seen[index].find((message) => message.role === 'user').content

  /* 第 1、3、5 次调用是三次首秀发言，都该是独立判断 */
  for (const index of [1, 3, 5]) {
    assert.match(userPrompt(index), /独立判断/, `第 ${index} 次调用应是独立判断`)
    assert.equal(userPrompt(index).includes('此前发言'), false)
  }

  /* 第 7 次是架构师第二次发言：看得到前三条 */
  const later = userPrompt(7)
  assert.match(later, /此前发言/)
  assert.match(later, /先定契约/)
  assert.match(later, /补落地/)

  const thinking = frames.map((frame) => frame.event).filter((event) => event.type === 'seat.thinking')
  assert.deepEqual(thinking.map((event) => event.independent), [true, true, true, false])
})

test('token 预算用尽就收敛，不再继续烧', async () => {
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry, { maxTurns: 6, budget: { maxTokens: 10_000 } })
  /* 每次调用 46 tokens，200 次调用才到 1 万，所以这里直接把 usage 放大 */
  const big = {
    async *stream() {
      yield { type: 'text', text: JSON.stringify({ converged: false, next: 'architect', instruction: '继续' }) }
      yield { type: 'usage', inputTokens: 9000, outputTokens: 1000 }
      yield { type: 'done', reason: 'stop' }
    },
  }

  await driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client: big })

  const snapshot = registry.snapshot(request.meetingId)
  assert.equal(snapshot.status, 'concluded')
  /* 第一次判断就超预算，一次发言都不该有 */
  assert.equal(snapshot.turns, 0)
})

test('终态必须发到事件流上，而不是只写进快照', async () => {
  /* 踩过的坑：先 finish 再 emit，emit 被终态检查丢弃，
     快照是 concluded，界面却永远收不到结论，一直转圈 */
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry)
  const frames = []
  const client = fakeClient([
    decision({ next: 'architect' }),
    '架构师：一句话。',
    decision({ converged: true }),
    '结论正文。',
  ])

  registry.create(request)
  const unsubscribe = registry.subscribe(request.meetingId, 0, (frame) => frames.push(frame))
  await driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client })
  unsubscribe()

  const types = frames.map((frame) => frame.event.type)
  assert.ok(types.includes('meeting.concluded'), '事件流里必须有 meeting.concluded')
  /* 终态必须是最后一条，之后不再有新事件 */
  assert.equal(types[types.length - 1], 'meeting.concluded')
  assert.equal(frames[frames.length - 1].event.summary, '结论正文。')
})

test('取消：保留已发言内容，终态是 cancelled', async () => {
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry)
  const client = fakeClient([
    decision({ next: 'architect' }),
    '架构师：先定契约。',
    decision({ next: 'implementer' }),
    '实现者：我去改代码。',
    decision({ converged: true }),
    '结论。',
  ], 30)

  const driving = driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client })
  await until(() => registry.snapshot(request.meetingId).lines.some((line) => line.roleId === 'architect'))

  registry.cancel(request.meetingId)
  await driving

  const snapshot = registry.snapshot(request.meetingId)
  assert.equal(snapshot.status, 'cancelled')
  assert.ok(snapshot.lines.some((line) => line.roleId === 'architect'))
  /* 取消后不该再出现结论 */
  assert.equal(snapshot.result.includes('结论。'), false)
})

test('主持人给出不存在的角色：退回还没发言的人，不空转', async () => {
  const registry = createMeetingRegistry()
  const request = makeMeeting(registry)
  const client = fakeClient([
    decision({ next: 'cto', instruction: '拍板' }),
    '架构师：先给一版边界。',
    decision({ converged: true }),
    '结论。',
  ])

  await driveMeeting({ registry, meetingId: request.meetingId, provider, apiKey: 'k', client })

  const snapshot = registry.snapshot(request.meetingId)
  assert.equal(snapshot.turns, 1)
  assert.equal(snapshot.lines.find((line) => line.kind === 'talk' && line.roleId !== 'host').roleId, 'architect')
})
