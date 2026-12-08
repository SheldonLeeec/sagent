import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildConcludePrompt, buildHostSystem, buildSeatSystem } from '../server/meeting/prompts.ts'
import { collectWithTools } from '../server/meeting/seatTools.ts'

/**
 * 会议质量三条：
 * 1. 座位能查证（只读工具），查过什么要留下来；
 * 2. 结论砍掉用户明确要求的东西时，必须有「与原要求的差异」；
 * 3. 第一轮先点信息型角色（这条在主持人提示里，顺便断言）。
 */

const seats = [
  { id: 'architect', name: '架构师', brief: '定结构' },
  { id: 'analyst', name: '调研员', brief: '查资料、比方案、给证据链' },
]

test('主持人：把用户原话带进去，并要求砍需求先问', () => {
  const text = buildHostSystem('闲鱼雷达的架构', seats, '', '帮我写个闲鱼雷达，可以接入外部 ai')
  assert.match(text, /用户原话：帮我写个闲鱼雷达，可以接入外部 ai/)
  assert.match(text, /必须用 ask 向用户确认/)
})

test('主持人：第一轮先点信息型角色', () => {
  const text = buildHostSystem('要不要拆包', seats, '')
  assert.match(text, /第一轮（还没人发过言）如果是 decision \/ planning \/ review/)
  assert.match(text, /先点信息型角色/)
})

test('座位：明确告诉它能查什么、查完要写查证', () => {
  const text = buildSeatSystem(seats[1], '闲鱼接口能不能拿到字段', '', 'decision')
  assert.match(text, /read_file \/ list_dir \/ glob \/ grep/)
  assert.match(text, /web_fetch/)
  assert.match(text, /查证：/)
  assert.match(text, /没查就不要把推测说成事实/)
})

test('结论：砍掉用户要求时必须单列差异', () => {
  const text = buildConcludePrompt('闲鱼雷达', 'decision', '要能接入外部 ai')
  assert.match(text, /用户原话：要能接入外部 ai/)
  assert.match(text, /与原要求的差异/)
})

test('座位查证：调了 read_file，证据记下来，发言用最后一轮', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-seat-'))
  try {
    await writeFile(join(dir, 'facts.txt'), '答案字段叫 itemId，价格单位是分。', 'utf8')

    const seenTools = []
    const client = {
      async *stream(request) {
        seenTools.push((request.tools ?? []).map((tool) => tool.name))
        const hasTool = request.messages.some((message) => message.role === 'tool')
        if (!hasTool) {
          yield { type: 'text', text: '我先查一下字段。' }
          yield { type: 'tool_call', index: 0, id: 'c1', name: 'read_file', argsDelta: JSON.stringify({ path: 'facts.txt' }) }
          yield { type: 'done', reason: 'tool_calls' }
          return
        }
        yield { type: 'text', text: '查到了：字段是 itemId，价格单位是分。' }
        yield { type: 'usage', inputTokens: 5, outputTokens: 7 }
        yield { type: 'done', reason: 'stop' }
      },
    }

    const said = await collectWithTools({
      client,
      provider: { id: 'p', name: 'p', baseUrl: 'https://e.com', models: ['m'], defaultModel: 'm' },
      apiKey: 'k',
      model: 'm',
      messages: [{ role: 'user', content: '接口能拿到哪些字段？' }],
      workspaceDir: dir,
      meetingId: 'm1',
      signal: new AbortController().signal,
      temperature: 0.4,
    })

    assert.match(said.text, /字段是 itemId/)
    assert.deepEqual(said.evidence.map((item) => item.tool), ['read_file'])
    assert.equal(said.evidence[0].ok, true)
    assert.equal(said.tokens, 12)

    /* 只给只读工具：写文件、跑命令绝不能出现在会议里 */
    const offered = new Set(seenTools.flat())
    assert.ok(offered.has('read_file'))
    assert.ok(!offered.has('write_file'))
    assert.ok(!offered.has('edit_file'))
    assert.ok(!offered.has('run_command'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('座位查证失败：仍能发言，只是没有证据', async () => {
  const client = {
    async *stream(request) {
      const hasTool = request.messages.some((message) => message.role === 'tool')
      if (!hasTool) {
        yield { type: 'tool_call', index: 0, id: 'c1', name: 'read_file', argsDelta: JSON.stringify({ path: '不存在.txt' }) }
        yield { type: 'done', reason: 'tool_calls' }
        return
      }
      yield { type: 'text', text: '文件读不到，我按已有知识判断。' }
      yield { type: 'done', reason: 'stop' }
    },
  }

  const said = await collectWithTools({
    client,
    provider: { id: 'p', name: 'p', baseUrl: 'https://e.com', models: ['m'], defaultModel: 'm' },
    apiKey: 'k',
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    workspaceDir: tmpdir(),
    meetingId: 'm2',
    signal: new AbortController().signal,
    temperature: 0.4,
  })

  assert.match(said.text, /已有知识/)
  assert.equal(said.evidence.length, 1)
  assert.equal(said.evidence[0].ok, false)
})
