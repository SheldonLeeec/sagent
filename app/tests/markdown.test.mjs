import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MarkdownReply, normalizeMarkdown } from '../src/MarkdownReply.ts'

const source = [
  '### 凑热闹者',
  '',
  '\\| 文件名 | 大小 | 修改时间 |',
  '\\|---|---|---|',
  '\\| FixPagefile.bat | 320 B | 11/7 22:35 |',
  '\\| MoveToD-Admin.ps1 | 5.4 KB | 11/7 21:25 |',
  '',
  '**说明**',
].join('\n')

test('renders headings and the supplied escaped-pipe file table', () => {
  const html = renderToStaticMarkup(createElement(MarkdownReply, { text: source }))
  assert.match(html, /<h3>凑热闹者<\/h3>/)
  assert.match(html, /<table>/)
  assert.match(html, /<th>文件名<\/th>/)
  assert.match(html, /<td>FixPagefile\.bat<\/td>/)
  assert.match(html, /<td>320 B<\/td>/)
  assert.match(html, /<td>11\/7 21:25<\/td>/)
  assert.match(html, /<strong>说明<\/strong>/)
})

test('preserves code fences, ordinary escaped pipes and literal pipes inside cells', () => {
  const outside = '\\| ordinary literal pipe'
  const fenced = ['~~~md', source, '~~~', outside].join('\n')
  assert.equal(normalizeMarkdown(fenced), fenced)
  const html = renderToStaticMarkup(createElement(MarkdownReply, { text: source.replace('320 B', '320 \\| B') }))
  assert.match(html, /<td>320 \| B<\/td>/)
})

test('renders standard GFM and leaves inline web content inert', () => {
  const html = renderToStaticMarkup(createElement(MarkdownReply, {
    text: '| A | B |\n| - | - |\n| 1 | 2 |\n\n- Item\n\n<script>unsafe()</script>\n\n![image](https://example.com/pixel.gif)',
  }))
  assert.match(html, /<table>/)
  assert.match(html, /<li>Item<\/li>/)
  assert.doesNotMatch(html, /<script|<img|unsafe\(\)/)
})

test('repairs a heading marker that a model wrote inside a sentence', () => {
  const text = '- **架构设计**## 技术方案评估\n- 实现可行性分析\n\n```\nlet a = 1 ## 注释\n```'
  const normalized = normalizeMarkdown(text)
  assert.match(normalized, /- \*\*架构设计\*\*：技术方案评估/)
  assert.match(normalized, /let a = 1 ## 注释/)
  const html = renderToStaticMarkup(createElement(MarkdownReply, { text }))
  assert.match(html, /架构设计<\/strong>：技术方案评估/)
})
