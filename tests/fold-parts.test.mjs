/**
 * 折叠规则：正文常显，折叠区只放工具、系统提示和被打回的草稿。
 *
 * 这条用例的正文取自真实的失败交付（2026-12-11）：一篇三千字、带表格的论证，
 * 只因为里面有句「上一轮我给出的三个数字」，就被旧的长度+关键词判据整段折进
 * 「已完成」，用户要看的结论恰好藏在折叠里。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { splitParts } from '../src/runtime/project.ts'

const longArgument = `${'苏联用无人采样证明了路径可行——Luna 16 返回 101 克。'.repeat(60)}\n\n上一轮我给出的三个数字，本轮未核实。`

test('长论证即使含「上一轮我」也留在正文，不折进过程区', () => {
  const parts = [
    { kind: 'text', id: 't1', text: longArgument, round: 0 },
    { kind: 'tool', id: 'c1' },
    { kind: 'answer', id: 't1', text: '结论在此。' },
  ]
  const { content, process } = splitParts(parts)
  assert.equal(content.length, 1, '正文应当常显')
  assert.match(content[0].text, /上一轮我/)
  assert.deepEqual(process.map((part) => part.kind), ['tool'])
})

test('被打回的草稿仍进折叠区，工具与系统提示照旧', () => {
  const parts = [
    { kind: 'text', id: 'a', text: '这是一稿被判定为编造的回答', round: 0, retracted: true },
    { kind: 'note', id: 'n', text: '压缩上下文，丢弃 52 条' },
    { kind: 'tool', id: 'c' },
    { kind: 'text', id: 'b', text: '这是真正的结论草稿', round: 1 },
    { kind: 'answer', id: 'b', text: '这是真正的结论草稿' },
  ]
  const { content, process } = splitParts(parts)
  assert.deepEqual(content.map((part) => part.id), ['b'])
  assert.deepEqual(process.map((part) => part.kind), ['text', 'note', 'tool'])
})
