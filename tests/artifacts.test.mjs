/**
 * 产物落库与版本的断言。
 *
 * 钉三件事：
 * ① 没闭合的围栏不落库（否则会存下一个永远坏的版本）；
 * ② 同内容重复同步不新增版本（前端每次渲染都会同步，不幂等会刷成 v900）；
 * ③ 回退是「复制旧版为新版」，不是移动指针 —— 历史只读。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'sagent-artifacts-'))
process.env.SAGENT_DATA_DIR = dir
const { closeState } = await import('../server/state.ts')
const { appendArtifact, extractArtifacts, listArtifacts, listVersions, revertArtifact, saveArtifacts, slugOf } =
  await import('../server/artifacts.ts')

test.after(async () => {
  closeState()
  await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

const fence = (meta, body) => `:::artifact ${JSON.stringify(meta)}\n${body}\n:::`

test('抽取：抠出 id / title / kind / code', () => {
  const items = extractArtifacts([
    '先给结论。',
    fence({ id: 'apollo', title: '剖面', kind: 'svg' }, '<svg viewBox="0 0 1 1"></svg>'),
    '后面还有话。',
  ].join('\n'))
  assert.equal(items.length, 1)
  assert.equal(items[0].slug, 'apollo')
  assert.equal(items[0].kind, 'svg')
  assert.equal(items[0].code, '<svg viewBox="0 0 1 1"></svg>')
})

test('抽取：没闭合的围栏不落库', () => {
  const items = extractArtifacts(':::artifact {"id":"a"}\n<svg></svg>')
  assert.deepEqual(items, [])
})

test('抽取：JSON 坏掉的跳过，但后面的块还能取到', () => {
  const items = extractArtifacts([
    ':::artifact {"id":\n<div>坏</div>\n:::',
    fence({ id: 'good', title: '好的', kind: 'html' }, '<div>ok</div>'),
  ].join('\n'))
  assert.equal(items.length, 1)
  assert.equal(items[0].slug, 'good')
})

test('抽取：不合规的 id 走与前端同一套 slug 规则', () => {
  assert.equal(slugOf('Apollo Flow!!'), 'apollo-flow')
  const items = extractArtifacts(fence({ id: 'Apollo Flow!!', title: 'x', kind: 'svg' }, '<svg></svg>'))
  assert.equal(items[0].slug, 'apollo-flow')
})

test('落库：第一次是 v1，同内容再同步不新增', () => {
  const first = saveArtifacts('conv-1', 'msg-1', [{ slug: 'chart', title: '图', kind: 'svg', code: '<svg/>' }])
  assert.deepEqual(first, [{ slug: 'chart', version: 1, changed: true }])

  const again = saveArtifacts('conv-1', 'msg-1', [{ slug: 'chart', title: '图', kind: 'svg', code: '<svg/>' }])
  assert.deepEqual(again, [{ slug: 'chart', version: 1, changed: false }])
})

test('落库：内容变了才升版本', () => {
  const next = saveArtifacts('conv-1', 'msg-1', [{ slug: 'chart', title: '图', kind: 'svg', code: '<svg id="x"/>' }])
  assert.equal(next[0].version, 2)
})

test('版本列表：新的在前', () => {
  const versions = listVersions('conv-1', 'chart')
  assert.deepEqual(versions.map((item) => item.version), [2, 1])
})

test('列表：每个 slug 只返回最新版', () => {
  saveArtifacts('conv-1', 'msg-1', [{ slug: 'other', title: '另一个', kind: 'html', code: '<div/>' }])
  const latest = listArtifacts('conv-1')
  assert.deepEqual(latest.map((item) => `${item.slug}@${item.version}`), ['chart@2', 'other@1'])
})

test('回退：复制旧版为新版，旧版仍在', () => {
  const row = revertArtifact('conv-1', 'chart', 1)
  assert.equal(row?.version, 3)
  assert.equal(row?.code, '<svg/>')
  const versions = listVersions('conv-1', 'chart')
  assert.deepEqual(versions.map((item) => item.version), [3, 2, 1])
})

test('回退：版本不存在返回 null，不瞎写', () => {
  assert.equal(revertArtifact('conv-1', 'chart', 99), null)
})

test('追加：C2 改写后落成新版本', () => {
  const row = appendArtifact('conv-1', 'chart', { code: '<svg id="new"/>' })
  assert.equal(row?.version, 4)
  assert.equal(row?.code, '<svg id="new"/>')
})

test('会话隔离：别的会话看不到这个产物', () => {
  assert.deepEqual(listArtifacts('conv-2'), [])
  assert.deepEqual(listVersions('conv-2', 'chart'), [])
})
