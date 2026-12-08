import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isBlockName, parseCallout, parseCompare, parseMetrics, parseSteps, parseTimeline } from '../src/blocks.ts'
import { parseBlocks } from '../src/markdown.ts'


/* 围栏组件：解析要宽容，渲染要克制。读不出来就退回原文，不硬套 */
test('parseCompare：认表格，不像表格就返回 null', () => {
  const data = parseCompare('| 方案 | 成本 |\n| :--- | ---: |\n| A | 3 |\n| B | 5 |')
  assert.deepEqual(data.header, ['方案', '成本'])
  assert.deepEqual(data.rows, [['A', '3'], ['B', '5']])
  assert.equal(parseCompare('随便一段话'), null)
})

test('parseSteps：认 1. 与 -，标题冒号拆成两段', () => {
  const items = parseSteps('1. 定契约：先把事件形状写死\n2. 写实现\n- 补测试：覆盖取消')
  assert.equal(items.length, 3)
  assert.equal(items[0].title, '定契约')
  assert.match(items[0].detail, /事件形状/)
  assert.equal(items[1].detail, undefined)
})

test('parseMetrics：竖线与冒号两种写法都能读', () => {
  const items = parseMetrics('覆盖率 | 86% | 比上周 +4\n用例数：154')
  assert.equal(items[0].value, '86%')
  assert.equal(items[0].note, '比上周 +4')
  assert.equal(items[1].label, '用例数')
  assert.equal(items[1].value, '154')
})

test('parseCallout：首行是语气词才算，否则整段当正文', () => {
  assert.equal(parseCallout('warn\n这一步会删文件').tone, 'warn')
  assert.equal(parseCallout('warn\n这一步会删文件').text, '这一步会删文件')
  assert.equal(parseCallout('就是一句普通说明').tone, 'info')
})

test('parseCallout：语气词和正文挤在同一行也能拆开', () => {
  /* 模型常写 `:::callout info 前 3 张是图赏页面…`，tone 后面直接跟正文 */
  const inline = parseCallout('info 前 3 张是图赏页面，不是实拍成片。')
  assert.equal(inline.tone, 'info')
  assert.equal(inline.text, '前 3 张是图赏页面，不是实拍成片。')

  const mixed = parseCallout('tip：先看这张再往下翻\n第二段')
  assert.equal(mixed.tone, 'tip')
  assert.equal(mixed.text, '先看这张再往下翻\n第二段')
})

test('parseTimeline：日期与时间两种前缀', () => {
  const items = parseTimeline('- 2026-12-07 身份块完成\n- 21:30 渲染 L1 提交')
  assert.equal(items[0].when, '2026-12-07')
  assert.match(items[0].text, /身份块/)
  assert.equal(items[1].when, '21:30')
})

test('parser：围栏组件带闭合标记，未知名字降级成代码块', () => {
  const blocks = parseBlocks(':::compare\n| a | b |\n| :--- | --- |\n| 1 | 2 |\n:::')
  assert.equal(blocks[0].kind, 'component')
  assert.equal(blocks[0].name, 'compare')
  assert.equal(blocks[0].closed, true)

  /* 流式未闭合 */
  const open = parseBlocks(':::steps\n1. 先做这个')
  assert.equal(open[0].kind, 'component')
  assert.equal(open[0].closed, false)

  /* 不认识的指令不猜 */
  const unknown = parseBlocks(':::chart\n随便\n:::')
  assert.equal(unknown[0].kind, 'code')
})

test('isBlockName：白名单之外一律不认', () => {
  assert.equal(isBlockName('compare'), true)
  assert.equal(isBlockName('html'), true)
  assert.equal(isBlockName('chart'), false)
})

test('withCsp：CSP 必须进文档头，禁止外连与表单', async () => {
  const { withCsp } = await import('../src/sandboxCsp.ts')
  const doc = withCsp('<html><head><title>x</title></head><body>hi</body></html>')
  assert.match(doc, /Content-Security-Policy/)
  assert.match(doc, /default-src 'none'/)
  assert.match(doc, /connect-src 'none'/)
  assert.match(doc, /<head>.*Content-Security-Policy/)
})

test(':::html 作为交互产物被识别；CSP 注入后默认禁外连', async () => {
  const blocks = parseBlocks(':::html\n<button>加一</button>\n:::')
  assert.equal(blocks[0].kind, 'component')
  assert.equal(blocks[0].name, 'html')
  assert.equal(blocks[0].closed, true)

  const { withCsp } = await import('../src/sandboxCsp.ts')
  const doc = withCsp('<!DOCTYPE html><html><head></head><body><button>加一</button></body></html>')
  assert.match(doc, /script-src 'unsafe-inline'/)
  assert.match(doc, /connect-src 'none'/)
})

test(':::html 作为交互产物被识别；CSP 注入后默认禁外连', async () => {
  const blocks = parseBlocks(':::html\n<button>加一</button>\n:::')
  assert.equal(blocks[0].kind, 'component')
  assert.equal(blocks[0].name, 'html')
  assert.equal(blocks[0].closed, true)

  const { withCsp } = await import('../src/sandboxCsp.ts')
  const doc = withCsp('<!DOCTYPE html><html><head></head><body><button>加一</button></body></html>')
  assert.match(doc, /script-src 'unsafe-inline'/)
  assert.match(doc, /connect-src 'none'/)
})
