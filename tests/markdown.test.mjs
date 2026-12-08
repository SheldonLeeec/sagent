/**
 * Markdown 分块断言：模型最常吐的就是标题、有序列表、对比表和代码块。
 * 只认 `###` 和 `-` 的时候，一张对比表会被拼成一坨，所以先钉住这几条。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeImageSyntax, parseBlocks, sizeOf, trimOpenImage } from '../src/markdown.ts'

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

/* ───────────── L1 新增：表格对齐、公式、任务列表 ───────────── */

test('表格对齐：冒号决定左中右', () => {
  const blocks = parseBlocks([
    '| 名称 | 数量 | 备注 |',
    '| :--- | ---: | :---: |',
    '| a | 12 | 居中 |',
  ].join('\n'))
  const table = blocks.find((block) => block.kind === 'table')
  assert.deepEqual(table.align, ['left', 'right', 'center'])
})

test('块级公式：$$ 独占块，内容原样保留', () => {
  const blocks = parseBlocks(['$$', 'E = mc^2', '$$'].join('\n'))
  assert.equal(blocks[0].kind, 'math')
  assert.match(blocks[0].text, /E = mc\^2/)
})

test('任务列表：勾选状态被解析出来，不再当成普通列表', () => {
  const blocks = parseBlocks(['- [x] 定契约', '- [ ] 写实现'].join('\n'))
  assert.equal(blocks[0].kind, 'tasks')
  assert.deepEqual(blocks[0].items.map((item) => item.checked), [true, false])
  assert.equal(blocks[0].items[0].text, '定契约')
})

test('孤立竖线不当作表格：不会吞掉整段', () => {
  const blocks = parseBlocks('这行 | 有竖线\n但没有分隔行')
  assert.equal(blocks[0].kind, 'p')
})

test('围栏参数写在同一行：:::callout info 正文 也要解析成组件', () => {
  const blocks = parseBlocks([
    ':::callout info 前 3 张是图赏页面的外观图，不是实拍成片。',
    ':::',
  ].join('\n'))
  assert.equal(blocks[0].kind, 'component')
  assert.equal(blocks[0].name, 'callout')
  assert.match(blocks[0].body, /^info 前 3 张/)
  assert.equal(blocks[0].closed, true)
})

test('围栏名字后只带 tone、正文在下一行', () => {
  const blocks = parseBlocks([':::callout warn', '下载失败了 3 张。', ':::'].join('\n'))
  assert.equal(blocks[0].kind, 'component')
  assert.equal(blocks[0].body, 'warn\n下载失败了 3 张。')
})

test('围栏别名：:::gal / :::prod / :::tip 都能落到正确的组件', () => {
  const gal = parseBlocks([':::gal 焦段对比', '- 20mm | 山川 | /api/file/' + 'a'.repeat(20), ':::'].join('\n'))
  assert.equal(gal[0].kind, 'component')
  assert.equal(gal[0].name, 'gallery')

  const prod = parseBlocks([':::prod', '名称: 某镜头', ':::'].join('\n'))
  assert.equal(prod[0].name, 'product')

  /* 语气词当名字时，要把 tone 补回 body 首行 */
  const tip = parseBlocks([':::tip 别忘了带备用电池', ':::'].join('\n'))
  assert.equal(tip[0].name, 'callout')
  assert.match(tip[0].body, /^tip/)
})

test('残缺围栏：:::gal 没闭合且认不出时整段吞掉，不在正文里露一行指令', () => {
  const blocks = parseBlocks(['正常一段。', ':::foo 抱歉这节没有图可配。', '后面还有正文。'].join('\n'))
  const text = JSON.stringify(blocks)
  assert.ok(!text.includes(':::foo'), '指令不该出现在任何块里')
  assert.ok(text.includes('正常一段'))
})

test('围栏写在句子末尾：…结果如下。:::product 要拆成段落 + 组件', () => {
  const blocks = parseBlocks(['我先查了样片，结果如下。:::product', '名称: 腾龙 28-200', ':::'].join('\n'))
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].kind, 'p')
  assert.match(blocks[0].text, /结果如下/)
  assert.ok(!blocks[0].text.includes(':::'), '段落里不该留指令')
  assert.equal(blocks[1].kind, 'component')
  assert.equal(blocks[1].name, 'product')
})

test('流式中未闭合的图片语法不露出来，闭合后才显示', () => {
  /* 生成到一半：只写出了一半地址 */
  assert.equal(trimOpenImage('前一句 ![图注](/api/file/aaaa'), '前一句 ')
  /* 已经闭合：原样保留 */
  const done = '前一句 ![图注](/api/file/' + 'a'.repeat(20) + ')'
  assert.equal(trimOpenImage(done), done)
  /* 前面有完整的、后面是半截：只剪后半截 */
  const mixed = `![甲](/api/file/${'b'.repeat(20)}) ![乙](/api/file/cc`
  assert.equal(trimOpenImage(mixed), `![甲](/api/file/${'b'.repeat(20)}) `)
  /* 没有图片语法就原样返回 */
  assert.equal(trimOpenImage('普通一句话'), '普通一句话')
})

test('从图注里取尺寸：只认「数字×数字」这种明确写法', () => {
  assert.deepEqual(sizeOf('上羚羊谷（来源：photo.tuchong.com） · 1024×684'), { width: 1024, height: 684 })
  /* 全角 ×、小写 x、空格都认 */
  assert.deepEqual(sizeOf('x 800 x 600'), { width: 800, height: 600 })
  /* 没有尺寸就别瞎猜，否则占位比例是错的，比不占位更难看 */
  assert.equal(sizeOf('一张没有尺寸的图'), null)
  assert.equal(sizeOf('价格 2025 元'), null)
})

test('图片语法容错：模型写成「! [alt] (url)」也要能认', () => {
  const id = 'a'.repeat(20)
  /* 实测出现过的写法：感叹号后、右括号后各多一个空格 */
  assert.equal(
    normalizeImageSyntax(`! [北京故宫雪景] (/api/file/${id})`),
    `![北京故宫雪景](/api/file/${id})`,
  )
  /* 正常的不能被动 */
  assert.equal(normalizeImageSyntax(`![图注](/api/file/${id})`), `![图注](/api/file/${id})`)
  /* 普通文本里的「] (」不能被改坏 */
  assert.equal(normalizeImageSyntax('他说 [这件事] (后来证实) 是错的'), '他说 [这件事] (后来证实) 是错的')
})
