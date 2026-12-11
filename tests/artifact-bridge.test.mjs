/**
 * 桥接消息与 SVG 白名单的断言。
 *
 * 这两块都是「一旦错了就是安全问题或功能死掉」的地方：
 * - 消息没有校验，模型（或产物里的任意脚本）就能伪造 `ask` 冒充用户说话；
 * - SVG 白名单漏一个 `on*`，内联就等于把主文档交出去。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFrameMessage, BRIDGE_SCRIPT } from '../src/artifactBridge.ts'
import { scanSvg } from '../src/artifactSvg.ts'
import { readProbeMessage, summarizeProbe } from '../src/artifactProbe.ts'

/* ── 桥接 ── */

test('ready：认', () => {
  assert.deepEqual(readFrameMessage({ t: 'ready' }), { t: 'ready' })
})

test('height：夹到 80–1400，0 和 NaN 直接丢掉', () => {
  assert.equal(readFrameMessage({ t: 'height', h: 12 })?.h, 80)
  assert.equal(readFrameMessage({ t: 'height', h: 99999 })?.h, 1400)
  assert.equal(readFrameMessage({ t: 'height', h: 0 }), null)
  assert.equal(readFrameMessage({ t: 'height', h: 'x' }), null)
})

test('select：没有 id 不认', () => {
  assert.equal(readFrameMessage({ t: 'select', label: '没有 id' }), null)
  assert.deepEqual(readFrameMessage({ t: 'select', id: 'stage-3', label: '第三级' }), {
    t: 'select', id: 'stage-3', label: '第三级',
  })
})

test('ask：空文本不认，超长截断', () => {
  assert.equal(readFrameMessage({ t: 'ask', text: '   ' }), null)
  assert.equal(readFrameMessage({ t: 'ask', text: 'x'.repeat(999) })?.text.length, 400)
})

test('state：只收普通对象', () => {
  assert.equal(readFrameMessage({ t: 'state', patch: [1, 2] }), null)
  assert.deepEqual(readFrameMessage({ t: 'state', patch: { m1: 2 } }), { t: 'state', patch: { m1: 2 } })
})

test('未知类型与垃圾数据：一律 null，不抛错', () => {
  for (const junk of [null, undefined, 0, '', [], { t: 'eval', code: 'x' }, { t: 'theme' }]) {
    assert.equal(readFrameMessage(junk), null)
  }
})

test('桥接脚本：不许出现 </script>（会截断注入）', () => {
  assert.equal(BRIDGE_SCRIPT.includes('</script>'), false)
  assert.match(BRIDGE_SCRIPT, /window\.sagent/)
})

/* ── 探针 ── */

test('探针报告：形状不对就丢', () => {
  assert.equal(readProbeMessage({ t: 'probe' }), null)
  assert.equal(readProbeMessage({ t: 'probe', report: { items: 'x' } }), null)
  assert.equal(readProbeMessage({ t: 'other', report: { items: [] } }), null)
})

test('探针报告：非法 code 被过滤，合法项保留', () => {
  const report = readProbeMessage({
    t: 'probe',
    report: { items: [{ code: 'overflow', detail: 'h1 溢出 12px' }, { code: 'evil', detail: 'x' }] },
  })
  assert.equal(report?.items.length, 1)
  assert.equal(report?.items[0].code, 'overflow')
})

test('探针结论：空=通过，有错=bad，其余=warn', () => {
  assert.equal(summarizeProbe(null).label, '校验中')
  assert.equal(summarizeProbe({ items: [], at: 0 }).level, 'ok')
  assert.equal(summarizeProbe({ items: [{ code: 'overflow', detail: 'x' }], at: 0 }).level, 'warn')
  assert.equal(summarizeProbe({ items: [{ code: 'error', detail: 'x' }], at: 0 }).level, 'bad')
})

/* ── SVG 白名单 ── */

const GOOD = '<svg xmlz="x" viewBox="0 0 10 10"><g><rect x="1" y="1" width="2" height="2" fill="var(--accent)"/><text x="1" y="9" font-size="2">甲</text></g></svg>'

test('SVG：纯几何通过', () => {
  assert.deepEqual(scanSvg(GOOD.replace('xmlz="x" ', '')), { ok: true })
})

test('SVG：含 script 直接拒绝', () => {
  const check = scanSvg('<svg viewBox="0 0 1 1"><script>alert(1)</script></svg>')
  assert.equal(check.ok, false)
})

test('SVG：on* 事件属性拒绝', () => {
  const check = scanSvg('<svg viewBox="0 0 1 1"><rect onclick="x()" width="1" height="1"/></svg>')
  assert.equal(check.ok, false)
  assert.match(check.reason, /onclick/)
})

test('SVG：foreignObject / image / style 拒绝', () => {
  for (const bad of [
    '<svg viewBox="0 0 1 1"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg viewBox="0 0 1 1"><image href="http://x/a.png"/></svg>',
    '<svg viewBox="0 0 1 1"><style>body{display:none}</style></svg>',
  ]) {
    assert.equal(scanSvg(bad).ok, false, bad)
  }
})

test('SVG：外部 href 拒绝，内部 #id 放行', () => {
  assert.equal(scanSvg('<svg viewBox="0 0 1 1"><use href="http://evil/x.svg#a"/></svg>').ok, false)
  assert.equal(scanSvg('<svg viewBox="0 0 1 1"><defs><marker id="m"></marker></defs><use href="#m"/></svg>').ok, true)
})

test('SVG：不认识的自定义元素拒绝（宁可不放行）', () => {
  assert.equal(scanSvg('<svg viewBox="0 0 1 1"><foo/></svg>').ok, false)
})

test('SVG：不是以 <svg 开头就不内联', () => {
  assert.equal(scanSvg('<div>hi</div>').ok, false)
  assert.equal(scanSvg('').ok, false)
})

test('SVG：animate/set 拒绝（会改写 DOM）', () => {
  assert.equal(scanSvg('<svg viewBox="0 0 1 1"><rect><animate attributeName="x" to="9"/></rect></svg>').ok, false)
})
