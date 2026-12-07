/**
 * Markdown 分块断言：模型最常吐的就是标题、有序列表、对比表和代码块。
 * 只认 `###` 和 `-` 的时候，一张对比表会被拼成一坨，所以先钉住这几条。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseBlocks } from '../src/markdown.ts'

test('表格：表头 + 分隔行 + 数据行', () => {
  const blocks = parseBlocks([
    '# 对比',
    '',
    '| 项目 | A7R | A7R II |',
    '| --- | --- | --- |',
    '| 传感器 | 3640万 | 4240万 |',
    '| 重量 | 407g | 625g |',
  ].join('\n'))

  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].kind, 'heading')
  assert.equal(blocks[1].kind, 'table')
  assert.deepEqual(blocks[1].header, ['项目', 'A7R', 'A7R II'])
  assert.equal(blocks[1].rows.length, 2)
  assert.deepEqual(blocks[1].rows[1], ['重量', '407g', '625g'])
})

test('没有分隔行就不是表格，按段落处理', () => {
  const blocks = parseBlocks('| 这不是表格 |\n| 只是竖线 |')
  assert.equal(blocks[0].kind, 'p')
})

test('标题按层级区分', () => {
  const blocks = parseBlocks('# 一级\n\n## 二级\n\n### 三级')
  assert.deepEqual(blocks.map((block) => block.kind === 'heading' && block.level), [1, 2, 3])
})

test('有序列表不会被当成段落', () => {
  const blocks = parseBlocks('1. 第一步\n2. 第二步\n3. 第三步')
  assert.equal(blocks[0].kind, 'ol')
  assert.equal(blocks[0].items.length, 3)
})

test('代码块保留原文，内部不做解析', () => {
  const blocks = parseBlocks('```ts\nconst a = 1\n\n# 不是标题\n```')
  assert.equal(blocks[0].kind, 'code')
  assert.match(blocks[0].text, /# 不是标题/)
})

test('连续行合成一段，空行分段', () => {
  const blocks = parseBlocks('第一行\n第二行\n\n另起一段')
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].text, '第一行 第二行')
})
