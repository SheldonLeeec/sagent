/**
 * 产物围栏契约的断言。
 *
 * 这一层的意义是「别让一块坏配置把整段回答变成代码块」。所以测试的重点不是
 * 「合法输入能过」，而是「各种不合法输入分别怎么被救回来」。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArtifact, uniqueId } from '../src/artifactSpec.ts'

const block = (meta, body) => (body === undefined ? JSON.stringify(meta) : `${JSON.stringify(meta)}\n${body}`)

test('完整合法：字段原样带出', () => {
  const result = parseArtifact(block(
    { id: 'apollo-flow', title: '阿波罗任务剖面', kind: 'svg', height: 460, params: { leg: 6 } },
    '<svg viewBox="0 0 900 500"><circle cx="10" cy="10" r="5"/></svg>',
  ))
  assert.equal(result.ok, true)
  assert.equal(result.spec.id, 'apollo-flow')
  assert.equal(result.spec.title, '阿波罗任务剖面')
  assert.equal(result.spec.kind, 'svg')
  assert.equal(result.spec.height, 460)
  assert.deepEqual(result.spec.params, { leg: 6 })
  assert.deepEqual(result.spec.warnings, [])
})

test('缺 kind：按正文推断成 svg', () => {
  const result = parseArtifact(block({ id: 'a', title: 'A' }, '<svg viewBox="0 0 10 10"></svg>'))
  assert.equal(result.ok, true)
  assert.equal(result.spec.kind, 'svg')
})

test('缺 kind：有表单控件就推断成 form', () => {
  const result = parseArtifact(block({ id: 'a', title: 'A' }, '<form><input name="x"></form>'))
  assert.equal(result.spec.kind, 'form')
})

test('缺 kind：剩下的都当 html', () => {
  const result = parseArtifact(block({ id: 'a', title: 'A' }, '<div class="hero">你好</div>'))
  assert.equal(result.spec.kind, 'html')
})

test('kind 写了但认不出：按内容判并记一条修正', () => {
  const result = parseArtifact(block({ id: 'a', title: 'A', kind: 'react' }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.equal(result.spec.kind, 'svg')
  assert.equal(result.spec.warnings.length, 1)
  assert.match(result.spec.warnings[0], /react/)
})

test('缺 title：用 id 顶替，并记一条', () => {
  const result = parseArtifact(block({ id: 'moon-phase' }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.equal(result.spec.title, 'moon-phase')
  assert.match(result.spec.warnings.join(), /title/)
})

test('title 过长：截断到 60 字并留省略号', () => {
  const long = '阿'.repeat(80)
  const result = parseArtifact(block({ id: 'a', title: long }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.equal([...result.spec.title].length, 61)
  assert.ok(result.spec.title.endsWith('…'))
})

test('id 不合规：规范化而不是整块失败', () => {
  const result = parseArtifact(block({ id: 'Apollo Flow!!', title: 'A' }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.equal(result.ok, true)
  assert.equal(result.spec.id, 'apollo-flow')
  assert.match(result.spec.warnings.join(), /id/)
})

test('中文 id 保留原样（模型爱拿标题当 id）', () => {
  const result = parseArtifact(block({ id: '月相模拟', title: '月相' }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.equal(result.spec.id, '月相模拟')
})

test('id 完全缺失：按 title 造一个', () => {
  const result = parseArtifact(block({ title: '土星五号 剖面' }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.equal(result.spec.id, '土星五号-剖面')
})

test('height 越界：夹紧而不是失败', () => {
  const low = parseArtifact(block({ id: 'a', title: 'A', height: 20 }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.equal(low.spec.height, 120)
  const high = parseArtifact(block({ id: 'a', title: 'A', height: 9999 }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.equal(high.spec.height, 1400)
  assert.match(high.spec.warnings.join(), /height/)
})

test('height 不是数字：忽略并记一条', () => {
  const result = parseArtifact(block({ id: 'a', title: 'A', height: '很高' }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.equal(result.spec.height, undefined)
  assert.match(result.spec.warnings.join(), /height/)
})

test('JSON 折成多行：也能取出来', () => {
  const raw = [
    '{',
    '  "id": "a",',
    '  "title": "多行配置",',
    '  "kind": "svg"',
    '}',
    '<svg viewBox="0 0 1 1"></svg>',
  ].join('\n')
  const result = parseArtifact(raw)
  assert.equal(result.ok, true)
  assert.equal(result.spec.title, '多行配置')
})

test('开头有空行：跳过', () => {
  const result = parseArtifact(`\n\n${block({ id: 'a', title: 'A' }, '<svg viewBox="0 0 1 1"></svg>')}`)
  assert.equal(result.ok, true)
})

test('完全没有 JSON：判失败，reason=no-meta', () => {
  const result = parseArtifact('<svg viewBox="0 0 1 1"></svg>')
  assert.equal(result.ok, false)
  assert.equal(result.failure.reason, 'no-meta')
})

test('JSON 写坏了：判失败，reason=bad-json', () => {
  const result = parseArtifact('{"id":"a", "title":}\n<svg/>')
  assert.equal(result.ok, false)
  assert.equal(result.failure.reason, 'bad-json')
})

test('只有配置没有内容：判失败，reason=empty-body', () => {
  const result = parseArtifact('{"id":"a","title":"A"}')
  assert.equal(result.ok, false)
  assert.equal(result.failure.reason, 'empty-body')
})

test('params 不是对象：忽略并记一条', () => {
  const result = parseArtifact(block({ id: 'a', title: 'A', params: ['x'] }, '<svg viewBox="0 0 1 1"></svg>'))
  assert.deepEqual(result.spec.params, {})
  assert.match(result.spec.warnings.join(), /params/)
})

test('正文过大：判失败，reason=too-large', () => {
  const result = parseArtifact(block({ id: 'a', title: 'A' }, `<svg>${'x'.repeat(200_001)}</svg>`))
  assert.equal(result.ok, false)
  assert.equal(result.failure.reason, 'too-large')
})

test('同一回答里 id 撞车：追加序号，不改模型原文', () => {
  const spec = { id: 'chart', title: '图', kind: 'svg', params: {}, body: '<svg/>', warnings: [] }
  const taken = new Set(['chart'])
  const next = uniqueId(spec, taken)
  assert.equal(next.id, 'chart-2')
  taken.add(next.id)
  assert.equal(uniqueId(spec, taken).id, 'chart-3')
})
