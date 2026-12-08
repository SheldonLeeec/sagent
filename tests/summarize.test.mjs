import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeTurns, summaryPrompt } from '../server/summarize.ts'

/** 摘要压缩：保留目标/决定/文件/待办，调用失败要退回空串（调用方据此退回直接丢） */

const provider = { id: 'fake', name: '假模型', baseUrl: 'https://e.com', models: ['m'], defaultModel: 'm' }

test('摘要提示词要点名保留什么', () => {
  const prompt = summaryPrompt([
    { role: 'user', text: '记住：不要动 src/legacy' },
    { role: 'assistant', text: '好，我只改 src/new' },
  ])
  assert.match(prompt, /用户：记住：不要动 src\/legacy/)
  assert.match(prompt, /助手：好，我只改 src\/new/)
})

test('摘要调用：把模型输出裁到合理长度', async () => {
  const client = {
    async *stream() {
      yield { type: 'text', text: '  用户要把 store 迁到 SQLite；已定先写 db.js；未完成：迁移测试。  ' }
      yield { type: 'usage', inputTokens: 10, outputTokens: 20 }
      yield { type: 'done', reason: 'stop' }
    },
  }
  const text = await summarizeTurns({ turns: [{ role: 'user', text: 'x' }], client, provider, apiKey: 'k', model: 'm' })
  assert.equal(text, '用户要把 store 迁到 SQLite；已定先写 db.js；未完成：迁移测试。')
})

test('摘要失败：返回空串，不抛错', async () => {
  const client = { async *stream() { throw new Error('boom') } }
  const text = await summarizeTurns({ turns: [{ role: 'user', text: 'x' }], client, provider, apiKey: 'k', model: 'm' })
  assert.equal(text, '')
})

test('没有可压缩的内容：直接返回空', async () => {
  const text = await summarizeTurns({ turns: [], client: { async *stream() { yield { type: 'done', reason: 'stop' } } }, provider, apiKey: 'k', model: 'm' })
  assert.equal(text, '')
})
