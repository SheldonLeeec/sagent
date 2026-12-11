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

/* ── 多轮重写：过渡话不该留在正文 ── */

import { settleEntry } from '../src/runtime/project.ts'

const replyEntry = (parts) => ({ id: 'e', kind: 'reply', title: '实现工程师', text: '', parts })

test('被打回重写后，早于最终答案的过程话进折叠区（2026-12-11 实测：正文区混入「你说得对，两处都需要处理」）', () => {
  const before = [
    { kind: 'text', id: 't0', text: '为了讲得准确，我先查看工作区里的原始素材清单。', round: 0, retracted: true },
    { kind: 'tool', id: 'c1' },
    { kind: 'text', id: 't1', text: '你说得对，两处都需要处理。', round: 1 },
    { kind: 'tool', id: 'c2' },
    { kind: 'text', id: 't2', text: '维基百科超时了。改用 NASA 官方来源。', round: 2 },
    { kind: 'tool', id: 'c3' },
    { kind: 'text', id: 't3', text: '最后要核实三个数字。', round: 3 },
  ]
  const settled = settleEntry(replyEntry(before), '查完了。订正表……')
  const { content, process } = splitParts(settled.parts)

  assert.equal(content.length, 0, '正文区不该有过程话术')
  assert.equal(settled.text, '查完了。订正表……', '结论由服务端的 summary 定案')
  assert.ok(
    process.some((part) => part.kind === 'text' && part.superseded),
    '过渡话应标成已替代',
  )
  assert.ok(process.some((part) => part.kind === 'text' && part.retracted))
})

test('没被打回的多轮：中间轮次的正文仍然是成果，保持常显', () => {
  const before = [
    { kind: 'text', id: 't0', text: '第一步先盘点素材，已经列成清单。', round: 0 },
    { kind: 'tool', id: 'c1' },
    { kind: 'text', id: 't1', text: '第二步做图，四张都取到了。', round: 1 },
    { kind: 'tool', id: 'c2' },
    { kind: 'text', id: 't2', text: '第三步收口。', round: 2 },
  ]
  const settled = settleEntry(replyEntry(before), '最终结论。')
  const { content } = splitParts(settled.parts)

  assert.equal(content.length, 2, '前两轮的正文应当常显')
  assert.ok(content.every((part) => !part.superseded))
})

test('被打回的草稿不进 entry.text（运行中也不该把旧答案混进正文）', () => {
  const entry = replyEntry([
    { kind: 'text', id: 'a', text: '旧的错答案', round: 0, retracted: true },
    { kind: 'text', id: 'b', text: '新的答案', round: 1 },
  ])
  /* textOf 在 text.delta 时更新 entry.text */
  const { content } = splitParts(entry.parts)
  assert.deepEqual(content.map((part) => part.id), ['b'])
})

/* ── 产物不随文字撤回 ── */

const ART = ':::artifact {"id":"eclipse-geometry","title":"月食几何","kind":"html"}\n<div>canvas</div>\n:::'

test('被 claim 拦截时，段落里的产物留下、文字折叠（2026-12-11：月食交互模型被藏进「已完成」）', async () => {
  const { applyEvent } = await import('../src/runtime/project.ts')
  let entry = replyEntry([])
  entry = applyEvent(entry, { type: 'text.delta', taskId: 'r', text: `这是模型本身。\n\n${ART}\n\n拖动看结果。`, round: 0 })
  entry = applyEvent(entry, { type: 'text.retract', taskId: 'r', round: 0 })

  const { content, process } = splitParts(entry.parts ?? [])
  assert.ok(content.some((part) => String(part.text).includes('eclipse-geometry')), '产物必须留在正文')
  assert.ok(!content.some((part) => String(part.text).includes('拖动看结果')), '文字该折叠')
  assert.ok(process.every((part) => part.kind === 'text' && part.retracted))
})

test('没含产物的段落，撤回行为不变（整段折叠）', async () => {
  const { applyEvent } = await import('../src/runtime/project.ts')
  let entry = replyEntry([])
  entry = applyEvent(entry, { type: 'text.delta', taskId: 'r', text: '纯文字草稿', round: 0 })
  entry = applyEvent(entry, { type: 'text.retract', taskId: 'r', round: 0 })

  const { content, process } = splitParts(entry.parts ?? [])
  assert.equal(content.length, 0)
  assert.deepEqual(process.map((part) => part.kind), ['text'])
})

test('定案时，早轮次里的产物不会被当成过渡话折掉', () => {
  const before = [
    { kind: 'text', id: 'a', text: `先给一版。\n\n${ART}\n\n以上。`, round: 0, retracted: true },
    { kind: 'text', id: 'b', text: '这是模型本身。', round: 1 },
    { kind: 'text', id: 'c', text: '最终答案', round: 2 },
  ]
  const settled = settleEntry(replyEntry(before), '最终答案')
  const { content } = splitParts(settled.parts)

  assert.ok(!content.some((part) => String(part.text).includes('这是模型本身')), '过渡话该折叠')
  /* 产物原本在被打回的那段里 —— 它不该跟着消失，也不该被标成过渡话 */
  const all = settled.parts ?? []
  const withArtifact = all.filter((part) => String(part.text ?? '').includes('eclipse-geometry'))
  assert.ok(withArtifact.length > 0, '产物不该消失')
  assert.ok(withArtifact.every((part) => !part.superseded && !part.retracted), '产物不该被折叠')
})
