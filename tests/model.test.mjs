/**
 * 模型流解析断言：不联网，只验「SSE 负载 → ModelChunk」这一层。
 * 这层错了，界面就会把工具调用显示成一段乱码。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseSseLines, translate } from '../server/model.ts'

const line = (payload) => `data: ${JSON.stringify(payload)}`

test('文本增量逐字解析', () => {
  const chunks = translate(JSON.stringify({ choices: [{ delta: { content: '你' } }] }))
  assert.deepEqual(chunks, [{ type: 'text', text: '你' }])
})

test('工具调用按 index 分片下发', () => {
  const chunks = translate(JSON.stringify({
    choices: [{
      delta: {
        tool_calls: [
          { index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":' } },
          { index: 1, id: 'call_2', function: { name: 'grep', arguments: '{"q":' } },
        ],
      },
    }],
  }))

  assert.equal(chunks.length, 2)
  assert.equal(chunks[0].index, 0)
  assert.equal(chunks[0].name, 'read_file')
  assert.equal(chunks[1].index, 1)
})

test('usage 与结束原因都能识别', () => {
  const usage = translate(JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 34 } }))
  assert.deepEqual(usage, [{ type: 'usage', inputTokens: 12, outputTokens: 34 }])

  const done = translate(JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }))
  assert.deepEqual(done, [{ type: 'done', reason: 'tool_calls' }])
})

test('坏 JSON 不抛错，返回空', () => {
  assert.deepEqual(translate('{ 这不是 json'), [])
})

test('SSE 切行：跳过 [DONE] 与空行', () => {
  const text = [
    line({ choices: [{ delta: { content: 'a' } }] }),
    '',
    'data: [DONE]',
    ': keep-alive',
    line({ choices: [{ delta: { content: 'b' } }] }),
  ].join('\n')

  const payloads = parseSseLines(text)
  assert.equal(payloads.length, 2)
  assert.equal(JSON.parse(payloads[0]).choices[0].delta.content, 'a')
  assert.equal(JSON.parse(payloads[1]).choices[0].delta.content, 'b')
})

test('思维链不进正文：reasoning_content 被丢掉', () => {
  /* 推理模型会先吐一段 reasoning_content，它不是给用户看的，也不该进上下文 */
  const onlyReasoning = translate(JSON.stringify({ choices: [{ delta: { reasoning_content: '先想一下：用户要的是端口' } }] }))
  assert.deepEqual(onlyReasoning, [])

  const both = translate(JSON.stringify({ choices: [{ delta: { reasoning_content: '想完了', content: '改好了' } }] }))
  assert.deepEqual(both, [{ type: 'text', text: '改好了' }])
})
