/**
 * 交付前自查：只验「解析得稳、不该调的时候不调」。
 *
 * 查得准不准是模型的事，这里管的是别把它的输出读错 ——
 * 读错一次要么白回灌一段废话，要么把真问题丢掉。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reviewAnswer } from '../server/selfReview.ts'

const provider = { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-chat'], defaultModel: 'deepseek-chat' }

const client = (text) => ({
  async *stream() {
    yield { type: 'text', text }
    yield { type: 'done', reason: 'stop' }
  },
})

const ask = (text, answer = '改好了，已确认没问题。') => reviewAnswer({
  client: client(text),
  provider,
  apiKey: 'sk-test',
  model: 'deepseek-chat',
  goal: '把端口改成 3000',
  answer,
  actions: ['edit_file src/config.js'],
})

test('标准 JSON：读出问题列表', async () => {
  const issues = await ask('{"issues":["说「已确认」但没有跑过任何命令","漏了用户要求的「顺手更新文档」"]}')
  assert.equal(issues.length, 2)
  assert.match(issues[0], /已确认/)
})

test('包了 ```json 也能读', async () => {
  const issues = await ask('```json\n{"issues":["回答没说清改了哪一行"]}\n```')
  assert.deepEqual(issues, ['回答没说清改了哪一行'])
})

test('空列表、坏 JSON、纯文本：一律当作没问题，不炸', async () => {
  assert.deepEqual(await ask('{"issues":[]}'), [])
  assert.deepEqual(await ask('我觉得挺好的'), [])
  assert.deepEqual(await ask('{"issues":'), [])
})

test('太短或太长的条目丢掉，最多留 3 条', async () => {
  const long = '很长'.repeat(40)
  const issues = await ask(JSON.stringify({
    issues: ['短', '这条是有效的问题', long, '第二条有效的问题', '第三条有效的问题', '第四条有效的问题'],
  }))
  assert.deepEqual(issues, ['这条是有效的问题', '第二条有效的问题', '第三条有效的问题'])
})

test('回答是空的就不调模型（没东西可查）', async () => {
  let called = false
  const issues = await reviewAnswer({
    client: { async *stream() { called = true; yield { type: 'done', reason: 'stop' } } },
    provider,
    apiKey: 'sk-test',
    model: 'deepseek-chat',
    goal: '改端口',
    answer: '   ',
    actions: [],
  })
  assert.deepEqual(issues, [])
  assert.equal(called, false)
})
